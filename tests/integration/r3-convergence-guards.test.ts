import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { DeepSeekProvider } from '../../src/ai/deepseek.js';
import { BrowserSafety } from '../../src/app/browser-safety.js';
import { BrowserService } from '../../src/app/browser-service.js';
import { BrowserSlotScheduler, MIN_ROTATING_INTERVAL_MS } from '../../src/app/browser-slot-scheduler.js';
import { ClientService } from '../../src/app/service.js';
import { hasPendingAutoReplyWork } from '../../src/app/account-work-scheduler.js';
import { WorkbenchAuthority } from '../../src/app/authority.js';
import { defaultSettings } from '../../src/app/contracts.js';
import { WebAccountRuntime } from '../../src/app/web-account-runtime.js';
import type { PlatformConnector } from '../../src/platform/platform-connector.js';
import { MOCK_PLATFORM_ID, XIAOHONGSHU_PLATFORM_ID } from '../../src/contracts/account.js';
import { Blocked } from '../../src/core/contracts.js';
import { ReplyKnowledgeStore } from '../../src/knowledge/store.js';
import { AssistantFacade } from '../../src/mcp/assistant-facade.js';
import { diagnosticsSchema } from '../../src/mcp/tool-contracts.js';
import type { WebPlatformWorkerConnector } from '../../src/platform/web-platform-worker-connector.js';
import { AccountAiFeaturesStore } from '../../src/storage/account-ai-features.js';
import { AccountStore } from '../../src/storage/account-store.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { LocalAssistantStore } from '../../src/storage/local-assistant-store.js';
import { MessagePreviewStore } from '../../src/storage/message-previews.js';
import { DEFAULT_MAX_IDLE_MS } from '../../src/storage/resource-tier-store.js';
import { migrateToSchema4 } from '../../src/storage/schema4-migration.js';
import { holdSecurityChannel } from '../../src/storage/security-holds.js';
import { EventStore } from '../../src/storage/store.js';
import type { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { candidate, privateTemp } from '../helpers.js';
import { setupAssistant } from '../mcp-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

test('R3 #1: diagnostics isolates discovered works & conversations by account and rejects ungranted secondary MCP diagnostics', async () => {
  const f = await setupAssistant();
  const facade = new AssistantFacade(f.service);
  cleanups.push(async () => {
    await facade.close();
    await f.close();
  });

  const secId = 'account_r3_diag_sec';
  const secOwnId = 'own-r3-diag-sec';
  await f.service.dispatch(f.gui, {
    command: 'accounts',
    action: 'registerAccount',
    commandId: randomUUID(),
    platform: MOCK_PLATFORM_ID,
    connector: MOCK_PLATFORM_ID,
    accountId: secId,
    ownId: secOwnId,
  });

  const now = Date.now();
  f.store.db.prepare('INSERT INTO discovered_works VALUES (?,?,?,?,?,?,?,?)').run('w-prim', 'own-1', 'https://example.com/1', null, 1, 'INCLUDED', now, now);
  f.store.db.prepare('INSERT INTO discovered_works VALUES (?,?,?,?,?,?,?,?)').run('w-sec', secOwnId, 'https://example.com/2', null, 1, 'INCLUDED', now, now);
  f.store.db.prepare('INSERT INTO discovered_conversations VALUES (?,?,?,?,?,?,?,0)').run('c-prim', 'own-1', 'u1', 'su1', 'Primary', now, now);
  f.store.db.prepare('INSERT INTO discovered_conversations VALUES (?,?,?,?,?,?,?,0)').run('c-sec', secOwnId, 'u2', 'su2', 'Secondary', now, now);

  const session = randomUUID();
  const primDiag = diagnosticsSchema.parse(await facade.dispatch(session, 'inbora_get_diagnostics', {}));
  expect(primDiag.collection.works.included).toBe(1);
  expect(primDiag.collection.conversations).toEqual({ total: 2, neverRead: 2 });

  await expect(facade.dispatch(session, 'inbora_get_diagnostics', { accountRef: secId })).rejects.toThrow('ASSISTANT_PERMISSION_REQUIRED');

  const scopedSec = new EventStore(f.store.db.name, false, undefined, secId);
  cleanups.push(() => { try { scopedSec.close(); } catch { /* closed */ } });
  new AutomationStore(scopedSec).configureCollection({
    ownId: secOwnId, comments: false, inbox: true, commentIntervalMs: 30_000, dmIntervalMs: 30_000,
  });
  new LocalAssistantStore(scopedSec).grant({
    ownId: secOwnId,
    channels: ['DIRECT_MESSAGE'],
    permissions: { read: true, editControl: false, send: false },
    expiresAt: now + 86_400_000,
    modelLimit: 1,
    sendLimit: 1,
  });
  const secDiag = diagnosticsSchema.parse(await facade.dispatch(session, 'inbora_get_diagnostics', { accountRef: secId }));
  expect(secDiag.collection.works.included).toBe(1);
  expect(secDiag.collection.conversations).toEqual({ total: 1, neverRead: 1 });

  const globalGui = await f.service.dispatch(f.gui, { command: 'getDiagnostics' }) as {
    collection: { works: { included: number }; conversations: { total: number } };
  };
  expect(globalGui.collection.works.included).toBe(2);
  expect(globalGui.collection.conversations.total).toBe(3);
});

test('R3 #2/#3/#4/#5: rotating web runtime prevents duplicate sync slot leak, gates securityRecovery finish, checks XHS unsaved input, and wakes vision DM in accountRoot', async () => {
  const root = privateTemp('r3-web-runtime-');
  const dbFile = join(root, 'events.sqlite');
  const mainStore = new EventStore(dbFile, true);
  await migrateClient(mainStore, join(root, 'client.sqlite'));
  await migrateAutomation(mainStore, join(root, 'auto.sqlite'));
  await migrateToSchema4(mainStore, join(root, 'schema4-backup.sqlite'));
  mainStore.bindAccount('own-primary');

  const now = Date.now();
  new AutomationStore(mainStore, () => now).initialize(now);
  const accountStore = new AccountStore(mainStore.db, () => now);
  const secXhsId = 'account_r3_xhs';
  const otherId = 'account_r3_other';
  const xhsAccount = accountStore.registerAccount({
    commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    accountId: secXhsId,
    ownId: 'xhs-own-r3',
    displayLabel: 'XHS R3',
  });
  accountStore.registerAccount({
    commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    accountId: otherId,
    ownId: 'xhs-own-other',
    displayLabel: 'Other R3',
  });

  const slotScheduler = new BrowserSlotScheduler({ now: () => Date.now(), maxRotatingSlots: 1 });
  const knowledge = new ReplyKnowledgeStore(mainStore);
  const provider = new DeepSeekProvider();
  const abort = new AbortController();
  const runtime = new WebAccountRuntime({
    file: dbFile,
    account: xhsAccount,
    now: () => Date.now(),
    sharedModels: () => ({
      models: null,
      provider,
      knowledge,
      state: { keyPresent: false, settings: defaultSettings, modelUnavailable: null, modelAuthorized: false, modelBusy: false, recovering: false },
      signal: abort.signal,
    }),
    emit: () => {},
    readAudit: () => ({ items: [], page: 0 }),
    parentStore: mainStore,
    slotScheduler,
    workerMode: 'synthetic',
    allowFixture: true,
  });
  cleanups.push(async () => {
    await runtime.close().catch(() => {});
    await slotScheduler.close();
    mainStore.close();
    await rm(root, { recursive: true, force: true });
  });

  const runtimeAny = runtime as unknown as {
    store: EventStore;
    authority: WorkbenchAuthority;
    connector: WebPlatformWorkerConnector;
    sync: { busy: boolean };
    autoReplyNextDueAt(): number | null;
  };
  for (const accountId of [secXhsId, otherId]) {
    slotScheduler.register({
      accountId,
      platformId: XIAOHONGSHU_PLATFORM_ID,
      connector: runtimeAny.connector,
      tier: 'ROTATING',
      maxIdleMs: DEFAULT_MAX_IDLE_MS,
      isIdle: () => false,
      hasUnsavedHumanDraft: async () => false,
      pollIntervalMs: () => 60_000,
      nextDueAt: () => Number.MAX_SAFE_INTEGER,
      hasInFlightIntent: () => false,
      runScheduledTurn: async () => {},
      onWakeFailed: () => {},
    });
  }

  // R3 #5: vision DM with READY preview in runtime.accountRoot wakes autoReplyNextDueAt
  new AccountAiFeaturesStore(runtimeAny.store.db, secXhsId).save({
    visionEnabled: true, mediaReplyEnabled: false, enabledBusinessTools: [], toolEndpoints: {}, syncCustomerAvatars: false, retrievalPolicy: 'FTS5_ONLY',
  });
  const imgEvent = candidate({
    accountId: secXhsId, platformEventId: 'r3-vision-1', conversationId: 'r3-conv-1',
    observationIssue: 'DM_CONTENT_UNVERIFIED', contentType: 'IMAGE', occurredAt: new Date(now - 2_000).toISOString(),
  });
  runtimeAny.store.observe('DIRECT_MESSAGE', imgEvent.conversationId!, [], 'xhs-own-r3', 'fixture', new Date(now - 3_000).toISOString());
  runtimeAny.store.observe('DIRECT_MESSAGE', imgEvent.conversationId!, [imgEvent], 'xhs-own-r3', 'fixture');
  const inserted = runtimeAny.store.db.prepare('SELECT id,status FROM inbound_events WHERE account_id=? AND scope=?')
    .get(secXhsId, imgEvent.conversationId) as { id: string; status: string } | undefined;
  expect(inserted?.status).toBe('MANUAL_REVIEW');
  const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jntkAAAAASUVORK5CYII=', 'base64');
  await mkdir(runtime.accountRoot, { recursive: true });
  new MessagePreviewStore(runtime.accountRoot).save(imgEvent, 'xhs-own-r3', [{ label: null, png: png1x1, width: 1, height: 1 }]);
  expect(hasPendingAutoReplyWork(runtimeAny.store, runtime.accountRoot)).toBe(true);
  expect(runtimeAny.autoReplyNextDueAt()).not.toBeNull();

  // R3 #2: two overlapping syncInbox calls never leak syncSlotRelease
  runtimeAny.authority.issueSession(['READ', 'CONTROL']);
  const parentOp = mainStore.db.prepare('SELECT id,permissions,expires_at FROM operator_sessions LIMIT 1').get() as {
    id: string; permissions: string; expires_at: number;
  };
  const opView = { id: parentOp.id, permissions: JSON.parse(parentOp.permissions), expires_at: parentOp.expires_at };
  await Promise.all([
    runtime.dispatch(opView, { command: 'syncInbox' }, () => {}, undefined, () => {}, null),
    runtime.dispatch(opView, { command: 'syncInbox' }, () => {}, undefined, () => {}, null),
  ]);
  for (let i = 0; i < 40 && (runtimeAny.sync.busy || slotScheduler.isBusy(secXhsId)); i++) {
    await new Promise(r => setTimeout(r, 25));
  }
  expect(runtimeAny.sync.busy).toBe(false);
  expect(slotScheduler.isBusy(secXhsId)).toBe(false);

  // R3 #3: securityRecovery finish acquires interactive slot and respects rotating cap
  holdSecurityChannel(runtimeAny.store, 'DIRECT_MESSAGE', {
    incidentId: 'inc-r3-sec',
    reason: 'CAPTCHA_REQUIRED',
    mode: 'headless',
  });
  const startRes = await runtime.dispatch(
    opView, { command: 'securityRecovery', action: 'start', channel: 'DIRECT_MESSAGE' }, () => {}, undefined, () => {}, null,
  ) as { sessionId: string };
  const heldLease = await slotScheduler.acquireSlot(otherId, 'interactive');
  const acquireSpy = vi.spyOn(slotScheduler, 'acquireSlot');
  const finishPromise = runtime.dispatch(
    opView, { command: 'securityRecovery', action: 'finish', sessionId: startRes.sessionId }, () => {}, undefined, () => {}, null,
  );
  await new Promise(r => setTimeout(r, 40));
  expect(acquireSpy).toHaveBeenCalledWith(secXhsId, 'interactive', expect.anything());
  heldLease();
  await finishPromise;
  expect(slotScheduler.isBusy(secXhsId)).toBe(false);

  // R3 #4: WebPlatformWorkerConnector beginLoginRecovery & finishLoginRecovery check assertNoUnsavedInput before closing headed browser
  const host = (runtimeAny.connector as unknown as { host: BrowserWorkerHost }).host;
  await runtimeAny.connector.beginLoginRecovery(true);
  vi.spyOn(host, 'assertNoUnsavedInput').mockRejectedValueOnce(new Blocked('BROWSER_HAS_HUMAN_INPUT'));
  await expect(runtimeAny.connector.beginLoginRecovery(true)).rejects.toThrow('BROWSER_HAS_HUMAN_INPUT');
  vi.spyOn(host, 'assertNoUnsavedInput').mockRejectedValueOnce(new Blocked('BROWSER_HAS_HUMAN_INPUT'));
  await expect(runtimeAny.connector.finishLoginRecovery()).rejects.toThrow('BROWSER_HAS_HUMAN_INPUT');
  expect(runtimeAny.connector.loginRecovery).toBe(true);
});

test('R4: slot emergency cancellation avoids lease leak, stopped queue wakes on close/tick, and syncInbox records FAILED/SKIPPED via BrowserSafety', async () => {
  // R4 #1: cancelling a queued waiter during await tryHibernateEntry does not leak activeLeases
  let clock = 1_000_000;
  let closeStarted!: () => void;
  let releaseClose!: () => void;
  const closeEntered = new Promise<void>(r => { closeStarted = r; });
  const closeGate = new Promise<void>(r => { releaseClose = r; });
  const sched = new BrowserSlotScheduler({ now: () => clock, maxRotatingSlots: 1, acquireTimeoutMs: 500 });
  cleanups.push(() => sched.close());

  let openA = true;
  const connA = {
    loginRecovery: false, manualRecoveryActive: false,
    resourceIdentity: () => ({ open: openA, epoch: 1, mode: 'headless' as const, pageCount: openA ? 1 : 0 }),
    open: vi.fn(async () => { openA = true; }),
    close: vi.fn(async () => { closeStarted(); await closeGate; openA = false; }),
  } as unknown as PlatformConnector;
  let openB = false;
  const connB = {
    loginRecovery: false, manualRecoveryActive: false,
    resourceIdentity: () => ({ open: openB, epoch: 1, mode: 'headless' as const, pageCount: openB ? 1 : 0 }),
    open: vi.fn(async () => { openB = true; }),
    close: vi.fn(async () => { openB = false; }),
  } as unknown as PlatformConnector;

  sched.register({
    accountId: 'rot_a', platformId: XIAOHONGSHU_PLATFORM_ID, connector: connA, tier: 'ROTATING', maxIdleMs: 90_000,
    isIdle: () => true, hasUnsavedHumanDraft: async () => false, pollIntervalMs: () => MIN_ROTATING_INTERVAL_MS,
    nextDueAt: () => clock + 600_000, hasInFlightIntent: () => false, runScheduledTurn: async () => {}, onWakeFailed: () => {},
  });
  sched.register({
    accountId: 'rot_b', platformId: XIAOHONGSHU_PLATFORM_ID, connector: connB, tier: 'ROTATING', maxIdleMs: 90_000,
    isIdle: () => true, hasUnsavedHumanDraft: async () => false, pollIntervalMs: () => MIN_ROTATING_INTERVAL_MS,
    nextDueAt: () => clock + 600_000, hasInFlightIntent: () => false, runScheduledTurn: async () => {}, onWakeFailed: () => {},
  });

  clock += 120_000;
  const bgWaiter = sched.acquireSlot('rot_b', 'background');
  await closeEntered;
  sched.setEmergencyStopped(true);
  await expect(bgWaiter).rejects.toThrow('EMERGENCY_STOPPED');
  releaseClose();
  await Promise.resolve();
  expect(sched.isBusy('rot_b')).toBe(false);

  // R4 #2: stopped interactive acquireSlot wakes immediately when open slot A closes and wakeAcquireQueue / tick runs
  sched.setEmergencyStopped(false);
  openA = true;
  openB = false;
  sched.setEmergencyStopped(true);
  const emergencyOpen = sched.acquireSlot('rot_b', 'interactive', undefined, true);
  openA = false;
  sched.wakeAcquireQueue();
  const relB = await emergencyOpen;
  relB();
  expect(sched.summary().activeRotatingSlots).toBe(0);

  // R4 #3: BrowserSafety.failure(..., true) during manual syncInbox marks FAILED/SKIPPED instead of CANCELLED
  const syncDir = privateTemp('r4-sync-safety-');
  const store = new EventStore(join(syncDir, 'poc.sqlite'), true);
  let svc: ClientService | undefined;
  cleanups.push(async () => {
    await svc?.close();
    store.close();
    await rm(syncDir, { recursive: true, force: true });
  });
  await migrateClient(store, join(syncDir, 'backup.sqlite'));
  store.bindAccount('own-1');
  class SyncSafetyBrowser extends BrowserService {
    private safetyRef?: BrowserSafety | undefined;
    override bindStore(s: EventStore): void {
      super.bindStore(s);
      this.safetyRef = (this as unknown as { safety?: BrowserSafety }).safety;
    }
    override async collect(): Promise<void> {
      await this.safetyRef!.failure('COMMENT_NOTIFICATION', {} as never, new Blocked('OBSERVATION_ACCOUNT_CHANGED'), true);
    }
    override async close(): Promise<void> {}
  }
  const browser = new SyncSafetyBrowser(syncDir);
  svc = new ClientService(store, browser);
  await svc.loadSettings();
  const tok = svc.authority.issueSession();
  new AutomationStore(store).configureCollection({
    ownId: 'own-1', comments: true, inbox: true, commentIntervalMs: 60_000, dmIntervalMs: 60_000,
  });
  await svc.dispatch(tok, { command: 'syncInbox' });
  await svc.drain();
  const st = await svc.dispatch(tok, { command: 'getStatus' }) as {
    sync: { results: Array<{ source: string; state: string; error: string | null }> };
  };
  expect(st.sync.results).toMatchObject([
    { source: 'works', state: 'FAILED', error: 'OBSERVATION_ACCOUNT_CHANGED' },
    { source: 'dm', state: 'SKIPPED' },
  ]);
});
