import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { AccountController } from '../../src/app/account-controller.js';
import { BrowserService } from '../../src/app/browser-service.js';
import { MIN_ROTATING_INTERVAL_MS } from '../../src/app/browser-slot-scheduler.js';
import { defaultSettings } from '../../src/app/contracts.js';
import { readDiagnostics } from '../../src/app/diagnostics.js';
import { ClientService } from '../../src/app/service.js';
import { initRuntime } from '../../src/config/runtime.js';
import { BILIBILI_PLATFORM_ID, DOUYIN_PLATFORM_ID, XIAOHONGSHU_PLATFORM_ID } from '../../src/contracts/account.js';
import { Blocked, DEFAULT_ACCOUNT_ID } from '../../src/core/contracts.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { recordEmergencyStop } from '../../src/storage/emergency-stop.js';
import { ResourceTierStore } from '../../src/storage/resource-tier-store.js';
import { EventStore } from '../../src/storage/store.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { deferred, modelFixture } from '../model-provider-helpers.js';
import { privateTemp } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

function fakeDouyinLaunch() {
  const fakePage = () => ({ evaluate: vi.fn(async () => ({ empty: true })), isClosed: () => false, url: () => 'https://www.douyin.com/' });
  return (async () => ({
    context: { pages: () => [fakePage()], once: vi.fn(), close: vi.fn(async () => {}) },
    notification: fakePage(), dm: fakePage(), actor: { idle: true, run: <T>(fn: () => Promise<T>) => fn() },
    open: vi.fn(async () => {}), close: vi.fn(async () => {}), version: () => '130.0.0.0',
  }) as never) as never;
}

async function setupController(initialNow = 20_000_000) {
  let clock = initialNow;
  vi.spyOn(os, 'freemem').mockReturnValue(4 * 1024 * 1024 * 1024);
  const f = await modelFixture();
  await f.service.close();
  const controller = new AccountController(f.store, f.service.browser, () => clock, f.service.authority, () => ({
    state: { settings: { ...defaultSettings }, keyPresent: false, modelAuthorized: false, modelBusy: false, recovering: false },
    models: null, provider: f.service['provider'], signal: new AbortController().signal, knowledge: f.service['knowledge'].data,
  }));
  controller.configureWebOptions({ workerMode: 'synthetic', allowFixture: true, douyinLaunch: fakeDouyinLaunch() });
  controller.initialize();
  cleanups.push(async () => { await controller.close(); await f.close(); });
  const reg = async (id: string, platform: string = XIAOHONGSHU_PLATFORM_ID) =>
    controller.dispatch({ command: 'accounts', action: 'registerAccount', commandId: randomUUID(), platform, connector: platform, accountId: id, ownId: `own_${id}` });
  const cfg = (id: string, intervalMs = MIN_ROTATING_INTERVAL_MS) => {
    const s = new EventStore(f.dbPath, false, undefined, id);
    cleanups.push(async () => s.close());
    new AutomationStore(s, () => clock).configureCollection({ ownId: `own_${id}`, comments: false, inbox: true, commentIntervalMs: intervalMs, dmIntervalMs: intervalMs });
  };
  return { f, controller, getNow: () => clock, advance: (ms: number) => { clock += ms; }, reg, cfg };
}

test('R1-1 & R1-2: secondary Douyin skips synthetic holds and secondary EventStore stop aborts active ticks immediately', async () => {
  const ctx = await setupController(21_000_000);
  const tierStore = new ResourceTierStore(ctx.f.store.db, ctx.getNow);
  tierStore.save('dy_sec', { tier: 'ROTATING' });
  tierStore.save('bili_turn', { tier: 'ROTATING' });
  for (const [id, p] of [['xhs_1', XIAOHONGSHU_PLATFORM_ID], ['dy_sec', DOUYIN_PLATFORM_ID], ['bili_turn', BILIBILI_PLATFORM_ID]] as const) {
    await ctx.reg(id, p);
    ctx.cfg(id);
  }
  const dyRt = ctx.controller.getWebRuntime('dy_sec')!;
  vi.spyOn(dyRt.connector, 'observe').mockRejectedValueOnce(new Blocked('ACCOUNT_CHANGED'));
  const biliEntered = deferred(), biliSignalAborted = deferred();
  vi.spyOn(ctx.controller.getWebRuntime('bili_turn')!.connector, 'observe').mockImplementation(async (_st, _src, sig) => {
    biliEntered.resolve();
    sig?.addEventListener('abort', () => biliSignalAborted.resolve(), { once: true });
    await new Promise(resolve => setTimeout(resolve, 200));
    return { newEventIds: [], loaded: 0, unsupported: 0 };
  });

  await ctx.controller.slotScheduler.tick();
  // R1-1: Douyin ACCOUNT_CHANGED must NOT leave an unrecoverable synthetic hold, while still stopping globally.
  expect(ctx.controller.securityStatus('dy_sec').securityHolds).toEqual([]);
  const auto = new AutomationStore(ctx.f.store, ctx.getNow);
  expect(auto.resumeEmergency(auto.emergencyRevision())).toBe(true);
  ctx.controller.onGlobalEmergencyResumed();

  // R1-2: recording stop on secondary Douyin EventStore aborts bili_turn's in-flight scheduled tick signal immediately.
  ctx.advance(MIN_ROTATING_INTERVAL_MS * 3);
  vi.spyOn(dyRt.connector, 'observe').mockResolvedValue({ newEventIds: [], loaded: 0, unsupported: 0 });
  const tickPromise = ctx.controller.slotScheduler.tick();
  await biliEntered.promise;
  recordEmergencyStop(dyRt.slotContext().store, true, ctx.getNow(), 'CHALLENGE_REQUIRED', 'COLLECTION_DM');
  await expect(Promise.race([biliSignalAborted.promise.then(() => 'ABORTED'), tickPromise.then(() => 'DONE')]))
    .resolves.toBe('ABORTED');
  await tickPromise;
});

test('R1-3 & R1-4: active Douyin scan aborts for headed loginRecovery without backoff & XHS finishLoginRecovery holds lock across close', async () => {
  const ctx = await setupController(22_000_000);
  const tierStore = new ResourceTierStore(ctx.f.store.db, ctx.getNow);
  tierStore.save('dy_scan', { tier: 'ROTATING' });
  tierStore.save('xhs_rec', { tier: 'ROTATING' });
  for (const [id, p] of [['xhs_1', XIAOHONGSHU_PLATFORM_ID], ['dy_scan', DOUYIN_PLATFORM_ID], ['xhs_rec', XIAOHONGSHU_PLATFORM_ID]] as const) {
    await ctx.reg(id, p);
    ctx.cfg(id);
  }
  const guiToken = ctx.f.service.authority.issueSession(['READ', 'EDIT', 'APPROVE', 'SEND', 'CONTROL']);
  const dyRt = ctx.controller.getWebRuntime('dy_scan')!;
  const scanStarted = deferred();
  let scanAborted = false;
  const dyObserveSpy = vi.spyOn(dyRt.connector, 'observe').mockImplementationOnce((_st, _src, sig) => new Promise((_res, rej) => {
    scanStarted.resolve();
    sig?.addEventListener('abort', () => { scanAborted = true; rej(new Blocked('LOGIN_RECOVERY_IN_PROGRESS')); }, { once: true });
  }));
  const xhsObs = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);

  const scanTick = ctx.controller.slotScheduler.tick();
  await scanStarted.promise;
  await ctx.controller.dispatchMock('dy_scan', guiToken, { command: 'browser', open: true, mode: 'headed', loginRecovery: true, manualVisible: true });
  await scanTick;
  expect(scanAborted).toBe(true);
  dyObserveSpy.mockResolvedValue({ newEventIds: [], loaded: 0, unsupported: 0 });
  await ctx.controller.dispatchMock('dy_scan', guiToken, { command: 'browser', open: true, mode: 'headless' });

  // R1-4: XHS finishLoginRecovery keeps loginRecovery=true during close() -> open('headless') gap.
  const xhsRt = ctx.controller.getWebRuntime('xhs_rec')!;
  await ctx.controller.dispatchMock('xhs_rec', guiToken, { command: 'browser', open: true, mode: 'headed', loginRecovery: true, manualVisible: true });
  const closeEntered = deferred(), closeRelease = deferred();
  const origClose = xhsRt.connector.close.bind(xhsRt.connector);
  vi.spyOn(xhsRt.connector, 'close').mockImplementationOnce(async () => {
    closeEntered.resolve(); await closeRelease.promise; return origClose();
  });
  const finishing = ctx.controller.dispatchMock('xhs_rec', guiToken, { command: 'browser', open: true, mode: 'headless' });
  await closeEntered.promise;
  expect(xhsRt.connector.loginRecovery).toBe(true);
  ctx.advance(MIN_ROTATING_INTERVAL_MS * 2);
  await ctx.controller.slotScheduler.tick(); // skipped cleanly while finishing recovery
  closeRelease.resolve();
  await finishing;
  xhsObs.mockClear();
  await ctx.controller.slotScheduler.tick();
  expect(xhsObs).toHaveBeenCalledTimes(1);
});

test('R1-5 & R1-6: resident-promotion skips concurrently deleted slot & first bindAccount updates blank fleet diagnostics', async () => {
  const blankRoot = privateTemp('merge-r1-blank-');
  await initRuntime(blankRoot);
  const blankStore = new EventStore(join(blankRoot, 'main.sqlite'), true, undefined, DEFAULT_ACCOUNT_ID);
  await migrateClient(blankStore, join(blankRoot, 'backups', 'c.sqlite'));
  await migrateAutomation(blankStore, join(blankRoot, 'backups', 'a.sqlite'));
  const blankService = new ClientService(blankStore, new BrowserService(blankRoot));
  await blankService.loadSettings();
  cleanups.push(async () => { await blankService.close(); blankStore.close(); await rm(blankRoot, { recursive: true, force: true }); });
  expect(readDiagnostics(blankStore).fleetBrowserResources?.slots?.activeResidentCount).toBe(0);
  blankStore.bindAccount(DEFAULT_ACCOUNT_ID, 'own_first_primary');
  expect(readDiagnostics(blankStore).fleetBrowserResources?.slots?.activeResidentCount).toBe(1);
  await blankService.accounts.slotScheduler.tick();
  expect(blankService.accounts.slotScheduler.getSlot(DEFAULT_ACCOUNT_ID)?.tier).toBe('RESIDENT');

  // R1-5: two hibernating slots promoted -> delete second while first open() awaits -> tick stays clean.
  const ctx = await setupController(23_000_000);
  const tierStore = new ResourceTierStore(ctx.f.store.db, ctx.getNow);
  for (const id of ['xhs_1', 'xhs_2', 'p1', 'p2'] as const) {
    if (id === 'p1' || id === 'p2') tierStore.save(id, { tier: 'ROTATING', maxIdleMs: 90_000 });
    await ctx.reg(id);
    ctx.cfg(id, 300_000);
  }
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);
  await ctx.controller.slotScheduler.tick();
  ctx.advance(95_000);
  await ctx.controller.slotScheduler.tick(); // both p1 & p2 hibernate
  expect(ctx.controller.slotScheduler.statusFor('p1')?.hibernating).toBe(true);
  expect(ctx.controller.slotScheduler.statusFor('p2')?.hibernating).toBe(true);
  tierStore.save('p1', { tier: 'RESIDENT' });
  tierStore.save('p2', { tier: 'RESIDENT' });
  ctx.advance(5_000);
  const p1OpenStarted = deferred(), p1OpenRelease = deferred();
  const p1Conn = ctx.controller.getWebRuntime('p1')!.connector;
  const origP1Open = p1Conn.open.bind(p1Conn);
  vi.spyOn(p1Conn, 'open').mockImplementationOnce(async (m, s) => { p1OpenStarted.resolve(); await p1OpenRelease.promise; return origP1Open(m, s); });
  const guiToken = ctx.f.service.authority.issueSession(['READ', 'EDIT', 'APPROVE', 'SEND', 'CONTROL']);
  await ctx.controller.dispatchMock('p1', guiToken, {
    command: 'configureCollection', settings: { ownId: 'own_p1', comments: false, inbox: true, commentIntervalMs: 300_000, dmIntervalMs: 300_000 },
  });
  const promoTick = ctx.controller.slotScheduler.tick();
  await p1OpenStarted.promise;
  await ctx.controller.dispatch({ command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: 'p2', confirmed: true });
  p1OpenRelease.resolve();
  await expect(promoTick).resolves.toBeUndefined();
  expect(ctx.controller.slotScheduler.getSlot('p2')).toBeUndefined();
});

test('R2-1 & R2-2: Douyin loginRecovery recovers aborted headless launch & XHS failed finishLoginRecovery resets stopAbort', async () => {
  const ctx = await setupController(24_000_000);
  const launchStarted = deferred(), launchRelease = deferred();
  let headlessCount = 0;
  const fakePage = () => ({ evaluate: vi.fn(async () => ({ empty: true })), isClosed: () => false, url: () => 'https://www.douyin.com/' });
  await ctx.controller.close();
  let failSecondHeadless = false;
  ctx.controller.configureWebOptions({
    workerMode: 'synthetic', allowFixture: true,
    douyinLaunch: (async (_dir: string, headless: boolean) => {
      if (headless && ++headlessCount === 1) { launchStarted.resolve(); await launchRelease.promise; }
      if (headless && failSecondHeadless) { failSecondHeadless = false; throw new Blocked('BROWSER_START_FAILED'); }
      return {
        context: { pages: () => [fakePage()], once: vi.fn(), close: vi.fn(async () => {}) },
        notification: fakePage(), dm: fakePage(), actor: { idle: true, run: <T>(fn: () => Promise<T>) => fn() },
        open: vi.fn(async () => {}), close: vi.fn(async () => {}), version: () => '130.0.0.0',
      } as never;
    }) as never,
  });
  ctx.controller.initialize();
  const tierStore = new ResourceTierStore(ctx.f.store.db, ctx.getNow);
  tierStore.save('dy_launch', { tier: 'ROTATING' });
  tierStore.save('xhs_fail', { tier: 'ROTATING' });
  for (const [id, p] of [['xhs_1', XIAOHONGSHU_PLATFORM_ID], ['dy_launch', DOUYIN_PLATFORM_ID], ['xhs_fail', XIAOHONGSHU_PLATFORM_ID]] as const) {
    await ctx.reg(id, p);
    ctx.cfg(id);
  }
  const guiToken = ctx.f.service.authority.issueSession(['READ', 'EDIT', 'APPROVE', 'SEND', 'CONTROL']);
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);

  // R2-1 & R3-1: Douyin headless launch aborted -> headed opens; failed finishLoginRecovery relaunch clears loginRecovery & resumes.
  const tickP = ctx.controller.slotScheduler.tick();
  await launchStarted.promise;
  const recoveryP = ctx.controller.dispatchMock('dy_launch', guiToken, {
    command: 'browser', open: true, mode: 'headed', loginRecovery: true, manualVisible: true,
  });
  launchRelease.resolve();
  await expect(recoveryP).resolves.toMatchObject({ browser: { mode: 'headed', loginRecovery: true } });
  await tickP;
  failSecondHeadless = true;
  await expect(ctx.controller.dispatchMock('dy_launch', guiToken, { command: 'browser', open: true, mode: 'headless' }))
    .rejects.toThrow('BROWSER_START_FAILED');
  expect(ctx.controller.getWebRuntime('dy_launch')?.connector.loginRecovery).toBe(false);
  const dyObs = vi.spyOn(ctx.controller.getWebRuntime('dy_launch')!.connector, 'observe').mockResolvedValue({ newEventIds: [], loaded: 0, unsupported: 0 });
  ctx.advance(MIN_ROTATING_INTERVAL_MS * 3);
  await ctx.controller.slotScheduler.tick();
  expect(dyObs).toHaveBeenCalled();

  // R2-2: XHS finishLoginRecovery fails on open('headless') -> stopAbort resets so subsequent wake succeeds.
  const xhsRt = ctx.controller.getWebRuntime('xhs_fail')!;
  await ctx.controller.dispatchMock('xhs_fail', guiToken, { command: 'browser', open: true, mode: 'headed', loginRecovery: true, manualVisible: true });
  const xhsObs = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);
  const origHostOpen = BrowserWorkerHost.prototype.open;
  vi.spyOn(BrowserWorkerHost.prototype, 'open').mockRejectedValueOnce(new Blocked('WORKER_REQUEST_TIMEOUT'));
  await expect(ctx.controller.dispatchMock('xhs_fail', guiToken, { command: 'browser', open: true, mode: 'headless' }))
    .rejects.toThrow('WORKER_REQUEST_TIMEOUT');
  expect(xhsRt.connector.loginRecovery).toBe(false);
  vi.spyOn(BrowserWorkerHost.prototype, 'open').mockImplementation(origHostOpen);
  ctx.advance(MIN_ROTATING_INTERVAL_MS * 3);
  xhsObs.mockClear();
  await ctx.controller.slotScheduler.tick();
  expect(xhsObs).toHaveBeenCalled();
});
