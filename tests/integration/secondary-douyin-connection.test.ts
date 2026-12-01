import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, test, vi } from 'vitest';
import { BrowserService } from '../../src/app/browser-service.js';
import {
  dispatchTrustedServiceCommand,
  parseSidecarFrame,
  routeSidecarEnvelope,
  type SidecarCommand,
} from '../../src/app/protocol-v2-router.js';
import { ClientService } from '../../src/app/service.js';
import type { BrowserProfileOwner } from '../../src/browser/profile-owner.js';
import { initRuntime } from '../../src/config/runtime.js';
import {
  DEFAULT_ACCOUNT_ID,
  DOUYIN_PLATFORM_ID,
  XIAOHONGSHU_PLATFORM_ID,
} from '../../src/contracts/account.js';
import type { ProtocolScope } from '../../src/contracts/protocol-v2.js';
import { AccountStore } from '../../src/storage/account-store.js';
import { isEmergencyStopped, readEmergencyStop } from '../../src/storage/emergency-stop.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { EventStore } from '../../src/storage/store.js';
import { dmReplyMapping, observedMapping } from '../fixtures/observed-site.js';
import { mapping as legacySiteMapping } from '../fixtures/site.js';
import { candidate, privateTemp } from '../helpers.js';

const secret = 'ef'.repeat(32);
const globalScope: ProtocolScope = { kind: 'GLOBAL' };
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => {});
  }
  vi.restoreAllMocks();
});

interface MockCookie {
  name: string;
  value: string;
  expires?: number;
}

interface MockPageControls {
  url?: () => string;
  uid?: (profileDir?: string) => string | null;
  secUid?: (profileDir?: string) => string | null;
  blocked?: () => boolean;
  hasDomFiber?: boolean;
  omitWaitForFunction?: boolean;
  legacyDomMatch?: () => boolean;
}

function createMockDouyinPage(controls: MockPageControls = {}, profileDir?: string) {
  const getUrl = controls.url ?? (() => 'https://www.douyin.com/');
  const getUid = () => (controls.uid ? controls.uid(profileDir) : null);
  const getSecUid = () => (controls.secUid ? controls.secUid(profileDir) : 'self-sec');
  const isBlocked = controls.blocked ?? (() => false);
  const buildDomEnv = (selfAvatar?: string) => {
    const uid = getUid();
    const secUid = uid ? getSecUid() : null;
    const rawUrl = getUrl();
    const parsedUrl = rawUrl && rawUrl !== 'about:blank' ? new URL(rawUrl) : null;
    return {
      location: { origin: parsedUrl?.origin ?? '', href: rawUrl },
      performance: { timeOrigin: 1000 },
      innerWidth: 1280,
      innerHeight: 800,
      document: {
        title: isBlocked() ? '安全验证' : '抖音',
        querySelectorAll: (selector: string) => {
          if (selfAvatar && selector === selfAvatar && uid) {
            const el = {
              isConnected: true,
              getClientRects: () => [{ left: 0, top: 0, width: 10, height: 10 }],
            };
            Object.defineProperty(el, '__reactFiber$mock', {
              value: { return: { memoizedProps: { uid, secUid } } },
            });
            return [el];
          }
          return [];
        },
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
  };
  return {
    isClosed: () => false,
    url: () => getUrl(),
    locator: (selector: string) => {
      const matched = () => {
        if (controls.legacyDomMatch) return controls.legacyDomMatch();
        return Boolean(getUid());
      };
      return {
        count: async () => (matched() ? 1 : 0),
        isVisible: async () => matched(),
        elementHandle: async () => ({}),
        getAttribute: async () => (matched() ? getUid() : null),
        textContent: async () => (matched() && selector ? getUid() : null),
      };
    },
    ...(controls.omitWaitForFunction ? {} : {
      waitForFunction: vi.fn(async (fn: unknown, arg?: unknown) => {
        if (typeof fn !== 'function') return;
        const selfAvatar = (arg && typeof arg === 'object' && 'selector' in arg)
          ? (arg as { selector?: string }).selector
          : undefined;
        const ok = runInNewContext(`(${fn.toString()})`, buildDomEnv(selfAvatar))(arg);
        if (!ok) throw new Error('TimeoutError');
      }),
    }),
    evaluate: vi.fn(async (fn: unknown, input?: unknown) => {
      if (typeof fn === 'function' && fn.name === 'inspectRecoveryNavigation') {
        return { originMatches: true, empty: true };
      }
      if (typeof fn === 'function' && fn.name === 'hasVisibleSecurityComponent') {
        return isBlocked();
      }
      if (typeof fn === 'function' && fn.name === 'evaluateDouyinPageProbe') {
        const uid = getUid();
        const secUid = uid ? getSecUid() : null;
        if (controls.hasDomFiber) {
          const inputObj = (input ?? {}) as { selfAvatar?: string };
          return runInNewContext(`(${fn.toString()})`, buildDomEnv(inputObj.selfAvatar))(input);
        }
        return { uid, secUid, blocked: isBlocked() };
      }
      if (typeof fn === 'function' && fn.name === 'captureObserved') {
        const selfAvatar = (input as { mapping?: { selectors?: { selfAvatar?: string } } } | undefined)
          ?.mapping?.selectors?.selfAvatar;
        return runInNewContext(`(${fn.toString()})`, buildDomEnv(selfAvatar))(input);
      }
      return { empty: true };
    }),
  };
}

function createMockDouyinLaunch(options: {
  cookies?: () => MockCookie[];
  page?: MockPageControls;
  omitCookiesMethod?: boolean;
}) {
  const launches: boolean[] = [];
  const launch = (async (profileDir: string, headless: boolean) => {
    launches.push(headless);
    const dm = createMockDouyinPage(options.page, profileDir);
    const notification = createMockDouyinPage({ url: () => 'about:blank' });
    const context = {
      pages: () => [notification, dm],
      once: vi.fn(),
      close: vi.fn(async () => {}),
      ...(options.omitCookiesMethod ? {} : {
        cookies: vi.fn(async () => options.cookies?.() ?? []),
      }),
    };
    return {
      context,
      notification,
      dm,
      actor: { idle: true, run: <T>(fn: () => Promise<T>) => fn() },
      open: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      version: () => '130.0.0.0',
    } as unknown as BrowserProfileOwner;
  }) as typeof import('../../src/browser/profile-owner.js').BrowserProfileOwner.launch;
  return { launch, launches };
}

function createHarness(service: ClientService, token: string) {
  const context = {
    accounts: service.accounts,
    lifecycleCommandIds: new Map<string, string>(),
    dispatch: (body: SidecarCommand, scope?: ProtocolScope) => {
      if (body.command === 'connect' || body.command === 'disconnect') {
        throw new Error('Unexpected lifecycle command');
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

async function createBlankWorkspace(now = () => 1_760_000_000_000) {
  const root = privateTemp('sec-dy-conn-');
  await initRuntime(root);
  const dbPath = join(root, 'poc.sqlite');
  const store = new EventStore(dbPath, true, undefined, DEFAULT_ACCOUNT_ID);
  await migrateClient(store, join(root, 'backups', 'client-v2.sqlite'));
  await migrateAutomation(store, join(root, 'backups', 'automation.sqlite'));
  const service = new ClientService(store, new BrowserService(root), undefined, now);
  await service.loadSettings();
  const token = service.authority.issueSession();
  cleanups.push(async () => {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, dbPath, store, service, token };
}

async function registerSecondaryDouyin(
  request: ReturnType<typeof createHarness>['request'],
  accountId: string,
  ownId?: string,
) {
  const commandId = randomUUID();
  const reply = await request({
    command: 'accounts',
    action: 'registerAccount',
    commandId,
    accountId,
    platform: DOUYIN_PLATFORM_ID,
    connector: DOUYIN_PLATFORM_ID,
    displayLabel: `Douyin ${accountId}`,
    ...(ownId ? { ownId } : {}),
  }, globalScope, commandId);
  expect(reply).toMatchObject({ ok: true });
  return { kind: 'ACCOUNT', accountRef: accountId } satisfies ProtocolScope;
}

test('AccountStore.bindAccountOwnId enforces atomic binding, idempotency, drift rejection, and same-platform uniqueness', async () => {
  const clock = 1_760_000_123_000;
  const { root, store } = await createBlankWorkspace(() => clock);
  const accountStore = new AccountStore(store.db, () => clock, root);
  const dyA = accountStore.registerAccount({
    commandId: randomUUID(),
    platform: DOUYIN_PLATFORM_ID,
    connector: DOUYIN_PLATFORM_ID,
    accountId: 'acc_dy_a',
  });
  const dyB = accountStore.registerAccount({
    commandId: randomUUID(),
    platform: DOUYIN_PLATFORM_ID,
    connector: DOUYIN_PLATFORM_ID,
    accountId: 'acc_dy_b',
  });
  const xhsA = accountStore.registerAccount({
    commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    accountId: 'acc_xhs_a',
  });

  expect(() => accountStore.bindAccountOwnId(dyA.id, '   ')).toThrow('ACCOUNT_REQUIRED');
  expect(() => accountStore.bindAccountOwnId('missing_acc', '100')).toThrow('ACCOUNT_NOT_FOUND');

  const bound = accountStore.bindAccountOwnId(dyA.id, '100001');
  expect(bound.ownId).toBe('100001');
  expect(bound.updatedAt).toBe(new Date(clock).toISOString());

  // Idempotent on same ownId, throws ACCOUNT_CHANGED on different ownId without overwriting.
  expect(accountStore.bindAccountOwnId(dyA.id, '100001')).toEqual(bound);
  expect(() => accountStore.bindAccountOwnId(dyA.id, '999999')).toThrow('ACCOUNT_CHANGED');
  expect(accountStore.getAccount(dyA.id)?.ownId).toBe('100001');

  // Same platform collision throws ACCOUNT_IDENTITY_CONFLICT; cross-platform same ownId is allowed.
  expect(() => accountStore.bindAccountOwnId(dyB.id, '100001')).toThrow('ACCOUNT_IDENTITY_CONFLICT');
  expect(accountStore.getAccount(dyB.id)?.ownId).toBeNull();
  expect(accountStore.bindAccountOwnId(xhsA.id, '100001').ownId).toBe('100001');
});

test('1. calibrated secondary Douyin promotes to OPEN, connected:true, calibrated:true and binds ownId after login recovery and direct open', async () => {
  const { root, service, token } = await createBlankWorkspace();
  const mock = createMockDouyinLaunch({
    cookies: () => [{ name: 'sessionid', value: 'synthetic-cookie-a' }],
    page: { uid: () => '100', secUid: () => 'self-sec', hasDomFiber: true },
  });
  service.accounts.configureWebOptions({ workerMode: 'synthetic', douyinLaunch: mock.launch });
  const { request } = createHarness(service, token);

  const accountId = 'acc_dy_calibrated';
  const accountRoot = join(root, 'accounts', accountId);
  mkdirSync(accountRoot, { recursive: true });
  const dmMap = dmReplyMapping('https://www.douyin.com');
  dmMap.observation.environment = 'douyin';
  writeFileSync(join(accountRoot, 'dm-reply-mapping.json'), JSON.stringify(dmMap), 'utf8');

  const accScope = await registerSecondaryDouyin(request, accountId);

  expect(await request({
    command: 'browser', open: true, mode: 'headed', loginRecovery: true, manualVisible: true,
  }, accScope, randomUUID())).toMatchObject({
    ok: true,
    result: { browser: { mode: 'headed', state: 'MANUAL_VISIBLE', loginRecovery: true } },
  });
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({ ok: true, result: { connected: false, connectorState: 'MANUAL_VISIBLE', calibrated: true, ownId: null } });

  // Returning to background headless verifies Path A, binds ownId, and promotes to OPEN.
  expect(await request({ command: 'browser', open: true, mode: 'headless' }, accScope, randomUUID()))
    .toMatchObject({
      ok: true,
      result: {
        account: { id: accountId, identity: '100' },
        browser: { mode: 'headless', state: 'OPEN', loginRecovery: false },
        calibrated: true,
      },
    });
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({
      ok: true,
      result: { connected: true, connectorState: 'OPEN', calibrated: true, ownId: '100' },
    });
  expect(mock.launches).toEqual([false, true]);

  // Direct headless open on a calibrated account with live page UID promotes cleanly.
  const directId = 'acc_dy_direct_cal';
  const dmDirect = dmReplyMapping('https://www.douyin.com');
  dmDirect.observation.environment = 'douyin';
  dmDirect.observation.self = { uid: '10088', secUid: 'sec-10088' };
  const directMock = createMockDouyinLaunch({
    omitCookiesMethod: true,
    page: { uid: () => '10088', secUid: () => 'sec-10088', hasDomFiber: true },
  });
  const ws2 = await createBlankWorkspace();
  const ws2Dir = join(ws2.root, 'accounts', directId);
  mkdirSync(ws2Dir, { recursive: true });
  writeFileSync(join(ws2Dir, 'dm-reply-mapping.json'), JSON.stringify(dmDirect), 'utf8');
  ws2.service.accounts.configureWebOptions({ workerMode: 'synthetic', douyinLaunch: directMock.launch });
  const ws2Req = createHarness(ws2.service, ws2.token).request;
  const directScope = await registerSecondaryDouyin(ws2Req, directId);
  expect(await ws2Req({ command: 'browser', open: true, mode: 'headless' }, directScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'OPEN' }, calibrated: true, account: { id: directId, identity: '10088' } } });
  expect(await ws2Req({ command: 'accounts', action: 'getAccountStatus', accountRef: directId }, directScope))
    .toMatchObject({ ok: true, result: { connected: true, connectorState: 'OPEN', calibrated: true, ownId: '10088' } });

  // Path A without live page UID or without waitForFunction MUST NOT bind own_id or promote to OPEN.
  for (const variant of [
    { id: 'acc_dy_no_live_uid', page: { uid: () => null, hasDomFiber: true } },
    { id: 'acc_dy_no_wait_fn', page: { uid: () => '10088', secUid: () => 'sec-10088', hasDomFiber: true, omitWaitForFunction: true } },
  ]) {
    const wsMissing = await createBlankWorkspace();
    const missingDir = join(wsMissing.root, 'accounts', variant.id);
    mkdirSync(missingDir, { recursive: true });
    writeFileSync(join(missingDir, 'dm-reply-mapping.json'), JSON.stringify(dmDirect), 'utf8');
    const missingMock = createMockDouyinLaunch({
      cookies: () => [{ name: 'sessionid', value: 'synthetic-cookie-missing' }],
      page: variant.page,
    });
    wsMissing.service.accounts.configureWebOptions({ workerMode: 'synthetic', douyinLaunch: missingMock.launch });
    const missingReq = createHarness(wsMissing.service, wsMissing.token).request;
    const missingScope = await registerSecondaryDouyin(missingReq, variant.id);
    expect(await missingReq({ command: 'browser', open: true, mode: 'headless' }, missingScope, randomUUID()))
      .toMatchObject({ ok: true, result: { browser: { state: 'OPEN_IDENTITY_UNVERIFIED' }, calibrated: true } });
    expect(await missingReq({ command: 'accounts', action: 'getAccountStatus', accountRef: variant.id }, missingScope))
      .toMatchObject({ ok: true, result: { connected: false, connectorState: 'OPEN_UNVERIFIED', calibrated: true, ownId: null } });
    expect(wsMissing.service.accounts.storage?.getAccount(variant.id)?.ownId).toBeNull();
    expect(wsMissing.service.accounts.getWebRuntime(variant.id)?.connector.resourceIdentity().open).toBe(true);
  }

  // Legacy-only site-mapping.json in Path A requires DomAdapter.guard() confirmation before binding own_id.
  const wsLegacy = await createBlankWorkspace();
  const legacyId = 'acc_dy_legacy_only';
  const legacyDir = join(wsLegacy.root, 'accounts', legacyId);
  mkdirSync(legacyDir, { recursive: true });
  const legacyMap = legacySiteMapping('https://www.douyin.com');
  legacyMap.environment = 'douyin';
  legacyMap.ownId = '55001';
  writeFileSync(join(legacyDir, 'site-mapping.json'), JSON.stringify(legacyMap), 'utf8');
  let legacyDomVerified = false;
  const legacyMock = createMockDouyinLaunch({
    cookies: () => [{ name: 'sessionid', value: 'synthetic-cookie-legacy' }],
    page: { uid: () => '55001', legacyDomMatch: () => legacyDomVerified },
  });
  wsLegacy.service.accounts.configureWebOptions({ workerMode: 'synthetic', douyinLaunch: legacyMock.launch });
  const legacyReq = createHarness(wsLegacy.service, wsLegacy.token).request;
  const legacyScope = await registerSecondaryDouyin(legacyReq, legacyId);
  expect(await legacyReq({ command: 'browser', open: true, mode: 'headless' }, legacyScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'OPEN_IDENTITY_UNVERIFIED' } } });
  expect(wsLegacy.service.accounts.storage?.getAccount(legacyId)?.ownId).toBeNull();
  legacyDomVerified = true;
  expect(await legacyReq({ command: 'accounts', action: 'getAccountStatus', accountRef: legacyId }, legacyScope))
    .toMatchObject({ ok: true, result: { connected: true, connectorState: 'OPEN', calibrated: true, ownId: '55001' } });
});

test('2. Path B probes live fiber UID via runtimeRoot mapping: new UID stays calibrated:false & send-blocked, while matching UID safely reuses calibration', async () => {
  const baseMs = 1_760_000_000_000;
  const { root, dbPath, service, token } = await createBlankWorkspace(() => baseMs);
  const rootObs = { ...observedMapping('https://www.douyin.com'), environment: 'douyin' as const };
  const rootDm = dmReplyMapping('https://www.douyin.com');
  rootDm.observation.environment = 'douyin';
  writeFileSync(join(root, 'observation-mapping.json'), JSON.stringify(rootObs), 'utf8');
  writeFileSync(join(root, 'dm-reply-mapping.json'), JSON.stringify(rootDm), 'utf8');

  let activeUid = '200001';
  let activeSecUid = 'sec-200001';
  const mock = createMockDouyinLaunch({
    cookies: () => [{ name: 'sessionid', value: 'sess-path-b' }],
    page: { uid: () => activeUid, secUid: () => activeSecUid, hasDomFiber: true },
  });
  service.accounts.configureWebOptions({ workerMode: 'synthetic', douyinLaunch: mock.launch });
  const { request } = createHarness(service, token);

  const newUidAcc = 'acc_dy_new_uid';
  const newScope = await registerSecondaryDouyin(request, newUidAcc);
  expect(await request({ command: 'browser', open: true, mode: 'headless' }, newScope, randomUUID()))
    .toMatchObject({
      ok: true,
      result: {
        account: { id: newUidAcc, identity: '200001' },
        browser: { state: 'OPEN', mode: 'headless' },
        calibrated: false,
        mode: 'DRAFT_ONLY',
      },
    });
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: newUidAcc }, newScope))
    .toMatchObject({ ok: true, result: { connected: true, connectorState: 'OPEN', calibrated: false, ownId: '200001' } });
  expect(existsSync(join(root, 'accounts', newUidAcc, 'observation-mapping.json'))).toBe(false);
  expect(existsSync(join(root, 'accounts', newUidAcc, 'dm-reply-mapping.json'))).toBe(false);

  // Outbound sends MUST still be strictly blocked when calibrated:false.
  const secStore = new EventStore(dbPath, false, undefined, newUidAcc);
  cleanups.push(async () => { secStore.close(); });
  const ev = candidate({
    accountId: newUidAcc,
    platformEventId: 'path-b-msg-1',
    conversationId: 'conv-b-1',
    occurredAt: new Date(baseMs + 5_000).toISOString(),
  });
  const [eventId] = secStore.observe(
    'DIRECT_MESSAGE',
    ev.conversationId!,
    [ev],
    '200001',
    'fixture',
    new Date(baseMs + 10_000).toISOString(),
    baseMs,
  );
  expect(eventId).toBeTruthy();
  expect(await request({ command: 'setMode', mode: 'MANUAL' }, newScope, randomUUID()))
    .toMatchObject({ ok: true, result: { mode: 'DRAFT_ONLY', configuredMode: 'MANUAL' } });
  const selectionId = randomUUID();
  expect(await request({ command: 'selectTarget', eventId, selectionId }, newScope, randomUUID())).toMatchObject({ ok: true });
  const claimed = await request({ command: 'claimHuman', eventId, generation: 0 }, newScope, randomUUID()) as {
    ok: true; result: { generation: number };
  };
  expect(await request({
    command: 'saveDraft', eventId, generation: claimed.result.generation, expectedVersion: 0, text: '测试回复', suggestionId: null,
  }, newScope, randomUUID())).toMatchObject({ ok: true });
  const thread = (await request({ command: 'getThread', eventId }, newScope) as {
    ok: true; result: { draft: { id: string; version: number }; contextVersion: string };
  }).result;
  expect(await request({
    command: 'previewSend',
    params: {
      eventId, draftId: thread.draft.id, draftVersion: thread.draft.version,
      generation: claimed.result.generation, contextVersion: thread.contextVersion, selectionId, text: '测试回复',
    },
  }, newScope, randomUUID())).toMatchObject({ ok: false, error: 'MAPPING_REQUIRED' });
  const humanSendCmd = randomUUID();
  expect(await request({
    command: 'sendHumanReply',
    commandId: humanSendCmd,
    input: {
      eventId,
      generation: claimed.result.generation,
      expectedVersion: thread.draft.version,
      text: '测试回复',
      contextVersion: thread.contextVersion,
      selectionId,
      suggestionId: null,
    },
  }, newScope, humanSendCmd)).toMatchObject({ ok: true });
  await expect.poll(() => request({ command: 'getSendResult', commandId: humanSendCmd }, newScope))
    .toMatchObject({ ok: true, result: { status: 'FAILED_BEFORE_CLICK', reason: 'MAPPING_REQUIRED' } });
  await expect(service.accounts.getWebRuntime(newUidAcc)!.connector.adapter(ev)).rejects.toMatchObject({ code: 'MAPPING_REQUIRED' });

  // Same UID ('100' === rootObs.self.uid) safely reuses root mappings into accountRoot.
  activeUid = '100';
  activeSecUid = 'self-sec';
  const sameUidAcc = 'acc_dy_same_uid';
  const sameScope = await registerSecondaryDouyin(request, sameUidAcc);
  await service.accounts.getWebRuntime(sameUidAcc)!.connector.open('headless');
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: sameUidAcc }, sameScope))
    .toMatchObject({ ok: true, result: { connected: true, connectorState: 'OPEN', calibrated: true, ownId: '100' } });
  expect(existsSync(join(root, 'accounts', sameUidAcc, 'dm-reply-mapping.json'))).toBe(true);
});

test('3. probed UID mismatching bound ownId enforces per-account lock, rejects wrong/unverified resume, isolates other accounts, and recovers unbound/deleted primary only after live verification', async () => {
  const { root, store, service, token } = await createBlankWorkspace();
  const rootObs = { ...observedMapping('https://www.douyin.com'), environment: 'douyin' as const };
  writeFileSync(join(root, 'observation-mapping.json'), JSON.stringify(rootObs), 'utf8');

  let liveUid: string | null = '2002';
  let liveSecUid: string | null = 'sec-2002';
  let calLiveUid: string | null = '2002';
  let calLiveSecUid: string | null = 'sec-2002';
  const mock = createMockDouyinLaunch({
    cookies: () => [{ name: 'sessionid', value: 'sess-mismatch' }],
    page: {
      uid: profileDir => (profileDir?.includes('acc_dy_cal_mismatch') ? calLiveUid : liveUid),
      secUid: profileDir => (profileDir?.includes('acc_dy_cal_mismatch') ? calLiveSecUid : liveSecUid),
      hasDomFiber: true,
    },
  });
  service.accounts.configureWebOptions({ workerMode: 'synthetic', douyinLaunch: mock.launch });
  const { request } = createHarness(service, token);

  const accountId = 'acc_dy_mismatch';
  const accScope = await registerSecondaryDouyin(request, accountId, '1001');
  expect(await request({ command: 'browser', open: true, mode: 'headless' }, accScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'ACCOUNT_CHANGED' } } });
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({ ok: true, result: { connected: false, connectorState: 'ACCOUNT_CHANGED', ownId: '1001', calibrated: false } });
  expect(service.accounts.storage?.getAccount(accountId)?.ownId).toBe('1001');
  const mismatchRuntime = service.accounts.getWebRuntime(accountId)!;
  expect(mismatchRuntime.connector.resourceIdentity().open).toBe(true);
  expect(await mismatchRuntime.connector.refreshIdentity('DIRECT_MESSAGE')).toBeNull();
  expect(isEmergencyStopped(store)).toBe(true);
  expect(readEmergencyStop(store)).toMatchObject({ reason: 'ACCOUNT_CHANGED', source: 'CONNECTION' });
  await expect(mismatchRuntime.connector.adapter(candidate({ accountId }))).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });

  // Resume MUST reject while still on wrong UID or unverified page, keeping global stop locked.
  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: false, error: 'ACCOUNT_CHANGED' });
  expect(isEmergencyStopped(store)).toBe(true);
  liveUid = null;
  liveSecUid = null;
  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: false, error: 'ACCOUNT_NOT_VERIFIED' });
  expect(isEmergencyStopped(store)).toBe(true);

  // Switching live page back to original UID MUST NOT self-heal via getAccountStatus / getStatus or close+reopen.
  liveUid = '1001';
  liveSecUid = 'self-sec';
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({ ok: true, result: { connected: false, connectorState: 'ACCOUNT_CHANGED', ownId: '1001' } });
  expect(await request({ command: 'getStatus' }, accScope))
    .toMatchObject({ ok: true, result: { browser: { state: 'ACCOUNT_CHANGED' } } });
  expect(await request({ command: 'browser', open: false, mode: 'headless' }, accScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'CLOSED' } } });
  expect(await request({ command: 'browser', open: true, mode: 'headless' }, accScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'ACCOUNT_CHANGED' } } });
  expect(isEmergencyStopped(store)).toBe(true);

  // With primary unbound (no own_id), explicit resume verifies this secondary account and lifts global stop directly.
  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: true, result: { paused: false, browser: { state: 'OPEN' } } });
  expect(isEmergencyStopped(store)).toBe(false);
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({ ok: true, result: { connected: true, connectorState: 'OPEN', ownId: '1001' } });

  // Prior MANUAL_EMERGENCY_STOP + Path A mismatch writes per-account lock and blocks sibling resume until fixed.
  expect(await request({ command: 'emergencyStop' }, globalScope, randomUUID())).toMatchObject({ ok: true });
  calLiveUid = '2002';
  calLiveSecUid = 'sec-2002';
  const calMismatchId = 'acc_dy_cal_mismatch';
  const calDir = join(root, 'accounts', calMismatchId);
  mkdirSync(calDir, { recursive: true });
  const dmMap = dmReplyMapping('https://www.douyin.com');
  dmMap.observation.environment = 'douyin';
  writeFileSync(join(calDir, 'dm-reply-mapping.json'), JSON.stringify(dmMap), 'utf8');
  const calScope = await registerSecondaryDouyin(request, calMismatchId);
  await service.accounts.getWebRuntime(calMismatchId)!.connector.open('headless');
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: calMismatchId }, calScope))
    .toMatchObject({ ok: true, result: { connected: false, connectorState: 'ACCOUNT_CHANGED', ownId: null } });
  expect(service.accounts.storage?.getAccount(calMismatchId)?.ownId).toBeNull();
  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: false, error: 'ACCOUNT_CHANGED' });
  expect(isEmergencyStopped(store)).toBe(true);

  // Verified calMismatchId resume clears its per-account lock and lifts global stop.
  calLiveUid = '100';
  calLiveSecUid = 'self-sec';
  expect(await request({ command: 'resume', eventId: null }, calScope, randomUUID()))
    .toMatchObject({ ok: true, result: { paused: false, browser: { state: 'OPEN' } } });
  expect(isEmergencyStopped(store)).toBe(false);
  expect(service.accounts.storage?.getAccount(calMismatchId)?.ownId).toBe('100');

  // Deleting bound primary account_001 also lets verified secondary resume recover cleanly.
  const wsDel = await createBlankWorkspace();
  wsDel.store.bindAccount(DEFAULT_ACCOUNT_ID, '999');
  let delLiveUid = '2002';
  const delMock = createMockDouyinLaunch({
    cookies: () => [{ name: 'sessionid', value: 'sess-del' }],
    page: { uid: () => delLiveUid, secUid: () => (delLiveUid === '1001' ? 'self-sec' : 'sec-2002'), hasDomFiber: true },
  });
  wsDel.service.accounts.configureWebOptions({ workerMode: 'synthetic', douyinLaunch: delMock.launch });
  const delReq = createHarness(wsDel.service, wsDel.token).request;
  writeFileSync(join(wsDel.root, 'observation-mapping.json'), JSON.stringify(rootObs), 'utf8');
  const delSecScope = await registerSecondaryDouyin(delReq, 'acc_dy_del', '1001');
  expect(await delReq({
    command: 'accounts', action: 'deleteAccount', accountRef: DEFAULT_ACCOUNT_ID, confirmed: true, commandId: randomUUID(),
  }, { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID })).toMatchObject({ ok: true });
  expect(await delReq({ command: 'browser', open: true, mode: 'headless' }, delSecScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'ACCOUNT_CHANGED' } } });
  expect(await delReq({ command: 'resume', eventId: null }, delSecScope, randomUUID()))
    .toMatchObject({ ok: false, error: 'ACCOUNT_CHANGED' });
  delLiveUid = '1001';
  expect(await delReq({ command: 'resume', eventId: null }, delSecScope, randomUUID()))
    .toMatchObject({ ok: true, result: { paused: false, browser: { state: 'OPEN' } } });
  expect(isEmergencyStopped(wsDel.store)).toBe(false);
});

test('4. probed UID colliding with another same-platform account refuses binding with ACCOUNT_IDENTITY_CONFLICT and connected:false', async () => {
  const { root, store, service, token } = await createBlankWorkspace();
  store.bindAccount(DEFAULT_ACCOUNT_ID, '3003');
  const rootObs = { ...observedMapping('https://www.douyin.com'), environment: 'douyin' as const, self: { uid: '3003', secUid: 'sec-3003' } };
  const rootDm = dmReplyMapping('https://www.douyin.com');
  rootDm.observation.environment = 'douyin';
  rootDm.observation.self = { uid: '3003', secUid: 'sec-3003' };
  writeFileSync(join(root, 'observation-mapping.json'), JSON.stringify(rootObs), 'utf8');
  writeFileSync(join(root, 'dm-reply-mapping.json'), JSON.stringify(rootDm), 'utf8');

  const mock = createMockDouyinLaunch({
    cookies: () => [{ name: 'sessionid', value: 'sess-conflict' }],
    page: { uid: () => '3003', secUid: () => 'sec-3003', hasDomFiber: true },
  });
  service.accounts.configureWebOptions({ workerMode: 'synthetic', douyinLaunch: mock.launch });
  const { request } = createHarness(service, token);

  const conflictAcc = 'acc_dy_conflict';
  const conflictScope = await registerSecondaryDouyin(request, conflictAcc);
  await service.accounts.getWebRuntime(conflictAcc)!.connector.open('headless');

  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: conflictAcc }, conflictScope))
    .toMatchObject({
      ok: true,
      result: { connected: false, connectorState: 'ACCOUNT_IDENTITY_CONFLICT', ownId: null, calibrated: false },
    });
  expect(isEmergencyStopped(store)).toBe(false);
  const conflictRuntime = service.accounts.getWebRuntime(conflictAcc)!;
  expect(conflictRuntime.connector.resourceIdentity().open).toBe(true);
  expect(await conflictRuntime.connector.refreshIdentity('DIRECT_MESSAGE')).toBeNull();
  expect(service.accounts.storage?.getAccount(conflictAcc)?.ownId).toBeNull();
  expect(existsSync(join(root, 'accounts', conflictAcc, 'dm-reply-mapping.json'))).toBe(false);
  await expect(conflictRuntime.connector.adapter(candidate({ accountId: conflictAcc }))).rejects.toMatchObject({ code: 'ACCOUNT_IDENTITY_CONFLICT' });
});

test('5. blank isolated workspace (Path C) connects without ownId on valid Douyin session cookie, blocks unauthenticated/captcha states, and preserves primary OPEN_IDENTITY_UNVERIFIED', async () => {
  const { service, token } = await createBlankWorkspace();
  let cookies: MockCookie[] = [];
  let pageBlocked = false;
  let pageUrl = 'https://www.douyin.com/';
  const mock = createMockDouyinLaunch({
    cookies: () => cookies,
    page: { url: () => pageUrl, blocked: () => pageBlocked },
  });
  service.accounts.configureWebOptions({ workerMode: 'synthetic', douyinLaunch: mock.launch });
  const { request } = createHarness(service, token);

  const accountId = 'acc_dy_blank';
  const accScope = await registerSecondaryDouyin(request, accountId);

  // Open headless without login cookie -> OPEN_UNVERIFIED, connected:false.
  await service.accounts.getWebRuntime(accountId)!.connector.open('headless');
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({ ok: true, result: { connected: false, connectorState: 'OPEN_UNVERIFIED', calibrated: false, ownId: null } });

  // Login cookie present + clean page -> connected:true, connectorState:'OPEN', calibrated:false, ownId:null.
  cookies = [{ name: 'sessionid_ss', value: 'synthetic-douyin-session-ss' }];
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({ ok: true, result: { connected: true, connectorState: 'OPEN', calibrated: false, ownId: null } });
  expect(await request({ command: 'getStatus' }, accScope))
    .toMatchObject({
      ok: true,
      result: {
        account: null,
        calibrated: false,
        mode: 'DRAFT_ONLY',
        browser: { state: 'OPEN', mode: 'headless' },
        capabilities: [
          { channel: 'COMMENT_NOTIFICATION', state: 'SEND_REVIEW_ONLY', reason: 'CAPABILITY_UNVERIFIED' },
          { channel: 'DIRECT_MESSAGE', state: 'SEND_REVIEW_ONLY', reason: 'CAPABILITY_UNVERIFIED' },
        ],
      },
    });
  expect(service.accounts.storage?.getAccount(accountId)?.ownId).toBeNull();
  await expect(service.accounts.getWebRuntime(accountId)!.connector.adapter(
    candidate({ accountId }),
  )).rejects.toMatchObject({ code: 'MAPPING_REQUIRED' });

  // Security challenge / login page blocks promotion even when cookie exists.
  pageBlocked = true;
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({ ok: true, result: { connected: false, connectorState: 'OPEN_UNVERIFIED', calibrated: false, ownId: null } });
  pageBlocked = false;
  pageUrl = 'https://www.douyin.com/login';
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({ ok: true, result: { connected: false, connectorState: 'OPEN_UNVERIFIED', calibrated: false, ownId: null } });

  // Empty-value cookie stays unverified.
  pageUrl = 'https://www.douyin.com/';
  cookies = [{ name: 'sessionid', value: '   ' }];
  expect(await request({ command: 'accounts', action: 'getAccountStatus', accountRef: accountId }, accScope))
    .toMatchObject({ ok: true, result: { connected: false, connectorState: 'OPEN_UNVERIFIED', calibrated: false, ownId: null } });

  // Primary account_001 preserves its legacy OPEN_IDENTITY_UNVERIFIED state semantics and identity refresh.
  const primaryRoot = privateTemp('sec-dy-primary-');
  const dmPrimary = dmReplyMapping('https://www.douyin.com');
  dmPrimary.observation.environment = 'douyin';
  writeFileSync(join(primaryRoot, 'dm-reply-mapping.json'), JSON.stringify(dmPrimary), 'utf8');
  const primaryBrowser = new BrowserService(primaryRoot, mock.launch);
  cleanups.push(async () => {
    await primaryBrowser.close();
    await rm(primaryRoot, { recursive: true, force: true });
  });
  cookies = [{ name: 'sessionid', value: 'synthetic-primary-cookie' }];
  await primaryBrowser.open('headless');
  expect(primaryBrowser.status()).toMatchObject({ state: 'OPEN_IDENTITY_UNVERIFIED', mode: 'headless' });
  expect(await primaryBrowser.refreshIdentity('DIRECT_MESSAGE')).not.toBeNull();
});

test('6. STARTING phase keeps resourceIdentity().open false and blocks secondary refreshIdentity from pre-attesting SEND_AVAILABLE', async () => {
  const secRoot = privateTemp('sec-dy-starting-');
  const dmMap = dmReplyMapping('https://www.douyin.com');
  dmMap.observation.environment = 'douyin';
  writeFileSync(join(secRoot, 'dm-reply-mapping.json'), JSON.stringify(dmMap), 'utf8');
  let releaseOpen!: () => void;
  const openGate = new Promise<void>(resolve => { releaseOpen = resolve; });
  let enteredOpen!: () => void;
  const openEntered = new Promise<void>(resolve => { enteredOpen = resolve; });
  const gatingLaunch = (async (_profileDir: string, _headless: boolean) => {
    const dm = createMockDouyinPage({ uid: () => '100', secUid: () => 'self-sec', hasDomFiber: true });
    const notification = createMockDouyinPage({ url: () => 'about:blank' });
    return {
      context: { pages: () => [notification, dm], once: vi.fn(), close: vi.fn(async () => {}), cookies: vi.fn(async () => [{ name: 'sessionid', value: 'sess-start' }]) },
      notification,
      dm,
      actor: { idle: true, run: <T>(fn: () => Promise<T>) => fn() },
      open: vi.fn(async () => { enteredOpen(); await openGate; }),
      close: vi.fn(async () => {}),
      version: () => '130.0.0.0',
    } as unknown as BrowserProfileOwner;
  }) as typeof import('../../src/browser/profile-owner.js').BrowserProfileOwner.launch;
  const secBrowser = new BrowserService(secRoot, gatingLaunch, 'acc_dy_starting');
  cleanups.push(async () => {
    releaseOpen();
    await secBrowser.close().catch(() => {});
    await rm(secRoot, { recursive: true, force: true });
  });
  const openingPromise = secBrowser.open('headless');
  await openEntered;
  expect(secBrowser.status().state).toBe('STARTING');
  expect(secBrowser.resourceIdentity().open).toBe(false);
  expect(await secBrowser.refreshIdentity('DIRECT_MESSAGE')).toBeNull();
  releaseOpen();
  await openingPromise;
  expect(secBrowser.status().state).toBe('OPEN');
  expect(secBrowser.resourceIdentity().open).toBe(true);
  expect(await secBrowser.refreshIdentity('DIRECT_MESSAGE')).not.toBeNull();
});
