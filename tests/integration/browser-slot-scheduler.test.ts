import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { AccountController } from '../../src/app/account-controller.js';
import { WorkbenchAuthority } from '../../src/app/authority.js';
import {
  BrowserSlotScheduler, createWebRuntimeSlot, DEFAULT_MAX_ROTATING_SLOTS, MEMORY_PRESSURE_SLOT_CAP,
  MIN_RESIDENT_MS, MIN_ROTATING_INTERVAL_MS, syncAccountControllerSlots, type ManagedWebSlot,
} from '../../src/app/browser-slot-scheduler.js';
import { defaultSettings } from '../../src/app/contracts.js';
import { OnlineKeeper, type OnlineKeeperHost } from '../../src/app/online-keeper.js';
import {
  BILIBILI_PLATFORM_ID, DOUYIN_PLATFORM_ID, WECOM_AIBOT_PLATFORM_ID, XIAOHONGSHU_PLATFORM_ID,
  type AccountSummary,
} from '../../src/contracts/account.js';
import { Blocked, DEFAULT_ACCOUNT_ID, targetKey } from '../../src/core/contracts.js';
import type { PlatformConnector } from '../../src/platform/platform-connector.js';
import { webPlatformCapabilities } from '../../src/platform/web-platform-worker-connector.js';
import { AccountStore } from '../../src/storage/account-store.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { migrateFollowups } from '../../src/storage/followup-migration.js';
import {
  DEFAULT_MAX_IDLE_MS, hasAccountPendingSendOrDraft, MAX_RESOURCE_IDLE_MS, MIN_RESOURCE_IDLE_MS,
  RESIDENT_AUTO_THRESHOLD, ResourceTierStore, resolveEffectiveResourceTiers,
} from '../../src/storage/resource-tier-store.js';
import { migrateToSchema4 } from '../../src/storage/schema4-migration.js';
import { EventStore } from '../../src/storage/store.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { candidate, privateTemp } from '../helpers.js';
import { modelFixture } from '../model-provider-helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function makeSummary(id: string, platform = XIAOHONGSHU_PLATFORM_ID, status: AccountSummary['status'] = 'ACTIVE', connector = platform): AccountSummary {
  const now = '2026-11-28T00:00:00.000Z';
  return {
    id, accountRef: id, platform, connector, ownId: `own-${id}`, displayLabel: id, status,
    profileRef: id, capabilities: { ...webPlatformCapabilities, channels: [...webPlatformCapabilities.channels] },
    autoReplyEnabled: false, createdAt: now, updatedAt: now,
  };
}

function makeFakeSlot(accountId: string, opts: {
  tier?: 'RESIDENT' | 'ROTATING';
  pollIntervalMs?: number;
  maxIdleMs?: number;
  open?: boolean;
  idle?: boolean;
  inFlight?: boolean;
  unsavedDraft?: boolean;
  loginRecovery?: boolean;
  manualRecoveryActive?: boolean;
  onTurn?: () => Promise<void> | void;
  onFail?: (code: string) => void;
} = {}) {
  let open = opts.open ?? false;
  let dueAt = 0;
  const connector = {
    loginRecovery: opts.loginRecovery ?? false,
    manualRecoveryActive: opts.manualRecoveryActive ?? false,
    resourceIdentity: () => ({ open, epoch: 1, mode: 'headless' as const, pageCount: open ? 1 : 0 }),
    open: vi.fn(async () => { open = true; }),
    close: vi.fn(async () => { open = false; }),
  } as unknown as PlatformConnector;
  const slot: ManagedWebSlot = {
    accountId, platformId: XIAOHONGSHU_PLATFORM_ID, connector,
    tier: opts.tier ?? 'ROTATING', maxIdleMs: opts.maxIdleMs ?? DEFAULT_MAX_IDLE_MS,
    isIdle: () => opts.idle ?? true,
    hasUnsavedHumanDraft: async () => opts.unsavedDraft ?? false,
    pollIntervalMs: () => opts.pollIntervalMs ?? MIN_ROTATING_INTERVAL_MS,
    nextDueAt: () => dueAt,
    hasInFlightIntent: () => opts.inFlight ?? false,
    runScheduledTurn: async () => {
      await opts.onTurn?.();
      open = true;
    },
    onWakeFailed: code => { opts.onFail?.(code); },
  };
  return {
    slot, connector,
    setDueAt: (v: number) => { dueAt = v; },
    isOpen: () => open,
  };
}

async function setupSchema4Controller(initialNow = 1_000_000) {
  let clock = initialNow;
  const f = await modelFixture();
  f.service.accounts.configureWebOptions({ workerMode: 'synthetic' });
  const dbPath = f.dbPath;
  await f.service.close();
  const primary = f.service.browser;
  const controller = new AccountController(
    f.store, primary, () => clock, f.service.authority,
    () => ({ state: { settings: { ...defaultSettings }, keyPresent: false, modelAuthorized: false, modelBusy: false, recovering: false }, models: null, provider: f.service['provider'], signal: new AbortController().signal, knowledge: f.service['knowledge'].data }),
  );
  controller.configureWebOptions({ workerMode: 'synthetic' });
  controller.initialize();
  cleanups.push(async () => {
    await controller.close();
    await f.close();
  });
  return { f, controller, dbPath, getNow: () => clock, setNow: (v: number) => { clock = v; }, advance: (ms: number) => { clock += ms; } };
}

test('Group 1: ResourceTierStore lazy semantics, tier resolution, <=3 all RESIDENT & unconfigured stays CLOSED', async () => {
  const f = await modelFixture();
  cleanups.push(() => f.close());
  f.service.accounts.configureWebOptions({ workerMode: 'synthetic' });

  const tierStore = new ResourceTierStore(f.store.db, () => 10_000);
  expect(tierStore.get('xhs_1')).toBeNull();
  expect(tierStore.list()).toEqual([]);
  expect(f.store.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='account_resource_tier'").get()).toBeUndefined();

  expect(() => tierStore.save('xhs_1', { tier: 'ROTATING', maxIdleMs: MIN_RESOURCE_IDLE_MS - 1 })).toThrow('INVALID_RESOURCE_MAX_IDLE_MS');
  expect(() => tierStore.save('xhs_1', { tier: 'ROTATING', maxIdleMs: MAX_RESOURCE_IDLE_MS + 1 })).toThrow('INVALID_RESOURCE_MAX_IDLE_MS');
  expect(tierStore.save('xhs_1', { tier: 'ROTATING', maxIdleMs: MIN_RESOURCE_IDLE_MS })).toMatchObject({
    accountId: 'xhs_1', tier: 'ROTATING', maxIdleMs: MIN_RESOURCE_IDLE_MS, updatedAt: 10_000,
  });
  expect(tierStore.get('xhs_1')).toMatchObject({ accountId: 'xhs_1', tier: 'ROTATING' });

  const threeWeb: AccountSummary[] = [
    makeSummary('xhs_a'),
    makeSummary('wecom_1', WECOM_AIBOT_PLATFORM_ID),
    makeSummary('bili_off', BILIBILI_PLATFORM_ID, 'DISCONNECTED'),
    makeSummary('bili_a', BILIBILI_PLATFORM_ID),
    makeSummary(DEFAULT_ACCOUNT_ID, DOUYIN_PLATFORM_ID),
  ];
  const resolvedThree = resolveEffectiveResourceTiers(threeWeb, new Map([['xhs_a', 'ROTATING']]));
  expect([...resolvedThree.entries()]).toEqual([
    ['xhs_a', 'RESIDENT'],
    ['bili_a', 'RESIDENT'],
    [DEFAULT_ACCOUNT_ID, 'RESIDENT'],
  ]);

  const sixWeb: AccountSummary[] = [
    makeSummary('xhs_1'), makeSummary('xhs_2'), makeSummary('bili_1', BILIBILI_PLATFORM_ID),
    makeSummary(DEFAULT_ACCOUNT_ID, DOUYIN_PLATFORM_ID), makeSummary('xhs_3'), makeSummary('bili_2', BILIBILI_PLATFORM_ID),
  ];
  const resolvedSix = resolveEffectiveResourceTiers(sixWeb, new Map([['bili_2', 'RESIDENT'], ['xhs_1', 'ROTATING']]));
  expect(resolvedSix.get(DEFAULT_ACCOUNT_ID)).toBe('RESIDENT');
  expect(resolvedSix.get('bili_2')).toBe('RESIDENT');
  expect(resolvedSix.get('xhs_2')).toBe('RESIDENT');
  expect(resolvedSix.get('xhs_1')).toBe('ROTATING');
  expect(resolvedSix.get('bili_1')).toBe('ROTATING');
  expect(resolvedSix.get('xhs_3')).toBe('ROTATING');

  for (const [id, platform] of [['xhs_res', XIAOHONGSHU_PLATFORM_ID], ['bili_res', BILIBILI_PLATFORM_ID]] as const) {
    await f.service.accounts.dispatch({
      command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
      platform, connector: platform, accountId: id, ownId: `own_${id}`,
    });
    const status = await f.service.accounts.dispatch({ command: 'accounts', action: 'getAccountStatus', accountRef: id });
    expect(status).toMatchObject({ connected: false, connectorState: 'CLOSED', hibernating: false, nextPollAt: null });
  }
  await f.service.accounts.slotScheduler.tick();
  expect(f.service.accounts.getWebRuntime('xhs_res')?.connector.resourceIdentity().open).toBe(false);
  expect(f.service.accounts.slotScheduler.summary()).toEqual({ activeResidentCount: 3, activeRotatingSlots: 0, hibernatingCount: 0 });
});

test('Group 2: 6 web accounts rotate fairly with cap=2, memory pressure cap=1, and preserve grants/cursors', async () => {
  const ctx = await setupSchema4Controller(1_000_000);
  const { controller, f } = ctx;
  const secondaryIds = ['xhs_r1', 'xhs_r2', 'bili_rot1', 'xhs_rot2', 'bili_rot3'] as const;
  for (const id of secondaryIds) {
    ctx.advance(1_000);
    const platform = id.startsWith('bili') ? BILIBILI_PLATFORM_ID : XIAOHONGSHU_PLATFORM_ID;
    await controller.dispatch({
      command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
      platform, connector: platform, accountId: id, ownId: `own_${id}`,
    });
  }
  for (const id of ['xhs_r1', 'bili_rot1', 'xhs_rot2', 'bili_rot3']) {
    const store = new EventStore(ctx.dbPath, false, undefined, id);
    cleanups.push(async () => store.close());
    const automation = new AutomationStore(store, ctx.getNow);
    automation.configureCollection({
      ownId: `own_${id}`, comments: false, inbox: true, commentIntervalMs: 120_000, dmIntervalMs: 120_000,
    });
    if (id === 'bili_rot1') {
      automation.grant('AUTO_REPLY', {
        ownId: 'own_bili_rot1', model: 'deepseek-chat', channels: ['DIRECT_MESSAGE'],
        modelLimit: 5, sendLimit: 5, expiresAt: null, futureOwnWorks: false, workIds: [],
        conversationIds: [], entireInbox: true, containsAny: [], excludesAny: [],
        instructions: 'Reply politely.', startHour: 0, endHour: 24,
      });
    }
  }

  let seq = 0;
  const observedOrder: string[] = [];
  const observeSpy = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId, index }) => {
    const id = accountId ?? DEFAULT_ACCOUNT_ID;
    observedOrder.push(`${id}:${index}`);
    if ((index ?? 0) > 0) return null;
    seq += 1;
    const ev = candidate({
      accountId: id, platformEventId: `msg-${id}-${seq}`, conversationId: `conv-${id}`,
      text: `Msg ${seq}`, occurredAt: new Date(ctx.getNow()).toISOString(),
    });
    return { ownId: `own_${id}`, scope: `conv-${id}`, evidenceId: `ev-${seq}`, events: [ev] };
  });
  cleanups.push(async () => observeSpy.mockRestore());

  // Tick 1 at t=1_005_000: cap=2 -> wakes first two rotating slots by accountId tie-break (bili_rot1, bili_rot3).
  await controller.slotScheduler.tick();
  expect(RESIDENT_AUTO_THRESHOLD).toBe(3);
  expect(DEFAULT_MAX_ROTATING_SLOTS).toBe(2);
  expect(controller.slotScheduler.summary()).toEqual({ activeResidentCount: 3, activeRotatingSlots: 2, hibernatingCount: 0 });
  expect(observedOrder).toEqual(['bili_rot1:0', 'bili_rot1:1', 'bili_rot3:0', 'bili_rot3:1']);

  // Advance 95s (>= MIN_RESIDENT_MS): bili_rot1 hibernates so queued xhs_rot2 wakes cleanly.
  ctx.advance(95_000);
  await controller.slotScheduler.tick();
  expect(controller.getWebRuntime('bili_rot1')?.connector.resourceIdentity().open).toBe(false);
  expect(controller.getWebRuntime('xhs_rot2')?.connector.resourceIdentity().open).toBe(true);
  expect(await controller.dispatch({ command: 'accounts', action: 'getAccountStatus', accountRef: 'bili_rot1' })).toMatchObject({
    connectorState: 'CLOSED', hibernating: true, nextPollAt: 1_125_000, autoReplyEnabled: true,
  });

  const cursorBefore = f.store.db.prepare("SELECT cursor_data FROM account_cursors WHERE account_id='bili_rot1' AND channel='DIRECT_MESSAGE'").pluck().get() as string;
  expect(cursorBefore).toBeTruthy();

  // Memory pressure shrinks rotating cap to 1; advancing past bili_rot1's nextPollAt (1_125_000) resumes via account_cursors.
  controller.slotScheduler.setMemoryPressureProvider(() => true);
  ctx.setNow(1_200_000);
  await controller.slotScheduler.tick();
  expect(controller.slotScheduler.summary().activeRotatingSlots).toBeLessThanOrEqual(MEMORY_PRESSURE_SLOT_CAP);
  expect(controller.slotScheduler.summary().hibernatingCount).toBeGreaterThanOrEqual(2);
  const countEvents = f.store.db.prepare("SELECT count(*) FROM inbound_events WHERE account_id='bili_rot1'").pluck().get() as number;
  expect(countEvents).toBe(2);
  const accountAfter = new AccountStore(f.store.db, ctx.getNow).getAccount('bili_rot1');
  expect(accountAfter?.autoReplyEnabled).toBe(true);
});

test('Group 3: 5-gate canHibernate rejects each of the 7 sub-conditions and allows when all clear', async () => {
  const f = await modelFixture();
  cleanups.push(() => f.close());
  const accountId = 'xhs_gate';
  await f.service.accounts.dispatch({
    command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, accountId, ownId: 'own_gate',
  });
  const accountStore = new EventStore(f.dbPath, false, undefined, accountId);
  cleanups.push(async () => accountStore.close());
  await migrateFollowups(accountStore, join(f.root, 'followup-backup.sqlite'));
  const occurredAt = new Date().toISOString();
  const ev = candidate({ accountId, platformEventId: 'gate-msg-1', conversationId: 'gate-conv-1', occurredAt });
  const [eventId] = accountStore.observe('DIRECT_MESSAGE', ev.conversationId!, [ev], 'own_gate', 'xhs', occurredAt, Date.now() - 10_000);
  expect(eventId).toBeTruthy();
  const draftId = randomUUID();
  accountStore.db.prepare("INSERT INTO reply_drafts (id,event_id,text,model,version,status) VALUES (?,?,'hi','mock',1,'APPROVED')").run(draftId, eventId);

  let now = 100_000;
  const scheduler = new BrowserSlotScheduler({ now: () => now });
  let isIdle = true, pollMs = MIN_ROTATING_INTERVAL_MS, hasDraft = false;
  const connector = {
    loginRecovery: false,
    manualRecoveryActive: false,
    resourceIdentity: () => ({ open: true, epoch: 1, mode: 'headless' as const, pageCount: 1 }),
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as unknown as PlatformConnector;
  const slot: ManagedWebSlot = {
    accountId, platformId: XIAOHONGSHU_PLATFORM_ID, connector, tier: 'ROTATING', maxIdleMs: MIN_RESOURCE_IDLE_MS,
    isIdle: () => isIdle,
    hasInFlightIntent: () => hasAccountPendingSendOrDraft(accountStore.db, accountId, 'intent'),
    hasUnsavedHumanDraft: async () => hasDraft || hasAccountPendingSendOrDraft(accountStore.db, accountId, 'draft'),
    pollIntervalMs: () => pollMs, nextDueAt: () => 0,
    runScheduledTurn: async () => {}, onWakeFailed: () => {},
  };
  scheduler.register(slot);

  expect(await scheduler.canHibernate(slot, now + MIN_RESIDENT_MS - 1)).toBe(false);
  now += MIN_RESIDENT_MS;
  expect(await scheduler.canHibernate(slot, now)).toBe(true);

  isIdle = false;
  expect(await scheduler.canHibernate(slot, now)).toBe(false);
  isIdle = true;

  const intentId = randomUUID();
  accountStore.db.prepare("INSERT INTO send_intents VALUES (?,?,?,?,?,?,'INTENT_RECORDED',?)")
    .run(intentId, eventId, draftId, targetKey(ev), 't', 'x', occurredAt);
  expect(await scheduler.canHibernate(slot, now)).toBe(false);
  accountStore.db.prepare("UPDATE send_intents SET status='CONFIRMED' WHERE id=?").run(intentId);

  const turnId = randomUUID();
  accountStore.db.prepare("INSERT INTO human_reply_turns (command_id,event_id,target_key,operator_id,input_digest,params,text,version,status,created_at) VALUES (?,?,?,'op','d','{}','hi',1,'INTENT_RECORDED',1)")
    .run(turnId, eventId, targetKey(ev));
  expect(await scheduler.canHibernate(slot, now)).toBe(false);
  accountStore.db.prepare("UPDATE human_reply_turns SET status='CONFIRMED' WHERE command_id=?").run(turnId);

  (connector as { loginRecovery: boolean }).loginRecovery = true;
  expect(await scheduler.canHibernate(slot, now)).toBe(false);
  (connector as { loginRecovery: boolean }).loginRecovery = false;
  (connector as { manualRecoveryActive: boolean }).manualRecoveryActive = true;
  expect(await scheduler.canHibernate(slot, now)).toBe(false);
  (connector as { manualRecoveryActive: boolean }).manualRecoveryActive = false;

  pollMs = 60_000;
  expect(await scheduler.canHibernate(slot, now)).toBe(false);
  pollMs = MIN_ROTATING_INTERVAL_MS;

  hasDraft = true;
  expect(await scheduler.canHibernate(slot, now)).toBe(false);
  hasDraft = false;
  accountStore.db.prepare('INSERT INTO human_reply_drafts VALUES (?,?,?,?,?,?)').run(eventId, randomUUID(), '未发送人工草稿', 1, 'op', now);
  expect(await scheduler.canHibernate(slot, now)).toBe(false);
  accountStore.db.prepare('DELETE FROM human_reply_drafts WHERE event_id=?').run(eventId);

  expect(await scheduler.canHibernate(slot, now)).toBe(true);
  await scheduler.tick();
  expect(connector.close).toHaveBeenCalledTimes(1);
});

test('Group 4: wake failure backoff yields slot immediately, emergencyStop freezes wake, invariants & crash recovery hold', async () => {
  let now = 500_000;
  const globalStops: string[] = [];
  const scheduler = new BrowserSlotScheduler({
    now: () => now, maxRotatingSlots: 1,
    onGlobalStop: code => globalStops.push(code),
  });
  const failSpy = vi.fn();
  const s2Ok = vi.fn();
  const a1 = makeFakeSlot('rot_a', { onTurn: () => { throw new Blocked('LOGIN_REQUIRED'); }, onFail: failSpy });
  const a2 = makeFakeSlot('rot_b', { onTurn: () => { s2Ok(); } });
  scheduler.register(a1.slot);
  scheduler.register(a2.slot);

  await scheduler.tick();
  expect(failSpy).toHaveBeenCalledWith('LOGIN_REQUIRED');
  expect(s2Ok).toHaveBeenCalledTimes(1);
  expect(scheduler.statusFor('rot_a')?.nextPollAt).toBeGreaterThan(now);

  const a3Turn = vi.fn();
  const a3 = makeFakeSlot('rot_c', { onTurn: a3Turn });
  scheduler.register(a3.slot);
  scheduler.setEmergencyStopped(true);
  await scheduler.tick();
  expect(a3Turn).not.toHaveBeenCalled();

  const f = await modelFixture();
  cleanups.push(() => f.close());
  f.service.accounts.configureWebOptions({ workerMode: 'synthetic' });
  await f.service.accounts.dispatch({
    command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, accountId: 'xhs_inv', ownId: 'own_inv',
  });
  const invStore = new EventStore(f.dbPath, false, undefined, 'xhs_inv');
  cleanups.push(async () => invStore.close());
  const automation = new AutomationStore(invStore, () => now);
  automation.configureCollection({ ownId: 'own_inv', comments: false, inbox: true, commentIntervalMs: 120_000, dmIntervalMs: 120_000 });
  const occurredAt = new Date(now).toISOString();
  const ev = candidate({ accountId: 'xhs_inv', platformEventId: 'inv-1', conversationId: 'inv-conv', occurredAt });
  const [evId] = invStore.observe('DIRECT_MESSAGE', ev.conversationId!, [ev], 'own_inv', 'xhs', occurredAt, now - 10_000);
  const draftId = randomUUID();
  invStore.db.prepare("INSERT INTO reply_drafts (id,event_id,text,model,version,status) VALUES (?,?,'draft','mock',1,'APPROVED')").run(draftId, evId);
  const intentId = randomUUID();
  invStore.db.prepare("INSERT INTO send_intents VALUES (?,?,?,?,?,?,'INTENT_RECORDED',?)")
    .run(intentId, evId, draftId, targetKey(ev), 't', 'x', occurredAt);
  invStore.db.prepare("UPDATE inbound_events SET status='INTENT_RECORDED' WHERE id=?").run(evId);

  const auth = new WorkbenchAuthority(invStore, () => now, 'xhs_inv');
  auth.recover();
  expect(invStore.db.prepare('SELECT status FROM send_intents WHERE id=?').pluck().get(intentId)).toBe('UNCERTAIN');
  expect(invStore.db.prepare('SELECT status FROM inbound_events WHERE id=?').pluck().get(evId)).toBe('UNCERTAIN');
  expect(globalStops).toEqual([]);
});

test('Group 5: OnlineKeeper short-circuits while host is hibernating and resumes when cleared', async () => {
  const f = await modelFixture();
  cleanups.push(() => f.close());
  let hibernating = true;
  const openSpy = vi.fn(async () => {});
  const host: OnlineKeeperHost = {
    store: f.store,
    authority: f.service.authority,
    browser: {
      accountId: DEFAULT_ACCOUNT_ID,
      loginRecovery: false,
      status: () => ({ state: 'CLOSED', mode: 'headless', version: null }),
      open: openSpy,
    } as unknown as PlatformConnector,
    getAutomation: () => new AutomationStore(f.store, () => Date.now()),
    isClosing: () => false,
    isHibernating: () => hibernating,
    onStopForGlobalFailure: () => {},
    onResumeAfterLogin: () => {},
    onOwnerReady: () => {},
    emit: () => {},
    track: () => {},
    errorCode: () => 'ERR',
  };
  const keeper = new OnlineKeeper(host);
  keeper.start();
  expect(openSpy).not.toHaveBeenCalled();

  hibernating = false;
  keeper.keepOnline();
  expect(openSpy).toHaveBeenCalledTimes(1);
});

test('Group 6: migrateToSchema4 preserves pre-existing account_resource_tier table and rows', async () => {
  const dir = privateTemp('tier-mig-');
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'main.sqlite');
  const store = new EventStore(dbPath, true);
  try {
    await migrateClient(store, join(dir, 'backup-s3.sqlite'));
    new ResourceTierStore(store.db, () => 123_456).save('xhs_pre', { tier: 'ROTATING', maxIdleMs: 120_000 });
    await expect(migrateToSchema4(store, join(dir, 'backup-s4.sqlite'))).resolves.toBe(true);
    expect(new ResourceTierStore(store.db).get('xhs_pre')).toMatchObject({
      accountId: 'xhs_pre', tier: 'ROTATING', maxIdleMs: 120_000, updatedAt: 123_456,
    });
  } finally {
    store.close();
  }
});

test('Group 7: register() during in-flight turn does not strand turning=true, and primary stays RESIDENT within cap', async () => {
  let now = 1_000_000;
  const sched = new BrowserSlotScheduler({ now: () => now, maxRotatingSlots: 1 });
  let releaseTurn!: () => void;
  const inTurn = new Promise<void>(resolve => { releaseTurn = resolve; });
  let turns = 0;
  const s1 = makeFakeSlot('rot_race', {
    onTurn: async () => { turns += 1; if (turns === 1) await inTurn; },
  });
  sched.register(s1.slot);
  const tickP = sched.tick();
  await Promise.resolve();

  const s1Updated = makeFakeSlot('rot_race', { maxIdleMs: 120_000, open: true, onTurn: async () => { turns += 1; } });
  s1Updated.setDueAt(now + 200_000);
  sched.register(s1Updated.slot);
  releaseTurn();
  await tickP;

  now += MIN_RESIDENT_MS;
  expect(await sched.canHibernate(s1Updated.slot, now)).toBe(true);
  now += 30_000;
  await sched.tick();
  expect(s1Updated.isOpen()).toBe(false);
  expect(sched.summary()).toEqual({ activeResidentCount: 0, activeRotatingSlots: 0, hibernatingCount: 1 });

  now = 1_500_000;
  s1Updated.setDueAt(now);
  await sched.tick();
  expect(turns).toBe(2);

  // End-to-end AccountController: disconnectAccount triggers syncAccountControllerSlots mid-turn, then switch back.
  const ctx = await setupSchema4Controller(2_000_000);
  for (const id of ['xhs_a', 'xhs_b', 'xhs_c']) {
    await ctx.controller.dispatch({
      command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
      platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, accountId: id, ownId: `own_${id}`,
    });
    const st = new EventStore(ctx.dbPath, false, undefined, id);
    cleanups.push(async () => st.close());
    new AutomationStore(st, ctx.getNow).configureCollection({
      ownId: `own_${id}`, comments: false, inbox: true, commentIntervalMs: 120_000, dmIntervalMs: 120_000,
    });
  }
  let releaseObs!: () => void;
  const obsGate = new Promise<void>(resolve => { releaseObs = resolve; });
  const obsSpy = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId }) => {
    if (accountId === 'xhs_c') await obsGate;
    return null;
  });
  cleanups.push(async () => obsSpy.mockRestore());

  const ctrlTick = ctx.controller.slotScheduler.tick();
  await new Promise(r => setTimeout(r, 20));
  await ctx.controller.dispatch({ command: 'accounts', action: 'disconnectAccount', commandId: randomUUID(), accountRef: 'xhs_a', confirmed: true });
  releaseObs();
  await ctrlTick;

  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save('xhs_c', { tier: 'ROTATING' });
  await ctx.controller.dispatch({
    command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, accountId: 'xhs_d', ownId: 'own_xhs_d',
  });
  const slotC = ctx.controller.slotScheduler.getSlot('xhs_c')!;
  ctx.advance(MIN_RESIDENT_MS);
  expect(await ctx.controller.slotScheduler.canHibernate(slotC, ctx.getNow())).toBe(true);

  // DEFAULT_ACCOUNT_ID stays RESIDENT and occupies 1 of 3 default slots even if overridden to ROTATING.
  const fiveWeb: AccountSummary[] = [
    makeSummary('xhs_1'), makeSummary('xhs_2'), makeSummary('xhs_3'),
    makeSummary('xhs_4'), makeSummary(DEFAULT_ACCOUNT_ID, DOUYIN_PLATFORM_ID),
  ];
  const tiers = resolveEffectiveResourceTiers(fiveWeb, new Map([[DEFAULT_ACCOUNT_ID, 'ROTATING']]));
  expect(tiers.get(DEFAULT_ACCOUNT_ID)).toBe('RESIDENT');
  expect([...tiers.values()].filter(t => t === 'RESIDENT')).toHaveLength(3);

  new ResourceTierStore(ctx.f.store.db, ctx.getNow).save(DEFAULT_ACCOUNT_ID, { tier: 'ROTATING' });
  syncAccountControllerSlots(ctx.controller.slotScheduler, ctx.f.store.db, ctx.getNow, ctx.f.service.browser, new Map([
    ['xhs_b', ctx.controller.getWebRuntime('xhs_b')!],
    ['xhs_c', ctx.controller.getWebRuntime('xhs_c')!],
    ['xhs_d', ctx.controller.getWebRuntime('xhs_d')!],
  ]));
  expect(ctx.controller.slotScheduler.getSlot(DEFAULT_ACCOUNT_ID)?.tier).toBe('RESIDENT');
  expect(ctx.controller.slotScheduler.summary().activeResidentCount).toBeLessThanOrEqual(RESIDENT_AUTO_THRESHOLD);
});

test('Group 8: farthest-nextDueAt eviction, abort/unregister guards, and close() error isolation', async () => {
  // 1) Evict slot with farthest nextDueAt first so soon-due slot stays open.
  let now = 1_000_000;
  const sched = new BrowserSlotScheduler({ now: () => now, maxRotatingSlots: 2 });
  const sSoon = makeFakeSlot('s_soon', { open: true });
  const sFar = makeFakeSlot('s_far', { open: true });
  const sWake = makeFakeSlot('s_wake', { open: false });
  sSoon.setDueAt(now + 120_000);
  sFar.setDueAt(now + 600_000);
  sched.register(sSoon.slot);
  sched.register(sFar.slot);
  sched.register(sWake.slot);
  now += MIN_RESIDENT_MS;
  sWake.setDueAt(now);
  await sched.tick();
  expect(sFar.isOpen()).toBe(false);
  expect(sSoon.isOpen()).toBe(true);
  expect(sWake.isOpen()).toBe(true);

  // 2) close() aborting an in-flight turn must not record onWakeFailed or emit onUpdated.
  const updated: string[] = [];
  const failSpy = vi.fn();
  const schedClose = new BrowserSlotScheduler({ now: () => now, onUpdated: id => updated.push(id) });
  let turnStarted!: () => void;
  const started = new Promise<void>(resolve => { turnStarted = resolve; });
  const sAbort = makeFakeSlot('s_abort', {
    onTurn: () => new Promise<void>((_res, rej) => {
      turnStarted();
      setTimeout(() => rej(new Blocked('ABORTED')), 20);
    }),
    onFail: failSpy,
  });
  schedClose.register(sAbort.slot);
  const t = schedClose.tick();
  await started;
  await schedClose.close();
  await t;
  expect(failSpy).not.toHaveBeenCalled();
  expect(updated).toEqual([]);

  // 3) unregister() during async canHibernate() must prevent connector.close() and onUpdated(), and close() throw is swallowed safely.
  const updatedUnreg: string[] = [];
  const schedUnreg = new BrowserSlotScheduler({ now: () => now, maxRotatingSlots: 2, onUpdated: id => updatedUnreg.push(id) });
  let releaseDraft!: (v: boolean) => void;
  const closeSpy = vi.fn(async () => {});
  const badCloseSpy = vi.fn(async () => { throw new Error('close boom'); });
  const unregSlot: ManagedWebSlot = {
    ...makeFakeSlot('s_unreg', { open: true }).slot,
    connector: {
      loginRecovery: false, manualRecoveryActive: false,
      resourceIdentity: () => ({ open: true, epoch: 1, mode: 'headless' as const, pageCount: 1 }),
      open: vi.fn(async () => {}), close: closeSpy,
    } as unknown as PlatformConnector,
    hasUnsavedHumanDraft: () => new Promise<boolean>(resolve => { releaseDraft = resolve; }),
  };
  const errCloseSlot: ManagedWebSlot = {
    ...makeFakeSlot('s_err_close', { open: true }).slot,
    connector: {
      loginRecovery: false, manualRecoveryActive: false,
      resourceIdentity: () => ({ open: true, epoch: 1, mode: 'headless' as const, pageCount: 1 }),
      open: vi.fn(async () => {}), close: badCloseSpy,
    } as unknown as PlatformConnector,
  };
  const nextWake = makeFakeSlot('s_next_wake', { open: false });
  (unregSlot as { nextDueAt: () => number }).nextDueAt = () => now + 500_000;
  (errCloseSlot as { nextDueAt: () => number }).nextDueAt = () => now + 400_000;
  schedUnreg.register(unregSlot);
  schedUnreg.register(errCloseSlot);
  schedUnreg.register(nextWake.slot);
  now += MIN_RESIDENT_MS;
  nextWake.setDueAt(now);
  const tickUnreg = schedUnreg.tick();
  await Promise.resolve();
  schedUnreg.unregister('s_unreg');
  releaseDraft(false);
  await expect(tickUnreg).resolves.toBeUndefined();
  expect(closeSpy).not.toHaveBeenCalled();
  expect(badCloseSpy).toHaveBeenCalledTimes(1);
  expect(updatedUnreg).not.toContain('s_unreg');
  expect(nextWake.isOpen()).toBe(true);
});

test('Group 9: createWebRuntimeSlot retains nextPollAt across in-flight register() replacement & RESIDENT close clears openedAt', async () => {
  // 1) In-flight register() replacement shares mutable state so nextPollAt is preserved (no 1s duplicate observe).
  const ctx = await setupSchema4Controller(5_000_000);
  await ctx.controller.dispatch({
    command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, accountId: 'xhs_adopt', ownId: 'own_adopt',
  });
  const st = new EventStore(ctx.dbPath, false, undefined, 'xhs_adopt');
  cleanups.push(async () => st.close());
  new AutomationStore(st, ctx.getNow).configureCollection({
    ownId: 'own_adopt', comments: true, inbox: false, commentIntervalMs: 120_000, dmIntervalMs: 120_000,
  });

  let observeCalls = 0;
  let releaseObserve!: () => void;
  let markEntered!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const gate = new Promise<void>(resolve => { releaseObserve = resolve; });
  const obsSpy = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId }) => {
    if (accountId === 'xhs_adopt') {
      observeCalls += 1;
      if (observeCalls === 1) { markEntered(); await gate; }
    }
    return null;
  });
  cleanups.push(async () => obsSpy.mockRestore());

  const runtime = ctx.controller.getWebRuntime('xhs_adopt')!;
  const sched = new BrowserSlotScheduler({ now: ctx.getNow, maxRotatingSlots: 2 });
  const slot1 = createWebRuntimeSlot(runtime.slotContext(), 'ROTATING', 180_000, ctx.getNow);
  sched.register(slot1);
  const tick1 = sched.tick();
  await entered;

  const slot2 = createWebRuntimeSlot(runtime.slotContext(), 'ROTATING', 240_000, ctx.getNow);
  sched.register(slot2);
  releaseObserve();
  await tick1;

  expect(observeCalls).toBe(1);
  expect(slot2.nextDueAt()).toBe(5_120_000);
  expect(sched.statusFor('xhs_adopt')).toEqual({ hibernating: false, nextPollAt: 5_120_000 });

  ctx.advance(1_000);
  await sched.tick();
  expect(observeCalls).toBe(1);

  // Explicit unregister + re-register must NOT inherit previous state.
  sched.unregister('xhs_adopt');
  const slot3 = createWebRuntimeSlot(runtime.slotContext(), 'ROTATING', 240_000, ctx.getNow);
  sched.register(slot3);
  expect(slot3.nextDueAt()).toBe(0);

  // 2) Closed RESIDENT connector switching directly to ROTATING via register() clears stale openedAt.
  let now = 1_300_000;
  let open = true;
  const schedTier = new BrowserSlotScheduler({ now: () => now });
  const makeSwitchSlot = (tier: 'RESIDENT' | 'ROTATING'): ManagedWebSlot => ({
    accountId: 'res_rot_switch', platformId: XIAOHONGSHU_PLATFORM_ID, tier, maxIdleMs: DEFAULT_MAX_IDLE_MS,
    connector: {
      loginRecovery: false, manualRecoveryActive: false,
      resourceIdentity: () => ({ open, epoch: 1, mode: 'headless' as const, pageCount: open ? 1 : 0 }),
      open: vi.fn(async () => { open = true; }), close: vi.fn(async () => { open = false; }),
    } as unknown as PlatformConnector,
    isIdle: () => true, hasUnsavedHumanDraft: async () => false,
    pollIntervalMs: () => MIN_ROTATING_INTERVAL_MS, nextDueAt: () => 0, hasInFlightIntent: () => false,
    runScheduledTurn: async () => {}, onWakeFailed: () => {},
  });
  schedTier.register(makeSwitchSlot('RESIDENT'));
  now = 1_400_000;
  open = false;
  const rotClosed = makeSwitchSlot('ROTATING');
  schedTier.register(rotClosed);
  expect(await schedTier.canHibernate(rotClosed, now)).toBe(false);

  open = true;
  const rotReopened = makeSwitchSlot('ROTATING');
  schedTier.register(rotReopened);
  expect(await schedTier.canHibernate(rotReopened, now)).toBe(false);
  now += MIN_RESIDENT_MS;
  expect(await schedTier.canHibernate(rotReopened, now)).toBe(true);
});
