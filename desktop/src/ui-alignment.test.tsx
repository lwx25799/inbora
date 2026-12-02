import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { DEFAULT_ACCOUNT_ID } from '../../src/contracts/account.js';
import type { AccountSummary, Status, Thread } from './api';
import { AccountDetailSheet } from './components/AccountDetailSheet';
import { AddAccountSheet } from './components/AddAccountSheet';
import { AutomationRuleSimulator } from './components/AutomationRuleSimulator';
import { InboxRightPanel } from './components/InboxRightPanel';
import { ModelEditorSheet } from './components/ModelEditorSheet';
import { normalizePlatformId } from './components/platform-meta';
import { DirectMessageChat, mergeWithLiveProjection } from './DirectMessageChat';
import { AccountsOverviewHeader } from './views/AccountsOverviewHeader';
import { OverviewView } from './views/OverviewView';
import { RuntimeView, buildRedactedAuditCsv } from './views/RuntimeView';
import { SystemSettingsView } from './views/SystemSettingsView';

const JARGON_PATTERN = /无头|有头|schema3|schema4|DPAPI|协议\s*v2/iu;

function makeStatus(overrides: Partial<Status> = {}): Status {
  return {
    runtime: 'synthetic-alignment',
    account: { id: DEFAULT_ACCOUNT_ID, identity: 'own-align-1' },
    operator: {
      id: 'op-align',
      permissions: ['READ', 'EDIT', 'SEND', 'CONTROL'],
      expiresAt: Date.now() + 60_000,
    },
    mode: 'MANUAL',
    configuredMode: 'MANUAL',
    paused: false,
    browser: {
      state: 'OPEN_LAST_READ_VERIFIED',
      mode: 'headless',
      loginRecovery: false,
      version: '130',
    },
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
      collection: {
        ownId: 'own-align-1',
        comments: true,
        inbox: true,
        commentIntervalMs: 30_000,
        dmIntervalMs: 15_000,
      },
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
    id: 'account_001',
    accountRef: 'account_001',
    platform: 'douyin',
    connector: 'douyin',
    displayLabel: '门店主号',
    status: 'ACTIVE',
    ownId: 'dy-1001',
    profileRef: 'profiles/dy-1001',
    capabilities: {
      channels: ['COMMENT_NOTIFICATION', 'DIRECT_MESSAGE'],
      loginRecovery: true,
      manualSecurityRecovery: true,
      preview: true,
      readback: true,
    },
    autoReplyEnabled: true,
    createdAt: '2026-11-20',
    updatedAt: '2026-11-28',
    ...overrides,
  };
}

function makeThread(): Thread {
  return {
    groupKey: 'dm:conv-101',
    targetKey: 'dm:conv-101',
    avatarKey: 'dm:conv-101',
    replyStatus: 'REPLIED',
    conversationReplyStatus: 'REPLIED',
    controlledTrial: false,
    workUrl: 'https://www.douyin.com/video/987654',
    event: {
      id: 'evt-1',
      binding: 'binding-1',
      status: 'CONFIRMED',
      payload: {
        accountId: DEFAULT_ACCOUNT_ID,
        channel: 'DIRECT_MESSAGE',
        platformEventId: 'pe-1',
        actorId: 'peer-1',
        actorName: '测试访客',
        text: '请问发货要几天',
        occurredAt: '2026-11-28T06:00:00.000Z',
        videoId: '987654',
        commentId: null,
        conversationId: 'conv-101',
        direction: 'INCOMING',
        kind: 'DM',
        evidenceId: 'ev-1',
      },
    },
    draft: null,
    history: [],
    contextVersion: '0'.repeat(64),
    ownership: {
      operator_id: null,
      generation: 1,
      lease_expires_at: 0,
      isMine: false,
    },
    capability: { state: 'READY', reason: '', evidence: 'ok' },
    strong: true,
    paused: false,
    frozen: false,
    intent: { id: 'intent-88', status: 'CONFIRMED' },
    receipt: {
      result: 'DELIVERED',
      verified_at: '2026-11-28T06:01:00.000Z',
      proof_ref: 'proof-abc-999',
    },
    suggestions: [],
    verification: {
      state: 'CONFIRMED',
      attempts: 1,
      last_error: null,
      verified: 1,
      checked_at: 1794054800000,
    },
  };
}

test('OverviewView keeps 0-baseline safe without NaN or ui-preview fake brand strings', () => {
  const status = makeStatus();
  const html = renderToStaticMarkup(
    createElement(OverviewView, {
      status,
      inbox: { items: [], total: 0, unreadTotal: 0, page: 0, pageSize: 20 },
      busy: '',
      pendingAutoReply: null,
      accounts: [],
      audit: [],
      onSync: () => {},
      onNavigate: () => {},
      onSelectEvent: () => {},
      onToggleAuto: async () => {},
    }),
  );

  expect(html).toContain('客服值守台');
  expect(html).toContain('待接入');
  expect(html).toContain('状态同步中');
  expect(html).not.toContain('脉搏待接入');
  expect(html).not.toContain('单号独立开关待后端接入');
  expect(html).not.toContain('NaN');
  expect(html).not.toContain('禾木手作');
  expect(html).not.toContain('林晚晴');
  expect(html).not.toMatch(JARGON_PATTERN);
});

test('InboxRightPanel renders customer, knowledge, and delivery tabs with honest states', () => {
  const status = makeStatus();
  const thread = makeThread();

  const customerHtml = renderToStaticMarkup(
    createElement(InboxRightPanel, {
      open: true,
      activeTab: 'customer',
      onTabChange: () => {},
      onClose: () => {},
      thread,
      status,
      accountLabel: '门店主号',
      accountPlatform: 'douyin',
      readOnly: false,
      block: '',
      send: { commandId: 'cmd-77', status: 'CONFIRMED', reason: null },
    }),
  );
  expect(customerHtml).toContain('测试访客');
  expect(customerHtml).toContain('客户标签');
  expect(customerHtml).toContain('待接入');
  expect(customerHtml).toContain('987654');
  expect(customerHtml).not.toContain('禾木手作');
  expect(customerHtml).not.toMatch(JARGON_PATTERN);

  const kbHtml = renderToStaticMarkup(
    createElement(InboxRightPanel, {
      open: true,
      activeTab: 'knowledge',
      onTabChange: () => {},
      onClose: () => {},
      thread,
      status,
      readOnly: false,
      block: '',
      send: null,
    }),
  );
  expect(kbHtml).toContain('检索知识库');

  const deliveryHtml = renderToStaticMarkup(
    createElement(InboxRightPanel, {
      open: true,
      activeTab: 'delivery',
      onTabChange: () => {},
      onClose: () => {},
      thread,
      status,
      readOnly: false,
      block: '',
      send: { commandId: 'cmd-77', status: 'CONFIRMED', reason: null },
    }),
  );
  expect(deliveryHtml).toContain('cmd-77');
  expect(deliveryHtml).toContain('proof-abc-999');
  expect(deliveryHtml).toContain('已回复');

  const rawEnumHtml = renderToStaticMarkup(
    createElement(InboxRightPanel, {
      open: true,
      activeTab: 'delivery',
      onTabChange: () => {},
      onClose: () => {},
      thread: {
        ...thread,
        intent: { id: 'intent-99', status: 'INTENT_RECORDED' },
        verification: {
          state: 'REVIEW',
          attempts: 3,
          last_error: 'NO_COMPLETE_PROOF',
          verified: 0,
          checked_at: 1794054800000,
        },
        followup: {
          draft: null,
          eligible: true,
          reason: null,
          latestTurn: {
            commandId: 'turn-1',
            text: '续发消息',
            status: 'EXHAUSTED',
            reason: null,
            intentId: null,
            verifiedAt: null,
          },
        },
      },
      status,
      readOnly: false,
      block: '',
      send: { commandId: 'cmd-88', status: 'SENDING', reason: null },
    }),
  );
  expect(rawEnumHtml).toContain('已记录发送意图');
  expect(rawEnumHtml).toContain('发送中');
  expect(rawEnumHtml).toContain('需人工复核');
  expect(rawEnumHtml).toContain('核验次数已用尽');
  expect(rawEnumHtml).not.toContain('INTENT_RECORDED');
  expect(rawEnumHtml).not.toContain('EXHAUSTED');
});

test('AccountsOverviewHeader handles empty and populated accounts safely without NaN', () => {
  const emptyHtml = renderToStaticMarkup(
    createElement(AccountsOverviewHeader, {
      accounts: [],
      platformFilter: 'ALL',
      onPlatformFilterChange: () => {},
      searchQuery: '',
      onSearchQueryChange: () => {},
      onOpenAddAccount: () => {},
    }),
  );
  expect(emptyHtml).toContain('0%');
  expect(emptyHtml).toContain('接入账号');
  expect(emptyHtml).not.toContain('NaN');
  expect(emptyHtml).not.toMatch(JARGON_PATTERN);

  const filledHtml = renderToStaticMarkup(
    createElement(AccountsOverviewHeader, {
      accounts: [makeAccount()],
      activeAccountRef: 'account_001',
      platformFilter: 'ALL',
      onPlatformFilterChange: () => {},
      searchQuery: '',
      onSearchQueryChange: () => {},
    }),
  );
  expect(filledHtml).toContain('门店主号');
  expect(filledHtml).toContain('100%');
});

test('AutomationRuleSimulator distinguishes allowed, paused, AI_ASSISTED, and emergencyStopped states', () => {
  const normalHtml = renderToStaticMarkup(
    createElement(AutomationRuleSimulator, {
      enabled: true,
      mode: 'LIMITED_AUTO',
      emergencyStopped: false,
    }),
  );
  expect(normalHtml).toContain('规则命中预演台');
  expect(normalHtml).toContain('离线关键字示意');
  expect(normalHtml).toContain('放行');

  const assistedHtml = renderToStaticMarkup(
    createElement(AutomationRuleSimulator, {
      enabled: false,
      mode: 'AI_ASSISTED',
      emergencyStopped: false,
    }),
  );
  expect(assistedHtml).toContain('未开启规则自动回复');

  const pausedHtml = renderToStaticMarkup(
    createElement(AutomationRuleSimulator, {
      enabled: false,
      mode: 'LIMITED_AUTO',
      paused: true,
      emergencyStopped: false,
    }),
  );
  expect(pausedHtml).toContain('已暂停：自动回复与发送暂缓执行');

  const stopHtml = renderToStaticMarkup(
    createElement(AutomationRuleSimulator, {
      enabled: true,
      mode: 'LIMITED_AUTO',
      emergencyStopped: true,
    }),
  );
  expect(stopHtml).toContain('全局急停已冻结');
});

test('normalizePlatformId normalizes hyphen/underscore IDs and falls back unknown platforms safely', () => {
  expect(normalizePlatformId('wecom_aibot')).toBe('wecom-aibot');
  expect(normalizePlatformId('wecom-aibot')).toBe('wecom-aibot');
  expect(normalizePlatformId('wechat_kf')).toBe('wechat-kf');
  expect(normalizePlatformId('wechat-kf')).toBe('wechat-kf');
  expect(normalizePlatformId('wechat_personal')).toBe('wechat-personal');
  expect(normalizePlatformId('mock')).toBe('mock-platform');
  expect(normalizePlatformId('future-commerce')).toBe('unknown');
  expect(normalizePlatformId('')).toBe('unknown');
});

test('buildRedactedAuditCsv prevents CSV formula injection and masks raw IDs', () => {
  const csv = buildRedactedAuditCsv([
    {
      time: '2026-11-28T06:00:00.000Z',
      event_type: 'CONFIRMED',
      entity_id: 'secret-event-123',
      detail_redacted: '=cmd|calc {"operatorId":"op-secret-9","note":"+test"}',
    },
    {
      time: '2026-11-28T06:01:00.000Z',
      event_type: 'MANUAL_RETRY_AUTHORIZED',
      entity_id: 'secret-intent-456',
      detail_redacted: JSON.stringify({
        eventId: 'evt-leak-1',
        draftId: 'draft-leak-2',
        previousIntentId: 'intent-leak-3',
        eventIds: ['evt-a', 'evt-b'],
        marked: 2,
      }),
    },
  ]);
  expect(csv).toContain('回复确认送达');
  expect(csv).toContain('对象 #1');
  expect(csv).toContain('对象 #2');
  expect(csv).toContain('marked=2');
  expect(csv).not.toContain('secret-event-123');
  expect(csv).not.toContain('secret-intent-456');
  expect(csv).not.toContain('op-secret-9');
  expect(csv).not.toContain('evt-leak-1');
  expect(csv).not.toContain('draft-leak-2');
  expect(csv).not.toContain('intent-leak-3');
  expect(csv).not.toContain('evt-a');
  expect(csv).not.toContain('CONFIRMED');
  expect(csv).toContain("'=cmd|calc");
});

test('DirectMessageChat exposes role=log and LIMITED_AUTO takeover button when unowned (including followup-allowed REPLIED)', () => {
  const thread = {
    ...makeThread(),
    replyStatus: 'REPLIED' as const,
    intent: { id: 'intent-done', status: 'CONFIRMED' },
    receipt: { result: 'DELIVERED', verified_at: '2026-11-28T06:01:00.000Z', proof_ref: 'proof-done' },
    verification: undefined,
    followup: { draft: null, eligible: true, reason: null, latestTurn: null },
  };
  const status = makeStatus({ configuredMode: 'LIMITED_AUTO', mode: 'LIMITED_AUTO' });
  const html = renderToStaticMarkup(
    createElement(DirectMessageChat, {
      detailElement: { current: null },
      dialogElement: { current: null },
      thread,
      status,
      setStatus: () => {},
      selected: thread.event.id,
      choose: () => {},
      busy: '',
      act: async (_l, fn) => fn(),
      setNotice: () => {},
      openDialog: async () => {},
      closeDialog: async () => {},
      readOnly: false,
      localDraft: false,
      saving: false,
      dirty: false,
      error: '',
      notice: '',
      text: '',
      setText: () => {},
      setSuggestionId: () => {},
      refreshThread: async () => {},
      block: '',
      send: null,
      sendCurrentText: async () => {},
    }),
  );
  expect(html).toContain('role="log"');
  expect(html).toContain('接管回复');
});

test('mergeWithLiveProjection drops out: item replaced by observed: within 800ms even at live boundary', () => {
  const merged = mergeWithLiveProjection(
    [
      {
        id: 'in:older-1',
        eventId: 'evt-old',
        direction: 'INCOMING',
        text: '早期询问',
        occurredAt: '2026-11-28T06:00:00.000Z',
        historical: true,
        origin: 'OBSERVED',
        attachments: [],
      },
      {
        id: 'out:intent-1',
        eventId: 'evt-1',
        direction: 'OUTGOING',
        text: '已经为您加急发出',
        occurredAt: '2026-11-28T06:01:00.000Z',
        historical: false,
        origin: 'CONFIRMED',
        attachments: [],
      },
    ],
    [
      {
        id: 'observed:native-1',
        eventId: 'evt-native-1',
        direction: 'OUTGOING',
        text: '已经为您加急发出',
        occurredAt: '2026-11-28T06:01:00.800Z',
        historical: false,
        origin: 'OBSERVED',
        attachments: [],
      },
    ],
  );
  expect(merged.map(item => item.id)).toEqual(['in:older-1', 'observed:native-1']);
});

test('RuntimeView displays process topology, WeChat Personal notice, and CSV export button', () => {
  const status = makeStatus();
  const html = renderToStaticMarkup(
    createElement(RuntimeView, {
      status,
      accounts: [makeAccount()],
      audit: [
        {
          time: '2026-11-28T06:00:00.000Z',
          event_type: 'CONFIRMED',
          entity_id: 'evt-1',
          detail_redacted: '已核对送达',
        },
      ],
      auditPage: 0,
      setAuditPage: () => {},
    }),
  );
  expect(html).toContain('导出脱敏记录');
  expect(html).toContain('多账号值守调度与资源总览');
  expect(html).toContain('进程隔离与通道形态拓扑');
  expect(html).toContain('门店主号');
  expect(html).toContain('个人微信协同通道');
  expect(html).toContain('未启用 · 待接入');
  expect(html).not.toMatch(JARGON_PATTERN);
});

test('SystemSettingsView renders left section nav and emergency stop view without jargon', () => {
  const baseProps = {
    status: makeStatus(),
    runtime: 'D:\\Inbora\\.local\\runtime',
    busy: '',
    theme: 'light' as const,
    onToggleTheme: () => {},
    act: async (_label: string, fn: () => Promise<void>) => fn(),
    update: () => {},
    stop: () => {},
    reconnect: async () => {},
  };

  const normalHtml = renderToStaticMarkup(createElement(SystemSettingsView, baseProps));
  expect(normalHtml).toContain('系统设置分组');
  expect(normalHtml).toContain('外观与快捷键');
  expect(normalHtml).toContain('本机助手（16 工具）');
  expect(normalHtml).toContain('隐私与本地缓存');
  expect(normalHtml).not.toMatch(JARGON_PATTERN);

  const mcpHtml = renderToStaticMarkup(
    createElement(SystemSettingsView, { ...baseProps, initialSection: 'mcp' }),
  );
  expect(mcpHtml).toContain('inbora_send_reply');
  expect(mcpHtml).not.toMatch(JARGON_PATTERN);

  const stoppedHtml = renderToStaticMarkup(
    createElement(SystemSettingsView, {
      ...baseProps,
      status: makeStatus({
        automation: {
          ...makeStatus().automation!,
          emergencyStopped: true,
        },
      }),
    }),
  );
  expect(stoppedHtml).toContain('全局急停已持久生效');
  expect(stoppedHtml).toContain('恢复运行');
  expect(stoppedHtml).not.toMatch(JARGON_PATTERN);
});

test('Sheet drawers render cleanly in SSR and expose required platform/editor copy', () => {
  const status = makeStatus();
  const account = makeAccount();
  expect(() =>
    renderToStaticMarkup(
      createElement(AddAccountSheet, {
        open: false,
        onOpenChange: () => {},
        runtime: 'synthetic',
        disabled: false,
      }),
    ),
  ).not.toThrow();

  expect(() =>
    renderToStaticMarkup(
      createElement(AccountDetailSheet, {
        open: false,
        onOpenChange: () => {},
        account,
        status,
        busy: '',
        onUpdated: async () => {},
      }),
    ),
  ).not.toThrow();

  expect(() =>
    renderToStaticMarkup(
      createElement(ModelEditorSheet, {
        open: false,
        onOpenChange: () => {},
        sessionKey: '1',
        change: async () => undefined,
        onCreated: () => {},
        onClose: () => {},
        budgetExhausted: false,
        stopped: false,
        refreshing: false,
        selectionRevision: 1,
      }),
    ),
  ).not.toThrow();
});
