import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { BrowserService } from '../../src/app/browser-service.js';
import { isAllowedWorkerLoginUrl } from '../../src/config/web-platform-mapping.js';
import { AccountStore } from '../../src/storage/account-store.js';
import { MediaAssetStore } from '../../src/storage/media-asset-store.js';
import {
  dispatchTrustedServiceCommand,
  parseSidecarFrame,
  routeSidecarEnvelope,
  type SidecarCommand,
} from '../../src/app/protocol-v2-router.js';
import { ClientService } from '../../src/app/service.js';
import { initRuntime } from '../../src/config/runtime.js';
import {
  DEFAULT_ACCOUNT_ID,
  DOUYIN_PLATFORM_ID,
  XIAOHONGSHU_PLATFORM_ID,
} from '../../src/contracts/account.js';
import type { ProtocolScope } from '../../src/contracts/protocol-v2.js';
import { eventBinding, targetKey } from '../../src/core/contracts.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { EventStore } from '../../src/storage/store.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { candidate, privateTemp } from '../helpers.js';
import { modelFixture } from '../model-provider-helpers.js';

const secret = 'ab'.repeat(32);
const globalScope: ProtocolScope = { kind: 'GLOBAL' };
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => {});
  }
});

function createHarness(service: ClientService, token: string) {
  const context = {
    accounts: service.accounts,
    lifecycleCommandIds: new Map<string, string>(),
    dispatch: (body: SidecarCommand, scope?: ProtocolScope) => {
      if (body.command === 'connect' || body.command === 'disconnect') {
        throw new Error('Unexpected runtime lifecycle command');
      }
      return dispatchTrustedServiceCommand(service, token, body, scope);
    },
  };
  const request = async (body: unknown, scope?: ProtocolScope, commandId?: string) => {
    const parsed = parseSidecarFrame(
      JSON.stringify({ protocol: 2, requestId: randomUUID(), secret, body, scope, commandId }),
      secret,
    );
    if (parsed.kind !== 'request') throw new Error('Expected parsed request');
    return routeSidecarEnvelope(parsed.envelope, context);
  };
  return { request };
}

async function createBlankService(options?: { seedCalibrationFile?: boolean; seedLegacyEvent?: boolean }) {
  const root = privateTemp('acct-life-');
  await initRuntime(root);
  if (options?.seedCalibrationFile) {
    writeFileSync(join(root, 'observation-mapping.json'), '{}', 'utf8');
  }
  const dbPath = join(root, 'poc.sqlite');
  const store = new EventStore(dbPath, true, undefined, DEFAULT_ACCOUNT_ID);
  await migrateClient(store, join(root, 'backups', 'client-v2.sqlite'));
  await migrateAutomation(store, join(root, 'backups', 'automation.sqlite'));
  if (options?.seedLegacyEvent) {
    const ev = candidate();
    store.observe('DIRECT_MESSAGE', ev.conversationId!, [ev], 'own-1', 'fixture');
  }
  const service = new ClientService(store, new BrowserService(root));
  await service.loadSettings();
  const token = service.authority.issueSession();
  cleanups.push(async () => {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, dbPath, store, service, token };
}

test('blank workspace initializes with zero accounts while legacy calibration or data preserves account_001', async () => {
  const blank = await createBlankService();
  expect(blank.service.accounts.storage?.listAccounts()).toEqual([]);
  const blankReq = createHarness(blank.service, blank.token).request;
  expect(await blankReq({ command: 'accounts', action: 'listAccounts' }, globalScope)).toMatchObject({
    ok: true,
    result: { accounts: [] },
  });

  const withCalibration = await createBlankService({ seedCalibrationFile: true });
  expect(withCalibration.service.accounts.storage?.listAccounts().map(a => a.id)).toEqual([DEFAULT_ACCOUNT_ID]);

  const withData = await createBlankService({ seedLegacyEvent: true });
  expect(withData.service.accounts.storage?.listAccounts().map(a => a.id)).toEqual([DEFAULT_ACCOUNT_ID]);
});

test('personal Douyin secondary account isolates profile, supports headed login recovery, and switches back to headless', async () => {
  const { root, service, token } = await createBlankService();
  const launches: boolean[] = [];
  const fakePage = () => ({
    evaluate: vi.fn(async () => ({ empty: true })),
    isClosed: () => false,
    url: () => 'https://www.douyin.com/',
  });
  const fakeOwner = () => ({
    context: {
      pages: () => [],
      once: vi.fn(),
      close: vi.fn(async () => {}),
    },
    notification: fakePage(),
    dm: fakePage(),
    actor: {
      idle: true,
      run: <T>(fn: () => Promise<T>) => fn(),
    },
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    version: () => '130.0.0.0',
  });
  service.accounts.configureWebOptions({
    workerMode: 'synthetic',
    douyinLaunch: (async (_profileDir: string, headless: boolean) => {
      launches.push(headless);
      return fakeOwner() as never;
    }) as never,
  });

  const { request } = createHarness(service, token);
  const commandId = randomUUID();
  const accountId = `account_${commandId}`;
  const created = await request({
    command: 'accounts',
    action: 'registerAccount',
    commandId,
    accountId,
    platform: DOUYIN_PLATFORM_ID,
    connector: DOUYIN_PLATFORM_ID,
    displayLabel: '个人抖音业务号',
    profileRef: `profiles/${accountId}`,
  }, globalScope, commandId);
  expect(created).toMatchObject({
    ok: true,
    result: {
      id: accountId,
      platform: DOUYIN_PLATFORM_ID,
      connector: DOUYIN_PLATFORM_ID,
      capabilities: { loginRecovery: true, channels: ['COMMENT_NOTIFICATION', 'DIRECT_MESSAGE'] },
    },
  });

  const runtime = service.accounts.getWebRuntime(accountId)!;
  expect(runtime).toBeDefined();
  expect(runtime.profileDir.toLowerCase()).toBe(join(root, 'profiles', accountId).toLowerCase());

  const accScope: ProtocolScope = { kind: 'ACCOUNT', accountRef: accountId };
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope)).toMatchObject({
    ok: true,
    result: { connected: false, connectorState: 'CLOSED', calibrated: false },
  });

  expect(await request({
    command: 'browser',
    open: true,
    mode: 'headed',
    loginRecovery: true,
    manualVisible: true,
  }, accScope, randomUUID())).toMatchObject({
    ok: true,
    result: { browser: { mode: 'headed', state: 'MANUAL_VISIBLE', loginRecovery: true } },
  });
  expect(launches).toEqual([false]);
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope)).toMatchObject({
    ok: true,
    result: { connected: false, connectorState: 'MANUAL_VISIBLE', calibrated: false },
  });

  expect(await request({ command: 'browser', open: true, mode: 'headless' }, accScope, randomUUID())).toMatchObject({
    ok: true,
    result: { browser: { mode: 'headless', loginRecovery: false } },
  });
  expect(launches).toEqual([false, true]);
});

test('worker headed login validates entryUrl, blocks observe/send actions during login recovery, and recovers on headless', async () => {
  const root = privateTemp('worker-login-');
  const profileDir = join(root, 'profiles', 'account_xhs_1');
  await mkdir(profileDir, { recursive: true });
  const host = new BrowserWorkerHost({
    profileDir,
    accountRoot: join(root, 'accounts', 'account_xhs_1'),
    platformId: XIAOHONGSHU_PLATFORM_ID,
    mode: 'synthetic',
    allowFixture: true,
  });
  cleanups.push(async () => {
    await host.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  await host.start();
  await expect(host.open({ mode: 'headed', entryUrl: 'https://evil.example.com/' })).rejects.toThrow('INVALID_ORIGIN');

  const opened = await host.open({ mode: 'headed', entryUrl: 'https://www.xiaohongshu.com/' });
  expect(opened).toMatchObject({ state: 'OPEN', browserMode: 'headed' });
  expect(await host.status()).toMatchObject({ state: 'OPEN', browserMode: 'headed' });

  await expect(host.observe({ accountId: 'account_xhs_1', source: 'dm', index: 0 })).rejects.toThrow('LOGIN_RECOVERY_IN_PROGRESS');
  await expect(host.identity('DIRECT_MESSAGE', 'own-1')).rejects.toThrow('LOGIN_RECOVERY_IN_PROGRESS');
  await expect(host.inspectTarget()).rejects.toThrow('LOGIN_RECOVERY_IN_PROGRESS');
  await expect(host.prepareSend('0'.repeat(64))).rejects.toThrow('LOGIN_RECOVERY_IN_PROGRESS');

  const ev = candidate({ accountId: 'account_xhs_1' });
  await expect(host.verifyExisting({
    target: { handleId: randomUUID(), event: ev, ownId: 'own-1' },
    text: 'hello',
    notBefore: new Date().toISOString(),
  })).rejects.toThrow('LOGIN_RECOVERY_IN_PROGRESS');

  const recovered = await host.open({ mode: 'headless' });
  expect(recovered).toMatchObject({ state: 'OPEN', browserMode: 'headless' });
  expect(await host.identity('DIRECT_MESSAGE', 'own-1')).toMatchObject({ ownId: 'own-1', browserVersion: 'mock' });
});

test('secondary Xiaohongshu login recovery transitions through LOGIN_RECOVERY via WebAccountRuntime', async () => {
  const { service, token } = await createBlankService();
  service.accounts.configureWebOptions({ workerMode: 'synthetic', allowFixture: true });
  const { request } = createHarness(service, token);
  const commandId = randomUUID();
  const accountId = `account_${commandId}`;
  await request({
    command: 'accounts',
    action: 'registerAccount',
    commandId,
    accountId,
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    displayLabel: '小红书测试号',
  }, globalScope, commandId);

  const accScope: ProtocolScope = { kind: 'ACCOUNT', accountRef: accountId };
  expect(await request({
    command: 'browser',
    open: true,
    mode: 'headed',
    loginRecovery: true,
    manualVisible: true,
  }, accScope, randomUUID())).toMatchObject({
    ok: true,
    result: { browser: { state: 'OPEN_UNVERIFIED', mode: 'headed', loginRecovery: true } },
  });
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope)).toMatchObject({
    ok: true,
    result: { connected: false, connectorState: 'LOGIN_RECOVERY', calibrated: false },
  });
  expect(await request({ command: 'browser', open: true, mode: 'headless' }, accScope, randomUUID())).toMatchObject({
    ok: true,
    result: { browser: { mode: 'headless' } },
  });
});

test('deleteAccount enforces safety guards, replays idempotently, cleans files, preserves audit, and prevents primary resurrection', async () => {
  const f = await modelFixture();
  cleanups.push(() => f.close());
  const { db } = f.store;
  const { request } = createHarness(f.service, f.token);

  f.service.accounts.configureWebOptions({ workerMode: 'synthetic', allowFixture: true });
  const cmdId = randomUUID();
  const secondaryId = `account_${cmdId}`;
  await request({
    command: 'accounts',
    action: 'registerAccount',
    commandId: cmdId,
    accountId: secondaryId,
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    displayLabel: '待删除小红书号',
    profileRef: `profiles/${secondaryId}`,
  }, globalScope, cmdId);

  const secondaryScope: ProtocolScope = { kind: 'ACCOUNT', accountRef: secondaryId };
  const ev = candidate({ accountId: secondaryId, platformEventId: 'del-msg-1' });
  const evId = randomUUID();
  const draftId = randomUUID();
  const intentId = randomUUID();
  db.prepare(`INSERT INTO inbound_events (id,account_id,channel,source_key,scope,target_key,binding,payload,status)
    VALUES (?,?,?,?,?,?,?,?,'INTENT_RECORDED')`).run(
    evId, secondaryId, ev.channel, ev.platformEventId, ev.conversationId, targetKey(ev), eventBinding(ev), JSON.stringify(ev),
  );
  db.prepare(`INSERT INTO reply_drafts (id,event_id,text,model,version,status) VALUES (?,?,'Hi','mock',1,'APPROVED')`)
    .run(draftId, evId);
  db.prepare(`INSERT INTO send_intents VALUES (?,?,?,?,?,?,'UNCERTAIN',?)`)
    .run(intentId, evId, draftId, targetKey(ev), 'Hi', '2026-11-28T00:00:00.000Z', 'hash-1');

  // Unconfirmed command rejected by schema; unresolved send blocks physical delete cleanly.
  expect(await request({
    command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: secondaryId, confirmed: false,
  }, secondaryScope)).toMatchObject({ ok: false, error: 'INVALID_COMMAND' });
  expect(await request({
    command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: secondaryId, confirmed: true,
  }, secondaryScope)).toMatchObject({ ok: false, error: 'ACCOUNT_DELETE_BLOCKED_UNRESOLVED_SEND' });

  // Mark intent confirmed so secondary deletion can test busy guard + clean physical delete.
  db.prepare("UPDATE send_intents SET status='CONFIRMED' WHERE id=?").run(intentId);
  const webRuntime = f.service.accounts.getWebRuntime(secondaryId)!;
  const idleSpy = vi.spyOn(webRuntime, 'isIdle').mockReturnValueOnce(false);
  const busyDeleteCmd = randomUUID();
  expect(await request({
    command: 'accounts', action: 'deleteAccount', commandId: busyDeleteCmd, accountRef: secondaryId, confirmed: true,
  }, secondaryScope)).toMatchObject({ ok: false, error: 'ACCOUNT_DELETE_BUSY' });
  idleSpy.mockRestore();

  // Seed secondary local dirs & media asset to verify filesystem purge and primary DB preservation.
  const secDir = join(f.root, 'accounts', secondaryId);
  const secProfile = join(f.root, 'profiles', secondaryId);
  const secAvatar = join(f.root, 'avatars', secondaryId);
  const mediaName = `${randomUUID()}.png`;
  const mediaDir = join(f.root, 'media-assets');
  mkdirSync(secDir, { recursive: true });
  mkdirSync(secProfile, { recursive: true });
  mkdirSync(secAvatar, { recursive: true });
  mkdirSync(mediaDir, { recursive: true });
  writeFileSync(join(secProfile, 'marker.txt'), 'sec');
  writeFileSync(join(secAvatar, 'avatar.png'), 'sec');
  writeFileSync(join(mediaDir, mediaName), 'img');
  db.exec(`CREATE TABLE IF NOT EXISTS local_media_assets (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, mime_type TEXT NOT NULL,
    bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, file_name TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT`);
  db.prepare('INSERT INTO local_media_assets VALUES (?,?,?,?,?,?,?,?)')
    .run(randomUUID(), secondaryId, 'sample.png', 'image/png', 3, 'a'.repeat(64), mediaName, 1);

  const deleteCmd = randomUUID();
  const deleted = await request({
    command: 'accounts', action: 'deleteAccount', commandId: deleteCmd, accountRef: secondaryId, confirmed: true,
  }, secondaryScope);
  expect(deleted).toMatchObject({ ok: true, result: { id: secondaryId } });

  // Idempotent replay with same commandId returns original summary without error.
  expect(await request({
    command: 'accounts', action: 'deleteAccount', commandId: deleteCmd, accountRef: secondaryId, confirmed: true,
  }, secondaryScope)).toMatchObject({ ok: true, result: { id: secondaryId } });

  expect(f.service.accounts.storage?.getAccount(secondaryId)).toBeNull();
  expect(f.service.accounts.getWebRuntime(secondaryId)).toBeUndefined();
  expect(db.prepare('SELECT count(*) FROM inbound_events WHERE account_id=?').pluck().get(secondaryId)).toBe(0);
  expect(db.prepare('SELECT count(*) FROM inbound_events WHERE account_id=?').pluck().get(DEFAULT_ACCOUNT_ID)).toBe(1);
  expect(db.prepare("SELECT count(*) FROM audit_events WHERE event_type='ACCOUNT_DELETED' AND entity_id=?").pluck().get(secondaryId)).toBe(1);
  expect(db.pragma('foreign_key_check')).toEqual([]);
  expect(existsSync(secDir)).toBe(false);
  expect(existsSync(secProfile)).toBe(false);
  expect(existsSync(secAvatar)).toBe(false);
  expect(existsSync(join(mediaDir, mediaName))).toBe(false);
  expect(existsSync(f.dbPath)).toBe(true);

  // Now delete primary account_001 even when emergency_stopped=1 and calibration file exists; it must not resurrect on restart.
  mkdirSync(join(f.root, 'profile'), { recursive: true });
  writeFileSync(join(f.root, 'profile', 'marker.txt'), 'primary');
  writeFileSync(join(f.root, 'observation-mapping.json'), '{}');
  db.prepare("UPDATE automation_state SET emergency_stopped=1, collection_json='{\"ownId\":\"own-1\"}' WHERE id=1").run();
  const primaryDeleteCmd = randomUUID();
  const primaryScope: ProtocolScope = { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID };
  expect(await request({
    command: 'accounts', action: 'deleteAccount', commandId: primaryDeleteCmd, accountRef: DEFAULT_ACCOUNT_ID, confirmed: true,
  }, primaryScope)).toMatchObject({ ok: true, result: { id: DEFAULT_ACCOUNT_ID } });
  expect(f.service.accounts.storage?.listAccounts()).toEqual([]);
  expect(existsSync(join(f.root, 'profile'))).toBe(false);
  expect(db.prepare('SELECT emergency_stopped, collection_json FROM automation_state WHERE id=1').get())
    .toEqual({ emergency_stopped: 1, collection_json: 'null' });

  const restarted = await f.start();
  try {
    expect(restarted.service.accounts.storage?.listAccounts()).toEqual([]);
  } finally {
    await restarted.service.close();
  }
});

test('R1 guards: URL scheme, profile overlap, FK savepoint rollback, live parent session, secondary-only restart, avatar sha256, and close recovery', async () => {
  expect(isAllowedWorkerLoginUrl(XIAOHONGSHU_PLATFORM_ID, 'blob:https://www.xiaohongshu.com/test')).toBe(false);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://www.douyin.com/')).toBe(true);

  const blank = await createBlankService();
  let closeCb: (() => void) | undefined;
  const fakePage = () => ({
    evaluate: vi.fn(async () => ({ empty: true })),
    isClosed: () => false,
    url: () => 'https://www.douyin.com/',
  });
  blank.service.accounts.configureWebOptions({
    workerMode: 'synthetic',
    douyinLaunch: (async () => ({
      context: {
        pages: () => [],
        once: (_ev: string, fn: () => void) => { closeCb = fn; },
        close: vi.fn(async () => {}),
      },
      notification: fakePage(),
      dm: fakePage(),
      actor: { idle: true, run: <T>(fn: () => Promise<T>) => fn() },
      open: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      version: () => '130.0.0.0',
    }) as never) as never,
  });

  const { request } = createHarness(blank.service, blank.token);
  const cmdA = randomUUID();
  const idA = `account_${cmdA}`;
  expect(await request({
    command: 'accounts', action: 'registerAccount', commandId: cmdA, accountId: idA,
    platform: DOUYIN_PLATFORM_ID, connector: DOUYIN_PLATFORM_ID, displayLabel: 'Dy-A', profileRef: 'profiles/parentA',
  }, globalScope, cmdA)).toMatchObject({ ok: true });

  // Nested subprofile overlaps parentA and is rejected.
  const cmdB = randomUUID();
  expect(await request({
    command: 'accounts', action: 'registerAccount', commandId: cmdB, accountId: `account_${cmdB}`,
    platform: DOUYIN_PLATFORM_ID, connector: DOUYIN_PLATFORM_ID, displayLabel: 'Dy-B', profileRef: 'profiles/parentA/sub',
  }, globalScope, cmdB)).toMatchObject({ ok: false, error: 'ACCOUNT_PROFILE_CONFLICT' });

  // Manual Edge close on secondary Douyin clears loginRecovery/mode cleanly.
  const scopeA: ProtocolScope = { kind: 'ACCOUNT', accountRef: idA };
  expect(await request({
    command: 'browser', open: true, mode: 'headed', loginRecovery: true, manualVisible: true,
  }, scopeA, randomUUID())).toMatchObject({ ok: true, result: { browser: { mode: 'headed', loginRecovery: true } } });
  closeCb?.();
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: idA }, scopeA))
    .toMatchObject({ ok: true, result: { connectorState: 'CLOSED', connected: false } });
  expect(await request({
    command: 'browser', open: true, mode: 'headed', loginRecovery: true, manualVisible: true,
  }, scopeA, randomUUID())).toMatchObject({ ok: true });

  // SHA-256 avatar cache cleanup + registerCommand replay after deleteAccount.
  const shaAvatarDir = join(blank.root, 'avatars', createHash('sha256').update(idA).digest('hex'));
  mkdirSync(shaAvatarDir, { recursive: true });
  writeFileSync(join(shaAvatarDir, 'cached.png'), 'avatar');
  expect(await request({
    command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: idA, confirmed: true,
  }, scopeA)).toMatchObject({ ok: true, result: { id: idA } });
  expect(existsSync(shaAvatarDir)).toBe(false);
  expect(await request({
    command: 'accounts', action: 'registerAccount', commandId: cmdA, accountId: idA,
    platform: DOUYIN_PLATFORM_ID, connector: DOUYIN_PLATFORM_ID, displayLabel: 'Dy-A', profileRef: 'profiles/parentA',
  }, globalScope, cmdA)).toMatchObject({ ok: true, result: { id: idA } });

  // Secondary-only workspace receiving inbound_events does not create account_001 on restart or via bindAccount.
  const cmdSec = randomUUID();
  const secId = `account_${cmdSec}`;
  await request({
    command: 'accounts', action: 'registerAccount', commandId: cmdSec, accountId: secId,
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, displayLabel: 'XhsOnly',
  }, globalScope, cmdSec);
  const ev = candidate({ accountId: secId, platformEventId: 'sec-only-1' });
  blank.store.db.prepare(`INSERT INTO inbound_events (id,account_id,channel,source_key,scope,target_key,binding,payload,status)
    VALUES (?,?,?,?,?,?,?,?,'NEW')`).run(
    randomUUID(), secId, ev.channel, ev.platformEventId, ev.conversationId, targetKey(ev), eventBinding(ev), JSON.stringify(ev),
  );
  expect(() => blank.store.bindAccount(DEFAULT_ACCOUNT_ID, 'own-x')).toThrow('ACCOUNT_NOT_FOUND');

  // Re-open with bootstrapModelProviders (mocked via ClientService + bootstrap) -> must not resurrect account_001.
  const restartedSecondaryOnly = await createBlankService();
  const cmdS2 = randomUUID();
  const s2Id = `account_${cmdS2}`;
  const req2 = createHarness(restartedSecondaryOnly.service, restartedSecondaryOnly.token).request;
  await req2({
    command: 'accounts', action: 'registerAccount', commandId: cmdS2, accountId: s2Id,
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, displayLabel: 'Xhs2',
  }, globalScope, cmdS2);
  restartedSecondaryOnly.store.db.prepare(`INSERT INTO inbound_events (id,account_id,channel,source_key,scope,target_key,binding,payload,status)
    VALUES (?,?,?,?,?,?,?,?,'NEW')`).run(
    randomUUID(), s2Id, ev.channel, 'sec-only-2', ev.conversationId, targetKey(ev), eventBinding(ev), JSON.stringify(ev),
  );
  const bootstrapMod = await import('../../src/app/service-bootstrap.js');
  const { AutomationStore } = await import('../../src/storage/automation-store.js');
  const bootAuto = new AutomationStore(restartedSecondaryOnly.store, () => Date.now(), DEFAULT_ACCOUNT_ID);
  bootAuto.initialize(Date.now());
  await bootstrapMod.bootstrapModelProviders(bootAuto, restartedSecondaryOnly.root, fetch, () => {});
  expect(new AccountStore(restartedSecondaryOnly.store.db, Date.now, restartedSecondaryOnly.root).listAccounts().map(a => a.id))
    .toEqual([s2Id]);

  // FK check failure rolls back deleteAccount cleanly via savepoint.
  restartedSecondaryOnly.store.db.pragma('foreign_keys = OFF');
  restartedSecondaryOnly.store.db.exec(`CREATE TABLE IF NOT EXISTS orphan_fk_guard (
    id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE
  ) STRICT`);
  restartedSecondaryOnly.store.db.prepare('INSERT INTO orphan_fk_guard VALUES (?, ?)').run('row-1', 'missing-account');
  restartedSecondaryOnly.store.db.pragma('foreign_keys = ON');
  const accStore = new AccountStore(restartedSecondaryOnly.store.db, Date.now, restartedSecondaryOnly.root);
  expect(() => accStore.deleteAccount({ commandId: randomUUID(), accountRef: s2Id, confirmed: true }))
    .toThrow('ACCOUNT_DELETE_INTEGRITY_FAILED');
  expect(accStore.getAccount(s2Id)).not.toBeNull();
  expect(restartedSecondaryOnly.store.db.prepare("SELECT count(*) FROM audit_events WHERE event_type='ACCOUNT_DELETED' AND entity_id=?").pluck().get(s2Id)).toBe(0);
});

test('deleting primary account_001 keeps desktop parent session alive and blocks active media upload deletion races', async () => {
  const f = await modelFixture();
  cleanups.push(() => f.close());
  const { request } = createHarness(f.service, f.token);
  const cmdXhs = randomUUID();
  const xhsId = `account_${cmdXhs}`;
  await request({
    command: 'accounts', action: 'registerAccount', commandId: cmdXhs, accountId: xhsId,
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, displayLabel: 'SecXhs',
  }, globalScope, cmdXhs);

  // Active media upload blocks deletion.
  const mediaStore = new MediaAssetStore(f.store.db, DEFAULT_ACCOUNT_ID, f.root);
  const upload = await mediaStore.startUpload({ name: 'a.png', mimeType: 'image/png', bytes: 8, sha256: 'a'.repeat(64) });
  expect(await request({
    command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: DEFAULT_ACCOUNT_ID, confirmed: true,
  }, { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID })).toMatchObject({ ok: false, error: 'ACCOUNT_DELETE_BUSY' });
  await mediaStore.appendUploadChunk({ uploadId: upload.uploadId, index: 0, data: 'invalid-size-drop' }).catch(() => {});

  // Deleting account_001 keeps live desktop parent token active and blocks primary resurrection.
  expect(await request({
    command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: DEFAULT_ACCOUNT_ID, confirmed: true,
  }, { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID })).toMatchObject({ ok: true, result: { id: DEFAULT_ACCOUNT_ID } });
  expect(await request({ command: 'accounts', action: 'listAccounts' }, globalScope))
    .toMatchObject({ ok: true, result: { accounts: [{ id: xhsId }] } });
  expect(await request({ command: 'getStatus' }, { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID }))
    .toMatchObject({ ok: true });
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: xhsId }, { kind: 'ACCOUNT', accountRef: xhsId }))
    .toMatchObject({ ok: true });
  expect(await request({ command: 'syncInbox' }, { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID }, randomUUID()))
    .toMatchObject({ ok: false, error: 'ACCOUNT_NOT_FOUND' });
  expect(() => f.store.bindAccount(DEFAULT_ACCOUNT_ID, 'resurrected')).toThrow('ACCOUNT_NOT_FOUND');
});

test('R2 guards: failed media save never leaks upload lock and cleanup manifest write errors still remove targets', async () => {
  const { root, service, token } = await createBlankService();
  const { request } = createHarness(service, token);
  const cmdId = randomUUID();
  const secId = `account_${cmdId}`;
  await request({
    command: 'accounts', action: 'registerAccount', commandId: cmdId, accountId: secId,
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, displayLabel: 'MediaCleanup',
  }, globalScope, cmdId);

  // Force ensureMediaDir failure by placing a regular file at media-assets before save() with a real 1x1 PNG.
  writeFileSync(join(root, 'media-assets'), 'not-a-dir');
  const secScope: ProtocolScope = { kind: 'ACCOUNT', accountRef: secId };
  const brokenMedia = new MediaAssetStore(service.accounts.storage!.db, secId, root);
  const validPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await expect(brokenMedia.save({ name: 'x.png', base64: validPngBase64 })).rejects.toThrow();
  await rm(join(root, 'media-assets'), { force: true });

  // Place an unwritable directory named pending-account-cleanups.json so manifest persistence fails; direct cleanup must still run.
  const secProfile = join(root, 'profiles', secId);
  mkdirSync(secProfile, { recursive: true });
  writeFileSync(join(secProfile, 'marker.txt'), 'ok');
  mkdirSync(join(root, 'pending-account-cleanups.json'), { recursive: true });

  const deleted = await request({
    command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: secId, confirmed: true,
  }, secScope);
  expect(deleted).toMatchObject({ ok: true, result: { id: secId } });
  expect(existsSync(secProfile)).toBe(false);
});
