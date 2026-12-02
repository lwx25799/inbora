import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_ACCOUNT_ID } from '../../src/contracts/account.js';
import { AccountPlatformPanel } from './AccountPlatformPanel';
import { AddAccountSheet } from './components/AddAccountSheet';
import { WebAccountBrowserCard } from './components/WebAccountBrowserCard';
import { WorkspaceSheets } from './components/WorkspaceSheets';
import {
  BILIBILI_PLATFORM_ID,
  DOUYIN_PLATFORM_ID,
  MOCK_PLATFORM_ID,
  setActiveWorkbenchAccount,
  WECHAT_KF_PLATFORM_ID,
  WECOM_AIBOT_PLATFORM_ID,
  XIAOHONGSHU_PLATFORM_ID,
  type AccountSummary,
  type Status,
} from './api';
import { AccountsView } from './views/AccountsView';
import { clearPendingWebRegistration, WebChannelCreator } from './WebChannelCreator';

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

function mount<P>(Component: (props: P) => ReactNode, initialProps: P) {
  let props = initialProps;
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const callbacks: { deps: readonly unknown[]; fn: unknown }[] = [];
  const effects: { deps?: readonly unknown[]; cleanup?: (() => void) | void }[] = [];
  let tree: ReactNode = null;
  let rendering = false;
  let needsRerender = false;
  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((item, index) => Object.is(item, b[index]));

  const render = () => {
    if (rendering) {
      needsRerender = true;
      return tree;
    }
    rendering = true;
    try {
      for (let pass = 0; pass < 10; pass++) {
        needsRerender = false;
        let sIdx = 0;
        let rIdx = 0;
        let cIdx = 0;
        let eIdx = 0;
        const pending: { idx: number; fn: () => (() => void) | void; deps?: readonly unknown[] }[] = [];
        activeHooks = {
          useState: <T,>(initial: T | (() => T)) => {
            const idx = sIdx++;
            if (idx >= states.length) states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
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
          useEffect: (fn: () => (() => void) | void, deps?: readonly unknown[]) => {
            const idx = eIdx++;
            const prev = effects[idx];
            if (!prev || !deps || !prev.deps || !sameDeps(prev.deps, deps)) {
              effects[idx] = { deps, cleanup: prev?.cleanup };
              pending.push({ idx, fn, deps });
            }
          },
        };
        tree = Component(props);
        for (const item of pending) {
          effects[item.idx]?.cleanup?.();
          effects[item.idx] = { deps: item.deps, cleanup: item.fn() };
        }
        if (!needsRerender) break;
      }
      return tree;
    } finally {
      activeHooks = undefined;
      rendering = false;
    }
  };
  render();
  return {
    tree: () => tree,
    markup: () => renderToStaticMarkup(tree as ReactElement),
    unmount: () => {
      for (const effect of effects) effect.cleanup?.();
    },
  };
}

function findElements(node: ReactNode, match: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  const found: ReactElement<Record<string, unknown>>[] = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) { cur.forEach(visit); return; }
    if (!isValidElement(cur)) return;
    const el = cur as ReactElement<Record<string, unknown>>;
    if (match(el)) found.push(el);
    visit(el.props.children as ReactNode);
  };
  visit(node);
  return found;
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node === 'boolean') return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  return isValidElement(node) ? textOf((node.props as { children?: ReactNode }).children) : '';
}

function findButtons(root: ReactNode, label: string) {
  return findElements(root, el => (el.type === 'button' || typeof el.type === 'function') && typeof el.props.onClick === 'function' && textOf(el) === label);
}

function baseStatus(overrides: Partial<Status> = {}): Status {
  return {
    runtime: 'D:\\Inbora\\.local\\rt-mgmt',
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

const makeAccount = (overrides: Partial<AccountSummary>): AccountSummary => ({
  id: DEFAULT_ACCOUNT_ID,
  accountRef: DEFAULT_ACCOUNT_ID,
  platform: DOUYIN_PLATFORM_ID,
  connector: DOUYIN_PLATFORM_ID,
  ownId: null,
  displayLabel: DEFAULT_ACCOUNT_ID,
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
  createdAt: '2026-11-28',
  updatedAt: '2026-11-28',
  ...overrides,
});

beforeEach(() => {
  invokeMock.mockReset();
  setActiveWorkbenchAccount(null);
  clearPendingWebRegistration('rt-mgmt');
});
afterEach(() => {
  activeHooks = undefined;
  setActiveWorkbenchAccount(null);
});

test('AccountsView shows zero-account onboarding state with Settings link on blank workspace', async () => {
  const onNavigate = vi.fn();
  const onAccountsChanged = vi.fn();
  invokeMock.mockImplementation(async (_cmd, args) => {
    const body = (args as { body?: { action?: string } })?.body;
    if (body?.action === 'listAccounts') return { accounts: [], schemaVersion: 4 };
    return {};
  });

  const view = mount(AccountsView, {
    status: baseStatus(),
    busy: '',
    act: async () => {},
    update: () => {},
    onNavigate,
    accounts: [],
  });
  try {
    const emptyPanelProps = AccountPlatformPanel({
      status: baseStatus(),
      busy: '',
      onAccountsChanged,
    });
    const mountedPanel = mount(
      emptyPanelProps.type as (p: Record<string, unknown>) => ReactNode,
      emptyPanelProps.props as Record<string, unknown>,
    );
    await vi.waitFor(() => expect(onAccountsChanged).toHaveBeenCalledWith([]));
    expect(mountedPanel.markup()).toContain('暂无已注册账号');
    mountedPanel.unmount();

    const html = view.markup();
    expect(html).toContain('开始添加您的首个账号');
    expect(html).toContain('尚未接入任何账号');
    expect(html).toContain('添加网页账号');
    const goSettings = findButtons(view.tree(), '前往系统设置')[0]!;
    (goSettings.props.onClick as () => void)();
    expect(onNavigate).toHaveBeenCalledWith('settings');
  } finally {
    view.unmount();
  }
});

test('WebChannelCreator defaults to personal Douyin, supports 3 platforms, and passes created AccountSummary', async () => {
  const createdDouyin = makeAccount({
    id: 'account_dy_2',
    accountRef: 'account_dy_2',
    platform: DOUYIN_PLATFORM_ID,
    connector: DOUYIN_PLATFORM_ID,
    displayLabel: '个人抖音运营号',
    profileRef: 'profiles/account_dy_2',
  });
  const onRegistered = vi.fn<(notice: string, account: AccountSummary) => Promise<void>>(async () => {});
  invokeMock.mockImplementation(async (_cmd, args) => {
    const body = (args as { body?: { action?: string } })?.body;
    if (body?.action === 'registerAccount') return createdDouyin;
    return { accounts: [], schemaVersion: 4 };
  });

  const creator = mount(WebChannelCreator, {
    runtime: 'rt-mgmt',
    disabled: false,
    onRegistered,
    onClose: () => {},
  });
  try {
    const html = creator.markup();
    expect(html).toContain('添加网页渠道账号');
    expect(html).toContain('个人抖音');
    expect(html).toContain('小红书');
    expect(html).toContain('B 站');

    (findButtons(creator.tree(), '添加账号')[0]!.props.onClick as () => void)();
    await vi.waitFor(() => expect(onRegistered).toHaveBeenCalledTimes(1));
    const regCall = invokeMock.mock.calls.find(
      c => (c[1] as { body?: { action?: string } })?.body?.action === 'registerAccount',
    )![1] as { body: Record<string, unknown> };
    expect(regCall.body).toMatchObject({ platform: DOUYIN_PLATFORM_ID, connector: DOUYIN_PLATFORM_ID });
    expect(onRegistered.mock.calls[0]?.[1]).toEqual(createdDouyin);
    expect(BILIBILI_PLATFORM_ID).toBe('bilibili');
    expect(XIAOHONGSHU_PLATFORM_ID).toBe('xiaohongshu');
  } finally {
    creator.unmount();
  }
});

test('AccountPlatformPanel provides two-step delete for all account types while blocking primary disconnect and surfaces unresolved send errors', async () => {
  let accounts: AccountSummary[] = [
    makeAccount({ id: DEFAULT_ACCOUNT_ID, accountRef: DEFAULT_ACCOUNT_ID, displayLabel: '抖音主账号' }),
    makeAccount({
      id: 'account_dy_sec',
      accountRef: 'account_dy_sec',
      displayLabel: '个人抖音二号',
      profileRef: 'profiles/account_dy_sec',
    }),
    makeAccount({ id: 'account_mock', accountRef: 'account_mock', platform: MOCK_PLATFORM_ID, connector: MOCK_PLATFORM_ID, displayLabel: 'Mock号' }),
    makeAccount({
      id: 'account_disc',
      accountRef: 'account_disc',
      platform: XIAOHONGSHU_PLATFORM_ID,
      connector: XIAOHONGSHU_PLATFORM_ID,
      displayLabel: '已解绑小红书',
      status: 'DISCONNECTED',
    }),
  ];
  let failPrimaryDelete = false;
  invokeMock.mockImplementation(async (_cmd, args) => {
    const body = (args as { body?: { action?: string; accountRef?: string } })?.body;
    if (body?.action === 'listAccounts') return { accounts, schemaVersion: 4 };
    if (body?.action === 'getAccountStatus') return { connected: false, connectorState: 'CLOSED', calibrated: false };
    if (body?.action === 'deleteAccount') {
      if (body.accountRef === DEFAULT_ACCOUNT_ID && failPrimaryDelete) {
        throw 'ACCOUNT_DELETE_BLOCKED_UNRESOLVED_SEND';
      }
      const removed = accounts.find(a => a.accountRef === body.accountRef)!;
      accounts = accounts.filter(a => a.accountRef !== body.accountRef);
      return removed;
    }
    return {};
  });

  const onSelectWorkbenchAccount = vi.fn();
  const panelElement = AccountPlatformPanel({
    status: baseStatus(),
    busy: '',
    activeAccountRef: 'account_dy_sec',
    onSelectWorkbenchAccount,
  });
  const panel = mount(
    panelElement.type as (p: Record<string, unknown>) => ReactNode,
    panelElement.props as Record<string, unknown>,
  );
  try {
    await vi.waitFor(() => expect(panel.markup()).toContain('抖音主账号'));
    // Primary never shows 解绑账号, only secondary active + mock show 解绑账号 (2 buttons); all 4 show 删除账号.
    expect(findButtons(panel.tree(), '解绑账号')).toHaveLength(2);
    expect(findButtons(panel.tree(), '删除账号')).toHaveLength(4);

    // Click 删除账号 on second item (personal Douyin secondary) -> cancel first -> confirm delete.
    (findButtons(panel.tree(), '删除账号')[1]!.props.onClick as () => void)();
    expect(panel.markup()).toContain('确认删除账号');
    (findButtons(panel.tree(), '取消')[0]!.props.onClick as () => void)();
    expect(panel.markup()).not.toContain('确认删除账号');

    (findButtons(panel.tree(), '删除账号')[1]!.props.onClick as () => void)();
    (findButtons(panel.tree(), '确认删除账号')[0]!.props.onClick as () => void)();
    await vi.waitFor(() => expect(panel.markup()).toContain('账号及其本地资料已彻底删除'));
    expect(onSelectWorkbenchAccount).toHaveBeenCalledWith(null, { stayOnPage: true });
    expect(panel.markup()).not.toContain('个人抖音二号');

    // Primary delete blocked when unresolved sends remain -> renders Chinese explanation.
    failPrimaryDelete = true;
    (findButtons(panel.tree(), '删除账号')[0]!.props.onClick as () => void)();
    (findButtons(panel.tree(), '确认删除账号')[0]!.props.onClick as () => void)();
    await vi.waitFor(() => expect(panel.markup()).toContain('未确认完成或待核验的发送记录'));
  } finally {
    panel.unmount();
  }
});

test('AccountsView renders login window controls and settings guidance for secondary web Douyin and stays jargon-free', async () => {
  const secDouyin = makeAccount({
    id: 'account_dy_2',
    accountRef: 'account_dy_2',
    displayLabel: '个人抖音二号',
    profileRef: 'profiles/account_dy_2',
  });
  const active = { accountRef: secDouyin.accountRef, displayLabel: secDouyin.displayLabel, platform: DOUYIN_PLATFORM_ID };
  setActiveWorkbenchAccount(active);
  invokeMock.mockImplementation(async (_cmd, args) => {
    const body = (args as { body?: { action?: string } })?.body;
    if (body?.action === 'listAccounts') return { accounts: [secDouyin], schemaVersion: 4 };
    if (body?.action === 'getAccountStatus') return { connected: false, connectorState: 'CLOSED', calibrated: false };
    return {};
  });

  const actCalls: unknown[] = [];
  const view = mount(AccountsView, {
    status: baseStatus({ account: { id: secDouyin.accountRef, identity: 'dy-uid-2' } }),
    busy: '',
    act: async (_label, fn) => {
      actCalls.push(_label);
      await fn();
    },
    update: () => {},
    activeAccount: active,
    webAccountStatus: { connected: false, connectorState: 'LOGIN_RECOVERY', calibrated: false },
    onNavigate: () => {},
  });
  try {
    await vi.waitFor(() => expect(view.markup()).toContain('个人抖音二号'));
    const html = view.markup();
    expect(html).toContain('登录与运行窗口');
    expect(html).toContain('打开登录窗口');
    expect(html).toContain('返回后台静音运行');
    expect(html).toContain('关闭浏览器');
    expect(html).toContain('前往系统设置');
    expect(html.replace(/<[^>]+>/gu, ' ')).not.toMatch(/无头|有头|schema3|schema4|DPAPI|协议\s*v2/iu);
    (findButtons(view.tree(), '返回后台静音运行')[0]!.props.onClick as () => void)();
    (findButtons(view.tree(), '关闭浏览器')[0]!.props.onClick as () => void)();
    await vi.waitFor(() => expect(actCalls).toEqual(['返回后台静音运行', '关闭浏览器']));
    const browserPayloads = invokeMock.mock.calls
      .filter(c => (c[1] as { body?: { command?: string } })?.body?.command === 'browser')
      .map(c => c[1] as { scope?: unknown; body: unknown });
    expect(browserPayloads).toMatchObject([
      { scope: { kind: 'ACCOUNT', accountRef: 'account_dy_2' }, body: { command: 'browser', open: true, mode: 'headless' } },
      { scope: { kind: 'ACCOUNT', accountRef: 'account_dy_2' }, body: { command: 'browser', open: false, mode: 'headless' } },
    ]);
  } finally {
    view.unmount();
  }
});

test('AddAccountSheet forwards selected platform to WebChannelCreator and AccountPlatformPanel surfaces cleanupPending', async () => {
  const onOpenDouyinLogin = vi.fn(async () => {});
  const sheetEmpty = mount(AddAccountSheet, {
    open: true,
    onOpenChange: () => {},
    runtime: 'rt-mgmt',
    disabled: false,
    accounts: [],
    onOpenDouyinLogin,
  });
  try {
    // Blank workspace without active Douyin account renders registration guidance instead of broken quick-login.
    expect(textOf(sheetEmpty.tree())).toContain('请先登记独立抖音账号');
    expect(findButtons(sheetEmpty.tree(), '打开抖音扫码登录窗口')).toHaveLength(0);

    // Selecting 小红书 passes initialPlatform='xiaohongshu' to WebChannelCreator.
    const xhsCardBtn = findElements(
      sheetEmpty.tree(),
      el => el.type === 'button' && typeof el.props.onClick === 'function' && textOf(el).includes('小红书'),
    )[0]!;
    (xhsCardBtn.props.onClick as () => void)();
    const creatorNode = findElements(sheetEmpty.tree(), el => el.type === WebChannelCreator)[0]!;
    expect(creatorNode.props.initialPlatform).toBe(XIAOHONGSHU_PLATFORM_ID);
  } finally {
    sheetEmpty.unmount();
  }

  const secAccount = makeAccount({ id: 'account_xhs_p', accountRef: 'account_xhs_p', platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, displayLabel: '占用测试号' });
  invokeMock.mockImplementation(async (_cmd, args) => {
    const body = (args as { body?: { action?: string } })?.body;
    if (body?.action === 'listAccounts') return { accounts: [secAccount], schemaVersion: 4 };
    if (body?.action === 'getAccountStatus') return { connected: false, connectorState: 'CLOSED', calibrated: false };
    if (body?.action === 'deleteAccount') return { ...secAccount, cleanupPending: true };
    return {};
  });
  const onAccountsChanged = vi.fn();
  const panelEl = AccountPlatformPanel({ status: baseStatus(), busy: '', onAccountsChanged });
  const panel = mount(panelEl.type as (p: Record<string, unknown>) => ReactNode, panelEl.props as Record<string, unknown>);
  try {
    await vi.waitFor(() => expect(panel.markup()).toContain('占用测试号'));
    (findButtons(panel.tree(), '删除账号')[0]!.props.onClick as () => void)();
    (findButtons(panel.tree(), '确认删除账号')[0]!.props.onClick as () => void)();
    await vi.waitFor(() => expect(panel.markup()).toContain('部分本地文件暂被占用'));
    expect(onAccountsChanged).toHaveBeenCalled();
    expect(typeof WorkspaceSheets).toBe('function');
  } finally {
    panel.unmount();
  }
});

test('WebAccountBrowserCard exposes close button under ACCOUNT_CHANGED and ACCOUNT_IDENTITY_CONFLICT', () => {
  const noop = () => {};
  for (const [connectorState, canClose] of [
    ['ACCOUNT_CHANGED', true],
    ['ACCOUNT_IDENTITY_CONFLICT', true],
    ['CLOSED', false],
  ] as const) {
    const html = renderToStaticMarkup(
      <WebAccountBrowserCard
        platformName="抖音"
        busy={false}
        isHeaded={false}
        browserConnected={false}
        connectorState={connectorState}
        calibrated={true}
        onOpenLoginWindow={noop}
        onResumeBackground={noop}
        onCloseBrowser={noop}
      />,
    );
    if (canClose) expect(html).toContain('关闭浏览器');
    else expect(html).not.toContain('关闭浏览器');
  }
});

test('AccountsView shows resource tier toggle for web accounts, dispatches setResourceTier, and hides it on official channels', async () => {
  const xhsAccount = makeAccount({
    id: 'account_xhs_2',
    accountRef: 'account_xhs_2',
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    displayLabel: '小红书店二号',
    profileRef: 'profiles/account_xhs_2',
  });
  const xhsActive = {
    accountRef: xhsAccount.accountRef,
    displayLabel: xhsAccount.displayLabel,
    platform: XIAOHONGSHU_PLATFORM_ID,
  };
  setActiveWorkbenchAccount(xhsActive);
  invokeMock.mockImplementation(async (_cmd, args) => {
    const body = (args as { body?: { command?: string; action?: string } })?.body;
    if (body?.action === 'listAccounts') return { accounts: [xhsAccount], schemaVersion: 4 };
    if (body?.action === 'getAccountStatus') return { connected: true, connectorState: 'OPEN', calibrated: true };
    if (body?.action === 'setResourceTier') return { accountId: xhsAccount.accountRef, tier: 'ROTATING' };
    if (body?.command === 'getStatus') return baseStatus({ account: { id: xhsAccount.accountRef, identity: 'xhs-2' } });
    return {};
  });

  const onResourceTierChanged = vi.fn(async () => {});
  const view = mount(AccountsView, {
    status: baseStatus({ account: { id: xhsAccount.accountRef, identity: 'xhs-2' } }),
    busy: '',
    act: async (_label, fn) => fn(),
    update: () => {},
    activeAccount: xhsActive,
    accounts: [xhsAccount],
    webAccountStatus: { connected: true, connectorState: 'OPEN', calibrated: true },
    onResourceTierChanged,
  });
  try {
    const html = view.markup();
    expect(html).toContain('值守模式');
    expect(html).toContain('常驻值守');
    expect(html).toContain('轮转节能');
    expect(html).toContain('3 个及以下网页号默认全常驻，超过 3 个时可按需切换节能轮转');
    expect(html.replace(/<[^>]+>/gu, ' ')).not.toMatch(/RESIDENT|ROTATING|无头|有头|schema4|DPAPI/u);

    const rotatingBtn = findButtons(view.tree(), '轮转节能')[0]!;
    (rotatingBtn.props.onClick as () => void)();
    await vi.waitFor(() =>
      expect(
        invokeMock.mock.calls.some(
          c => (c[1] as { body?: { action?: string } })?.body?.action === 'setResourceTier',
        ),
      ).toBe(true),
    );
    const tierCall = invokeMock.mock.calls.find(
      c => (c[1] as { body?: { action?: string } })?.body?.action === 'setResourceTier',
    )![1] as { scope: unknown; commandId: string; body: Record<string, unknown> };
    expect(tierCall).toMatchObject({
      scope: { kind: 'ACCOUNT', accountRef: 'account_xhs_2' },
      body: {
        command: 'accounts',
        action: 'setResourceTier',
        accountRef: 'account_xhs_2',
        tier: 'ROTATING',
      },
    });
    expect(tierCall.commandId).toBeTruthy();
    await vi.waitFor(() => expect(onResourceTierChanged).toHaveBeenCalledTimes(1));
  } finally {
    view.unmount();
  }

  for (const officialPlatform of [WECOM_AIBOT_PLATFORM_ID, WECHAT_KF_PLATFORM_ID]) {
    const officialActive = {
      accountRef: `account_${officialPlatform}`,
      displayLabel: '官方客服通道',
      platform: officialPlatform,
    };
    setActiveWorkbenchAccount(officialActive);
    const officialHtml = renderToStaticMarkup(
      <AccountsView
        status={baseStatus({ account: { id: officialActive.accountRef, identity: 'bot-1' } })}
        busy=""
        act={async () => {}}
        update={() => {}}
        activeAccount={officialActive}
        officialAccountStatus={{ connected: true, connectorState: 'CONNECTED' }}
      />,
    );
    expect(officialHtml).not.toContain('值守模式');
    expect(officialHtml).not.toContain('轮转节能');
  }
});

test('AccountsView shows accurate resident notice when rotating tier keeps effectiveTier RESIDENT under <= 3 accounts', async () => {
  const xhsAccount = makeAccount({
    id: 'account_xhs_3',
    accountRef: 'account_xhs_3',
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    displayLabel: '小红书三号',
    profileRef: 'profiles/account_xhs_3',
  });
  const xhsActive = {
    accountRef: xhsAccount.accountRef,
    displayLabel: xhsAccount.displayLabel,
    platform: XIAOHONGSHU_PLATFORM_ID,
  };
  setActiveWorkbenchAccount(xhsActive);
  invokeMock.mockImplementation(async (_cmd, args) => {
    const body = (args as { body?: { command?: string; action?: string } })?.body;
    if (body?.action === 'listAccounts') return { accounts: [xhsAccount], schemaVersion: 4 };
    if (body?.action === 'getAccountStatus') return { connected: true, connectorState: 'OPEN', calibrated: true };
    if (body?.action === 'setResourceTier') {
      return { accountId: xhsAccount.accountRef, tier: 'ROTATING', effectiveTier: 'RESIDENT' };
    }
    if (body?.command === 'getStatus') return baseStatus({ account: { id: xhsAccount.accountRef, identity: 'xhs-3' } });
    return {};
  });

  const view = mount(AccountsView, {
    status: baseStatus({ account: { id: xhsAccount.accountRef, identity: 'xhs-3' } }),
    busy: '',
    act: async (_label, fn) => fn(),
    update: () => {},
    activeAccount: xhsActive,
    accounts: [xhsAccount],
    webAccountStatus: { connected: true, connectorState: 'OPEN', calibrated: true },
  });
  try {
    const rotatingBtn = findButtons(view.tree(), '轮转节能')[0]!;
    (rotatingBtn.props.onClick as () => void)();
    await vi.waitFor(() =>
      expect(view.markup()).toContain('已保存「轮转节能」偏好；当前活跃网页号不超过 3 个，仍保持常驻值守。'),
    );
    expect(view.markup().replace(/<[^>]+>/gu, ' ')).not.toMatch(/RESIDENT|ROTATING/u);
  } finally {
    view.unmount();
  }
});
