import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { ModelConcurrencyGate } from '../../src/ai/model-concurrency-gate.js';
import { AccountWorkScheduler } from '../../src/app/account-work-scheduler.js';
import { type ChannelCredentialProtector } from '../../src/app/channel-credentials.js';
import { readDiagnostics } from '../../src/app/diagnostics.js';
import {
  dispatchTrustedServiceCommand,
  parseSidecarFrame,
  routeSidecarEnvelope,
  type SidecarCommand,
} from '../../src/app/protocol-v2-router.js';
import { PlatformAutoSendStagger } from '../../src/app/reply-pipeline/platform-stagger.js';
import { RuntimeEventBus } from '../../src/app/runtime-event-bus.js';
import { ClientService } from '../../src/app/service.js';
import { webPlatformReplyMappingPath } from '../../src/config/web-platform-mapping.js';
import {
  BILIBILI_PLATFORM_ID,
  DOUYIN_PLATFORM_ID,
  WECHAT_KF_PLATFORM_ID,
  WECOM_AIBOT_PLATFORM_ID,
  XIAOHONGSHU_PLATFORM_ID,
} from '../../src/contracts/account.js';
import type { ProtocolScope } from '../../src/contracts/protocol-v2.js';
import { Blocked, DEFAULT_ACCOUNT_ID, eventBinding, targetKey } from '../../src/core/contracts.js';
import { WeChatKfPlatformConnector } from '../../src/platform/wechat-kf/connector.js';
import { WecomAibotPlatformConnector } from '../../src/platform/wecom-aibot/connector.js';
import type { WecomWebSocketLike, WecomWebSocketListener } from '../../src/platform/wecom-aibot/types.js';
import { AccountCollectionProgressStore } from '../../src/storage/account-collection-progress.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { ResourceTierStore } from '../../src/storage/resource-tier-store.js';
import { EventStore } from '../../src/storage/store.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { candidate, pending, privateTemp } from '../helpers.js';
import { chatAnswer, deferred, installFixtureKey, modelFixture } from '../model-provider-helpers.js';

const pipeSecret = 'cd'.repeat(32);
const globalScope: ProtocolScope = { kind: 'GLOBAL' };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

function createMemoryProtector(): ChannelCredentialProtector {
  return {
    async protect(plaintext) {
      return Buffer.from(plaintext);
    },
    async unprotect(ciphertext) {
      return Buffer.from(ciphertext);
    },
  };
}

function harness(service: ClientService, token: string) {
  const context = {
    accounts: service.accounts,
    lifecycleCommandIds: new Map<string, string>(),
    dispatch: (body: SidecarCommand, scope?: ProtocolScope) => {
      if (body.command === 'connect' || body.command === 'disconnect') throw new Error('Unexpected lifecycle');
      return dispatchTrustedServiceCommand(service, token, body, scope);
    },
  };
  const request = (body: unknown, scope: ProtocolScope, commandId?: string) => {
    const parsed = parseSidecarFrame(JSON.stringify({
      protocol: 2, requestId: randomUUID(), secret: pipeSecret, scope, commandId, body,
    }), pipeSecret);
    if (parsed.kind !== 'request') throw new Error('Expected request frame');
    return routeSidecarEnvelope(parsed.envelope, context);
  };
  return { request };
}

class FakeWecomSocket implements WecomWebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  private closed = false;
  private readonly listeners = new Map<string, Set<WecomWebSocketListener>>();
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: WecomWebSocketListener): void {
    const set = this.listeners.get(type) ?? new Set<WecomWebSocketListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: WecomWebSocketListener): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: 'open' | 'message' | 'error' | 'close', event: { data?: string | Buffer; code?: number; reason?: string } = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  openNow(): void {
    if (this.closed) return;
    this.readyState = 1;
    this.emit('open');
  }
  send(data: string): void {
    this.sent.push(data);
    const frame = JSON.parse(data) as { cmd?: string; headers?: { req_id?: string } };
    const reqId = frame.headers?.req_id ?? 'req-missing';
    if (frame.cmd === 'aibot_subscribe' || frame.cmd === 'aibot_respond_msg') {
      queueMicrotask(() => {
        if (!this.closed) this.emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' }) });
      });
    }
  }
  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', { code, reason });
  }
}

async function writeStrictXhsReplyMapping(root: string, accountId: string, selfId: string): Promise<void> {
  const accountRoot = join(root, 'accounts', accountId);
  await mkdir(join(accountRoot, 'mappings'), { recursive: true });
  const origin = 'https://creator.xiaohongshu.com';
  const replyMapping = {
    version: 1,
    platform: XIAOHONGSHU_PLATFORM_ID,
    environment: 'production',
    origin,
    entryUrl: `${origin}/`,
    evidenceRef: 'ev-cal-1',
    selfId,
    selectors: {
      selfId: '#self-id',
      selfIdAttribute: 'data-uid',
      dm: {
        pane: '#dm-pane',
        activeConversationIdAttribute: 'data-conversation-id',
        messages: '.dm-msg',
        messageIdAttribute: 'data-message-id',
        senderIdAttribute: 'data-sender-id',
        messageText: '.dm-text',
        messageTime: '.dm-time',
        messageTimeAttribute: 'data-occurred-at',
        fromMeClass: 'from-me',
        composer: '#dm-composer',
        send: '#dm-send',
        outgoingRows: '#outs .dm-msg.from-me',
        proofText: '.reply-text',
        proofTime: '.reply-time',
        proofTimeAttribute: 'data-occurred-at',
      },
    },
  };
  await writeFile(webPlatformReplyMappingPath(accountRoot, XIAOHONGSHU_PLATFORM_ID), JSON.stringify(replyMapping), 'utf8');
}

async function createTimedService(initialNow = 1_700_000_000_000, transport?: typeof fetch) {
  let clock = initialNow;
  vi.useFakeTimers({ now: clock, toFake: ['Date'] });
  const now = () => clock;
  const f = await modelFixture(transport);
  await f.service.close();
  const service = new ClientService(f.store, f.service.browser, f.service['provider'], now);
  await service.loadSettings();
  const token = service.authority.issueSession();
  cleanups.push(async () => {
    await service.close();
    f.store.close();
  });
  return {
    root: f.root,
    store: f.store,
    service,
    token,
    getNow: () => clock,
    advance: (ms: number) => {
      clock += ms;
      vi.setSystemTime(clock);
    },
  };
}

async function resolveSelectedModelId(service: ClientService, token: string): Promise<string> {
  const res = await service.dispatch(token, { command: 'modelProviders', action: 'list' }) as {
    selection?: { modelId?: string | null };
  };
  return res.selection?.modelId ?? 'deepseek-flash';
}

test('1. RESIDENT/<120s secondary collects in background via AccountWorkScheduler & ROTATING enforces interactive lease/timeout isolation', async () => {
  const ctx = await createTimedService(1_700_000_000_000);
  const { service, token, store } = ctx;
  service.accounts.configureWebOptions({ workerMode: 'synthetic' });
  const { request } = harness(service, token);

  const observedAccounts: string[] = [];
  vi.spyOn(BrowserWorkerHost.prototype, 'identity').mockImplementation(async (_channel, ownId) => ({
    ownId: ownId ?? 'own', mappingDigest: 'digest-1', browserVersion: '1.0.0.0',
  }));
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId, index }) => {
    const id = accountId ?? DEFAULT_ACCOUNT_ID;
    if ((index ?? 0) > 0) return null;
    observedAccounts.push(id);
    return {
      ownId: `own_${id}`,
      scope: `conv-${id}`,
      evidenceId: `ev-${id}`,
      events: [candidate({ accountId: id, platformEventId: `msg-${id}`, conversationId: `conv-${id}`, text: `hi ${id}`, occurredAt: new Date(ctx.getNow()).toISOString() })],
    };
  });

  for (const [id, platform] of [
    ['xhs_fast', XIAOHONGSHU_PLATFORM_ID],
    ['bili_res2', BILIBILI_PLATFORM_ID],
    ['bili_rot1', BILIBILI_PLATFORM_ID],
    ['xhs_rot2', XIAOHONGSHU_PLATFORM_ID],
    ['bili_rot3', BILIBILI_PLATFORM_ID],
  ] as const) {
    expect(await request({
      command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
      platform, connector: platform, accountId: id, ownId: `own_${id}`,
    }, globalScope)).toMatchObject({ ok: true });
    await request({
      command: 'configureCollection',
      settings: {
        ownId: `own_${id}`, comments: false, inbox: id === 'xhs_fast',
        commentIntervalMs: 120_000, dmIntervalMs: id === 'xhs_fast' ? 30_000 : 120_000,
      },
    }, { kind: 'ACCOUNT', accountRef: id }, randomUUID());
  }

  // Trigger AccountWorkScheduler tick directly: xhs_fast (<120s promoted to RESIDENT) collects without black hole!
  await service.workScheduler.tick();
  await expect.poll(() => observedAccounts).toContain('xhs_fast');
  await service.workScheduler.drain();
  const fastProgress = new AccountCollectionProgressStore(store.db, ctx.getNow).get('xhs_fast', 'dm');
  expect(fastProgress).toMatchObject({ accountId: 'xhs_fast', source: 'dm', lastSuccess: ctx.getNow(), nextAt: ctx.getNow() + 30_000, failures: 0 });
  expect(service.accounts.slotScheduler.getSlot('bili_rot1')?.tier).toBe('ROTATING');
  expect(service.accounts.slotScheduler.getSlot('xhs_rot2')?.tier).toBe('ROTATING');
  expect(service.accounts.slotScheduler.getSlot('bili_rot3')?.tier).toBe('ROTATING');

  // Saturate ROTATING cap=2 with background leases on bili_rot1 & xhs_rot2; 3rd ROTATING interactive observe fails isolated timeout
  const release1 = await service.accounts.slotScheduler.acquireSlot('bili_rot1', 'background');
  const release2 = await service.accounts.slotScheduler.acquireSlot('xhs_rot2', 'background');
  try {
    (service.accounts.slotScheduler as unknown as { acquireTimeoutMs: number }).acquireTimeoutMs = 40;
    const timeoutRes = await request({ command: 'observe', source: 'dm' }, { kind: 'ACCOUNT', accountRef: 'bili_rot3' }, randomUUID());
    expect(timeoutRes).toMatchObject({ ok: false, error: 'SLOT_ACQUIRE_TIMEOUT' });
  } finally {
    release1();
    release2();
  }

  // Once slot released, bili_rot3 interactive observe succeeds normally
  const okRes = await request({ command: 'observe', source: 'dm' }, { kind: 'ACCOUNT', accountRef: 'bili_rot3' }, randomUUID());
  expect(okRes).toMatchObject({ ok: true });
  expect(observedAccounts).toContain('bili_rot3');
});

test('2. uncalibrated secondary rejects LIMITED_AUTO vs calibrated replies once via SendCoordinator & respects stopAbort guards', async () => {
  let activeModel = 'deepseek-flash';
  const ctx = await createTimedService(1_700_000_000_000, async () => chatAnswer('小助手已收到您的消息', activeModel));
  const { root, service, token, store } = ctx;
  service.accounts.configureWebOptions({ workerMode: 'synthetic' });
  await installFixtureKey(service, token, { grant: true });
  activeModel = await resolveSelectedModelId(service, token);
  const { request } = harness(service, token);

  const accId = 'xhs_auto_1';
  const scope: ProtocolScope = { kind: 'ACCOUNT', accountRef: accId };
  await request({
    command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, accountId: accId, ownId: 'own_xhs_cal',
  }, globalScope);

  const policyRes = await request({
    command: 'setReplyPolicy',
    confirmed: true,
    policy: {
      ownId: 'own_xhs_cal', model: activeModel, channels: ['DIRECT_MESSAGE'],
      modelLimit: 5, sendLimit: 5, expiresAt: null, futureOwnWorks: false, workIds: [],
      conversationIds: [], entireInbox: true, containsAny: [], excludesAny: [],
      instructions: 'Concise friendly reply.', startHour: 0, endHour: 24,
    },
  }, scope, randomUUID());
  expect(policyRes.ok ? { ok: true } : policyRes).toEqual({ ok: true });

  // Uncalibrated account cannot enter LIMITED_AUTO
  expect(await request({ command: 'setMode', mode: 'LIMITED_AUTO' }, scope, randomUUID())).toMatchObject({
    ok: false, error: 'PLATFORM_MAPPING_UNCALIBRATED',
  });
  expect(await request({ command: 'setAutomaticReply', enabled: true }, scope, randomUUID())).toMatchObject({
    ok: false, error: 'PLATFORM_MAPPING_UNCALIBRATED',
  });

  // Calibrate strict mapping & enable LIMITED_AUTO
  await writeStrictXhsReplyMapping(root, accId, 'own_xhs_cal');
  expect(await request({ command: 'setAutomaticReply', enabled: true }, scope, randomUUID())).toMatchObject({
    ok: true, result: { configuredMode: 'LIMITED_AUTO', calibrated: true },
  });

  const diag = readDiagnostics(store);
  const pulse = diag.scheduler?.accounts.find(a => a.accountId === accId);
  expect(pulse).toMatchObject({ accountId: accId, platformId: XIAOHONGSHU_PLATFORM_ID, autoReplyReady: true });

  // Stub worker host RPCs for send pipeline verification
  vi.spyOn(BrowserWorkerHost.prototype, 'identity').mockResolvedValue({
    ownId: 'own_xhs_cal', mappingDigest: 'd1', browserVersion: '1.0.0.0',
  });
  const sends: string[] = [];
  const makeSnapshot = (event: Parameters<BrowserWorkerHost['inspectTarget']>[0]['event']) => ({
    accountId: accId,
    channel: event.channel,
    ownId: 'own_xhs_cal',
    eventBinding: eventBinding(event),
    targetKey: targetKey(event),
    composerKey: targetKey(event),
    mappingDigest: 'd1',
    contextDigest: 'ctx-1',
  });
  vi.spyOn(BrowserWorkerHost.prototype, 'inspectTarget').mockImplementation(async target => makeSnapshot(target.event));
  vi.spyOn(BrowserWorkerHost.prototype, 'verifyPrepared').mockImplementation(async target => makeSnapshot(target.event));
  vi.spyOn(BrowserWorkerHost.prototype, 'baseline').mockResolvedValue([]);
  vi.spyOn(BrowserWorkerHost.prototype, 'prepareSend').mockResolvedValue(undefined);
  vi.spyOn(BrowserWorkerHost.prototype, 'executeSend').mockImplementation(async ({ intentId, text }) => {
    sends.push(text);
    return { intentId, nonce: randomUUID(), executedAt: new Date(ctx.getNow() + 100).toISOString(), evidenceDigest: 'ev-d' };
  });
  vi.spyOn(BrowserWorkerHost.prototype, 'readback').mockImplementation(async ({ intentId, text, target }) => ({
    verified: true,
    evidence: { intentId, nonce: randomUUID(), executedAt: new Date(ctx.getNow() + 1).toISOString(), evidenceDigest: 'ev-d' },
    proof: {
      id: 'proof-xhs-1', ownId: 'own_xhs_cal', targetKey: target ? targetKey(target.event) : 'dm:conv-cal',
      sentAt: new Date(ctx.getNow() + 1).toISOString(), text, senderId: 'own_xhs_cal', pending: false,
    },
  }));
  vi.spyOn(BrowserWorkerHost.prototype, 'disposeTarget').mockResolvedValue(undefined);

  const openRes = await request({ command: 'browser', open: true, mode: 'headless' }, scope, randomUUID());
  expect(openRes.ok ? { ok: true } : openRes).toEqual({ ok: true });
  const scopedStore = EventStore.scopedView(store, accId);
  scopedStore.observe('DIRECT_MESSAGE', 'conv-cal', [], 'own_xhs_cal', 'ev-0', new Date(ctx.getNow() - 10_000).toISOString());
  const inboundId = scopedStore.observe('DIRECT_MESSAGE', 'conv-cal', [
    candidate({ accountId: accId, platformEventId: 'xhs-dm-1', conversationId: 'conv-cal', text: '请问现货吗？', occurredAt: new Date(ctx.getNow()).toISOString() }),
  ], 'own_xhs_cal', 'ev-1')[0]!;
  service.bus.emit({ type: 'inbound_persisted', accountId: accId, eventIds: [inboundId], source: 'dm', at: ctx.getNow() });

  await service.workScheduler.tick();
  await service.workScheduler.drain();
  expect(sends).toEqual(['小助手已收到您的消息']);
  expect(scopedStore.event(inboundId).status).toBe('CONFIRMED');

  // Guard: emergency stop preserves aborted stopAbort across resetOnlineAbort/resumeAfterLogin
  const runtime = service.accounts.getWebRuntime(accId)!;
  expect(await request({ command: 'emergencyStop' }, globalScope)).toMatchObject({ ok: true });
  const dc = (runtime as unknown as { deliveryContext(): { resetOnlineAbort(): AbortSignal; resumeAfterLogin(): void } }).deliveryContext();
  expect(dc.resetOnlineAbort().aborted).toBe(true);
  dc.resumeAfterLogin();
  expect(dc.resetOnlineAbort().aborted).toBe(true);
});

test('3. WeCom AI Bot push event wakes UI & AccountWorkScheduler autoReply immediately using req_id', async () => {
  let activeModel = 'deepseek-flash';
  const ctx = await createTimedService(1_700_000_000_000, async () => chatAnswer('企微自动回复已发', activeModel));
  const { service, token, store } = ctx;
  const sockets: FakeWecomSocket[] = [];
  service.accounts.configureOfficialOptions({
    protector: createMemoryProtector(),
    createWecomConnector: opts => new WecomAibotPlatformConnector({
      ...opts,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      webSocketFactory: () => {
        const socket = new FakeWecomSocket();
        sockets.push(socket);
        queueMicrotask(() => socket.openNow());
        return socket;
      },
    }),
  });
  await installFixtureKey(service, token, { grant: true });
  activeModel = await resolveSelectedModelId(service, token);
  const { request } = harness(service, token);

  const wecomId = 'acc_wecom_auto';
  const scope: ProtocolScope = { kind: 'ACCOUNT', accountRef: wecomId };
  const inboxEvents: string[] = [];
  service.accounts.updates.on('update', (id: string, ev: { event: string }) => {
    if (id === wecomId) inboxEvents.push(ev.event);
  });

  await request({
    command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
    platform: WECOM_AIBOT_PLATFORM_ID, connector: WECOM_AIBOT_PLATFORM_ID, accountId: wecomId, ownId: 'bot-auto-1',
  }, globalScope);
  await request({
    command: 'accounts', action: 'configureOfficialChannel', commandId: randomUUID(),
    accountRef: wecomId, platform: WECOM_AIBOT_PLATFORM_ID, botId: 'bot-auto-1', credentialMode: 'SET', storage: 'MEMORY', secret: 'sec-1',
  }, scope);
  await request({ command: 'accounts', action: 'connectOfficialChannel', commandId: randomUUID(), accountRef: wecomId }, scope);

  expect(await request({
    command: 'setReplyPolicy',
    confirmed: true,
    policy: {
      ownId: 'bot-auto-1', model: activeModel, channels: ['DIRECT_MESSAGE'],
      modelLimit: 5, sendLimit: 5, expiresAt: null, futureOwnWorks: false, workIds: [],
      conversationIds: [], entireInbox: true, containsAny: [], excludesAny: [],
      instructions: 'Reply via WeCom.', startHour: 0, endHour: 24,
    },
  }, scope, randomUUID())).toMatchObject({ ok: true });
  expect(await request({ command: 'setMode', mode: 'LIMITED_AUTO' }, scope, randomUUID())).toMatchObject({
    ok: true, result: { configuredMode: 'LIMITED_AUTO' },
  });

  const socket = sockets[0]!;
  inboxEvents.length = 0;
  socket.emit('message', {
    data: JSON.stringify({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-push-777' },
      body: {
        msgid: 'wecom-msg-1', aibotid: 'bot-auto-1', chattype: 'single',
        from: { userid: 'ext-user-9' }, create_time: Math.floor((ctx.getNow() + 5_000) / 1000),
        msgtype: 'text', text: { content: '企微推流咨询' },
      },
    }),
  });

  await expect.poll(() => inboxEvents.includes('inbox_updated')).toBe(true);
  await expect.poll(() => sockets[0]!.sent.some(raw => raw.includes('aibot_respond_msg') && raw.includes('req-push-777'))).toBe(true);
  await expect.poll(() => store.db.prepare('SELECT status FROM inbound_events WHERE account_id=? AND source_key=?').pluck().get(wecomId, 'wecom-msg-1')).toBe('CONFIRMED');
});

test('4. WeChat KF polls /kf/sync_msg at 15s cadence, persists official_sync progress & backoff, and auto-replies', async () => {
  let activeModel = 'deepseek-flash';
  const ctx = await createTimedService(1_700_000_000_000, async () => chatAnswer('客服自动回复', activeModel));
  const { service, token, store } = ctx;
  const syncCalls: string[] = [];
  const sendCalls: Record<string, unknown>[] = [];
  let failSync = false;

  const kfFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/gettoken')) {
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'kf-tok-1', expires_in: 7200 }), { status: 200 });
    }
    if (url.includes('/kf/sync_msg')) {
      if (failSync) return new Response(JSON.stringify({ errcode: -1, errmsg: 'busy' }), { status: 200 });
      syncCalls.push(String(init?.body ?? ''));
      const list = syncCalls.length === 1 ? [{
        msgid: 'kf-poll-msg-1', open_kfid: 'wk-poll-1', external_userid: 'wm-99',
        send_time: Math.floor((ctx.getNow() + 1_000) / 1000), origin: 3, msgtype: 'text', text: { content: '客服您好' },
      }] : [];
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', next_cursor: `cur-${syncCalls.length}`, has_more: 0, msg_list: list }), { status: 200 });
    }
    if (url.includes('/kf/send_msg')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sendCalls.push(body);
      return new Response(JSON.stringify({
        errcode: 0, errmsg: 'ok', msgid: typeof body.msgid === 'string' && body.msgid ? body.msgid : 'kf-sent-1',
      }), { status: 200 });
    }
    throw new Error(`Unexpected url: ${url}`);
  });

  service.accounts.configureOfficialOptions({
    protector: createMemoryProtector(),
    createWechatKfConnector: opts => new WeChatKfPlatformConnector({
      ...opts, fetchImpl: kfFetch, lookup: async () => [{ address: '93.184.216.35', family: 4 }],
    }),
  });
  await installFixtureKey(service, token, { grant: true });
  activeModel = await resolveSelectedModelId(service, token);
  const { request } = harness(service, token);
  const kfId = 'acc_kf_poll';
  const scope: ProtocolScope = { kind: 'ACCOUNT', accountRef: kfId };

  await request({
    command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
    platform: WECHAT_KF_PLATFORM_ID, connector: WECHAT_KF_PLATFORM_ID, accountId: kfId, ownId: 'wk-poll-1',
  }, globalScope);
  await request({
    command: 'accounts', action: 'configureOfficialChannel', commandId: randomUUID(),
    accountRef: kfId, platform: WECHAT_KF_PLATFORM_ID, corpId: 'ww-corp', openKfId: 'wk-poll-1',
    credentialMode: 'SET', storage: 'MEMORY', appSecret: 'sec-kf',
  }, scope);
  await request({ command: 'accounts', action: 'connectOfficialChannel', commandId: randomUUID(), accountRef: kfId }, scope);
  expect(await request({
    command: 'setReplyPolicy',
    confirmed: true,
    policy: {
      ownId: 'wk-poll-1', model: activeModel, channels: ['DIRECT_MESSAGE'],
      modelLimit: 5, sendLimit: 5, expiresAt: null, futureOwnWorks: false, workIds: [],
      conversationIds: [], entireInbox: true, containsAny: [], excludesAny: [],
      instructions: 'Reply politely.', startHour: 0, endHour: 24,
    },
  }, scope, randomUUID())).toMatchObject({ ok: true });
  expect(await request({ command: 'setAutomaticReply', enabled: true }, scope, randomUUID())).toMatchObject({
    ok: true, result: { configuredMode: 'LIMITED_AUTO' },
  });

  // Before 15s elapses, poll has not fired
  await service.workScheduler.tick();
  expect(syncCalls).toHaveLength(0);

  // Advance 15s: collect runs, persists official_sync progress, emits inbound_persisted & sends auto reply
  ctx.advance(15_000);
  await service.workScheduler.tick();
  await expect.poll(() => sendCalls.length).toBe(1);
  await service.workScheduler.drain();
  expect(syncCalls).toHaveLength(1);
  const progressStore = new AccountCollectionProgressStore(store.db, ctx.getNow);
  expect(progressStore.get(kfId, 'official_sync')).toMatchObject({
    accountId: kfId, source: 'official_sync', failures: 0, lastError: null, nextAt: ctx.getNow() + 15_000,
  });

  // Failure backoff persists to official_sync, and DEGRADED recovers on next backoff poll
  failSync = true;
  ctx.advance(15_000);
  await service.workScheduler.tick();
  await service.workScheduler.drain();
  const failed = progressStore.get(kfId, 'official_sync');
  expect(failed?.failures).toBe(1);
  expect(failed?.lastError).toBeTruthy();
  expect((failed?.nextAt ?? 0) > ctx.getNow() + 15_000).toBe(true);

  failSync = false;
  ctx.advance((failed!.nextAt - ctx.getNow()));
  await service.workScheduler.tick();
  await service.workScheduler.drain();
  expect(progressStore.get(kfId, 'official_sync')).toMatchObject({
    accountId: kfId, source: 'official_sync', failures: 0, lastError: null, nextAt: ctx.getNow() + 15_000,
  });
});

test('5. debounce/stagger precision wake, ModelConcurrencyGate HUMAN > AUTO priority & non-blocking human send', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const root = privateTemp('sched-debounce-');
  const dbPath = join(root, 'main.sqlite');
  const store = new EventStore(dbPath, true);
  await migrateClient(store, join(root, 'schema3.sqlite'));
  cleanups.push(async () => store.close());

  let nowMs = 1_700_000_000_000;
  const bus = new RuntimeEventBus();
  const modelGate = new ModelConcurrencyGate({ perConnectionCap: 1, now: () => nowMs });
  const stagger = new PlatformAutoSendStagger({ minDelayMs: 1_500, maxDelayMs: 1_500, now: () => nowMs, rng: () => 0 });

  // Verify HUMAN priority overtakes queued AUTO & UTILITY in shared ModelConcurrencyGate
  const gateOrder: string[] = [];
  const holdRelease = await modelGate.acquire({ connectionId: 'conn-1', accountId: 'acc-1', priority: 'AUTO' });
  const utilityP = modelGate.acquire({ connectionId: 'conn-1', accountId: 'acc-1', priority: 'UTILITY' }).then(rel => { gateOrder.push('UTILITY'); rel(); });
  const autoP = modelGate.acquire({ connectionId: 'conn-1', accountId: 'acc-2', priority: 'AUTO' }).then(rel => { gateOrder.push('AUTO'); rel(); });
  const humanP = modelGate.acquire({ connectionId: 'conn-1', accountId: 'acc-3', priority: 'HUMAN' }).then(rel => { gateOrder.push('HUMAN'); rel(); });
  holdRelease();
  await Promise.all([utilityP, autoP, humanP]);
  expect(gateOrder).toEqual(['HUMAN', 'AUTO', 'UTILITY']);

  // Stagger defers second active account on same platform but returns precise nextWakeAtMs for wakeTimer
  const runs: number[] = [];
  stagger.recordSent(DOUYIN_PLATFORM_ID, DEFAULT_ACCOUNT_ID, nowMs);
  const scheduler = new AccountWorkScheduler({ bus, now: () => nowMs, tickIntervalMs: 30_000 });
  cleanups.push(() => scheduler.close());
  scheduler.register({
    accountId: 'acc_2',
    platformId: DOUYIN_PLATFORM_ID,
    transport: 'browser',
    works: {
      autoReply: {
        run: async () => {
          const decision = stagger.evaluate({ platformId: DOUYIN_PLATFORM_ID, accountId: 'acc_2', activePlatformAccountCount: 2, now: nowMs });
          if (!decision.allowed) return { nextWakeAtMs: decision.deferUntilMs };
          runs.push(nowMs);
        },
      },
    },
  });
  scheduler.start(30_000);
  bus.emit({ type: 'inbound_persisted', accountId: 'acc_2', eventIds: ['e1'], source: 'dm', at: nowMs });
  await Promise.resolve();
  await scheduler.drain();
  expect(runs).toEqual([]);

  // Advance exactly 1500ms (much less than 30s interval!): precision wakeTimer fires at 1_500ms
  nowMs += 1_500;
  await vi.advanceTimersByTimeAsync(1_500);
  await scheduler.drain();
  expect(runs).toEqual([1_700_000_001_500]);
  expect(stagger.evaluate({ platformId: DOUYIN_PLATFORM_ID, accountId: DEFAULT_ACCOUNT_ID, activePlatformAccountCount: 1, now: nowMs })).toEqual({ allowed: true });
});

test('6. secondary emergency stop aborts all primary in-flight collector, verification, model gate & scheduler work', async () => {
  const collectStarted = deferred();
  const verifyStarted = deferred();
  const modelStarted = deferred();
  const collectGate = deferred();
  const verifyGate = deferred();
  const modelGateHold = deferred();
  let collectAborted = false;
  let verifyAborted = false;
  let modelAborted = false;
  let collectReady = false;
  let verifyReady = false;
  let modelReady = false;

  const f = await modelFixture(async (_url, init) => {
    if (init?.signal?.aborted) { modelAborted = true; throw new Blocked('MODEL_CANCELLED'); }
    init?.signal?.addEventListener('abort', () => { modelAborted = true; modelGateHold.resolve(); }, { once: true });
    modelReady = true;
    modelStarted.resolve();
    await modelGateHold.promise;
    return chatAnswer();
  });
  await f.service.close();
  const { root, store } = f;
  const eventId = pending(store, candidate({ platformEventId: 'stop-evt-1', conversationId: 'stop-conv-1' }));
  const fakeBrowser = {
    accountId: DEFAULT_ACCOUNT_ID,
    platformId: DOUYIN_PLATFORM_ID,
    root,
    actor: { run: async <T>(fn: () => Promise<T>) => fn() },
    capabilities: { channels: ['DIRECT_MESSAGE', 'COMMENT_NOTIFICATION'], loginRecovery: false, manualSecurityRecovery: false, preview: false, readback: false },
    loginRecovery: false,
    manualRecoveryActive: false,
    onManualRecoveryClosed: () => {},
    bindStore: () => {},
    setRuntimeInstance: () => {},
    isIdle: () => true,
    ownerEpoch: 1,
    status: () => ({ state: 'OPEN', mode: 'headless', version: '1.0' }),
    transportStatus: () => ({ transport: 'browser', state: 'OPEN', mode: 'headless', version: '1.0' }),
    resourceIdentity: () => ({ open: true, epoch: 1, mode: 'headless', pageCount: 1 }),
    identity: () => ({ identityDigest: 'id-1', mappingDigest: 'm-1', browserVersion: '1.0', browserMode: 'headless' }),
    refreshIdentity: async () => ({ identityDigest: 'id-1', mappingDigest: 'm-1', browserVersion: '1.0', browserMode: 'headless' }),
    collect: async (_a: unknown, _s: unknown, signal: AbortSignal) => {
      if (signal.aborted) { collectAborted = true; return; }
      signal.addEventListener('abort', () => { collectAborted = true; collectGate.resolve(); }, { once: true });
      collectReady = true;
      collectStarted.resolve();
      await collectGate.promise;
    },
    verifyExisting: async (_s: unknown, _id: string, opts: { signal?: AbortSignal }) => {
      if (opts.signal?.aborted) { verifyAborted = true; return { verified: false, evidenceId: 'ev-v' }; }
      opts.signal?.addEventListener('abort', () => { verifyAborted = true; verifyGate.resolve(); }, { once: true });
      verifyReady = true;
      verifyStarted.resolve();
      await verifyGate.promise;
      return { verified: false, evidenceId: 'ev-v' };
    },
    open: async () => {},
    close: async () => {},
    closeManualRecovery: async () => {},
    manualRecoveryStatus: () => null,
    workUrl: async () => null,
    prioritizePreview: () => {},
  };

  const service = new ClientService(
    store,
    fakeBrowser as unknown as ConstructorParameters<typeof ClientService>[1],
    f.service['provider'],
  );
  await service.loadSettings();
  const token = service.authority.issueSession();
  cleanups.push(async () => { await service.close(); store.close(); });

  await installFixtureKey(service, token, { grant: true });
  await service.accounts.dispatch({
    command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID, connector: XIAOHONGSHU_PLATFORM_ID, accountId: 'xhs_stop_trigger', ownId: 'own-xhs-stop',
  });

  // Start primary in-flight collector, verification, and queued ModelConcurrencyGate waiter
  await service.dispatch(token, {
    command: 'configureCollection',
    settings: {
      ownId: store.accountOwnId(DEFAULT_ACCOUNT_ID)!,
      comments: false,
      inbox: true,
      commentIntervalMs: 120_000,
      dmIntervalMs: 120_000,
    },
  });
  const modelEventId = pending(store, candidate({ platformEventId: 'stop-evt-2', conversationId: 'stop-conv-2' }));
  store.db.prepare("INSERT INTO reply_drafts VALUES ('d1', ?, 'text', 'deepseek-chat', 1, 'APPROVED', NULL, NULL)").run(eventId);
  store.db.prepare("INSERT INTO send_intents VALUES ('i1', ?, 'd1', 'k1', 'd', 'td', 'UNCERTAIN', '2026-11-03T00:00:00Z')").run(eventId);
  service['verification']!.enqueue(eventId);
  store.db.prepare('UPDATE verification_jobs SET next_at=0').run();
  const earlyErrors: unknown[] = [];
  const primaryVerifyP = service['verification']!.tick().catch(err => earlyErrors.push(['verify', err]));
  const primaryCollectP = service['collector']!.runNow('dm').catch(err => earlyErrors.push(['collect', err]));
  const primaryModelP = service.dispatch(token, { command: 'generateSuggestion', eventId: modelEventId, draftVersion: 0 }).catch(err => earlyErrors.push(['model', err]));

  const gateFull1 = await service.modelGate.acquire({ connectionId: 'c-stop', accountId: DEFAULT_ACCOUNT_ID, priority: 'HUMAN' });
  const gateFull2 = await service.modelGate.acquire({ connectionId: 'c-stop', accountId: DEFAULT_ACCOUNT_ID, priority: 'HUMAN' });
  const gateWaiter = service.modelGate.acquire({ connectionId: 'c-stop', accountId: DEFAULT_ACCOUNT_ID, priority: 'AUTO' });
  const gateWaiterRejected = gateWaiter.then(() => false, err => err instanceof Blocked && err.code === 'EMERGENCY_STOPPED');

  await Promise.race([
    Promise.all([collectStarted.promise, verifyStarted.promise, modelStarted.promise]),
    new Promise((_, reject) => setTimeout(() => reject(new Error(
      `Barriers timed out: ${JSON.stringify({ collectReady, verifyReady, modelReady, earlyErrors: earlyErrors.map(String) })}`,
    )), 3_000)),
  ]);
  // Trigger global emergency stop from secondary account slotScheduler
  (service.accounts.slotScheduler as unknown as { options: { onGlobalStop?: (c: string, id: string) => void } })
    .options.onGlobalStop?.('ACCOUNT_CHANGED', 'xhs_stop_trigger');

  await Promise.allSettled([primaryCollectP, primaryVerifyP, primaryModelP]);
  gateFull1();
  gateFull2();
  expect(await gateWaiterRejected).toBe(true);
  expect(collectAborted).toBe(true);
  expect(verifyAborted).toBe(true);
  expect(modelAborted).toBe(true);
  expect(service.workScheduler.snapshot().pausedByEmergency).toBe(true);
});

test('7. setResourceTier persists & syncs slots, rejects official channel, and readDiagnostics().scheduler sanitizes pulse', async () => {
  const ctx = await createTimedService(1_700_000_000_000);
  const { service, token, store } = ctx;
  service.accounts.configureWebOptions({ workerMode: 'synthetic' });
  const { request } = harness(service, token);

  for (const id of ['xhs_t1', 'bili_t2', 'xhs_t3', 'bili_t4']) {
    const platform = id.startsWith('bili') ? BILIBILI_PLATFORM_ID : XIAOHONGSHU_PLATFORM_ID;
    await request({
      command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
      platform, connector: platform, accountId: id, ownId: `own_${id}`,
    }, globalScope);
  }
  await request({
    command: 'accounts', action: 'registerAccount', commandId: randomUUID(),
    platform: WECOM_AIBOT_PLATFORM_ID, connector: WECOM_AIBOT_PLATFORM_ID, accountId: 'wecom_tier_reject', ownId: 'bot-tier',
  }, globalScope);

  // Official channel refuses setResourceTier
  expect(await request({
    command: 'accounts', action: 'setResourceTier', commandId: randomUUID(),
    accountRef: 'wecom_tier_reject', tier: 'RESIDENT',
  }, { kind: 'ACCOUNT', accountRef: 'wecom_tier_reject' })).toMatchObject({
    ok: false, error: 'ACCOUNT_COMMAND_NOT_SUPPORTED',
  });

  const eventsEmitted: string[] = [];
  service.accounts.updates.on('update', (id: string, ev: { event: string }) => {
    if (id === 'bili_t4') eventsEmitted.push(ev.event);
  });

  const cmdId = randomUUID();
  const res = await request({
    command: 'accounts', action: 'setResourceTier', commandId: cmdId,
    accountRef: 'bili_t4', tier: 'RESIDENT', maxIdleMs: 120_000,
  }, { kind: 'ACCOUNT', accountRef: 'bili_t4' });
  expect(res).toMatchObject({
    ok: true,
    result: { accountId: 'bili_t4', tier: 'RESIDENT', effectiveTier: 'RESIDENT', maxIdleMs: 120_000 },
  });
  expect(new ResourceTierStore(store.db, ctx.getNow).get('bili_t4')).toMatchObject({ tier: 'RESIDENT', maxIdleMs: 120_000 });
  expect(eventsEmitted).toEqual(expect.arrayContaining(['accounts_updated', 'status_updated']));

  // Idempotent ledger replay blocks duplicate commandId on protocol v2
  expect(await request({
    command: 'accounts', action: 'setResourceTier', commandId: cmdId,
    accountRef: 'bili_t4', tier: 'RESIDENT', maxIdleMs: 120_000,
  }, { kind: 'ACCOUNT', accountRef: 'bili_t4' })).toMatchObject({ ok: false, error: 'COMMAND_REPLAY_BLOCKED' });

  // Diagnostics exposes scheduler snapshot without leaking private message text or credentials
  const diag = await service.dispatch(token, { command: 'getDiagnostics' }) as ReturnType<typeof readDiagnostics>;
  expect(diag.scheduler).toBeDefined();
  expect(diag.scheduler!.modelGate.perConnectionCap).toBe(2);
  expect(diag.scheduler!.accounts.find(a => a.accountId === 'bili_t4')).toMatchObject({
    accountId: 'bili_t4',
    platformId: BILIBILI_PLATFORM_ID,
    transport: 'browser',
    configuredTier: 'RESIDENT',
    effectiveTier: 'RESIDENT',
    hibernating: false,
    autoReplyReady: false,
  });
  const serialized = JSON.stringify(diag.scheduler);
  expect(serialized).not.toContain('synthetic-model-key');
  expect(serialized).not.toContain('fixture');
});
