import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { AccountController } from '../../src/app/account-controller.js';
import {
  BrowserSlotScheduler, MIN_RESIDENT_MS, MIN_ROTATING_INTERVAL_MS,
  syncAccountControllerSlots, type ManagedWebSlot,
} from '../../src/app/browser-slot-scheduler.js';
import { defaultSettings } from '../../src/app/contracts.js';
import {
  BILIBILI_PLATFORM_ID, DOUYIN_PLATFORM_ID, XIAOHONGSHU_PLATFORM_ID,
} from '../../src/contracts/account.js';
import { Blocked, DEFAULT_ACCOUNT_ID, targetKey } from '../../src/core/contracts.js';
import type { PlatformConnector } from '../../src/platform/platform-connector.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { isEmergencyStopped } from '../../src/storage/emergency-stop.js';
import { DEFAULT_MAX_IDLE_MS, ResourceTierStore } from '../../src/storage/resource-tier-store.js';
import { EventStore } from '../../src/storage/store.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { candidate } from '../helpers.js';
import { deferred, modelFixture } from '../model-provider-helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

async function setupController(initialNow = 1_000_000) {
  let clock = initialNow;
  const f = await modelFixture();
  await f.service.close();
  const controller = new AccountController(
    f.store, f.service.browser, () => clock, f.service.authority,
    () => ({
      state: {
        settings: { ...defaultSettings }, keyPresent: false, modelAuthorized: false, modelBusy: false, recovering: false,
      },
      models: null, provider: f.service['provider'], signal: new AbortController().signal, knowledge: f.service['knowledge'].data,
    }),
  );
  controller.configureWebOptions({ workerMode: 'synthetic' });
  controller.initialize();
  cleanups.push(async () => { await controller.close(); await f.close(); });
  const guiToken = f.service.authority.issueSession();
  const reg = async (id: string, platform = XIAOHONGSHU_PLATFORM_ID) => {
    clock += 1_000;
    await controller.dispatch({
      command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
      platform, connector: platform, accountId: id, ownId: `own_${id}`,
    });
  };
  const cfg = (id: string, overrides: Partial<{ comments: boolean; inbox: boolean; commentIntervalMs: number; dmIntervalMs: number }> = {}) =>
    controller.dispatchMock(id, guiToken, {
      command: 'configureCollection',
      settings: {
        ownId: `own_${id}`, comments: false, inbox: true,
        commentIntervalMs: MIN_ROTATING_INTERVAL_MS, dmIntervalMs: MIN_ROTATING_INTERVAL_MS, ...overrides,
      },
    });
  return { f, controller, guiToken, reg, cfg, getNow: () => clock, setNow: (v: number) => { clock = v; }, advance: (ms: number) => { clock += ms; } };
}

test('R1-1: bidirectional durable emergency stop blocks scheduler & persists secondary global stops', async () => {
  const ctx = await setupController(1_000_000);
  for (const id of ['xhs_1', 'xhs_2', 'bili_rot1', 'xhs_rot2']) {
    await ctx.reg(id, id.startsWith('bili') ? BILIBILI_PLATFORM_ID : XIAOHONGSHU_PLATFORM_ID);
    await ctx.cfg(id);
  }
  const entered = deferred();
  const obsGate = deferred();
  const obsSpy = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId }) => {
    if (accountId === 'bili_rot1') {
      entered.resolve();
      await obsGate.promise;
    }
    return null;
  });
  const tickP = ctx.controller.slotScheduler.tick();
  await entered.promise;

  // Path A: durable emergency stop on primary store aborts active rotating turn immediately & blocks future ticks.
  const auto = new AutomationStore(ctx.f.store, ctx.getNow);
  auto.stop(true, 'ACCOUNT_CHANGED', 'CONNECTION');
  obsGate.resolve();
  await tickP;
  expect(ctx.controller.slotScheduler.getSlot('xhs_rot2')?.connector.resourceIdentity().open).toBe(false);

  ctx.advance(MIN_RESIDENT_MS + 10_000);
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.slotScheduler.getSlot('bili_rot1')?.connector.resourceIdentity().open).toBe(true);
  expect(ctx.controller.slotScheduler.getSlot('xhs_rot2')?.connector.resourceIdentity().open).toBe(false);

  // Resume clears emergency stop across SQLite and scheduler.
  expect(auto.resumeEmergency(auto.emergencyRevision())).toBe(true);
  ctx.controller.onGlobalEmergencyResumed();

  // Path B: global failure during scheduled rotating turn persists emergency stop in SQLite & stops fleet.
  obsSpy.mockImplementation(async ({ accountId }) => {
    if (accountId === 'xhs_rot2') throw new Blocked('ACCOUNT_CHANGED');
    return null;
  });
  ctx.advance(MIN_ROTATING_INTERVAL_MS);
  await ctx.controller.slotScheduler.tick();
  expect(isEmergencyStopped(ctx.f.store)).toBe(true);
  await expect(ctx.controller.dispatchMock('xhs_1', ctx.guiToken, { command: 'observe', source: 'dm' }))
    .rejects.toThrow('EMERGENCY_STOPPED');
});

test('R1-2: secondary XHS & Bilibili configureCollection via dispatchMock enforces GUI/ownId & enables rotation', async () => {
  const ctx = await setupController(2_000_000);
  for (const [id, platform] of [['xhs_a', XIAOHONGSHU_PLATFORM_ID], ['xhs_b', XIAOHONGSHU_PLATFORM_ID], ['bili_c', BILIBILI_PLATFORM_ID], ['xhs_d', XIAOHONGSHU_PLATFORM_ID]] as const) {
    await ctx.reg(id, platform);
  }
  const readToken = ctx.f.service.authority.issueSession(['READ']);
  new AutomationStore(ctx.f.store, ctx.getNow).configureCollection({
    ownId: ctx.f.store.accountOwnId()!, comments: false, inbox: true, commentIntervalMs: 120_000, dmIntervalMs: 120_000,
  });
  const grant = ctx.f.service.authority.assistant.grant(ctx.f.service.authority.assistant.connectedScope());
  const assistantToken = ctx.f.service.authority.issueAssistantSession(grant.version);

  await expect(ctx.controller.dispatchMock('bili_c', readToken, {
    command: 'configureCollection',
    settings: { ownId: 'own_bili_c', comments: false, inbox: true, commentIntervalMs: 120_000, dmIntervalMs: 120_000 },
  })).rejects.toThrow('OPERATOR_PERMISSION_DENIED');
  await expect(ctx.controller.dispatchMock('bili_c', assistantToken, {
    command: 'configureCollection',
    settings: { ownId: 'own_bili_c', comments: false, inbox: true, commentIntervalMs: 120_000, dmIntervalMs: 120_000 },
  })).rejects.toThrow('ASSISTANT_PERMISSION_REQUIRED');
  await expect(ctx.controller.dispatchMock('bili_c', ctx.guiToken, {
    command: 'configureCollection',
    settings: { ownId: 'wrong_own', comments: false, inbox: true, commentIntervalMs: 120_000, dmIntervalMs: 120_000 },
  })).rejects.toThrow('ACCOUNT_NOT_VERIFIED');

  await ctx.cfg('bili_c', { comments: true, inbox: true, commentIntervalMs: 180_000, dmIntervalMs: 120_000 });
  await ctx.cfg('xhs_d');
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('bili_c', { tier: 'ROTATING' });
  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_a', ctx.controller.getWebRuntime('xhs_a')!],
    ['xhs_b', ctx.controller.getWebRuntime('xhs_b')!],
    ['bili_c', ctx.controller.getWebRuntime('bili_c')!],
    ['xhs_d', ctx.controller.getWebRuntime('xhs_d')!],
  ]));

  const obsSpy = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);
  await ctx.controller.slotScheduler.tick();
  expect(obsSpy).toHaveBeenCalled();
  expect(ctx.controller.getWebRuntime('bili_c')?.connector.resourceIdentity().open).toBe(true);
});

test('R1-3: DM and works track independent due times & DM error does not skip or back off works', async () => {
  const ctx = await setupController(3_000_000);
  for (const id of ['xhs_1', 'xhs_2', 'xhs_rot']) await ctx.reg(id);
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_rot', { tier: 'ROTATING' });
  await ctx.cfg('xhs_rot', { comments: true, inbox: true, dmIntervalMs: 120_000, commentIntervalMs: 3_600_000 });
  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_1', ctx.controller.getWebRuntime('xhs_1')!],
    ['xhs_2', ctx.controller.getWebRuntime('xhs_2')!],
    ['xhs_rot', ctx.controller.getWebRuntime('xhs_rot')!],
  ]));

  const calls: string[] = [];
  let failDm = false;
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId, source }) => {
    calls.push(`${accountId}:${source}`);
    if (accountId === 'xhs_rot' && source === 'dm' && failDm) throw new Blocked('TEMPORARY_DM_ERR');
    return null;
  });

  // Tick 1 (t0): both dm and works due.
  const t0 = ctx.getNow();
  await ctx.controller.slotScheduler.tick();
  expect(calls).toEqual(['xhs_rot:dm', 'xhs_rot:works']);

  // Advance 120s: only dm runs, works (3600s) is not triggered.
  calls.length = 0;
  ctx.setNow(t0 + 120_000);
  failDm = true;
  await ctx.controller.slotScheduler.tick();
  expect(calls).toEqual(['xhs_rot:dm']);

  // Advance to works due time (t0 + 3_600_000) and inject a long dm backoff next; works still runs despite dm error in same turn.
  calls.length = 0;
  ctx.setNow(t0 + 3_600_000);
  await ctx.controller.slotScheduler.tick();
  expect(calls).toEqual(['xhs_rot:dm', 'xhs_rot:works']);

  // Fail dm at t0 + 3_600_000 + 240_000 while works is healthy & due 30s later: works runs before dm backoff!
  const ctx2 = await setupController(4_000_000);
  for (const id of ['xhs_a', 'xhs_b', 'xhs_iso']) await ctx2.reg(id);
  new ResourceTierStore(ctx2.f.store.db, ctx2.getNow).save('xhs_iso', { tier: 'ROTATING' });
  await ctx2.cfg('xhs_iso', { comments: true, inbox: true, dmIntervalMs: 120_000, commentIntervalMs: 150_000 });
  syncAccountControllerSlots(ctx2.controller.slotScheduler, ctx2.f.store.db, ctx2.getNow, ctx2.f.service.browser, new Map([
    ['xhs_a', ctx2.controller.getWebRuntime('xhs_a')!],
    ['xhs_b', ctx2.controller.getWebRuntime('xhs_b')!],
    ['xhs_iso', ctx2.controller.getWebRuntime('xhs_iso')!],
  ]));
  const isoCalls: string[] = [];
  let failIsoDm = false;
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId, source }) => {
    isoCalls.push(`${accountId}:${source}`);
    if (accountId === 'xhs_iso' && source === 'dm' && failIsoDm) throw new Blocked('TEMPORARY_DM_ERR');
    return null;
  });
  const s0 = ctx2.getNow();
  await ctx2.controller.slotScheduler.tick();
  expect(isoCalls).toEqual(['xhs_iso:dm', 'xhs_iso:works']);

  isoCalls.length = 0;
  failIsoDm = true;
  ctx2.setNow(s0 + 120_000);
  await ctx2.controller.slotScheduler.tick();
  expect(isoCalls).toEqual(['xhs_iso:dm']);
  // dm backed off (>= 120_000ms to s0+240_000), while works stays due at s0 + 150_000.
  expect(ctx2.controller.slotScheduler.statusFor('xhs_iso')?.nextPollAt).toBe(s0 + 150_000);

  isoCalls.length = 0;
  ctx2.setNow(s0 + 150_000);
  await ctx2.controller.slotScheduler.tick();
  expect(isoCalls).toEqual(['xhs_iso:works']);
});

test('R1-4: fast-poll (<120s) accounts are kept out of rotating pool and prioritized for auto RESIDENT slots', async () => {
  const ctx = await setupController(5_000_000);
  for (const id of ['xhs_s1', 'xhs_s2', 'xhs_fast']) await ctx.reg(id);
  await ctx.cfg('xhs_s1', { dmIntervalMs: 120_000 });
  await ctx.cfg('xhs_s2', { dmIntervalMs: 120_000 });
  await ctx.cfg('xhs_fast', { dmIntervalMs: 60_000 });
  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_s1', ctx.controller.getWebRuntime('xhs_s1')!],
    ['xhs_s2', ctx.controller.getWebRuntime('xhs_s2')!],
    ['xhs_fast', ctx.controller.getWebRuntime('xhs_fast')!],
  ]));
  expect(ctx.controller.slotScheduler.getSlot('xhs_fast')?.tier).toBe('RESIDENT');
  expect(ctx.controller.slotScheduler.getSlot('xhs_s2')?.tier).toBe('ROTATING');

  // If forced to ROTATING explicitly with < 120s interval, scheduler must NOT admit it to clog rotating slots.
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_fast', { tier: 'ROTATING' });
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_s1', { tier: 'ROTATING' });
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_s2', { tier: 'ROTATING' });
  await ctx.cfg('xhs_s1', { dmIntervalMs: 60_000 });
  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_s1', ctx.controller.getWebRuntime('xhs_s1')!],
    ['xhs_s2', ctx.controller.getWebRuntime('xhs_s2')!],
    ['xhs_fast', ctx.controller.getWebRuntime('xhs_fast')!],
  ]));
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.getWebRuntime('xhs_fast')?.connector.resourceIdentity().open).toBe(false);
  expect(ctx.controller.getWebRuntime('xhs_s1')?.connector.resourceIdentity().open).toBe(false);
  expect(ctx.controller.getWebRuntime('xhs_s2')?.connector.resourceIdentity().open).toBe(true);
  expect(ctx.controller.slotScheduler.statusFor('xhs_fast')).toEqual({ hibernating: false, nextPollAt: null });
});

test('R1-5: failed first observation rolls back newly opened browser cleanly & spares accounts with pending send/draft', async () => {
  const ctx = await setupController(6_000_000);
  for (const id of ['xhs_1', 'xhs_2', 'xhs_fail', 'xhs_ok']) await ctx.reg(id);
  for (const id of ['xhs_fail', 'xhs_ok']) await ctx.cfg(id);
  const scheduler = new BrowserSlotScheduler({ now: ctx.getNow, maxRotatingSlots: 1 });
  cleanups.push(() => scheduler.close());
  syncAccountControllerSlots(scheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_1', ctx.controller.getWebRuntime('xhs_1')!],
    ['xhs_2', ctx.controller.getWebRuntime('xhs_2')!],
    ['xhs_fail', ctx.controller.getWebRuntime('xhs_fail')!],
    ['xhs_ok', ctx.controller.getWebRuntime('xhs_ok')!],
  ]));

  const seen: string[] = [];
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId }) => {
    seen.push(accountId ?? DEFAULT_ACCOUNT_ID);
    if (accountId === 'xhs_fail') throw new Blocked('OBSERVATION_MAPPING_REQUIRED');
    return null;
  });

  await scheduler.tick();
  expect(seen).toEqual(['xhs_fail', 'xhs_ok']);
  expect(ctx.controller.getWebRuntime('xhs_fail')?.connector.resourceIdentity().open).toBe(false);
  expect(ctx.controller.getWebRuntime('xhs_ok')?.connector.resourceIdentity().open).toBe(true);
  expect(scheduler.statusFor('xhs_fail')?.hibernating).toBe(false);

  // Guard: do NOT close if a pending send intent was created before observation threw.
  const failStore = new EventStore(ctx.f.dbPath, false, undefined, 'xhs_fail');
  cleanups.push(async () => failStore.close());
  const occurredAt = new Date(ctx.getNow()).toISOString();
  const ev = candidate({ accountId: 'xhs_fail', platformEventId: 'r1-5-msg', conversationId: 'r1-5-conv', occurredAt });
  const [evId] = failStore.observe('DIRECT_MESSAGE', ev.conversationId!, [ev], 'own_xhs_fail', 'xhs', occurredAt, ctx.getNow() - 5_000);
  const draftId = randomUUID();
  failStore.db.prepare("INSERT INTO reply_drafts (id,event_id,text,model,version,status) VALUES (?,?,'hi','mock',1,'APPROVED')").run(draftId, evId);
  failStore.db.prepare("INSERT INTO send_intents VALUES (?,?,?,?,?,?,'INTENT_RECORDED',?)")
    .run(randomUUID(), evId, draftId, targetKey(ev), 't', 'x', occurredAt);

  ctx.advance(MIN_ROTATING_INTERVAL_MS * 2);
  await ctx.controller.getWebRuntime('xhs_ok')?.connector.close();
  await scheduler.tick();
  expect(ctx.controller.getWebRuntime('xhs_fail')?.connector.resourceIdentity().open).toBe(true);
});

test('R1-6: residence timer starts after open() settles & resets when ownerEpoch changes', async () => {
  let now = 7_000_000;
  let open = false, epoch = 0;
  const sched = new BrowserSlotScheduler({ now: () => now, maxRotatingSlots: 1 });
  cleanups.push(() => sched.close());
  const connector = {
    loginRecovery: false, manualRecoveryActive: false,
    resourceIdentity: () => ({ open, epoch, mode: 'headless' as const, pageCount: open ? 1 : 0 }),
    open: vi.fn(async () => { open = true; epoch += 1; }),
    close: vi.fn(async () => { open = false; }),
  } as unknown as PlatformConnector;
  const slot: ManagedWebSlot = {
    accountId: 'rot_epoch', platformId: XIAOHONGSHU_PLATFORM_ID, connector, tier: 'ROTATING', maxIdleMs: DEFAULT_MAX_IDLE_MS,
    isIdle: () => true, hasUnsavedHumanDraft: async () => false, pollIntervalMs: () => MIN_ROTATING_INTERVAL_MS,
    nextDueAt: () => 0, hasInFlightIntent: () => false,
    runScheduledTurn: async (_sig, onOpened) => { now += 80_000; await connector.open('headless'); onOpened?.(); },
    onWakeFailed: () => {},
  };
  sched.register(slot);
  await sched.tick(); // turnAt was 7_000_000, actual open finished at 7_080_000.

  expect(await sched.canHibernate(slot, 7_090_000)).toBe(false);
  expect(await sched.canHibernate(slot, 7_080_000 + MIN_RESIDENT_MS - 1)).toBe(false);
  expect(await sched.canHibernate(slot, 7_080_000 + MIN_RESIDENT_MS)).toBe(true);

  // Operator manually restarts browser behind scheduler's back (epoch bumps to 2).
  epoch += 1;
  now = 7_080_000 + MIN_RESIDENT_MS;
  expect(await sched.canHibernate(slot, now)).toBe(false);
  await sched.tick();
  expect(open).toBe(true);
  expect(await sched.canHibernate(slot, now + MIN_RESIDENT_MS - 1)).toBe(false);
  expect(await sched.canHibernate(slot, now + MIN_RESIDENT_MS)).toBe(true);
});

test('R1-7: promotion to RESIDENT reopens hibernating slot & reconciles in-flight hibernation close race', async () => {
  // Part A: 4 -> 3 disconnect promotes hibernating account back to RESIDENT and reopens it cleanly.
  const ctx = await setupController(8_000_000);
  for (const id of ['xhs_1', 'xhs_2', 'xhs_3']) { await ctx.reg(id); await ctx.cfg(id, { dmIntervalMs: 300_000 }); }
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);
  ctx.controller.slotScheduler.setMemoryPressureProvider(() => true);
  // Force xhs_3 rotating temporarily, let it open and hibernate, then disconnect xhs_1.
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_3', { tier: 'ROTATING' });
  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_1', ctx.controller.getWebRuntime('xhs_1')!],
    ['xhs_2', ctx.controller.getWebRuntime('xhs_2')!],
    ['xhs_3', ctx.controller.getWebRuntime('xhs_3')!],
  ]));
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.getWebRuntime('xhs_3')?.connector.resourceIdentity().open).toBe(true);
  ctx.advance(DEFAULT_MAX_IDLE_MS + 1_000);
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.getWebRuntime('xhs_3')?.connector.resourceIdentity().open).toBe(false);
  expect(ctx.controller.slotScheduler.summary().hibernatingCount).toBe(1);

  await ctx.controller.dispatch({
    command: 'accounts', action: 'disconnectAccount', commandId: randomUUID(), accountRef: 'xhs_1', confirmed: true,
  });
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.slotScheduler.getSlot('xhs_3')?.tier).toBe('RESIDENT');
  expect(ctx.controller.getWebRuntime('xhs_3')?.connector.resourceIdentity().open).toBe(true);

  // Part B: promotion arriving while connector.close() is awaiting must not leave slot stranded in hibernating=true.
  let now = 9_000_000;
  let open = true, epoch = 1;
  const closeStarted = deferred(), releaseClose = deferred();
  const sched = new BrowserSlotScheduler({ now: () => now, maxRotatingSlots: 1 });
  cleanups.push(() => sched.close());
  const connector = {
    loginRecovery: false, manualRecoveryActive: false,
    resourceIdentity: () => ({ open, epoch, mode: 'headless' as const, pageCount: open ? 1 : 0 }),
    open: vi.fn(async () => { open = true; epoch += 1; }),
    close: vi.fn(async () => { closeStarted.resolve(); await releaseClose.promise; open = false; }),
  } as unknown as PlatformConnector;
  const buildSlot = (tier: 'ROTATING' | 'RESIDENT'): ManagedWebSlot => ({
    accountId: 'race_promo', platformId: XIAOHONGSHU_PLATFORM_ID, connector, tier, maxIdleMs: MIN_RESIDENT_MS,
    isIdle: () => true, hasUnsavedHumanDraft: async () => false, pollIntervalMs: () => MIN_ROTATING_INTERVAL_MS,
    nextDueAt: () => now + 600_000, hasInFlightIntent: () => false, runScheduledTurn: async () => {}, onWakeFailed: () => {},
  });
  sched.register(buildSlot('ROTATING'));
  now += DEFAULT_MAX_IDLE_MS + 1_000;
  const closeTick = sched.tick();
  await closeStarted.promise;
  sched.register(buildSlot('RESIDENT'));
  releaseClose.resolve();
  await closeTick;
  expect(open).toBe(true);
  expect(sched.summary().hibernatingCount).toBe(0);
});

test('R1-8: close() -> initialize() restarts scheduler cleanly & replaces stale runtime DB handles', async () => {
  const ctx = await setupController(10_000_000);
  for (const id of ['xhs_r1', 'xhs_r2', 'bili_r3']) { await ctx.reg(id, id.startsWith('bili') ? BILIBILI_PLATFORM_ID : XIAOHONGSHU_PLATFORM_ID); await ctx.cfg(id); }
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);
  await ctx.controller.slotScheduler.tick();
  await ctx.controller.close();
  expect(ctx.controller.slotScheduler.summary()).toEqual({ activeResidentCount: 0, activeRotatingSlots: 0, hibernatingCount: 0 });

  ctx.controller.initialize();
  const reinitRuntime = ctx.controller.getWebRuntime('bili_r3');
  expect(reinitRuntime).toBeDefined();
  expect(ctx.controller.slotScheduler.getSlot('bili_r3')?.connector).toBe(reinitRuntime!.connector);
  expect(() => ctx.controller.slotScheduler.statusFor('bili_r3')).not.toThrow();
  await expect(ctx.controller.slotScheduler.tick()).resolves.toBeUndefined();
  expect(reinitRuntime!.connector.resourceIdentity().open).toBe(true);
});

test('R1-9: unmanaged active secondary douyin row does not consume RESIDENT quota', async () => {
  const ctx = await setupController(11_000_000);
  for (const id of ['xhs_1', 'xhs_2']) await ctx.reg(id);
  const ts = '2026-11-28T00:00:00.000Z';
  ctx.f.store.db.prepare(
    `INSERT INTO accounts (id, platform, connector, own_id, display_label, status, profile_ref, created_at, updated_at)
     VALUES ('dy_sec', ?, ?, 'own_dy_sec', 'dy_sec', 'ACTIVE', 'dy_sec', ?, ?)`,
  ).run(DOUYIN_PLATFORM_ID, DOUYIN_PLATFORM_ID, ts, ts);

  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_1', ctx.controller.getWebRuntime('xhs_1')!],
    ['xhs_2', ctx.controller.getWebRuntime('xhs_2')!],
  ]));
  expect(ctx.controller.slotScheduler.getSlot(DEFAULT_ACCOUNT_ID)?.tier).toBe('RESIDENT');
  expect(ctx.controller.slotScheduler.getSlot('xhs_1')?.tier).toBe('RESIDENT');
  expect(ctx.controller.slotScheduler.getSlot('xhs_2')?.tier).toBe('RESIDENT');
  expect(ctx.controller.slotScheduler.getSlot('dy_sec')).toBeUndefined();
});

test('R2-1: verifying primary account resume leaves offending secondary account channel held until resolved', async () => {
  const ctx = await setupController(12_000_000);
  for (const id of ['xhs_1', 'xhs_2', 'bili_rot1', 'xhs_bad']) {
    await ctx.reg(id, id.startsWith('bili') ? BILIBILI_PLATFORM_ID : XIAOHONGSHU_PLATFORM_ID);
    await ctx.cfg(id);
  }
  const obsSpy = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId }) => {
    if (accountId === 'xhs_bad') throw new Blocked('ACCOUNT_CHANGED');
    return null;
  });
  await ctx.controller.slotScheduler.tick();
  expect(isEmergencyStopped(ctx.f.store)).toBe(true);
  expect(ctx.controller.securityStatus('xhs_bad').securityHolds.length).toBeGreaterThan(0);

  const auto = new AutomationStore(ctx.f.store, ctx.getNow);
  expect(auto.resumeEmergency(auto.emergencyRevision())).toBe(true);
  ctx.controller.onGlobalEmergencyResumed();

  obsSpy.mockResolvedValue(null);
  ctx.advance(MIN_ROTATING_INTERVAL_MS * 4);
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.getWebRuntime('xhs_bad')?.connector.resourceIdentity().open).toBe(false);
  await expect(ctx.controller.dispatchMock('xhs_bad', ctx.guiToken, { command: 'observe', source: 'dm' }))
    .rejects.toThrow('SECURITY_CHANNEL_HELD');
});

test('R2-2 & R2-3: live configureCollection skips newly disabled source mid-turn & fixes shortened deadline without drift', async () => {
  const ctx = await setupController(13_000_000);
  for (const id of ['xhs_1', 'xhs_2', 'xhs_live']) await ctx.reg(id);
  await ctx.cfg('xhs_live', { comments: true, inbox: true, dmIntervalMs: 3_600_000, commentIntervalMs: 3_600_000 });

  const calls: string[] = [];
  const dmEntered = deferred(), releaseDm = deferred();
  let holdDm = false;
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId, source }) => {
    calls.push(`${accountId}:${source}`);
    if (accountId === 'xhs_live' && source === 'dm' && holdDm) { dmEntered.resolve(); await releaseDm.promise; }
    return null;
  });

  // R2-3: succeed at 1h, then shorten to 2m at t0+60s -> fixed deadline t0+120s without sliding.
  const t0 = ctx.getNow();
  await ctx.controller.slotScheduler.tick();
  expect(calls).toEqual(['xhs_live:dm', 'xhs_live:works']);

  ctx.setNow(t0 + 60_000);
  await ctx.cfg('xhs_live', { comments: true, inbox: true, dmIntervalMs: 120_000, commentIntervalMs: 3_600_000 });
  expect(ctx.controller.slotScheduler.statusFor('xhs_live')?.nextPollAt).toBe(t0 + 120_000);

  calls.length = 0;
  ctx.setNow(t0 + 90_000);
  await ctx.controller.slotScheduler.tick();
  expect(calls).toEqual([]);
  expect(ctx.controller.slotScheduler.statusFor('xhs_live')?.nextPollAt).toBe(t0 + 120_000);

  // R2-2: at t0+3_600_000 both due again; disable works while DM observe awaits -> works must be skipped.
  ctx.setNow(t0 + 3_600_000);
  holdDm = true;
  calls.length = 0;
  const liveTick = ctx.controller.slotScheduler.tick();
  await dmEntered.promise;
  await ctx.cfg('xhs_live', { comments: false, inbox: true, dmIntervalMs: 120_000, commentIntervalMs: 3_600_000 });
  releaseDm.resolve();
  await liveTick;
  expect(calls).toEqual(['xhs_live:dm']);
});

test('R2-4 & R2-5: saving fast interval syncs tier live & manual fast-poll ROTATING open never blocks valid slots', async () => {
  const ctx = await setupController(14_000_000);
  for (const id of ['xhs_other', 'xhs_normal', 'xhs_dyn', 'bili_valid']) {
    await ctx.reg(id, id.startsWith('bili') ? BILIBILI_PLATFORM_ID : XIAOHONGSHU_PLATFORM_ID);
  }
  await ctx.cfg('xhs_other', { dmIntervalMs: 300_000 });
  await ctx.cfg('xhs_normal', { dmIntervalMs: 300_000 });
  await ctx.cfg('xhs_dyn', { dmIntervalMs: 300_000 });
  await ctx.cfg('bili_valid', { dmIntervalMs: 120_000 });
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);

  // R2-4: xhs_dyn (#4) starts auto ROTATING, opens then hibernates; saving 60s promotes live to RESIDENT & reopens on tick.
  expect(ctx.controller.slotScheduler.getSlot('xhs_dyn')?.tier).toBe('ROTATING');
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.getWebRuntime('xhs_dyn')?.connector.resourceIdentity().open).toBe(true);
  ctx.advance(DEFAULT_MAX_IDLE_MS + 1_000);
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.getWebRuntime('xhs_dyn')?.connector.resourceIdentity().open).toBe(false);
  expect(ctx.controller.slotScheduler.statusFor('xhs_dyn')?.hibernating).toBe(true);

  await ctx.cfg('xhs_dyn', { dmIntervalMs: 60_000 });
  expect(ctx.controller.slotScheduler.getSlot('xhs_dyn')?.tier).toBe('RESIDENT');
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.getWebRuntime('xhs_dyn')?.connector.resourceIdentity().open).toBe(true);

  // R2-5: explicit ROTATING with 60s manually opened under cap=1 does not starve bili_valid.
  const sched = new BrowserSlotScheduler({ now: ctx.getNow, maxRotatingSlots: 1 });
  cleanups.push(() => sched.close());
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_dyn', { tier: 'ROTATING' });
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('bili_valid', { tier: 'ROTATING' });
  syncAccountControllerSlots(sched, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_other', ctx.controller.getWebRuntime('xhs_other')!],
    ['xhs_normal', ctx.controller.getWebRuntime('xhs_normal')!],
    ['xhs_dyn', ctx.controller.getWebRuntime('xhs_dyn')!],
    ['bili_valid', ctx.controller.getWebRuntime('bili_valid')!],
  ]));
  await ctx.controller.getWebRuntime('xhs_dyn')!.connector.open('headless');
  await ctx.controller.getWebRuntime('bili_valid')!.connector.close();
  await sched.tick();
  expect(sched.summary().activeResidentCount).toBeGreaterThanOrEqual(1);
  expect(ctx.controller.getWebRuntime('bili_valid')?.connector.resourceIdentity().open).toBe(true);
});

test('R2-6: slot replacement during DM error does not trigger replacement onWakeFailed against healthy works', async () => {
  const ctx = await setupController(15_000_000);
  for (const id of ['xhs_1', 'xhs_2', 'xhs_swap']) await ctx.reg(id);
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_swap', { tier: 'ROTATING' });
  await ctx.cfg('xhs_swap', { comments: true, inbox: true, dmIntervalMs: 120_000, commentIntervalMs: 150_000 });
  const runtimes = new Map([
    ['xhs_1', ctx.controller.getWebRuntime('xhs_1')!],
    ['xhs_2', ctx.controller.getWebRuntime('xhs_2')!],
    ['xhs_swap', ctx.controller.getWebRuntime('xhs_swap')!],
  ]);
  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, runtimes);

  let failDm = false;
  const dmEntered = deferred(), dmRelease = deferred();
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId, source }) => {
    if (accountId === 'xhs_swap' && source === 'dm' && failDm) { dmEntered.resolve(); await dmRelease.promise; throw new Blocked('TEMPORARY_DM_ERR'); }
    return null;
  });

  const t0 = ctx.getNow();
  await ctx.controller.slotScheduler.tick();
  ctx.setNow(t0 + 120_000);
  failDm = true;
  const failTick = ctx.controller.slotScheduler.tick();
  await dmEntered.promise;
  // Simulate tier/idle config replacement mid-turn before rejecting DM turn.
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_swap', { tier: 'ROTATING', maxIdleMs: 90_000 });
  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, runtimes);
  dmRelease.resolve();
  await failTick;
  expect(ctx.controller.slotScheduler.statusFor('xhs_swap')?.nextPollAt).toBe(t0 + 150_000);
});

test('R2-7: WORKER_BROWSER_CLOSED reopen in same turn resets 90s residence timer despite unchanged ownerEpoch', async () => {
  const ctx = await setupController(16_000_000);
  for (const id of ['xhs_1', 'xhs_2', 'xhs_ctx']) await ctx.reg(id);
  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_ctx', { tier: 'ROTATING' });
  await ctx.cfg('xhs_ctx', { comments: true, inbox: true, dmIntervalMs: 120_000, commentIntervalMs: 120_000 });
  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_1', ctx.controller.getWebRuntime('xhs_1')!],
    ['xhs_2', ctx.controller.getWebRuntime('xhs_2')!],
    ['xhs_ctx', ctx.controller.getWebRuntime('xhs_ctx')!],
  ]));

  const rt = ctx.controller.getWebRuntime('xhs_ctx')!;
  const origObserve = rt.connector.observe.bind(rt.connector);
  vi.spyOn(rt.connector, 'observe').mockImplementation(async (store, source, sig) => {
    if (source === 'dm') {
      ctx.advance(80_000);
      await rt.connector.close();
      throw new Blocked('WORKER_BROWSER_CLOSED');
    }
    return origObserve(store, source, sig);
  });
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);

  await ctx.controller.slotScheduler.tick(); // dm closes browser at +80s, works reopens with same epoch=1 at +80s.
  const reopenedAt = ctx.getNow();
  const slot = ctx.controller.slotScheduler.getSlot('xhs_ctx')!;
  expect(rt.connector.resourceIdentity().open).toBe(true);
  expect(await ctx.controller.slotScheduler.canHibernate(slot, reopenedAt + MIN_RESIDENT_MS - 1)).toBe(false);
  expect(await ctx.controller.slotScheduler.canHibernate(slot, reopenedAt + MIN_RESIDENT_MS)).toBe(true);
});

test('R2-8: promotion to RESIDENT while wake open() is in-flight recovers closed slot if open() fails', async () => {
  let now = 17_000_000, dueAt = now + 600_000;
  let open = true, epoch = 1, shouldFailOpen = false;
  const openStarted = deferred(), releaseOpen = deferred();
  const sched = new BrowserSlotScheduler({ now: () => now, maxRotatingSlots: 1 });
  cleanups.push(() => sched.close());
  const connector = {
    loginRecovery: false, manualRecoveryActive: false,
    resourceIdentity: () => ({ open, epoch, mode: 'headless' as const, pageCount: open ? 1 : 0 }),
    open: vi.fn(async () => {
      if (shouldFailOpen) { openStarted.resolve(); await releaseOpen.promise; throw new Blocked('LOGIN_REQUIRED'); }
      open = true; epoch += 1;
    }),
    close: vi.fn(async () => { open = false; }),
  } as unknown as PlatformConnector;
  const buildSlot = (tier: 'ROTATING' | 'RESIDENT'): ManagedWebSlot => ({
    accountId: 'wake_promo', platformId: XIAOHONGSHU_PLATFORM_ID, connector, tier, maxIdleMs: MIN_RESIDENT_MS,
    isIdle: () => true, hasUnsavedHumanDraft: async () => false, pollIntervalMs: () => MIN_ROTATING_INTERVAL_MS,
    nextDueAt: () => dueAt, hasInFlightIntent: () => false,
    runScheduledTurn: async (_sig, onOpened) => { await connector.open('headless'); onOpened?.(true); },
    onWakeFailed: () => {},
  });
  sched.register(buildSlot('ROTATING'));
  now += DEFAULT_MAX_IDLE_MS + 1_000;
  await sched.tick(); // hibernates wake_promo (open=false, hibernating=true)
  expect(open).toBe(false);
  expect(sched.summary().hibernatingCount).toBe(1);

  shouldFailOpen = true;
  now += MIN_ROTATING_INTERVAL_MS;
  dueAt = now;
  const wakeTick = sched.tick();
  await openStarted.promise;
  sched.register(buildSlot('RESIDENT')); // promoted while hibernating slot was mid-wake open()
  releaseOpen.resolve();
  await wakeTick;

  shouldFailOpen = false;
  now += MIN_ROTATING_INTERVAL_MS * 2;
  await sched.tick();
  expect(open).toBe(true);
});

test('R3-1 & R3-2: aborted observation global-stop still writes hold & lengthened works deadline skips mid-turn', async () => {
  const ctx = await setupController(18_000_000);
  for (const id of ['xhs_1', 'xhs_2', 'xhs_r3']) await ctx.reg(id);
  await ctx.cfg('xhs_r3', { comments: true, inbox: true, dmIntervalMs: 120_000, commentIntervalMs: 120_000 });

  // R3-2: Tick 1 establishes lastSuccessAt; at +120s lengthen works to 600s while DM runs -> works skipped.
  const calls: string[] = [];
  const dmEntered = deferred(), releaseDm = deferred();
  let holdDm = false;
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId, source }) => {
    calls.push(`${accountId}:${source}`);
    if (accountId === 'xhs_r3' && source === 'dm' && holdDm) { dmEntered.resolve(); await releaseDm.promise; }
    return null;
  });
  await ctx.controller.slotScheduler.tick();
  calls.length = 0;
  ctx.advance(120_000);
  holdDm = true;
  const t2 = ctx.controller.slotScheduler.tick();
  await dmEntered.promise;
  await ctx.cfg('xhs_r3', { comments: true, inbox: true, dmIntervalMs: 120_000, commentIntervalMs: 600_000 });
  releaseDm.resolve();
  await t2;
  expect(calls).toEqual(['xhs_r3:dm']);

  // R3-1: operator triggers emergency stop during in-flight observe that returns ACCOUNT_CHANGED -> hold still written!
  holdDm = true;
  const dmStopEntered = deferred(), dmStopRelease = deferred();
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId }) => {
    if (accountId === 'xhs_r3') { dmStopEntered.resolve(); await dmStopRelease.promise; throw new Blocked('ACCOUNT_CHANGED'); }
    return null;
  });
  ctx.advance(120_000);
  const abortTick = ctx.controller.slotScheduler.tick();
  await dmStopEntered.promise;
  const auto = new AutomationStore(ctx.f.store, ctx.getNow);
  auto.stop(true, 'MANUAL_EMERGENCY_STOP', 'MANUAL');
  dmStopRelease.resolve();
  await abortTick;
  expect(ctx.controller.securityStatus('xhs_r3').securityHolds.length).toBeGreaterThan(0);
  expect(auto.resumeEmergency(auto.emergencyRevision())).toBe(true);
  ctx.controller.onGlobalEmergencyResumed();
  await expect(ctx.controller.dispatchMock('xhs_r3', ctx.guiToken, { command: 'observe', source: 'dm' }))
    .rejects.toThrow('SECURITY_CHANNEL_HELD');
});
