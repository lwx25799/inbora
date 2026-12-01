import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DEFAULT_ACCOUNT_ID } from '../../src/contracts/account.js';
import {
  DOUYIN_PLATFORM_ID,
  getActiveWorkbenchAccount,
  onAccountContextChanged,
  request,
  setActiveWorkbenchAccount,
  syncRoutingStatus,
  type AccountSummary,
  type Status,
} from './api';
import {
  resolveFallbackWorkbenchAccount,
  useAccountAutoFocus,
  useAccountsDirectory,
  useWorkbenchAccountSwitcher,
} from './useAccountsDirectory';
import { useAuthSession } from './useAuthSession';
import { resolveWebChannelPresentation } from './web-channel-status';

const invokeMock = vi.fn<(command: string, args: unknown) => Promise<unknown>>();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args: unknown) => invokeMock(command, args),
}));

interface HookBox {
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useRef: <T>(initial: T) => { current: T };
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => T;
  useEffect: (fn: () => (() => void) | void, deps?: readonly unknown[]) => void;
}
let activeHooks: HookBox | undefined;

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) =>
      activeHooks ? activeHooks.useState(initial) : actual.useState(initial),
    useRef: <T,>(initial: T) =>
      activeHooks ? activeHooks.useRef(initial) : actual.useRef(initial),
    useCallback: <T extends (...args: never[]) => unknown>(callback: T, deps: readonly unknown[]) =>
      activeHooks ? activeHooks.useCallback(callback, deps) : actual.useCallback(callback, deps),
    useLayoutEffect: (setup: () => (() => void) | void, deps?: readonly unknown[]) => {
      if (activeHooks) activeHooks.useEffect(setup, deps);
      else actual.useLayoutEffect(setup, deps);
    },
    useEffect: (setup: () => (() => void) | void, deps?: readonly unknown[]) => {
      if (activeHooks) activeHooks.useEffect(setup, deps);
      else actual.useEffect(setup, deps);
    },
  };
});

function mountHook<P, R>(run: (props: P) => R, initialProps: P) {
  let props = initialProps;
  let latest!: R;
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const callbacks: { deps: readonly unknown[]; fn: unknown }[] = [];
  const effects: { deps?: readonly unknown[]; cleanup?: (() => void) | void }[] = [];
  let rendering = false;
  let needsRerender = false;
  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((item, index) => Object.is(item, b[index]));

  const render = () => {
    if (rendering) {
      needsRerender = true;
      return latest;
    }
    rendering = true;
    try {
      for (let pass = 0; pass < 12; pass++) {
        needsRerender = false;
        let sIdx = 0;
        let rIdx = 0;
        let cIdx = 0;
        let eIdx = 0;
        const pending: { idx: number; fn: () => (() => void) | void; deps?: readonly unknown[] }[] = [];
        activeHooks = {
          useState: <T,>(initial: T | (() => T)) => {
            const idx = sIdx++;
            if (idx >= states.length) {
              states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
            }
            return [
              states[idx] as T,
              (next: T | ((prev: T) => T)) => {
                const prev = states[idx] as T;
                const value = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
                if (!Object.is(prev, value)) {
                  states[idx] = value;
                  render();
                }
              },
            ];
          },
          useRef: <T,>(initial: T) => {
            const idx = rIdx++;
            if (idx >= refs.length) refs.push({ current: initial });
            return refs[idx] as { current: T };
          },
          useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => {
            const idx = cIdx++;
            const prev = callbacks[idx];
            if (!prev || !sameDeps(prev.deps, deps)) callbacks[idx] = { deps, fn };
            return callbacks[idx]!.fn as T;
          },
          useEffect: (fn, deps) => {
            pending.push({ idx: eIdx++, fn, deps });
          },
        };
        try {
          latest = run(props);
        } finally {
          activeHooks = undefined;
        }
        for (const item of pending) {
          const prev = effects[item.idx];
          if (!prev || !item.deps || !sameDeps(prev.deps, item.deps)) {
            prev?.cleanup?.();
            effects[item.idx] = { deps: item.deps, cleanup: item.fn() };
          }
        }
        if (!needsRerender) break;
      }
      return latest;
    } finally {
      rendering = false;
    }
  };

  render();
  return {
    result: () => latest,
    updateProps: (nextProps: P) => {
      props = nextProps;
      render();
    },
    rerender: () => {
      render();
    },
    unmount: () => {
      for (const eff of effects) eff?.cleanup?.();
    },
  };
}

function makeStatus(overrides: Partial<Status> = {}): Status {
  return {
    runtime: 'rt-autofocus',
    account: null,
    operator: { id: 'op-1', permissions: ['READ', 'EDIT', 'SEND', 'CONTROL'], expiresAt: Date.now() + 60_000 },
    mode: 'MANUAL',
    configuredMode: 'MANUAL',
    paused: false,
    browser: { state: 'CLOSED', mode: 'headless', loginRecovery: false, version: '130.0' },
    lastSync: [],
    capabilities: [],
    budgets: [],
    usage: { requests: 0, inputTokens: 0, outputTokens: 0, unresolved: 0 },
    settings: { model: 'deepseek-flash', persona: '', business: '', rules: '' },
    keyPresent: false,
    modelAuthorized: false,
    modelBusy: false,
    automation: {
      startedAt: 1794054761443,
      emergencyStopped: false,
      collection: { ownId: '', comments: false, inbox: false, commentIntervalMs: 30_000, dmIntervalMs: 15_000 },
      modelGrant: null,
      replyPolicy: null,
      inboxRevision: 1,
      collector: { running: false, source: null, fatal: null, channels: [] },
      pendingWorks: { count: 0 },
    },
    sync: { runId: null, running: false, cancelled: false, source: null, results: [] },
    go: 'UNVERIFIED',
    schema: 4,
    ...overrides,
  };
}

function makeAccount(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: DEFAULT_ACCOUNT_ID,
    accountRef: DEFAULT_ACCOUNT_ID,
    platform: DOUYIN_PLATFORM_ID,
    connector: DOUYIN_PLATFORM_ID,
    ownId: null,
    displayLabel: '抖音主号',
    status: 'ACTIVE',
    profileRef: DEFAULT_ACCOUNT_ID,
    capabilities: {
      channels: ['COMMENT_NOTIFICATION', 'DIRECT_MESSAGE'],
      loginRecovery: true,
      manualSecurityRecovery: true,
      preview: false,
      readback: true,
      transport: 'browser',
    },
    autoReplyEnabled: false,
    createdAt: '2026-12-01',
    updatedAt: '2026-12-01',
    ...overrides,
  };
}

function makeAuthState(authenticated = true) {
  return {
    authEnforced: true,
    authenticated,
    serverUrl: 'http://127.0.0.1:18790',
    user: authenticated
      ? {
          id: '11111111-1111-4111-8111-111111111111',
          username: 'ops_user',
          email: null,
          phone: null,
          createdAt: 1700000000000,
          lastLoginAt: 1700000000000,
        }
      : null,
    expiresAt: authenticated ? 1800000000000 : null,
    workspaceDir: authenticated ? 'rt-auth-ws' : null,
    customWorkspaceBound: false,
    rememberSession: true,
  };
}

const primaryAccount = makeAccount();
const secondaryDouyinA = makeAccount({
  id: 'account_2138882a-1111',
  accountRef: 'account_2138882a-1111',
  displayLabel: '个人抖音二号',
  profileRef: 'profiles/account_2138882a-1111',
});
const secondaryDouyinB = makeAccount({
  id: 'account_99999999-2222',
  accountRef: 'account_99999999-2222',
  displayLabel: '个人抖音三号',
  profileRef: 'profiles/account_99999999-2222',
});

beforeEach(() => {
  invokeMock.mockReset();
  syncRoutingStatus(null);
});

afterEach(() => {
  vi.useRealTimers();
  activeHooks = undefined;
  syncRoutingStatus(null);
});

describe('syncRoutingStatus and useAuthSession routing sync', () => {
  test('syncRoutingStatus initializes v2 routing and clears routing + active workbench on null', async () => {
    const contextChanges = vi.fn();
    const stop = onAccountContextChanged(contextChanges);
    try {
      setActiveWorkbenchAccount({
        accountRef: secondaryDouyinA.accountRef,
        displayLabel: secondaryDouyinA.displayLabel,
        platform: DOUYIN_PLATFORM_ID,
      });
      expect(getActiveWorkbenchAccount()?.accountRef).toBe(secondaryDouyinA.accountRef);
      expect(contextChanges).toHaveBeenCalledTimes(1);

      syncRoutingStatus(null);
      expect(getActiveWorkbenchAccount()).toBeNull();
      expect(contextChanges).toHaveBeenCalledTimes(2);

      invokeMock.mockImplementation(async (cmd, args) => {
        const body = (args as { body?: { action?: string } })?.body;
        if (cmd === 'client_request_v2' && body?.action === 'listAccounts') {
          return { accounts: [primaryAccount, secondaryDouyinA], schemaVersion: 4 };
        }
        return { ok: true };
      });

      syncRoutingStatus(makeStatus({ runtime: 'rt-sync-direct' }));
      await request({ command: 'setMode', mode: 'MANUAL' });
      expect(invokeMock).toHaveBeenLastCalledWith(
        'client_request_v2',
        expect.objectContaining({
          scope: { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID },
          body: { command: 'setMode', mode: 'MANUAL' },
        }),
      );
    } finally {
      stop();
    }
  });

  test('useAuthSession calls syncRoutingStatus on restore, login, workspace bind, and logout', async () => {
    const statusWsA = makeStatus({ runtime: 'rt-ws-a' });
    const statusWsB = makeStatus({ runtime: 'rt-ws-b' });
    const setStatus = vi.fn();
    const setRuntime = vi.fn();
    const setVersion = vi.fn();
    const setError = vi.fn();
    const setNotice = vi.fn();
    const setInbox = vi.fn();
    const setUnreadCount = vi.fn();
    const clearSelection = vi.fn();
    const onResetWorkspaceUi = vi.fn();
    const contextChanges = vi.fn();
    const stop = onAccountContextChanged(contextChanges);

    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === 'desktop_info') {
        return { runtime: 'rt-ws-a', version: '0.3.5', authEnforced: true };
      }
      const body = (args as { body?: { command?: string; action?: string; runtime?: string } })?.body;
      if (body?.command === 'auth') {
        if (body.action === 'restore') return { auth: makeAuthState(true), status: statusWsA };
        if (body.action === 'login') return { auth: makeAuthState(true), status: statusWsA };
        if (body.action === 'bindWorkspace') return { auth: makeAuthState(true), status: statusWsB };
        if (body.action === 'logout') return { auth: makeAuthState(false) };
        if (body.action === 'checkHealth') return { ok: true, service: 'inbora-auth-server', version: 1, serverUrl: 'http://127.0.0.1:18790' };
      }
      if (cmd === 'client_request_v2' && body?.action === 'listAccounts') {
        return { accounts: [primaryAccount, secondaryDouyinA], schemaVersion: 4 };
      }
      return { ok: true };
    });

    const hook = mountHook(
      () =>
        useAuthSession({
          setRuntime,
          setVersion,
          setStatus,
          setError,
          setNotice,
          setInbox,
          setUnreadCount,
          clearSelection,
          onResetWorkspaceUi,
        }),
      undefined,
    );

    try {
      await vi.waitFor(() => expect(hook.result().authReady).toBe(true));
      expect(setStatus).toHaveBeenCalledWith(statusWsA);

      // Restored auth session must already have accountRouting populated before any getStatus call.
      await request({ command: 'setMode', mode: 'MANUAL' });
      expect(invokeMock).toHaveBeenLastCalledWith(
        'client_request_v2',
        expect.objectContaining({
          scope: { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID },
          body: { command: 'setMode', mode: 'MANUAL' },
        }),
      );

      // Switch workspace via bindWorkspace resets active secondary account and syncs new routing session.
      setActiveWorkbenchAccount({
        accountRef: secondaryDouyinA.accountRef,
        displayLabel: secondaryDouyinA.displayLabel,
        platform: DOUYIN_PLATFORM_ID,
      });
      await hook.result().bindWorkspace('rt-ws-b');
      expect(getActiveWorkbenchAccount()).toBeNull();
      expect(setStatus).toHaveBeenLastCalledWith(statusWsB);
      await request({ command: 'setMode', mode: 'OBSERVE' });
      expect(invokeMock).toHaveBeenLastCalledWith(
        'client_request_v2',
        expect.objectContaining({
          scope: { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID },
          body: { command: 'setMode', mode: 'OBSERVE' },
        }),
      );

      // Logout clears accountRouting & activeWorkbenchAccount and notifies listeners.
      const beforeLogoutChanges = contextChanges.mock.calls.length;
      await hook.result().logout();
      expect(getActiveWorkbenchAccount()).toBeNull();
      expect(contextChanges.mock.calls.length).toBeGreaterThan(beforeLogoutChanges);
      expect(setStatus).toHaveBeenLastCalledWith(null);

      // After logout, setMode does not reuse cleared v2 routing.
      await request({ command: 'setMode', mode: 'MANUAL' });
      expect(invokeMock).toHaveBeenLastCalledWith('client_request', {
        body: { command: 'setMode', mode: 'MANUAL' },
      });

      // Login restores routing immediately.
      await hook.result().login({ identifier: 'ops_user', password: 'secret', remember: true });
      await request({ command: 'setMode', mode: 'MANUAL' });
      expect(invokeMock).toHaveBeenLastCalledWith(
        'client_request_v2',
        expect.objectContaining({
          scope: { kind: 'ACCOUNT', accountRef: DEFAULT_ACCOUNT_ID },
          body: { command: 'setMode', mode: 'MANUAL' },
        }),
      );
    } finally {
      hook.unmount();
      stop();
    }
  });
});

describe('resolveFallbackWorkbenchAccount pure helper', () => {
  test('switches to active secondary account when primary account_001 is missing or inactive', () => {
    expect(resolveFallbackWorkbenchAccount([secondaryDouyinA], null)).toEqual({
      shouldSwitch: true,
      account: secondaryDouyinA,
    });
    expect(
      resolveFallbackWorkbenchAccount([{ ...primaryAccount, status: 'DISCONNECTED' }, secondaryDouyinA], null),
    ).toEqual({
      shouldSwitch: true,
      account: secondaryDouyinA,
    });
  });

  test('keeps primary focus when primary account_001 is active', () => {
    expect(resolveFallbackWorkbenchAccount([primaryAccount, secondaryDouyinA], null)).toEqual({
      shouldSwitch: false,
    });
  });

  test('falls back when current focused account is removed or inactive', () => {
    expect(
      resolveFallbackWorkbenchAccount([primaryAccount, secondaryDouyinB], secondaryDouyinA.accountRef),
    ).toEqual({
      shouldSwitch: true,
      account: null,
    });
    expect(
      resolveFallbackWorkbenchAccount(
        [{ ...secondaryDouyinA, status: 'DISCONNECTED' }, secondaryDouyinB],
        secondaryDouyinA.accountRef,
      ),
    ).toEqual({
      shouldSwitch: true,
      account: secondaryDouyinB,
    });
    expect(
      resolveFallbackWorkbenchAccount([{ ...secondaryDouyinA, status: 'DISCONNECTED' }], secondaryDouyinA.accountRef),
    ).toEqual({
      shouldSwitch: true,
      account: null,
    });
    expect(resolveFallbackWorkbenchAccount([], secondaryDouyinA.accountRef)).toEqual({
      shouldSwitch: false,
    });
  });

  test('skips failed candidates listed in excludedRefs', () => {
    const excluded = new Set([secondaryDouyinA.accountRef]);
    expect(resolveFallbackWorkbenchAccount([secondaryDouyinA, secondaryDouyinB], null, excluded)).toEqual({
      shouldSwitch: true,
      account: secondaryDouyinB,
    });
    excluded.add(secondaryDouyinB.accountRef);
    expect(resolveFallbackWorkbenchAccount([secondaryDouyinA, secondaryDouyinB], null, excluded)).toEqual({
      shouldSwitch: false,
    });
  });
});

describe('useAccountAutoFocus integration with directory and switcher', () => {
  interface HarnessProps {
    connected: boolean;
    status: Status | null;
    hasUnsavedDraft: boolean;
  }

  function createHarness(initialProps: HarnessProps) {
    const notices: string[] = [];
    const errors: string[] = [];
    const openInboxCalls = vi.fn();
    let currentStatus = initialProps.status;

    const hook = mountHook((props: HarnessProps) => {
      const hasUnsavedDraftRef = useRef(props.hasUnsavedDraft);
      hasUnsavedDraftRef.current = props.hasUnsavedDraft;

      const switcher = useWorkbenchAccountSwitcher({
        hasUnsavedDraftRef,
        closeActiveDialog: async () => {},
        onResetForAccountSwitch: () => {},
        onOpenInbox: openInboxCalls,
        setStatus: (next) => {
          currentStatus = typeof next === 'function' ? next(currentStatus) : next;
        },
        setError: (next) => {
          errors.push(typeof next === 'function' ? next('') : next);
        },
        setNotice: (next) => {
          notices.push(next);
        },
      });

      const directory = useAccountsDirectory(props.connected, props.status);

      useAccountAutoFocus({
        connected: props.connected,
        status: props.status,
        accounts: directory.accounts,
        accountsLoading: directory.accountsLoading,
        accountsReady: directory.accountsReady,
        activeAccount: switcher.activeAccount,
        hasUnsavedDraft: props.hasUnsavedDraft,
        hasUnsavedDraftRef,
        pendingSwitchRef: switcher.pendingSwitchRef,
        runSwitch: switcher.runSwitch,
      });

      return { switcher, directory };
    }, initialProps);

    return {
      hook,
      notices,
      errors,
      openInboxCalls,
      currentStatus: () => currentStatus,
    };
  }

  test('silently focuses active secondary Douyin account when account_001 is deleted', async () => {
    const secStatus = makeStatus({ account: { id: secondaryDouyinA.accountRef, identity: 'dy-uid-a' } });
    invokeMock.mockImplementation(async (_cmd, args) => {
      const payload = args as { scope?: { kind?: string; accountRef?: string }; body?: { action?: string; command?: string } };
      if (payload.body?.action === 'listAccounts') return { accounts: [secondaryDouyinA], schemaVersion: 4 };
      if (payload.body?.command === 'getStatus' && payload.scope?.accountRef === secondaryDouyinA.accountRef) {
        return secStatus;
      }
      return {};
    });

    const h = createHarness({ connected: true, status: makeStatus(), hasUnsavedDraft: false });
    try {
      await vi.waitFor(() =>
        expect(h.hook.result().switcher.activeAccount?.accountRef).toBe(secondaryDouyinA.accountRef),
      );
      expect(getActiveWorkbenchAccount()?.accountRef).toBe(secondaryDouyinA.accountRef);
      expect(h.openInboxCalls).not.toHaveBeenCalled();
      expect(h.notices).toEqual([]);
      expect(h.errors).toEqual([]);
    } finally {
      h.hook.unmount();
    }
  });

  test('keeps default primary focus when account_001 is present and active', async () => {
    invokeMock.mockImplementation(async (_cmd, args) => {
      const payload = args as { body?: { action?: string } };
      if (payload.body?.action === 'listAccounts') {
        return { accounts: [primaryAccount, secondaryDouyinA], schemaVersion: 4 };
      }
      return {};
    });

    const h = createHarness({ connected: true, status: makeStatus(), hasUnsavedDraft: false });
    try {
      await vi.waitFor(() => expect(h.hook.result().directory.accountsReady).toBe(true));
      expect(h.hook.result().switcher.activeAccount).toBeNull();
      expect(getActiveWorkbenchAccount()).toBeNull();
      expect(
        invokeMock.mock.calls.some(([, args]) => (args as { body?: { command?: string } })?.body?.command === 'getStatus'),
      ).toBe(false);
    } finally {
      h.hook.unmount();
    }
  });

  test('blocks auto-focus while unsaved draft exists and switches once draft clears', async () => {
    const secStatus = makeStatus({ account: { id: secondaryDouyinA.accountRef, identity: 'dy-uid-a' } });
    invokeMock.mockImplementation(async (_cmd, args) => {
      const payload = args as { scope?: { accountRef?: string }; body?: { action?: string; command?: string } };
      if (payload.body?.action === 'listAccounts') return { accounts: [secondaryDouyinA], schemaVersion: 4 };
      if (payload.body?.command === 'getStatus' && payload.scope?.accountRef === secondaryDouyinA.accountRef) {
        return secStatus;
      }
      return {};
    });

    const initialStatus = makeStatus();
    const h = createHarness({ connected: true, status: initialStatus, hasUnsavedDraft: true });
    try {
      await vi.waitFor(() => expect(h.hook.result().directory.accountsReady).toBe(true));
      expect(h.hook.result().switcher.activeAccount).toBeNull();
      expect(h.errors).toEqual([]);
      expect(
        invokeMock.mock.calls.some(([, args]) => (args as { body?: { command?: string } })?.body?.command === 'getStatus'),
      ).toBe(false);

      h.hook.updateProps({ connected: true, status: initialStatus, hasUnsavedDraft: false });
      await vi.waitFor(() =>
        expect(h.hook.result().switcher.activeAccount?.accountRef).toBe(secondaryDouyinA.accountRef),
      );
      expect(h.errors).toEqual([]);
    } finally {
      h.hook.unmount();
    }
  });

  test('falls back to next active account or primary when focused account is deleted or disconnected', async () => {
    let accountList: AccountSummary[] = [secondaryDouyinA, secondaryDouyinB];
    invokeMock.mockImplementation(async (_cmd, args) => {
      const payload = args as { scope?: { accountRef?: string }; body?: { action?: string; command?: string } };
      if (payload.body?.action === 'listAccounts') return { accounts: accountList, schemaVersion: 4 };
      if (payload.body?.command === 'getStatus') {
        return makeStatus({ account: { id: payload.scope?.accountRef ?? DEFAULT_ACCOUNT_ID, identity: 'uid' } });
      }
      return {};
    });

    const h = createHarness({ connected: true, status: makeStatus(), hasUnsavedDraft: false });
    try {
      await vi.waitFor(() =>
        expect(h.hook.result().switcher.activeAccount?.accountRef).toBe(secondaryDouyinA.accountRef),
      );

      // Remove focused secondaryDouyinA -> automatically moves focus to secondaryDouyinB.
      accountList = [secondaryDouyinB];
      await h.hook.result().directory.refreshAccounts();
      await vi.waitFor(() =>
        expect(h.hook.result().switcher.activeAccount?.accountRef).toBe(secondaryDouyinB.accountRef),
      );

      // Disconnect secondaryDouyinB while primary account_001 is active -> falls back to null (primary).
      accountList = [primaryAccount, { ...secondaryDouyinB, status: 'DISCONNECTED' }];
      await h.hook.result().directory.refreshAccounts();
      await vi.waitFor(() => expect(h.hook.result().switcher.activeAccount).toBeNull());
      expect(getActiveWorkbenchAccount()).toBeNull();
    } finally {
      h.hook.unmount();
    }
  });

  test('backs off after failed switch until account list or runtime changes', async () => {
    let accountList: AccountSummary[] = [secondaryDouyinA];
    let statusCalls = 0;
    let shouldFailA = true;
    invokeMock.mockImplementation(async (_cmd, args) => {
      const payload = args as { scope?: { accountRef?: string }; body?: { action?: string; command?: string } };
      if (payload.body?.action === 'listAccounts') return { accounts: accountList, schemaVersion: 4 };
      if (payload.body?.command === 'getStatus') {
        statusCalls += 1;
        if (payload.scope?.accountRef === secondaryDouyinA.accountRef && shouldFailA) {
          throw 'ACCOUNT_STATUS_UNAVAILABLE';
        }
        return makeStatus({ account: { id: payload.scope?.accountRef ?? DEFAULT_ACCOUNT_ID, identity: 'uid' } });
      }
      return {};
    });

    const statusRt1 = makeStatus({ runtime: 'rt-retry-1' });
    const h = createHarness({ connected: true, status: statusRt1, hasUnsavedDraft: false });
    try {
      await vi.waitFor(() => expect(statusCalls).toBe(1));
      expect(h.hook.result().switcher.activeAccount).toBeNull();

      // Re-renders and draft toggles under same runtime + account list must not retry failed target.
      h.hook.updateProps({ connected: true, status: statusRt1, hasUnsavedDraft: true });
      h.hook.updateProps({ connected: true, status: statusRt1, hasUnsavedDraft: false });
      h.hook.rerender();
      await Promise.resolve();
      expect(statusCalls).toBe(1);

      // Account list change clears backoff and retries.
      shouldFailA = false;
      accountList = [secondaryDouyinA, secondaryDouyinB];
      await h.hook.result().directory.refreshAccounts();
      await vi.waitFor(() => expect(statusCalls).toBe(2));
      expect(h.hook.result().switcher.activeAccount?.accountRef).toBe(secondaryDouyinA.accountRef);
    } finally {
      h.hook.unmount();
    }
  });

  test('immediately falls back to second active candidate when first candidate fails', async () => {
    const attempted: string[] = [];
    invokeMock.mockImplementation(async (_cmd, args) => {
      const { scope, body } = args as { scope?: { accountRef?: string }; body?: { action?: string; command?: string } };
      if (body?.action === 'listAccounts') return { accounts: [secondaryDouyinA, secondaryDouyinB], schemaVersion: 4 };
      if (body?.command === 'getStatus') {
        const ref = scope?.accountRef ?? '';
        attempted.push(ref);
        if (ref === secondaryDouyinA.accountRef) throw 'ACCOUNT_STATUS_UNAVAILABLE';
        return makeStatus({ account: { id: ref, identity: 'dy-uid-b' } });
      }
      return {};
    });

    const h = createHarness({ connected: true, status: makeStatus({ runtime: 'rt-fallback-b' }), hasUnsavedDraft: false });
    try {
      await vi.waitFor(() => expect(h.hook.result().switcher.activeAccount?.accountRef).toBe(secondaryDouyinB.accountRef));
      expect(attempted).toEqual([secondaryDouyinA.accountRef, secondaryDouyinB.accountRef]);
      expect(h.errors).toEqual([]);
    } finally {
      h.hook.unmount();
    }
  });

  test('retries transiently failing candidates with bounded backoff and clears timers on draft or unmount', async () => {
    vi.useFakeTimers();
    let getStatusCalls = 0;
    invokeMock.mockImplementation(async (_cmd, args) => {
      const { body } = args as { body?: { action?: string; command?: string } };
      if (body?.action === 'listAccounts') return { accounts: [secondaryDouyinA, secondaryDouyinB], schemaVersion: 4 };
      if (body?.command === 'getStatus') {
        getStatusCalls += 1;
        throw 'ACCOUNT_STATUS_UNAVAILABLE';
      }
      return {};
    });

    const status = makeStatus({ runtime: 'rt-bounded' });
    const h = createHarness({ connected: true, status, hasUnsavedDraft: false });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(getStatusCalls).toBe(2);

      h.hook.updateProps({ connected: true, status, hasUnsavedDraft: true });
      await vi.advanceTimersByTimeAsync(5000);
      expect(getStatusCalls).toBe(2);

      h.hook.updateProps({ connected: true, status, hasUnsavedDraft: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(getStatusCalls).toBe(2);

      await vi.advanceTimersByTimeAsync(1500);
      expect(getStatusCalls).toBe(4);
      await vi.advanceTimersByTimeAsync(3000);
      expect(getStatusCalls).toBe(6);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(getStatusCalls).toBe(6);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      h.hook.unmount();
    }
  });
});

describe('resolveWebChannelPresentation semantics', () => {
  test('communicates logged-in connection while enforcing send block without jargon', () => {
    const presentation = resolveWebChannelPresentation({
      emergencyStopped: false,
      platformName: '抖音',
      webStatus: { connected: true, connectorState: 'OPEN', calibrated: false },
      statusReadError: false,
      accountStatus: 'ACTIVE',
    });

    expect(presentation.badgeVariant).toBe('warning');
    expect(presentation.showUncalibratedAlert).toBe(true);
    expect(presentation.stateLabel).toContain('已连接');
    expect(presentation.stateLabel).toContain('未校准');
    expect(presentation.summaryText).toContain('已连接');
    expect(presentation.summaryText).toContain('未校准');
    expect(presentation.summaryText).toContain('拦截外发');
    expect(`${presentation.stateLabel} ${presentation.headline} ${presentation.summaryText}`).not.toMatch(
      /无头|有头|schema3|schema4|DPAPI|协议\s*v2/iu,
    );
  });

  test('renders error presentation for ACCOUNT_IDENTITY_CONFLICT without jargon', () => {
    const presentation = resolveWebChannelPresentation({
      emergencyStopped: false,
      platformName: '抖音',
      webStatus: { connected: false, connectorState: 'ACCOUNT_IDENTITY_CONFLICT', calibrated: true },
      statusReadError: false,
      accountStatus: 'ACTIVE',
    });
    expect(presentation.badgeVariant).toBe('error');
    expect(presentation.stateLabel).toBe('账号身份冲突');
    expect(presentation.headline).toBe('已停止同步');
    expect(presentation.summaryText).toContain('其他账号');
    expect(presentation.summaryText).toContain('关闭浏览器');
    expect(`${presentation.stateLabel} ${presentation.headline} ${presentation.summaryText}`).not.toMatch(
      /无头|有头|schema3|schema4|DPAPI|协议\s*v2/iu,
    );
  });
});
