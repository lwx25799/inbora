import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DeepSeekProvider } from '../../src/ai/deepseek.js';
import {
  AccountDialogLeaseTracker,
  buildAccountAutoReplyHost,
  deliverAccountCommand,
} from '../../src/app/account-runtime-primitives.js';
import {
  AccountWorkScheduler,
  DEFAULT_WORK_TIMEOUT_MS,
  type ManagedAccountWork,
} from '../../src/app/account-work-scheduler.js';
import { WorkbenchAuthority } from '../../src/app/authority.js';
import {
  BrowserSlotScheduler,
  MIN_RESIDENT_MS,
  MIN_ROTATING_INTERVAL_MS,
  SLOT_ACQUIRE_TIMEOUT_MS,
  SLOT_TURN_TIMEOUT_MS,
  type ManagedWebSlot,
} from '../../src/app/browser-slot-scheduler.js';
import { HumanReplyWorkflow } from '../../src/app/human-reply-workflow.js';
import { RuntimeEventBus } from '../../src/app/runtime-event-bus.js';
import {
  DOUYIN_PLATFORM_ID,
  WECOM_AIBOT_PLATFORM_ID,
  XIAOHONGSHU_PLATFORM_ID,
} from '../../src/contracts/account.js';
import { Blocked, DEFAULT_ACCOUNT_ID, digest } from '../../src/core/contracts.js';
import type { PlatformConnector } from '../../src/platform/platform-connector.js';
import {
  WecomAibotPlatformConnector,
  WsCmd,
  type WecomWebSocketEvent,
  type WecomWebSocketLike,
  type WecomWebSocketListener,
  type WecomWsFrame,
} from '../../src/platform/wecom-aibot/index.js';
import {
  AccountCollectionProgressStore,
  MAX_COLLECTION_FAILURE_BACKOFF_MS,
} from '../../src/storage/account-collection-progress.js';
import { AccountStore } from '../../src/storage/account-store.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { migrateToSchema4 } from '../../src/storage/schema4-migration.js';
import { EventStore } from '../../src/storage/store.js';
import { candidate, privateTemp, snapshot } from '../helpers.js';
import { deferred } from '../model-provider-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

class DeterministicWecomWs implements WecomWebSocketLike {
  readyState = 0;
  readonly sentFrames: WecomWsFrame[] = [];
  private readonly listeners = new Map<string, Set<WecomWebSocketListener>>();

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: WecomWebSocketListener): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: WecomWebSocketListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sentFrames.push(JSON.parse(data) as WecomWsFrame);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  openAndAuth(): void {
    this.readyState = 1;
    this.emit('open', {});
    const sub = this.sentFrames.find(frame => frame.cmd === WsCmd.SUBSCRIBE);
    if (!sub) throw new Error('missing subscribe frame');
    this.emit('message', { data: JSON.stringify({ headers: { req_id: sub.headers.req_id }, errcode: 0, errmsg: 'ok' }) });
  }

  emitFrame(frame: WecomWsFrame): void {
    this.emit('message', { data: JSON.stringify(frame) });
  }

  private emit(type: string, event: WecomWebSocketEvent): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

async function createSchema4Store(initialNow = 1_700_000_000_000) {
  const dir = privateTemp('core-hub-');
  const file = join(dir, 'main.sqlite');
  const parent = new EventStore(file, true, () => new Date(initialNow).toISOString());
  cleanups.push(async () => {
    try { parent.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });
  await migrateClient(parent, join(dir, 'backup-s3.sqlite'));
  await migrateAutomation(parent, join(dir, 'backup-auto.sqlite'));
  await migrateToSchema4(parent, join(dir, 'backup-s4.sqlite'));
  return { dir, file, parent };
}

describe('WP1/WP2 core hub primitives and schedulers', () => {
  test('1. EventStore.scopedView shares single DB handle, isolates account writes, and close() is a no-op', async () => {
    const dir = privateTemp('scoped-view-s3-');
    const s3 = new EventStore(join(dir, 's3.sqlite'), true);
    cleanups.push(async () => {
      s3.close();
      await rm(dir, { recursive: true, force: true });
    });
    expect(() => EventStore.scopedView(s3, 'xhs_1')).toThrow('SCHEMA4_REQUIRED');

    const { parent } = await createSchema4Store();
    expect(() => EventStore.scopedView(parent, 'bad id!')).toThrow('INVALID_ACCOUNT_ID');
    const accounts = new AccountStore(parent.db);
    accounts.ensureLegacyPrimaryAccount();
    accounts.registerAccount({
      commandId: randomUUID(),
      platform: XIAOHONGSHU_PLATFORM_ID,
      connector: XIAOHONGSHU_PLATFORM_ID,
      accountId: 'xhs_view',
      ownId: 'own_xhs_view',
    });

    const view = EventStore.scopedView(parent, 'xhs_view');
    expect(view.db).toBe(parent.db);
    expect(view.ownsDb).toBe(false);
    expect(view.accountId).toBe('xhs_view');

    const occurredAt = '2026-11-04T01:01:00Z';
    view.observe('DIRECT_MESSAGE', 'conv-view', [], 'own_xhs_view', 'xhs', '2026-11-04T01:00:00Z');
    const [insertedId] = view.observe(
      'DIRECT_MESSAGE',
      'conv-view',
      [candidate({ accountId: 'xhs_view', conversationId: 'conv-view', platformEventId: 'v-msg-1', occurredAt })],
      'own_xhs_view',
      'xhs',
      occurredAt,
    );
    expect(insertedId).toBeTruthy();
    expect(view.events()).toHaveLength(1);
    expect(parent.events()).toHaveLength(0);

    // close() on scopedView must not close parent.db
    parent.bindAccount('own-parent');
    view.close();
    expect(parent.db.open).toBe(true);
    expect(parent.accountOwnId()).toBe('own-parent');
  });

  test('2. AccountCollectionProgressStore lazy STRICT table, legacy fallback, exponential backoff & schema4 preservation', async () => {
    const { parent } = await createSchema4Store(1_000_000);
    let clock = 2_000_000;
    const progress = new AccountCollectionProgressStore(parent.db, () => clock);

    // Read-only methods must not create table
    expect(progress.get('xhs_1', 'dm')).toBeNull();
    expect(progress.listByAccount('xhs_1')).toEqual([]);
    expect(
      parent.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='account_collection_progress'").get(),
    ).toBeUndefined();

    // Seed legacy collection_progress for account_001 and verify read-only fallback
    parent.db.prepare(
      "INSERT INTO collection_progress (source, next_at, last_success, last_error, failures, elapsed_ms, cursor_json) VALUES ('dm', 5000, 4000, NULL, 0, 120, '{\"p\":1}')",
    ).run();
    expect(progress.get(DEFAULT_ACCOUNT_ID, 'dm')).toEqual({
      accountId: DEFAULT_ACCOUNT_ID,
      source: 'dm',
      nextAt: 5000,
      lastSuccess: 4000,
      lastError: null,
      failures: 0,
      elapsedMs: 120,
      cursorJson: '{"p":1}',
      updatedAt: null,
    });
    expect(progress.listByAccount(DEFAULT_ACCOUNT_ID)).toHaveLength(1);
    expect(progress.listAll()).toHaveLength(1);
    expect(
      parent.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='account_collection_progress'").get(),
    ).toBeUndefined();

    // Write creates table and enforces exponential backoff capped at 600_000ms
    const fail1 = progress.recordFailure('xhs_1', 'works', { error: 'NET_ERR', intervalMs: 60_000, elapsedMs: 50 });
    expect(fail1).toMatchObject({ failures: 1, nextAt: clock + 120_000, lastError: 'NET_ERR' });
    clock += 120_000;
    progress.recordFailure('xhs_1', 'works', { error: 'NET_ERR', intervalMs: 60_000 });
    progress.recordFailure('xhs_1', 'works', { error: 'NET_ERR', intervalMs: 60_000 });
    const fail4 = progress.recordFailure('xhs_1', 'works', { error: 'NET_ERR', intervalMs: 60_000 });
    expect(fail4.failures).toBe(4);
    expect(fail4.nextAt - clock).toBe(MAX_COLLECTION_FAILURE_BACKOFF_MS);

    // Cancelled preserves prior failure count & error
    clock += 10_000;
    const cancelled = progress.recordCancelled('xhs_1', 'works', { intervalMs: 60_000, elapsedMs: 25 });
    expect(cancelled).toMatchObject({ failures: 4, lastError: 'NET_ERR', nextAt: clock + 60_000, elapsedMs: 25 });

    // Success clears failures & error, updates lastSuccess; supports official_sync source
    clock += 60_000;
    const ok = progress.recordSuccess('xhs_1', 'works', { intervalMs: 120_000, elapsedMs: 80, cursorJson: '{"c":2}' });
    expect(ok).toMatchObject({
      failures: 0,
      lastError: null,
      lastSuccess: clock,
      nextAt: clock + 120_000,
      cursorJson: '{"c":2}',
    });
    const official = progress.recordSuccess('wecom_1', 'official_sync', { intervalMs: 30_000 });
    expect(official.source).toBe('official_sync');
    expect(() =>
      parent.db.prepare("INSERT INTO account_collection_progress (account_id, source, updated_at) VALUES ('x', 'bad', 1)").run(),
    ).toThrow();

    // Pre-existing account_collection_progress in Schema 3 survives migrateToSchema4
    const s3Dir = privateTemp('progress-s4-mig-');
    const s3Store = new EventStore(join(s3Dir, 's3.sqlite'), true);
    cleanups.push(async () => {
      s3Store.close();
      await rm(s3Dir, { recursive: true, force: true });
    });
    await migrateClient(s3Store, join(s3Dir, 'b-s3.sqlite'));
    new AccountCollectionProgressStore(s3Store.db, () => 99_000).recordSuccess('acc_pre', 'official_sync', {
      intervalMs: 15_000,
      cursorJson: '{"k":"v"}',
    });
    await expect(migrateToSchema4(s3Store, join(s3Dir, 'b-s4.sqlite'))).resolves.toBe(true);
    expect(new AccountCollectionProgressStore(s3Store.db).get('acc_pre', 'official_sync')).toMatchObject({
      lastSuccess: 99_000,
      nextAt: 114_000,
      cursorJson: '{"k":"v"}',
    });
  });

  test('3. RuntimeEventBus isolates failing listeners & WecomAibot fires onInboundPersisted after persist', async () => {
    const bus = new RuntimeEventBus();
    const seen: string[] = [];
    const offBad = bus.on('inbound_persisted', () => {
      throw new Error('listener boom');
    });
    bus.on('inbound_persisted', event => {
      seen.push(`typed:${event.accountId}:${event.eventIds.join(',')}`);
    });
    bus.on(event => {
      seen.push(`any:${event.type}`);
    });

    bus.emit({ type: 'inbound_persisted', accountId: 'wecom_1', eventIds: ['e1', 'e2'] });
    expect(seen).toEqual(['typed:wecom_1:e1,e2', 'any:inbound_persisted']);
    offBad();
    bus.clear('inbound_persisted');
    expect(bus.listenerCount('inbound_persisted')).toBe(1); // wildcard remains
    bus.clear();
    expect(bus.listenerCount()).toBe(0);

    // Wire WecomAibotPlatformConnector with onInboundPersisted
    const { parent } = await createSchema4Store(1_700_000_000_000);
    new AccountStore(parent.db).registerAccount({
      commandId: randomUUID(),
      platform: WECOM_AIBOT_PLATFORM_ID,
      connector: WECOM_AIBOT_PLATFORM_ID,
      accountId: 'wecom_cb',
      ownId: 'bot-cb',
    });
    const scoped = EventStore.scopedView(parent, 'wecom_cb');
    const persistedBatches: string[][] = [];
    let sock!: DeterministicWecomWs;
    const connector = new WecomAibotPlatformConnector({
      accountId: 'wecom_cb',
      botId: 'bot-cb',
      secret: 'secret-123',
      autoPersistInbound: false,
      firstRunAt: 1_700_000_000_000,
      now: () => 1_700_000_005_000,
      webSocketFactory: () => {
        sock = new DeterministicWecomWs();
        return sock;
      },
      onInboundPersisted: eventIds => {
        persistedBatches.push(eventIds);
      },
    });
    cleanups.push(() => connector.close());
    const openPromise = connector.open('headless');
    await Promise.resolve();
    sock.openAndAuth();
    await openPromise;
    connector.bindStore(scoped);

    sock.emitFrame({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req-1' },
      body: {
        msgid: 'msg-1',
        aibotid: 'bot-cb',
        chattype: 'single',
        from: { userid: 'user-1' },
        create_time: 1_700_000_004,
        msgtype: 'text',
        text: { content: '你好，需要帮助' },
      },
    });
    const obs = await connector.observe(scoped, 'dm');
    expect(obs.newEventIds).toHaveLength(1);
    expect(persistedBatches).toEqual([obs.newEventIds]);
  });

  test('4. AccountWorkScheduler enforces per-account mutex, cross-account due order, bus wakes/emergency & 45s timeout', async () => {
    const bus = new RuntimeEventBus();
    let now = 10_000;
    const scheduler = new AccountWorkScheduler({ bus, now: () => now, tickIntervalMs: 1_000 });
    cleanups.push(() => scheduler.close());

    const gateA = deferred();
    const gateB = deferred();
    const started: string[] = [];
    let activeForA = 0;
    let maxConcurrentForA = 0;
    let aCollectSignal!: AbortSignal;
    let bCollectSignal!: AbortSignal;

    let aDue: number | null = 10_000;
    let bDue: number | null = 5_000;
    const workA: ManagedAccountWork = {
      accountId: 'acc_a',
      platformId: XIAOHONGSHU_PLATFORM_ID,
      transport: 'browser',
      effectiveTier: 'RESIDENT',
      configuredTier: 'RESIDENT',
      autoReplyReady: true,
      works: {
        collect: {
          nextDueAt: () => aDue,
          run: async signal => {
            aCollectSignal = signal;
            activeForA += 1;
            maxConcurrentForA = Math.max(maxConcurrentForA, activeForA);
            started.push('acc_a:collect');
            await gateA.promise;
            aDue = now + 60_000;
            activeForA -= 1;
          },
        },
        autoReply: {
          run: async () => {
            activeForA += 1;
            maxConcurrentForA = Math.max(maxConcurrentForA, activeForA);
            started.push('acc_a:autoReply');
            activeForA -= 1;
          },
        },
      },
    };
    const workB: ManagedAccountWork = {
      accountId: 'acc_b',
      platformId: WECOM_AIBOT_PLATFORM_ID,
      transport: 'official_api',
      works: {
        collect: {
          nextDueAt: () => bDue, // earlier dueAt -> dispatched before acc_a!
          run: async signal => {
            bCollectSignal = signal;
            started.push('acc_b:collect');
            await gateB.promise;
            bDue = now + 60_000;
          },
        },
      },
    };

    scheduler.register(workA);
    scheduler.register(workB);

    const tickP = scheduler.tick();
    await Promise.resolve();
    // Cross-account concurrent dispatch ordered by nextDueAt (acc_b:5000 before acc_a:10000)
    expect(started).toEqual(['acc_b:collect', 'acc_a:collect']);
    expect(scheduler.snapshot()).toMatchObject({
      activeCount: 2,
      pausedByEmergency: false,
    });

    // While acc_a is running collect, inbound_persisted wakes autoReply, which waits for collect (per-account mutex!)
    bus.emit({ type: 'inbound_persisted', accountId: 'acc_a', eventIds: ['ev1'] });
    await scheduler.tick();
    expect(started).toEqual(['acc_b:collect', 'acc_a:collect']);
    expect(maxConcurrentForA).toBe(1);

    // Finish collect -> queued autoReply immediately wakes & runs
    gateA.resolve();
    gateB.resolve();
    await tickP;
    await scheduler.drain();
    expect(started).toEqual(['acc_b:collect', 'acc_a:collect', 'acc_a:autoReply']);
    expect(maxConcurrentForA).toBe(1);

    // Emergency stop aborts all in-flight work immediately and freezes new dispatches
    const hangGate = deferred();
    const workC: ManagedAccountWork = {
      accountId: 'acc_c',
      platformId: DOUYIN_PLATFORM_ID,
      transport: 'browser',
      works: {
        collect: {
          nextDueAt: () => now,
          run: async signal => {
            bCollectSignal = signal;
            await hangGate.promise;
          },
        },
      },
    };
    scheduler.register(workC);
    const stopTickP = scheduler.tick();
    await Promise.resolve();
    expect(scheduler.snapshot().activeCount).toBe(1);
    bus.emit({ type: 'emergency_changed', stopped: true, reason: 'MANUAL_EMERGENCY_STOP' });
    expect(bCollectSignal.aborted).toBe(true);
    expect(scheduler.snapshot().pausedByEmergency).toBe(true);
    hangGate.resolve();
    await stopTickP;
    expect(aCollectSignal.aborted).toBe(false);

    // Unpause resumes dispatching; verify 45_000ms default work timeout on collect/verify
    expect(DEFAULT_WORK_TIMEOUT_MS).toBe(45_000);
    vi.useFakeTimers();
    const timeoutBus = new RuntimeEventBus();
    const timeoutSched = new AccountWorkScheduler({ bus: timeoutBus, now: () => Date.now() });
    cleanups.push(() => timeoutSched.close());
    let timedSignal!: AbortSignal;
    let nextVerifyDue: number | null = 0;
    timeoutSched.register({
      accountId: 'acc_timeout',
      platformId: XIAOHONGSHU_PLATFORM_ID,
      transport: 'browser',
      works: {
        verify: {
          nextDueAt: () => nextVerifyDue,
          run: signal => new Promise<void>((_, reject) => {
            timedSignal = signal;
            nextVerifyDue = null;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
        },
      },
    });
    const tRun = timeoutSched.tick();
    await Promise.resolve();
    expect(timedSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(45_000);
    await tRun;
    expect(timedSignal.aborted).toBe(true);
    expect(timeoutSched.snapshot().accounts[0]?.lastError).toBe('WORK_TIMEOUT');
  });

  test('5. BrowserSlotScheduler acquireSlot prioritizes interactive, respects cap & 45s timeouts, and decouples RESIDENT collection', async () => {
    let now = 1_000_000;
    const sched = new BrowserSlotScheduler({ now: () => now, maxRotatingSlots: 1 });
    cleanups.push(() => sched.close());

    const makeConnector = (initialOpen = false) => {
      let open = initialOpen;
      return {
        loginRecovery: false,
        manualRecoveryActive: false,
        resourceIdentity: () => ({ open, epoch: 1, mode: 'headless' as const, pageCount: open ? 1 : 0 }),
        open: vi.fn(async () => { open = true; }),
        close: vi.fn(async () => { open = false; }),
      } as unknown as PlatformConnector;
    };

    const resConn = makeConnector(true);
    let resDue = 1_000_000;
    let resTurns = 0;
    const resSlot: ManagedWebSlot = {
      accountId: 'res_sec',
      platformId: XIAOHONGSHU_PLATFORM_ID,
      connector: resConn,
      tier: 'RESIDENT',
      maxIdleMs: MIN_RESIDENT_MS,
      isIdle: () => true,
      hasUnsavedHumanDraft: async () => false,
      pollIntervalMs: () => 60_000,
      nextDueAt: () => resDue,
      hasInFlightIntent: () => false,
      runScheduledTurn: async () => {
        resTurns += 1;
        resDue = now + 60_000;
      },
      onWakeFailed: () => {},
    };
    const rotConnA = makeConnector(false);
    const rotSlotA: ManagedWebSlot = {
      ...resSlot,
      accountId: 'rot_a',
      connector: rotConnA,
      tier: 'ROTATING',
      pollIntervalMs: () => MIN_ROTATING_INTERVAL_MS,
      nextDueAt: () => now + 300_000,
    };
    const rotSlotB: ManagedWebSlot = {
      ...rotSlotA,
      accountId: 'rot_b',
      connector: makeConnector(false),
    };
    const rotSlotC: ManagedWebSlot = {
      ...rotSlotA,
      accountId: 'rot_c',
      connector: makeConnector(false),
    };

    sched.register(resSlot);
    sched.register(rotSlotA);
    sched.register(rotSlotB);
    sched.register(rotSlotC);

    // RESIDENT secondary passes acquireSlot immediately & updates activity without ever hibernating
    const relRes = await sched.acquireSlot('res_sec', 'background');
    relRes();
    now += 200_000;
    resDue = now;
    const ranResidents = await sched.collectDueResidents();
    expect(ranResidents).toEqual(['res_sec']);
    expect(resTurns).toBe(1);
    expect(resConn.close).not.toHaveBeenCalled();
    expect(sched.collectionDueAt('res_sec')).toBe(now + 60_000);

    // collectSlot acquires lease and executes single-slot collection for RESIDENT
    now += 60_000;
    expect(await sched.collectSlot('res_sec', 'background')).toBe(true);
    expect(resTurns).toBe(2);

    // ROTATING acquireSlot respects cap=1 and wakes interactive before background
    const releaseA = await sched.acquireSlot('rot_a', 'background');
    expect(sched.isBusy('rot_a')).toBe(true);
    expect(await sched.canHibernate(rotSlotA, now + MIN_RESIDENT_MS)).toBe(false);

    const order: string[] = [];
    const pB = sched.acquireSlot('rot_b', 'background').then(rel => {
      order.push('rot_b:background');
      rel();
    });
    const pC = sched.acquireSlot('rot_c', 'interactive').then(rel => {
      order.push('rot_c:interactive');
      rel();
    });
    const acAbort = new AbortController();
    const pCancelled = sched.acquireSlot('rot_b', 'background', acAbort.signal);
    acAbort.abort(new Blocked('USER_ABORTED'));
    await expect(pCancelled).rejects.toThrow('USER_ABORTED');

    releaseA();
    await Promise.all([pB, pC]);
    expect(order).toEqual(['rot_c:interactive', 'rot_b:background']);

    // Verify 45_000ms queue timeout and 45_000ms turn timeout constants & behavior
    expect(SLOT_ACQUIRE_TIMEOUT_MS).toBe(45_000);
    expect(SLOT_TURN_TIMEOUT_MS).toBe(45_000);
    vi.useFakeTimers();
    const timeoutSched = new BrowserSlotScheduler({ now: () => now, maxRotatingSlots: 1 });
    cleanups.push(() => timeoutSched.close());
    timeoutSched.register(rotSlotA);
    timeoutSched.register(rotSlotB);
    const holdA = await timeoutSched.acquireSlot('rot_a', 'background');
    const waitB = timeoutSched.acquireSlot('rot_b', 'background');
    const waitExpect = expect(waitB).rejects.toThrow('SLOT_ACQUIRE_TIMEOUT');
    await vi.advanceTimersByTimeAsync(45_000);
    await waitExpect;
    holdA();
  });

  test('6. account-runtime-primitives unifies AccountDialogLeaseTracker, deliverAccountCommand, and buildAccountAutoReplyHost', async () => {
    const { parent } = await createSchema4Store(1_700_000_000_000);
    let now = 1_700_000_000_000;
    const authority = new WorkbenchAuthority(parent, () => now);
    const token = authority.issueSession();

    const ev1Payload = candidate({ platformEventId: 'prim-1', conversationId: 'conv-p1', occurredAt: '2026-11-04T01:00:00Z' });
    const ev2Payload = candidate({ platformEventId: 'prim-2', conversationId: 'conv-p2', occurredAt: '2026-11-04T01:00:00Z' });
    parent.observe('DIRECT_MESSAGE', 'conv-p1', [], 'own-1', 'fixture', '2026-11-04T00:59:59Z');
    parent.observe('DIRECT_MESSAGE', 'conv-p2', [], 'own-1', 'fixture', '2026-11-04T00:59:59Z');
    const [event1] = parent.observe('DIRECT_MESSAGE', 'conv-p1', [ev1Payload], 'own-1', 'fixture', '2026-11-04T01:00:00Z');
    const [event2] = parent.observe('DIRECT_MESSAGE', 'conv-p2', [ev2Payload], 'own-1', 'fixture', '2026-11-04T01:00:00Z');
    expect(event1 && event2).toBeTruthy();

    // 1) AccountDialogLeaseTracker
    const tracker = new AccountDialogLeaseTracker(authority);
    cleanups.push(() => tracker.close());
    const owner1 = authority.claim(token, event1!, 0);
    tracker.track(event1!, token, owner1.generation);
    const owner2 = authority.claim(token, event2!, 0);
    tracker.track(event2!, token, owner2.generation);
    now += 20_000;
    expect(tracker.renewAll()).toBe(2);
    tracker.closeOthers(token, event2!);
    expect(tracker.has(event1!)).toBe(false);
    expect(tracker.has(event2!)).toBe(true);
    tracker.release(token, event2!, owner2.generation);
    expect(tracker.size).toBe(0);

    // 2) deliverAccountCommand (UNCERTAIN triggers verification.enqueue)
    const ownerForSend = authority.claim(token, event1!, authority.ownership(parent.event(event1!)).generation);
    const draft = authority.save(token, event1!, ownerForSend.generation, 0, 'Primitive reply');
    const cmdId = randomUUID();
    const selectionId = 'sel-1';
    authority.select(token, event1!, selectionId);
    const op = authority.operator(token, 'SEND');
    const params = {
      eventId: event1!,
      generation: ownerForSend.generation,
      draftId: draft.id,
      draftVersion: draft.version,
      text: draft.text,
      contextVersion: authority.contextVersion(parent.event(event1!)),
      selectionId,
    };
    const snap = snapshot(ev1Payload);
    authority.attest('DIRECT_MESSAGE', 'SEND_AVAILABLE', {
      identityDigest: digest('own-1'),
      mappingDigest: snap.mappingDigest,
      browserVersion: '130',
      browserMode: 'headless',
    }, 'fixture-proof');
    authority.setMode(token, 'MANUAL');
    parent.db.prepare('INSERT INTO manual_send_commands VALUES(?,?,?,?,?,?,?,?,?)')
      .run(cmdId, event1!, op.id, digest(params), JSON.stringify(params), 'PREVIEW', null, null, now);
    parent.db.prepare('INSERT INTO client_approvals VALUES(?,?,?,?)')
      .run(cmdId, draft.id, JSON.stringify(snap), now + 60_000);
    authority.queue(token, cmdId, params, {
      identityDigest: digest('own-1'),
      mappingDigest: snap.mappingDigest,
      browserVersion: '130',
      browserMode: 'headless',
    });

    const emitted: string[] = [];
    const enqueued: string[] = [];
    const mockConnector = {
      root: join(privateTemp('prim-root-')),
      platformId: DOUYIN_PLATFORM_ID,
      accountId: DEFAULT_ACCOUNT_ID,
      ownerEpoch: 1,
      loginRecovery: false,
      actor: { run: <T>(fn: () => Promise<T>) => fn() },
      identity: () => ({
        identityDigest: digest('own-1'),
        mappingDigest: snap.mappingDigest,
        browserVersion: '130',
        browserMode: 'headless' as const,
      }),
      refreshIdentity: async () => ({
        identityDigest: digest('own-1'),
        mappingDigest: snap.mappingDigest,
        browserVersion: '130',
        browserMode: 'headless' as const,
      }),
      adapter: async () => ({
        adapter: {
          inspect: async () => snap,
          prepare: async () => {},
          verifyPrepared: async () => snap,
          baseline: async () => [],
          clickOnce: async () => {},
          readback: async () => null, // produces UNCERTAIN -> verification.enqueue
        },
        dispose: () => {},
      }),
    } as unknown as PlatformConnector;
    cleanups.push(() => rm(mockConnector.root, { recursive: true, force: true }));

    await deliverAccountCommand({
      store: parent,
      authority,
      browser: mockConnector,
      isClosing: () => false,
      emit: event => emitted.push(event),
      verification: { enqueue: id => enqueued.push(id) },
    }, token, cmdId, params);

    expect(authority.command(cmdId).status).toBe('UNCERTAIN');
    expect(enqueued).toEqual([event1!]);
    expect(emitted).toContain('send_status_updated');

    // 3) buildAccountAutoReplyHost
    const host = buildAccountAutoReplyHost({
      store: parent,
      authority,
      automation: new AutomationStore(parent, () => now),
      browser: mockConnector,
      models: null,
      provider: new DeepSeekProvider(async () => Response.json({})),
      humanReplies: new HumanReplyWorkflow(parent, authority, mockConnector, () => false, async () => {}, () => {}, String),
      modelPending: new Set(),
      automaticSignal: new AbortController().signal,
      modelSignal: new AbortController().signal,
      isClosing: () => false,
      updated: () => {},
      stop: () => {},
    });
    expect(host.keyPresent).toBe(false);
    expect(host.settings().model).toBeTruthy();
    expect(host.knowledgeContext(ev1Payload)).toBeNull();
  });
});
