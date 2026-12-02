import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { ModelConcurrencyGate } from '../../src/ai/model-concurrency-gate.js';
import {
  AccountWorkScheduler,
  hasPendingAutoReplyWork,
} from '../../src/app/account-work-scheduler.js';
import {
  BrowserSlotScheduler,
  MIN_RESIDENT_MS,
  MIN_ROTATING_INTERVAL_MS,
  type ManagedWebSlot,
} from '../../src/app/browser-slot-scheduler.js';
import { readDiagnostics } from '../../src/app/diagnostics.js';
import { IsolatedDouyinConnector } from '../../src/app/isolated-douyin-connector.js';
import { PlatformAutoSendStagger } from '../../src/app/reply-pipeline/platform-stagger.js';
import {
  DEFAULT_ACCOUNT_ID,
  DOUYIN_PLATFORM_ID,
  MOCK_PLATFORM_ID,
  XIAOHONGSHU_PLATFORM_ID,
} from '../../src/contracts/account.js';
import { Blocked, targetKey } from '../../src/core/contracts.js';
import { AssistantFacade, MAX_CONCURRENT_OPERATIONS } from '../../src/mcp/assistant-facade.js';
import { diagnosticsSchema, operationSchema, statusSchema, threadSchema } from '../../src/mcp/tool-contracts.js';
import type { PlatformConnector } from '../../src/platform/platform-connector.js';
import { webPlatformCapabilities } from '../../src/platform/web-platform-worker-connector.js';
import { AccountCollectionProgressStore } from '../../src/storage/account-collection-progress.js';
import { purgeAccountDatabaseRows } from '../../src/storage/account-purge.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { LocalAssistantStore } from '../../src/storage/local-assistant-store.js';
import { DEFAULT_MAX_IDLE_MS } from '../../src/storage/resource-tier-store.js';
import { migrateToSchema4 } from '../../src/storage/schema4-migration.js';
import { EventStore } from '../../src/storage/store.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { candidate, pending, privateTemp } from '../helpers.js';
import { setupAssistant } from '../mcp-helpers.js';
import { deferred } from '../model-provider-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

test('R1 #1: AccountWorkScheduler yields to macrotask loop when nextWakeAtMs <= finishedAt', async () => {
  const order: string[] = [];
  let runs = 0;
  let immediateRanBetween = false;
  const scheduler = new AccountWorkScheduler({ tickIntervalMs: 10_000 });
  cleanups.push(() => scheduler.close());

  scheduler.register({
    accountId: DEFAULT_ACCOUNT_ID,
    platformId: 'mock',
    transport: 'official_api',
    works: {
      autoReply: {
        nextDueAt: () => (runs < 2 ? Date.now() - 10 : null),
        run: async () => {
          runs += 1;
          order.push(`run-${runs}`);
          if (runs === 1) {
            setImmediate(() => {
              immediateRanBetween = runs === 1;
              order.push('immediate');
            });
            return { nextWakeAtMs: Date.now() - 10, processed: 1 };
          }
          return { nextWakeAtMs: null, processed: 1 };
        },
      },
    },
  });

  scheduler.start();
  await vi.waitFor(() => expect(runs).toBe(2), { timeout: 2_000 });
  expect(immediateRanBetween).toBe(true);
  expect(order).toEqual(['run-1', 'immediate', 'run-2']);
});

test('R1 #4: hasPendingAutoReplyWork detects AWAITING_DRAFT, PREPARING, and recoverable REVIEW jobs accurately', async () => {
  const root = privateTemp('r1-pending-auto-');
  const store = new EventStore(join(root, 'db.sqlite'), true);
  cleanups.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await migrateClient(store, join(root, 'client.sqlite'));
  await migrateAutomation(store, join(root, 'auto.sqlite'));

  expect(hasPendingAutoReplyWork(store)).toBe(false);

  const evId = pending(store);
  expect(hasPendingAutoReplyWork(store)).toBe(true);

  store.db.prepare(
    "INSERT INTO reply_drafts (id,event_id,text,model,version,status,approval,approved_at) VALUES (?,?,?,'auto',1,'DRAFT',NULL,NULL)",
  ).run(randomUUID(), evId, 'draft text');
  store.db.prepare("UPDATE inbound_events SET status='AWAITING_APPROVAL' WHERE id=?").run(evId);
  expect(hasPendingAutoReplyWork(store)).toBe(false);

  const ev2 = candidate({ platformEventId: 'message-2', conversationId: 'conversation-2' });
  const ev2Id = pending(store, ev2);
  store.db.prepare(
    "INSERT INTO reply_drafts (id,event_id,text,model,version,status,approval,approved_at) VALUES (?,?,?,'auto',1,'DRAFT',NULL,NULL)",
  ).run(randomUUID(), ev2Id, 'draft 2');
  store.db.prepare("UPDATE inbound_events SET status='AWAITING_APPROVAL' WHERE id=?").run(ev2Id);
  const now = Date.now();
  store.db.prepare(
    'INSERT INTO automation_jobs (event_id,grant_version,state,context_version,ownership_generation,draft_version,reason,command_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(ev2Id, 1, 'PREPARING', 'ctx-1', 0, 0, null, null, now, now);
  expect(hasPendingAutoReplyWork(store)).toBe(true);

  store.db.prepare("UPDATE automation_jobs SET state='REVIEW',reason='COMMENT_REPLY_ROOT_NOT_UNIQUE' WHERE event_id=?").run(ev2Id);
  expect(hasPendingAutoReplyWork(store)).toBe(true);

  store.db.prepare("UPDATE automation_jobs SET reason='OTHER_UNRECOVERABLE' WHERE event_id=?").run(ev2Id);
  expect(hasPendingAutoReplyWork(store)).toBe(false);
});

test('R1 #5/#6/#7: MCP secondary reads & diagnostics pass real ClientService dispatch and emergencyStop bypasses busy cap', async () => {
  expect(MAX_CONCURRENT_OPERATIONS).toBe(16);
  const f = await setupAssistant();
  const facade = new AssistantFacade(f.service);
  cleanups.push(async () => {
    await facade.close();
    await f.close();
  });

  const secondaryId = 'account_mock_r1';
  await f.service.dispatch(f.gui, {
    command: 'accounts',
    action: 'registerAccount',
    commandId: randomUUID(),
    platform: MOCK_PLATFORM_ID,
    connector: MOCK_PLATFORM_ID,
    accountId: secondaryId,
    ownId: 'own-sec',
  });

  const scopedSecondary = new EventStore(f.store.db.name, false, undefined, secondaryId);
  cleanups.push(() => {
    try { scopedSecondary.close(); } catch { /* closed */ }
  });
  const secPayload = candidate({
    accountId: secondaryId,
    platformEventId: 'sec-r1-msg',
    conversationId: 'sec-r1-conv',
    text: 'Secondary R1 message',
    occurredAt: new Date(Date.now() - 5_000).toISOString(),
  });
  scopedSecondary.observe('DIRECT_MESSAGE', secPayload.conversationId!, [], 'own-sec', 'fixture', new Date(Date.now() - 6_000).toISOString());
  const secEventId = scopedSecondary.observe('DIRECT_MESSAGE', secPayload.conversationId!, [secPayload], 'own-sec', 'fixture')[0]!;
  new AutomationStore(scopedSecondary).configureCollection({
    ownId: 'own-sec',
    comments: false,
    inbox: true,
    commentIntervalMs: 30_000,
    dmIntervalMs: 30_000,
  });
  scopedSecondary.db.prepare('INSERT INTO collection_targets VALUES(?,?,?,?,?,?,?)').run(
    targetKey(secPayload), 'own-sec', secPayload.actorId, 'sec-peer', 'Peer Sec', secPayload.conversationId, Date.now(),
  );
  scopedSecondary.db.prepare('INSERT INTO discovered_conversations VALUES(?,?,?,?,?,?,?,0)').run(
    secPayload.conversationId, 'own-sec', secPayload.actorId, 'sec-peer', 'Peer Sec', Date.now(), Date.now(),
  );
  new AccountCollectionProgressStore(f.store.db).recordSuccess(secondaryId, 'dm', {
    intervalMs: 30_000,
    elapsedMs: 12,
    now: Date.now() - 1_000,
  });
  new LocalAssistantStore(scopedSecondary).grant({
    ownId: 'own-sec',
    channels: ['DIRECT_MESSAGE'],
    permissions: { read: true, editControl: true, send: true },
    expiresAt: Date.now() + 86_400_000,
    modelLimit: 2,
    sendLimit: 2,
  });

  // R1 #5 cross-account SQL isolation: primary stopAutomaticReply only transitions primary policy commands
  const now = Date.now();
  const primCmdId = randomUUID();
  const secCmdId = randomUUID();
  f.store.db.prepare(
    "INSERT INTO manual_send_commands (command_id,event_id,operator_id,params_digest,params,status,intent_id,reason,created_at) VALUES (?,?,?,?,?,'PREPARING',NULL,NULL,?)",
  ).run(primCmdId, f.eventId, 'op-1', 'd1', '{}', now);
  f.store.db.prepare('INSERT INTO policy_commands VALUES (?,1,0)').run(primCmdId);
  f.store.db.prepare(
    "INSERT INTO manual_send_commands (command_id,event_id,operator_id,params_digest,params,status,intent_id,reason,created_at) VALUES (?,?,?,?,?,'PREPARING',NULL,NULL,?)",
  ).run(secCmdId, secEventId, 'op-1', 'd2', '{}', now);
  f.store.db.prepare('INSERT INTO policy_commands VALUES (?,1,0)').run(secCmdId);

  // Also seed PREPARING automation_jobs only on secondary: primary hasPendingAutoReplyWork stays scoped
  f.store.db.prepare(
    'INSERT INTO automation_jobs (event_id,grant_version,state,context_version,ownership_generation,draft_version,reason,command_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(secEventId, 1, 'PREPARING', 'ctx-s', 0, 0, null, null, now, now);
  f.store.db.prepare(
    "INSERT INTO reply_drafts (id,event_id,text,model,version,status,approval,approved_at) VALUES (?,?,?,'auto',1,'DRAFT',NULL,NULL)",
  ).run(randomUUID(), f.eventId, 'primary draft');
  f.store.db.prepare("UPDATE inbound_events SET status='AWAITING_APPROVAL' WHERE id=?").run(f.eventId);
  expect(hasPendingAutoReplyWork(f.store)).toBe(false);
  expect(hasPendingAutoReplyWork(scopedSecondary)).toBe(true);

  await f.service.dispatch(f.gui, { command: 'setMode', mode: 'MANUAL' });
  expect(f.store.db.prepare('SELECT status FROM manual_send_commands WHERE command_id=?').pluck().get(primCmdId)).toBe('FAILED_BEFORE_CLICK');
  expect(f.store.db.prepare('SELECT status FROM manual_send_commands WHERE command_id=?').pluck().get(secCmdId)).toBe('PREPARING');

  // Real unmocked MCP reads for secondary account (even while primary already has an assistant grant!)
  const session = randomUUID();
  const secStatus = statusSchema.parse(await facade.dispatch(session, 'inbora_get_status', { accountRef: secondaryId }));
  expect(secStatus.assistant.enabled).toBe(true);
  expect((await f.service.dispatch(f.gui, { command: 'getStatus' }, secondaryId)) as { account?: { id: string } }).toMatchObject({
    account: { id: secondaryId },
  });

  const secInbox = await facade.dispatch(session, 'inbora_list_inbox', { accountRef: secondaryId }) as {
    items: { eventId: string }[];
  };
  expect(secInbox.items.map(i => i.eventId)).toEqual([secEventId]);
  expect(threadSchema.parse(await facade.dispatch(session, 'inbora_get_thread', {
    accountRef: secondaryId,
    eventId: secEventId,
  })).event.id).toBe(secEventId);

  const secDiag = diagnosticsSchema.parse(await facade.dispatch(session, 'inbora_get_diagnostics', { accountRef: secondaryId }));
  expect(secDiag.collection.channels).toHaveLength(1);
  expect(readDiagnostics(f.store, secondaryId).scheduler?.accounts.every(a => a.accountId === secondaryId)).toBe(true);

  // R1 #7: fill all 16 concurrent slots -> sync_inbox rejects ASSISTANT_BUSY, but inbora_emergency_stop still executes
  const holdGate = deferred();
  const origDispatch = f.service.dispatch.bind(f.service);
  vi.spyOn(f.service, 'dispatch').mockImplementation(async (token, raw, accountRef) => {
    if ((raw as { command?: string }).command === 'syncInbox') {
      await holdGate.promise;
      return { sync: { runId: null, running: false, cancelled: false, source: null, results: [] } };
    }
    return origDispatch(token, raw, accountRef);
  });

  for (let i = 0; i < MAX_CONCURRENT_OPERATIONS; i++) {
    await facade.dispatch(session, 'inbora_sync_inbox', { operationId: randomUUID() });
  }
  await expect(facade.dispatch(session, 'inbora_sync_inbox', { operationId: randomUUID() })).rejects.toThrow('ASSISTANT_BUSY');

  const stopOpId = randomUUID();
  const stopOp = operationSchema.parse(await facade.dispatch(session, 'inbora_emergency_stop', { operationId: stopOpId }));
  expect(stopOp.operationId).toBe(stopOpId);
  holdGate.resolve();
  await facade.drain();
  expect(operationSchema.parse(await facade.dispatch(session, 'inbora_get_operation', { operationId: stopOpId })).state).toBe('SUCCEEDED');
  expect((await origDispatch(f.gui, { command: 'getStatus' })) as { paused: boolean }).toMatchObject({ paused: true });
});

test('R1 #8: BrowserSlotScheduler includes paused-collection rotating slots in cap & eviction', async () => {
  let now = 500_000;
  const scheduler = new BrowserSlotScheduler({ now: () => now, maxRotatingSlots: 1 });
  cleanups.push(() => scheduler.close());

  const makeSlot = (accountId: string, pollMs: number, initiallyOpen = false) => {
    let open = initiallyOpen;
    const connector = {
      loginRecovery: false,
      manualRecoveryActive: false,
      resourceIdentity: () => ({ open, epoch: 1, mode: 'headless' as const, pageCount: open ? 1 : 0 }),
      open: vi.fn(async () => { open = true; }),
      close: vi.fn(async () => { open = false; }),
    } as unknown as PlatformConnector;
    const slot: ManagedWebSlot = {
      accountId,
      platformId: XIAOHONGSHU_PLATFORM_ID,
      connector,
      tier: 'ROTATING',
      maxIdleMs: DEFAULT_MAX_IDLE_MS,
      isIdle: () => true,
      hasUnsavedHumanDraft: async () => false,
      pollIntervalMs: () => pollMs,
      nextDueAt: () => now,
      hasInFlightIntent: () => false,
      runScheduledTurn: async () => { open = true; },
      onWakeFailed: () => {},
    };
    return { slot, connector, isOpen: () => open };
  };

  const paused = makeSlot('rot_paused', 0, true);
  const active = makeSlot('rot_active', MIN_ROTATING_INTERVAL_MS, false);
  scheduler.register(paused.slot);
  scheduler.register(active.slot);

  // Advance past MIN_RESIDENT_MS so paused open slot is eligible for eviction
  now += MIN_RESIDENT_MS + 1_000;
  let acquired = false;
  const release = await scheduler.acquireSlot('rot_active', 'interactive');
  try {
    await active.slot.connector.open('headless');
    acquired = true;
  } finally {
    release();
  }

  expect(acquired).toBe(true);
  expect(paused.connector.close).toHaveBeenCalledTimes(1);
  expect(paused.isOpen()).toBe(false);
  expect(active.isOpen()).toBe(true);
  expect(scheduler.summary().activeRotatingSlots).toBe(1);
});

test('R1 #9/#10: ModelConcurrencyGate.snapshot preserves cooldown timers and PlatformAutoSendStagger.reserve serializes in-flight sends', async () => {
  let fakeNow = 10_000;
  const gate = new ModelConcurrencyGate({ perConnectionCap: 1, now: () => fakeNow });
  const r1 = await gate.acquire({ connectionId: 'conn-1', accountId: 'a1', priority: 'AUTO' });
  r1();
  gate.noteRateLimited('conn-1', 35);

  const waitPromise = gate.acquire({ connectionId: 'conn-1', accountId: 'a2', priority: 'AUTO' });
  // Advance synthetic clock past cooldown before the OS timer fires; snapshot must remain read-only
  fakeNow += 100;
  const snap = gate.snapshot();
  expect(snap.queuedByPriority.AUTO).toBe(1);
  const r2 = await waitPromise;
  r2();

  let staggerNow = 50_000;
  const stagger = new PlatformAutoSendStagger({ minDelayMs: 1_500, maxDelayMs: 1_500, now: () => staggerNow });
  const res1 = stagger.reserve({ platformId: 'douyin', accountId: 'a1', activePlatformAccountCount: 2 });
  expect(res1.allowed).toBe(true);
  if (!res1.allowed) throw new Error('expected res1 allowed');

  const blocked = stagger.reserve({ platformId: 'douyin', accountId: 'a2', activePlatformAccountCount: 2 });
  expect(blocked.allowed).toBe(false);

  // Release without commit (aborted/pre-click failure): does not enforce cooldown
  res1.release();
  const res2 = stagger.reserve({ platformId: 'douyin', accountId: 'a2', activePlatformAccountCount: 2 });
  expect(res2.allowed).toBe(true);
  if (!res2.allowed) throw new Error('expected res2 allowed');
  res2.commit(staggerNow);

  const afterCommit = stagger.reserve({ platformId: 'douyin', accountId: 'a1', activePlatformAccountCount: 2 });
  expect(afterCommit).toEqual({ allowed: false, deferUntilMs: staggerNow + 1_500 });
});

test('R1 #15: purgeAccountDatabaseRows removes account_collection_progress for purged account only', async () => {
  const root = privateTemp('r1-purge-progress-');
  const store = new EventStore(join(root, 'db.sqlite'), true);
  cleanups.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await migrateClient(store, join(root, 'client.sqlite'));
  await migrateAutomation(store, join(root, 'auto.sqlite'));
  await migrateToSchema4(store, join(root, 'schema4-backup.sqlite'));

  const nowIso = new Date().toISOString();
  store.db.prepare(
    'INSERT INTO accounts (id,own_id,platform,connector,display_label,status,profile_ref,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run('account_purge', 'own-purge', DOUYIN_PLATFORM_ID, DOUYIN_PLATFORM_ID, 'purge', 'ACTIVE', 'profiles/account_purge', nowIso, nowIso);
  store.db.prepare(
    'INSERT INTO accounts (id,own_id,platform,connector,display_label,status,profile_ref,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run('account_keep', 'own-keep', DOUYIN_PLATFORM_ID, DOUYIN_PLATFORM_ID, 'keep', 'ACTIVE', 'profiles/account_keep', nowIso, nowIso);

  const progress = new AccountCollectionProgressStore(store.db);
  progress.recordSuccess('account_purge', 'dm', { intervalMs: 60_000, now: 1_000 });
  progress.recordSuccess('account_keep', 'dm', { intervalMs: 60_000, now: 1_000 });

  store.db.transaction(() => {
    purgeAccountDatabaseRows(store.db, {
      id: 'account_purge',
      accountRef: 'account_purge',
      platform: DOUYIN_PLATFORM_ID,
      connector: DOUYIN_PLATFORM_ID,
      ownId: 'own-purge',
      displayLabel: 'purge',
      status: 'ACTIVE',
      profileRef: 'profiles/account_purge',
      capabilities: { ...webPlatformCapabilities, channels: [...webPlatformCapabilities.channels] },
      autoReplyEnabled: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    }, nowIso);
  }).immediate();

  expect(progress.listByAccount('account_purge')).toEqual([]);
  expect(progress.listByAccount('account_keep')).toHaveLength(1);
});

test('R1 #2: IsolatedDouyinConnector checks worker unsaved input before shutting down worker for login recovery', async () => {
  const root = privateTemp('r1-worker-unsaved-');
  const profileDir = join(root, 'profile');
  await mkdir(profileDir, { recursive: true });
  const store = new EventStore(join(root, 'db.sqlite'), true);
  store.bindAccount('100');
  const host = new BrowserWorkerHost({
    profileDir,
    accountRoot: root,
    platformId: DOUYIN_PLATFORM_ID,
    mode: 'synthetic',
  });
  const connector = new IsolatedDouyinConnector(root, store, host, profileDir);
  cleanups.push(async () => {
    await connector.close().catch(() => {});
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  await connector.open('headless');
  const assertSpy = vi.spyOn(host, 'assertNoUnsavedInput').mockRejectedValueOnce(new Blocked('HUMAN_REPLY_UNSAVED_DRAFT'));
  const closeSpy = vi.spyOn(host, 'close');

  await expect(connector.beginLoginRecovery(true)).rejects.toThrow('HUMAN_REPLY_UNSAVED_DRAFT');
  expect(assertSpy).toHaveBeenCalledTimes(1);
  expect(closeSpy).not.toHaveBeenCalled();
});
