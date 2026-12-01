import { writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, test, vi } from 'vitest';
import { BrowserService } from '../../src/app/browser-service.js';
import { isAccountChangedEmergencyStopped } from '../../src/app/douyin-account-identity.js';
import {
  dispatchTrustedServiceCommand,
  parseSidecarFrame,
  routeSidecarEnvelope,
  type SidecarCommand,
} from '../../src/app/protocol-v2-router.js';
import { ClientService } from '../../src/app/service.js';
import type { BrowserProfileOwner } from '../../src/browser/profile-owner.js';
import { initRuntime } from '../../src/config/runtime.js';
import { DEFAULT_ACCOUNT_ID, DOUYIN_PLATFORM_ID } from '../../src/contracts/account.js';
import type { ProtocolScope } from '../../src/contracts/protocol-v2.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { isEmergencyStopped } from '../../src/storage/emergency-stop.js';
import { EventStore } from '../../src/storage/store.js';
import { observedMapping } from '../fixtures/observed-site.js';
import { privateTemp } from '../helpers.js';

const secret = 'ab'.repeat(32);
const globalScope: ProtocolScope = { kind: 'GLOBAL' };
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
  vi.restoreAllMocks();
});

function createMockLaunch(controls: {
  cookies?: () => { name: string; value: string }[];
  uid?: () => string | null;
  secUid?: () => string | null;
  blocked?: () => boolean;
  url?: () => string;
  failEvaluate?: () => boolean;
  onOpen?: () => Promise<void>;
}) {
  const makePage = (pageUrl: () => string) => ({
    isClosed: () => false,
    url: () => pageUrl(),
    evaluate: vi.fn(async (fn: unknown, input?: unknown) => {
      if (controls.failEvaluate?.()) {
        throw new Error('Execution context was destroyed');
      }
      if (typeof fn === 'function' && fn.name === 'evaluateDouyinPageProbe') {
        const uid = controls.uid?.() ?? null;
        const secUid = uid ? (controls.secUid?.() ?? 'self-sec') : null;
        const env = {
          document: {
            title: controls.blocked?.() ? '安全验证' : '抖音',
            querySelectorAll: (selector: string) => {
              const target = (input as { selfAvatar?: string } | undefined)?.selfAvatar;
              if (target && selector === target && uid) {
                const el = { isConnected: true, getClientRects: () => [{ left: 0, top: 0, width: 10, height: 10 }] };
                Object.defineProperty(el, '__reactFiber$mock', { value: { return: { memoizedProps: { uid, secUid } } } });
                return [el];
              }
              return [];
            },
          },
          getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
        };
        return runInNewContext(`(${fn.toString()})`, env)(input);
      }
      return { empty: true };
    }),
  });
  return (async () => {
    const dm = makePage(controls.url ?? (() => 'https://www.douyin.com/'));
    const notification = makePage(() => 'about:blank');
    return {
      context: {
        pages: () => [notification, dm],
        once: vi.fn(),
        close: vi.fn(async () => {}),
        cookies: vi.fn(async () => controls.cookies?.() ?? []),
      },
      notification,
      dm,
      actor: { idle: true, run: <T>(fn: () => Promise<T>) => fn() },
      open: vi.fn(async () => { await controls.onOpen?.(); }),
      close: vi.fn(async () => {}),
      version: () => '130.0.0.0',
    } as unknown as BrowserProfileOwner;
  }) as typeof import('../../src/browser/profile-owner.js').BrowserProfileOwner.launch;
}

async function createWorkspace() {
  const root = privateTemp('sec-dy-resume-');
  await initRuntime(root);
  const dbPath = join(root, 'poc.sqlite');
  const store = new EventStore(dbPath, true, undefined, DEFAULT_ACCOUNT_ID);
  await migrateClient(store, join(root, 'backups', 'client-v2.sqlite'));
  await migrateAutomation(store, join(root, 'backups', 'automation.sqlite'));
  const service = new ClientService(store, new BrowserService(root));
  await service.loadSettings();
  const token = service.authority.issueSession();
  cleanups.push(async () => {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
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
    const parsed = parseSidecarFrame(JSON.stringify({ protocol: 2, requestId: randomUUID(), secret, body, scope, commandId }), secret);
    if (parsed.kind !== 'request') throw new Error('Expected parsed request');
    return routeSidecarEnvelope(parsed.envelope, context);
  };
  return { root, store, service, request };
}

async function registerDy(request: Awaited<ReturnType<typeof createWorkspace>>['request'], accountId: string, ownId?: string) {
  const commandId = randomUUID();
  expect(await request({
    command: 'accounts',
    action: 'registerAccount',
    commandId,
    accountId,
    platform: DOUYIN_PLATFORM_ID,
    connector: DOUYIN_PLATFORM_ID,
    ...(ownId ? { ownId } : {}),
  }, globalScope, commandId)).toMatchObject({ ok: true });
  return { kind: 'ACCOUNT', accountRef: accountId } satisfies ProtocolScope;
}

test('1. unbound/deleted primary forces live browser verification even for un-locked secondary Path C before lifting shared stop', async () => {
  const { store, service, request } = await createWorkspace();
  let cookies: { name: string; value: string }[] = [];
  let blocked = false;
  service.accounts.configureWebOptions({
    workerMode: 'synthetic',
    douyinLaunch: createMockLaunch({ cookies: () => cookies, blocked: () => blocked }),
  });

  const accScope = await registerDy(request, 'acc_dy_pathc_resume');
  expect(await request({ command: 'emergencyStop' }, globalScope, randomUUID())).toMatchObject({ ok: true });
  expect(isEmergencyStopped(store)).toBe(true);

  // Without a session cookie (even with closed browser), Path C cannot lift shared stop.
  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: false, error: 'ACCOUNT_NOT_VERIFIED' });
  expect(isEmergencyStopped(store)).toBe(true);

  // Security-blocked page with a session cookie also blocks resume.
  cookies = [{ name: 'sessionid', value: 'valid-path-c-cookie' }];
  blocked = true;
  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: false, error: 'ACCOUNT_NOT_VERIFIED' });
  expect(isEmergencyStopped(store)).toBe(true);

  // Clean live Path C page reaches OPEN and clears shared stop when primary is unbound.
  blocked = false;
  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: true, result: { paused: false, browser: { state: 'OPEN' } } });
  expect(isEmergencyStopped(store)).toBe(false);
});

test('2. primary account_001 resume cannot bypass active secondary ACCOUNT_IDENTITY_LOCKED', async () => {
  const { root, store, service, request } = await createWorkspace();
  store.bindAccount(DEFAULT_ACCOUNT_ID, '9001');
  writeFileSync(join(root, 'observation-mapping.json'), JSON.stringify({ ...observedMapping('https://www.douyin.com'), environment: 'douyin' }), 'utf8');

  let liveUid = '2002';
  service.accounts.configureWebOptions({
    workerMode: 'synthetic',
    douyinLaunch: createMockLaunch({
      cookies: () => [{ name: 'sessionid', value: 'sess-lock' }],
      uid: () => liveUid,
      secUid: () => (liveUid === '1001' ? 'self-sec' : 'sec-2002'),
    }),
  });

  const secScope = await registerDy(request, 'acc_dy_locked_sec', '1001');
  expect(await request({ command: 'browser', open: true, mode: 'headless' }, secScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'ACCOUNT_CHANGED' } } });
  expect(isEmergencyStopped(store)).toBe(true);

  const primarySpy = vi.spyOn(BrowserService.prototype, 'verifyEmergencyRecovery')
    .mockImplementation(async (_own, _sig, _check, complete) => { complete?.(); });
  try {
    expect(await request({ command: 'resume', eventId: null }, { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID }, randomUUID()))
      .toMatchObject({ ok: false, error: 'ACCOUNT_CHANGED' });
    expect(isEmergencyStopped(store)).toBe(true);

    // Once secondary returns to '1001' and passes its own resume check, primary resume also succeeds.
    liveUid = '1001';
    expect(await request({ command: 'resume', eventId: null }, secScope, randomUUID()))
      .toMatchObject({ ok: true, result: { paused: false, browser: { state: 'OPEN' } } });
    expect(isEmergencyStopped(store)).toBe(false);
  } finally {
    primarySpy.mockRestore();
  }
});

test('3. disconnecting or deleting a locked secondary account unblocks remaining accounts while retaining lock if reactivated', async () => {
  const { root, store, service, request } = await createWorkspace();
  writeFileSync(join(root, 'observation-mapping.json'), JSON.stringify({ ...observedMapping('https://www.douyin.com'), environment: 'douyin' }), 'utf8');

  let liveUid = '2002';
  service.accounts.configureWebOptions({
    workerMode: 'synthetic',
    douyinLaunch: createMockLaunch({
      cookies: () => [{ name: 'sessionid', value: 'sess-life' }],
      uid: () => liveUid,
      secUid: () => (liveUid === '1001' ? 'self-sec' : 'sec-2002'),
    }),
  });

  const lockedId = 'acc_dy_disc_lock';
  const lockedScope = await registerDy(request, lockedId, '1001');
  const otherScope = await registerDy(request, 'acc_dy_other_ok');

  expect(await request({ command: 'browser', open: true, mode: 'headless' }, lockedScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'ACCOUNT_CHANGED' } } });
  expect(isEmergencyStopped(store)).toBe(true);

  // Disconnecting locked account stops it from blocking sibling recovery, but preserves its lock on reactivation.
  expect(await request({ command: 'accounts', action: 'disconnectAccount', accountRef: lockedId, confirmed: true, commandId: randomUUID() }, lockedScope))
    .toMatchObject({ ok: true, result: { status: 'DISCONNECTED' } });
  const secStore = new EventStore(join(root, 'poc.sqlite'), false, undefined, lockedId);
  cleanups.push(async () => { secStore.close(); });
  expect(isAccountChangedEmergencyStopped(secStore, lockedId)).toBe(true);

  // Sibling can open clean Path C and recover shared emergency stop.
  liveUid = '4004';
  expect(await request({ command: 'browser', open: true, mode: 'headless' }, otherScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'OPEN' } } });
  expect(await request({ command: 'resume', eventId: null }, otherScope, randomUUID()))
    .toMatchObject({ ok: true, result: { paused: false } });
  expect(isEmergencyStopped(store)).toBe(false);

  // Reactivating lockedId retains its single-account ACCOUNT_CHANGED lock until verified via resume.
  expect(await request({ command: 'accounts', action: 'reactivateAccount', accountRef: lockedId, confirmed: true, commandId: randomUUID() }, lockedScope))
    .toMatchObject({ ok: true, result: { status: 'ACTIVE' } });
  expect(await request({ command: 'browser', open: true, mode: 'headless' }, lockedScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'ACCOUNT_CHANGED' } } });
  expect(isAccountChangedEmergencyStopped(secStore, lockedId)).toBe(true);

  // Deleting the locked account directly also unblocks sibling recovery.
  expect(await request({ command: 'accounts', action: 'deleteAccount', accountRef: lockedId, confirmed: true, commandId: randomUUID() }, lockedScope))
    .toMatchObject({ ok: true });
  expect(await request({ command: 'resume', eventId: null }, otherScope, randomUUID()))
    .toMatchObject({ ok: true, result: { paused: false } });
  expect(isEmergencyStopped(store)).toBe(false);
});

test('4. Path C failing page.evaluate on all pages stays OPEN_IDENTITY_UNVERIFIED and cannot lift emergency stop', async () => {
  const { store, service, request } = await createWorkspace();
  let failEvaluate = true;
  service.accounts.configureWebOptions({
    workerMode: 'synthetic',
    douyinLaunch: createMockLaunch({
      cookies: () => [{ name: 'sessionid', value: 'valid-cookie-eval-fail' }],
      failEvaluate: () => failEvaluate,
    }),
  });
  const accScope = await registerDy(request, 'acc_dy_eval_fail');
  expect(await request({ command: 'browser', open: true, mode: 'headless' }, accScope, randomUUID()))
    .toMatchObject({ ok: true, result: { browser: { state: 'OPEN_IDENTITY_UNVERIFIED' } } });
  expect(await request({ command: 'emergencyStop' }, globalScope, randomUUID())).toMatchObject({ ok: true });

  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: false, error: 'ACCOUNT_NOT_VERIFIED' });
  expect(isEmergencyStopped(store)).toBe(true);

  failEvaluate = false;
  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: true, result: { paused: false, browser: { state: 'OPEN' } } });
  expect(isEmergencyStopped(store)).toBe(false);
});

test('5. resume during STARTING waits for opening completion before running live verification and rejects unverified pages', async () => {
  const { store, service, request } = await createWorkspace();
  let cookies: { name: string; value: string }[] = [];
  let releaseOpen!: () => void;
  const openGate = new Promise<void>(resolve => { releaseOpen = resolve; });
  let markOpenEntered!: () => void;
  const openEntered = new Promise<void>(resolve => { markOpenEntered = resolve; });
  service.accounts.configureWebOptions({
    workerMode: 'synthetic',
    douyinLaunch: createMockLaunch({
      cookies: () => cookies,
      onOpen: async () => {
        markOpenEntered();
        await openGate;
      },
    }),
  });
  const accScope = await registerDy(request, 'acc_dy_starting_resume');
  expect(await request({ command: 'emergencyStop' }, globalScope, randomUUID())).toMatchObject({ ok: true });

  const runtime = service.accounts.getWebRuntime('acc_dy_starting_resume')!;
  const opening = runtime.connector.open('headless');
  await openEntered;
  expect(runtime.connector.status().state).toBe('STARTING');

  let settled = false;
  const resumePromise = request({ command: 'resume', eventId: null }, accScope, randomUUID()).finally(() => {
    settled = true;
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(settled).toBe(false);
  expect(isEmergencyStopped(store)).toBe(true);

  releaseOpen();
  await opening;
  expect(await resumePromise).toMatchObject({ ok: false, error: 'ACCOUNT_NOT_VERIFIED' });
  expect(isEmergencyStopped(store)).toBe(true);

  cookies = [{ name: 'sessionid', value: 'valid-cookie-after-starting' }];
  expect(await request({ command: 'resume', eventId: null }, accScope, randomUUID()))
    .toMatchObject({ ok: true, result: { paused: false, browser: { state: 'OPEN' } } });
  expect(isEmergencyStopped(store)).toBe(false);
});
