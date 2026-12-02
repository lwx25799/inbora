import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DEFAULT_ACCOUNT_ID } from '../../src/contracts/account.js';
import type { FleetBrowserResourcesSnapshot } from '../../src/contracts/browser-resources.js';
import type { SchedulerRuntimeSnapshot } from '../../src/contracts/diagnostics.js';

interface HookDispatcher {
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useRef: <T>(initial: T) => { current: T };
  useEffect: (fn: () => (() => void) | void, deps?: readonly unknown[]) => void;
}
let activeHooks: HookDispatcher | undefined;

const invokeMock = vi.fn<(command: string, args: unknown) => Promise<unknown>>();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args: unknown) => invokeMock(command, args),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async () => () => {},
}));
vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const wrappedUseState = <T,>(initial: T | (() => T)) =>
    activeHooks ? activeHooks.useState(initial) : actual.useState(initial);
  const wrappedUseRef = <T,>(initial: T) =>
    activeHooks ? activeHooks.useRef(initial) : actual.useRef(initial);
  const wrappedUseEffect = (setup: () => (() => void) | void, deps?: readonly unknown[]) =>
    activeHooks ? activeHooks.useEffect(setup, deps) : actual.useEffect(setup, deps);
  return {
    ...actual,
    useState: wrappedUseState,
    useRef: wrappedUseRef,
    useEffect: wrappedUseEffect,
    default: {
      ...(actual as unknown as { default?: Record<string, unknown> }).default,
      useState: wrappedUseState,
      useRef: wrappedUseRef,
      useEffect: wrappedUseEffect,
    },
  };
});

import { setAccountResourceTier, type AccountSummary, type Status } from './api';
import { FleetSchedulerCard } from './components/FleetSchedulerCard';
import { DiagnosticsPanel } from './DiagnosticsPanel';
import { OverviewAccountMatrix } from './views/OverviewAccountMatrix';
import { RuntimeView } from './views/RuntimeView';

function mount<P>(Component: (props: P) => ReactNode, initialProps: P) {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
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
          useEffect: (fn, deps) => {
            const idx = eIdx++;
            const prev = effects[idx];
            if (!prev || !deps || !prev.deps || !sameDeps(prev.deps, deps)) {
              effects[idx] = { deps, cleanup: prev?.cleanup };
              pending.push({ idx, fn, deps });
            }
          },
        };
        tree = Component(initialProps);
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
      for (const eff of effects) eff.cleanup?.();
    },
  };
}

const JARGON_PATTERN = /RESIDENT|ROTATING|SendCoordinator|SQLite|maxRetries|无头|有头|schema3|schema4|DPAPI|协议\s*v2|\u2014/u;

function findElements(
  node: ReactNode,
  match: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const found: ReactElement<Record<string, unknown>>[] = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) {
      cur.forEach(visit);
      return;
    }
    if (!isValidElement(cur)) return;
    const el = cur as ReactElement<Record<string, unknown>>;
    if (match(el)) found.push(el);
    visit(el.props.children as ReactNode);
  };
  visit(node);
  return found;
}

function makeStatus(overrides: Partial<Status> = {}): Status {
  return {
    runtime: 'D:\\Inbora\\.local\\rt-fleet',
    account: { id: DEFAULT_ACCOUNT_ID, identity: 'own-primary' },
    operator: { id: 'op-1', permissions: ['READ', 'EDIT', 'SEND', 'CONTROL'], expiresAt: Date.now() + 60_000 },
    mode: 'LIMITED_AUTO',
    configuredMode: 'LIMITED_AUTO',
    paused: false,
    browser: { state: 'OPEN_LAST_READ_VERIFIED', mode: 'headless', loginRecovery: false, version: '132.0' },
    lastSync: [],
    capabilities: [],
    budgets: [{ kind: 'SEND', used: 2, maximum: 50 }],
    usage: { requests: 0, inputTokens: 0, outputTokens: 0, unresolved: 0 },
    settings: { model: 'deepseek-flash', persona: '', business: '', rules: '' },
    keyPresent: true,
    modelAuthorized: true,
    modelBusy: false,
    automation: {
      startedAt: 1794054761443,
      emergencyStopped: false,
      collection: { ownId: 'own-primary', comments: true, inbox: true, commentIntervalMs: 30_000, dmIntervalMs: 15_000 },
      modelGrant: null,
      replyPolicy: {
        version: 1,
        kind: 'AUTO_REPLY',
        createdAt: 1794054761443,
        scope: {
          ownId: 'own-primary',
          channels: ['DIRECT_MESSAGE'],
          model: 'deepseek-flash',
          modelLimit: 50,
          sendLimit: 50,
          expiresAt: null,
          workIds: [],
          futureOwnWorks: false,
          conversationIds: [],
          entireInbox: true,
          containsAny: [],
          excludesAny: [],
          instructions: '礼貌回复',
          startHour: 0,
          endHour: 24,
        },
      },
      inboxRevision: 1,
      collector: { running: false, source: null, fatal: null, channels: [] },
      pendingWorks: { count: 0 },
    },
    sync: { runId: null, running: false, cancelled: false, source: null, results: [] },
    go: 'VERIFIED',
    schema: 4,
    ...overrides,
  };
}

function makeAccount(overrides: Partial<AccountSummary>): AccountSummary {
  return {
    id: DEFAULT_ACCOUNT_ID,
    accountRef: DEFAULT_ACCOUNT_ID,
    platform: 'douyin',
    connector: 'douyin',
    ownId: 'own-1',
    displayLabel: '抖音主账号',
    status: 'ACTIVE',
    profileRef: 'profile',
    capabilities: {
      channels: ['DIRECT_MESSAGE', 'COMMENT_NOTIFICATION'],
      loginRecovery: true,
      manualSecurityRecovery: true,
      preview: true,
      readback: true,
      transport: 'browser',
    },
    autoReplyEnabled: false,
    createdAt: '2026-12-01',
    updatedAt: '2026-12-01',
    ...overrides,
  };
}

function makeFleetResources(
  overrides: Partial<FleetBrowserResourcesSnapshot> = {},
): FleetBrowserResourcesSnapshot {
  return {
    state: 'AVAILABLE',
    reason: null,
    intervalMs: 30_000,
    sampledAt: 1796191200000,
    latest: {
      treeCount: 4,
      processCount: 11,
      workingSetBytes: 1.5 * 1024 ** 3,
      privateBytes: 900 * 1024 ** 2,
      cpuSeconds: 42.3,
      elapsedMs: 18,
    },
    hour: null,
    run: null,
    slots: {
      activeResidentCount: 2,
      activeRotatingSlots: 1,
      hibernatingCount: 3,
    },
    ...overrides,
  };
}

function makeScheduler(
  overrides: Partial<SchedulerRuntimeSnapshot> = {},
): SchedulerRuntimeSnapshot {
  return {
    sampledAt: 1796191200000,
    pausedByEmergency: false,
    activeCount: 1,
    accounts: [
      {
        accountId: DEFAULT_ACCOUNT_ID,
        platformId: 'douyin',
        transport: 'browser',
        effectiveTier: 'RESIDENT',
        configuredTier: 'RESIDENT',
        hibernating: false,
        activeWork: 'collect',
        lastSuccessAt: 1796191180000,
        nextPollAt: 1796191215000,
        lastError: null,
        autoReplyReady: true,
      },
      {
        accountId: 'account_xhs_1',
        platformId: 'xiaohongshu',
        transport: 'browser',
        effectiveTier: 'ROTATING',
        configuredTier: 'ROTATING',
        hibernating: true,
        activeWork: null,
        lastSuccessAt: 1796191100000,
        nextPollAt: 1796191260000,
        lastError: null,
        autoReplyReady: true,
      },
      {
        accountId: 'account_bili_1',
        platformId: 'bilibili',
        transport: 'browser',
        effectiveTier: 'ROTATING',
        configuredTier: 'ROTATING',
        hibernating: false,
        activeWork: null,
        lastSuccessAt: null,
        nextPollAt: 1796191290000,
        lastError: 'DM_LIST_READ_FAILED',
        autoReplyReady: false,
      },
      {
        accountId: 'account_wecom_1',
        platformId: 'wecom-aibot',
        transport: 'official_api',
        effectiveTier: null,
        configuredTier: null,
        hibernating: false,
        activeWork: null,
        lastSuccessAt: 1796191190000,
        nextPollAt: null,
        lastError: null,
        autoReplyReady: true,
      },
    ],
    modelGate: {
      inFlightTotal: 1,
      queuedByPriority: { HUMAN: 0, AUTO: 0, UTILITY: 0 },
      coolingConnections: 0,
      perConnectionCap: 2,
    },
    ...overrides,
  };
}

describe('FleetSchedulerCard and multi-account scheduler UI', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });
  afterEach(() => {
    activeHooks = undefined;
    vi.unstubAllGlobals();
  });

  test('FleetSchedulerCard degrades gracefully when snapshots are missing and keeps troubleshooting collapsed', () => {
    const emptyHtml = renderToStaticMarkup(createElement(FleetSchedulerCard, {}));
    expect(emptyHtml).toContain('常驻值守');
    expect(emptyHtml).toContain('轮转待机 / 休眠省电');
    expect(emptyHtml).toContain('多账号总内存');
    expect(emptyHtml).toContain('智能模型队列');
    expect(emptyHtml).toContain('查看排障明细');
    expect(emptyHtml).toContain('--');
    expect(emptyHtml).not.toContain('NaN');
    expect(emptyHtml).not.toMatch(JARGON_PATTERN);
  });

  test('FleetSchedulerCard renders resident/rotating/hibernating counts, GiB/MiB memory, queue states, and collapsed details', () => {
    const idleHtml = renderToStaticMarkup(
      createElement(FleetSchedulerCard, {
        fleetBrowserResources: makeFleetResources(),
        scheduler: makeScheduler({
          modelGate: {
            inFlightTotal: 0,
            queuedByPriority: { HUMAN: 0, AUTO: 0, UTILITY: 0 },
            coolingConnections: 0,
            perConnectionCap: 2,
          },
        }),
      }),
    );
    expect(idleHtml).toContain('2 个');
    expect(idleHtml).toContain('1 / 3');
    expect(idleHtml).toContain('1.50 GiB');
    expect(idleHtml).toContain('空闲');
    expect(idleHtml).toContain('<details');
    expect(idleHtml).toContain('4 棵');
    expect(idleHtml).toContain('11 个');
    expect(idleHtml).toContain('30 秒');
    expect(idleHtml).toContain('2 路');
    expect(idleHtml).not.toMatch(JARGON_PATTERN);

    const queuedHtml = renderToStaticMarkup(
      createElement(FleetSchedulerCard, {
        fleetBrowserResources: makeFleetResources({
          latest: {
            treeCount: 2,
            processCount: 5,
            workingSetBytes: 512 * 1024 ** 2,
            privateBytes: 320 * 1024 ** 2,
            cpuSeconds: 10,
            elapsedMs: 12,
          },
        }),
        scheduler: makeScheduler({
          modelGate: {
            inFlightTotal: 2,
            queuedByPriority: { HUMAN: 1, AUTO: 3, UTILITY: 0 },
            coolingConnections: 0,
            perConnectionCap: 2,
          },
        }),
      }),
    );
    expect(queuedHtml).toContain('512.0 MiB');
    expect(queuedHtml).toContain('排队中 4 条');

    const coolingHtml = renderToStaticMarkup(
      createElement(FleetSchedulerCard, {
        fleetBrowserResources: makeFleetResources(),
        scheduler: makeScheduler({
          modelGate: {
            inFlightTotal: 1,
            queuedByPriority: { HUMAN: 0, AUTO: 2, UTILITY: 0 },
            coolingConnections: 1,
            perConnectionCap: 2,
          },
        }),
      }),
    );
    expect(coolingHtml).toContain('限流缓冲中');
  });

  test('setAccountResourceTier dispatches protocol v2 ACCOUNT setResourceTier command with UUID commandId', async () => {
    invokeMock.mockResolvedValueOnce({ accountId: 'account_xhs_1', tier: 'ROTATING' });
    await setAccountResourceTier('account_xhs_1', 'ROTATING', 180_000);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [cmd, payload] = invokeMock.mock.calls[0]!;
    expect(cmd).toBe('client_request_v2');
    expect(payload).toMatchObject({
      scope: { kind: 'ACCOUNT', accountRef: 'account_xhs_1' },
      body: {
        command: 'accounts',
        action: 'setResourceTier',
        accountRef: 'account_xhs_1',
        tier: 'ROTATING',
        maxIdleMs: 180_000,
      },
    });
    expect((payload as { commandId: string }).commandId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
    );
  });

  test('RuntimeView displays FleetSchedulerCard, live account pulses, next poll times, and keeps WeChat Personal row', () => {
    const accounts = [
      makeAccount({ id: DEFAULT_ACCOUNT_ID, accountRef: DEFAULT_ACCOUNT_ID, displayLabel: '抖音主号' }),
      makeAccount({
        id: 'account_xhs_1',
        accountRef: 'account_xhs_1',
        platform: 'xiaohongshu',
        connector: 'xiaohongshu',
        displayLabel: '小红书种草号',
        profileRef: 'profiles/account_xhs_1',
      }),
      makeAccount({
        id: 'account_bili_1',
        accountRef: 'account_bili_1',
        platform: 'bilibili',
        connector: 'bilibili',
        displayLabel: 'B站答疑号',
        profileRef: 'profiles/account_bili_1',
      }),
    ];
    const html = renderToStaticMarkup(
      createElement(RuntimeView, {
        status: makeStatus(),
        accounts,
        audit: [],
        auditPage: 0,
        setAuditPage: () => {},
        scheduler: makeScheduler(),
        fleetBrowserResources: makeFleetResources(),
      }),
    );
    expect(html).toContain('多账号值守调度与资源总览');
    expect(html).toContain('巡检中');
    expect(html).toContain('休眠省电');
    expect(html).toContain('异常退避');
    expect(html).toContain('个人微信协同通道');
    expect(html).toContain('未启用 · 待接入');
    expect(html).not.toMatch(JARGON_PATTERN);
  });

  test('OverviewAccountMatrix replaces hardcoded pulse/switch placeholders and wires non-primary auto-reply switches', async () => {
    const accounts = [
      makeAccount({ id: DEFAULT_ACCOUNT_ID, accountRef: DEFAULT_ACCOUNT_ID, displayLabel: '抖音主号' }),
      makeAccount({
        id: 'account_xhs_1',
        accountRef: 'account_xhs_1',
        platform: 'xiaohongshu',
        connector: 'xiaohongshu',
        displayLabel: '小红书授权号',
        autoReplyEnabled: true,
      }),
      makeAccount({
        id: 'account_bili_1',
        accountRef: 'account_bili_1',
        platform: 'bilibili',
        connector: 'bilibili',
        displayLabel: 'B站未校准号',
        autoReplyEnabled: false,
      }),
      makeAccount({
        id: 'account_wecom_1',
        accountRef: 'account_wecom_1',
        platform: 'wecom-aibot',
        connector: 'wecom-aibot',
        displayLabel: '企微直连号',
        autoReplyEnabled: false,
      }),
    ];

    const syncingHtml = renderToStaticMarkup(
      createElement(OverviewAccountMatrix, {
        status: makeStatus(),
        accounts,
        analytics: null,
        busy: '',
        pendingAutoReply: null,
        onToggleAuto: () => {},
        onNavigate: () => {},
      }),
    );
    expect(syncingHtml).toContain('状态同步中');
    expect(syncingHtml).not.toContain('脉搏待接入');
    expect(syncingHtml).not.toContain('单号独立开关待后端接入');

    const onToggleAccountAuto = vi.fn(async () => {});
    const liveView = mount(OverviewAccountMatrix, {
      status: makeStatus(),
      accounts,
      analytics: null,
      scheduler: makeScheduler(),
      busy: '',
      pendingAutoReply: null,
      onToggleAuto: () => {},
      onToggleAccountAuto,
      onNavigate: () => {},
    });
    try {
      const liveHtml = liveView.markup();
      expect(liveHtml).toContain('巡检中');
      expect(liveHtml).toContain('休眠省电');
      expect(liveHtml).toContain('异常退避');
      expect(liveHtml).toContain('直连待命');
      expect(liveHtml).not.toMatch(JARGON_PATTERN);

      const switches = findElements(
        liveView.tree(),
        el => typeof el.props['aria-label'] === 'string' && String(el.props['aria-label']).includes('自动回复开关'),
      );
      expect(switches).toHaveLength(4);
      const xhsSwitch = switches.find(s => s.props['aria-label'] === '小红书授权号 自动回复开关')!;
      const biliSwitch = switches.find(s => s.props['aria-label'] === 'B站未校准号 自动回复开关')!;
      const wecomSwitch = switches.find(s => s.props['aria-label'] === '企微直连号 自动回复开关')!;
      expect(xhsSwitch.props.disabled).toBe(false);
      expect(wecomSwitch.props.disabled).toBe(false);
      expect(biliSwitch.props.disabled).toBe(true);
      expect(biliSwitch.props.title).toContain('请先完成通道校准与自动回复授权');

      (xhsSwitch.props.onCheckedChange as (checked: boolean) => void)(false);
      await vi.waitFor(() => expect(onToggleAccountAuto).toHaveBeenCalledWith('account_xhs_1', false));
    } finally {
      liveView.unmount();
    }

    // Fallback path without onToggleAccountAuto sends setAutomaticReply directly scoped to accountRef
    invokeMock.mockResolvedValueOnce(makeStatus({ account: { id: 'account_wecom_1', identity: 'bot-1' } }));
    const fallbackView = mount(OverviewAccountMatrix, {
      status: makeStatus(),
      accounts,
      analytics: null,
      scheduler: makeScheduler(),
      busy: '',
      pendingAutoReply: null,
      onToggleAuto: () => {},
      onNavigate: () => {},
    });
    try {
      const wecomSwitch = findElements(
        fallbackView.tree(),
        el => el.props['aria-label'] === '企微直连号 自动回复开关',
      )[0]!;
      (wecomSwitch.props.onCheckedChange as (checked: boolean) => void)(true);
      await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));
      expect(invokeMock).toHaveBeenCalledWith(
        'client_request_v2',
        expect.objectContaining({
          scope: { kind: 'ACCOUNT', accountRef: 'account_wecom_1' },
          body: { command: 'setAutomaticReply', enabled: true },
        }),
      );
    } finally {
      fallbackView.unmount();
    }

    const emergencyView = mount(OverviewAccountMatrix, {
      status: makeStatus({ paused: true }),
      accounts,
      analytics: null,
      scheduler: makeScheduler({ pausedByEmergency: true }),
      busy: '',
      pendingAutoReply: null,
      onToggleAuto: () => {},
      onToggleAccountAuto,
      onNavigate: () => {},
    });
    try {
      const emergencySwitches = findElements(
        emergencyView.tree(),
        el => typeof el.props['aria-label'] === 'string' && String(el.props['aria-label']).includes('自动回复开关'),
      );
      for (const sw of emergencySwitches) {
        expect(sw.props.disabled).toBe(true);
      }
    } finally {
      emergencyView.unmount();
    }
  });

  test('OverviewAccountMatrix distinguishes autoReplyActive from unrevoked grant, guards uncalibrated viewed accounts, and allows turning off', () => {
    const accounts = [
      makeAccount({ id: DEFAULT_ACCOUNT_ID, accountRef: DEFAULT_ACCOUNT_ID, displayLabel: '抖音主号' }),
      makeAccount({
        id: 'account_xhs_1',
        accountRef: 'account_xhs_1',
        platform: 'xiaohongshu',
        connector: 'xiaohongshu',
        displayLabel: '小红书休眠授权号',
        autoReplyEnabled: true,
      }),
      makeAccount({
        id: 'account_bili_1',
        accountRef: 'account_bili_1',
        platform: 'bilibili',
        connector: 'bilibili',
        displayLabel: 'B站未校准号',
        autoReplyEnabled: true,
      }),
    ];
    const baseScheduler = makeScheduler();
    const scheduler: SchedulerRuntimeSnapshot = {
      ...baseScheduler,
      accounts: [
        baseScheduler.accounts[0]!,
        { ...baseScheduler.accounts[1]!, autoReplyReady: true, autoReplyActive: false },
        { ...baseScheduler.accounts[2]!, autoReplyReady: false, autoReplyActive: true },
      ],
    };
    const baseStatusWithPolicy = makeStatus();
    const viewedUncalibratedStatus = makeStatus({
      account: { id: 'account_bili_1', identity: 'bili-1' },
      configuredMode: 'MANUAL',
      automation: baseStatusWithPolicy.automation,
    });
    const view = mount(OverviewAccountMatrix, {
      status: viewedUncalibratedStatus,
      activeAccountRef: 'account_bili_1',
      accounts,
      analytics: null,
      scheduler,
      busy: '',
      pendingAutoReply: null,
      onToggleAuto: () => {},
      onNavigate: () => {},
    });
    try {
      const switches = findElements(
        view.tree(),
        el => typeof el.props['aria-label'] === 'string' && String(el.props['aria-label']).includes('自动回复开关'),
      );
      const xhsSwitch = switches.find(s => s.props['aria-label'] === '小红书休眠授权号 自动回复开关')!;
      const biliSwitch = switches.find(s => s.props['aria-label'] === 'B站未校准号 自动回复开关')!;
      // Unrevoked grant in MANUAL mode renders checked=false instead of misreading acc.autoReplyEnabled
      expect(xhsSwitch.props.checked).toBe(false);
      expect(xhsSwitch.props.disabled).toBe(false);
      // Uncalibrated active row remains turn-off-able
      expect(biliSwitch.props.checked).toBe(true);
      expect(biliSwitch.props.disabled).toBe(false);
    } finally {
      view.unmount();
    }

    const uncalibratedOffScheduler: SchedulerRuntimeSnapshot = {
      ...scheduler,
      accounts: [
        scheduler.accounts[0]!,
        scheduler.accounts[1]!,
        { ...scheduler.accounts[2]!, autoReplyReady: false, autoReplyActive: false },
      ],
    };
    const offView = mount(OverviewAccountMatrix, {
      status: viewedUncalibratedStatus,
      activeAccountRef: 'account_bili_1',
      accounts,
      analytics: null,
      scheduler: uncalibratedOffScheduler,
      busy: '',
      pendingAutoReply: null,
      onToggleAuto: () => {},
      onNavigate: () => {},
    });
    try {
      const biliSwitch = findElements(
        offView.tree(),
        el => el.props['aria-label'] === 'B站未校准号 自动回复开关',
      )[0]!;
      expect(biliSwitch.props.checked).toBe(false);
      expect(biliSwitch.props.disabled).toBe(true);
    } finally {
      offView.unmount();
    }
  });

  test('DiagnosticsPanel mounts FleetSchedulerCard when diagnostics snapshot includes fleet and scheduler data', async () => {
    vi.stubGlobal('window', {
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    invokeMock.mockResolvedValueOnce({
      version: 1,
      timeRangeSupported: false,
      fleetBrowserResources: makeFleetResources(),
      scheduler: makeScheduler(),
      model: {
        total: {
          requests: 0,
          knownUsageRequests: 0,
          unknownUsageRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          elapsedSamples: 0,
          averageElapsedMs: null,
          p95ElapsedMs: null,
        },
        groups: [],
      },
      blockers: [],
      collection: {
        channels: [],
        works: { included: 0, historical: 0, review: 0 },
        conversations: { total: 0, neverRead: 0 },
      },
      performance: [],
      evidence: { running: false, nextAt: 0, error: null, report: null },
    });
    const onSnapshot = vi.fn();
    const panel = mount(DiagnosticsPanel, { onSnapshot });
    try {
      await vi.waitFor(() => expect(panel.markup()).toContain('多账号值守调度与资源总览'));
      expect(panel.markup()).toContain('1.50 GiB');
      expect(onSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      panel.unmount();
    }
  });
});
