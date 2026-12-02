import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import {
  createRuntimeConnector,
  IsolatedDouyinConnector,
  runtimeWorkerMode,
} from '../../src/app/isolated-douyin-connector.js';
import { commitFollowupVerificationResult, type FollowupVerificationJob } from '../../src/app/followup-verification.js';
import { resolvePreviewDisplay } from '../../src/app/media-preview-request.js';
import {
  DOUYIN_WORKER_LOGIN_URL,
  isAllowedWorkerLoginUrl,
} from '../../src/config/web-platform-mapping.js';
import { DOUYIN_PLATFORM_ID } from '../../src/contracts/account.js';
import { WorkerCommandSchema } from '../../src/contracts/browser-worker.js';
import { digest, targetKey, type InboundEvent } from '../../src/core/contracts.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { migrateFollowups } from '../../src/storage/followup-migration.js';
import { readSecurityHold, securityRevision } from '../../src/storage/security-holds.js';
import { MessagePreviewStore } from '../../src/storage/message-previews.js';
import { EventStore } from '../../src/storage/store.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { commentReplyMapping, dmReplyMapping, observedMapping } from '../fixtures/observed-site.js';
import { candidate, snapshot } from '../helpers.js';

const png1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jntkAAAAASUVORK5CYII=',
  'base64',
);

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => {});
  }
});

async function makeTempRoot(prefix: string): Promise<string> {
  const base = resolve('.local/tests');
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, prefix));
}

function buildDmPageHtml(options: {
  messageTimeIso: string;
  previewImagePath?: string;
  state: {
    securityChallenge: boolean;
    injectHumanDraft: boolean;
    outgoingReplies: { id: string; text: string; createdAt: string }[];
  };
}): string {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>dm parity fixture</title>
<style>section{min-height:24px;min-width:100px}</style></head>
<body>
<a id="self">Self</a>
<button id="dm-open">Open</button>
<section id="dm-panel">
  <div class="conversation"><span class="title">Fixture peer</span></div>
  <div id="chat">
    <div id="header"><span id="chat-title">Fixture peer</span></div>
    <button id="back">Back</button>
    <div id="dm-body"></div>
    <div id="native-controls">
      <div id="native-editor" contenteditable="true" style="white-space:pre-wrap">\u200B</div>
      <svg id="native-send" width="30" height="30"><rect width="30" height="30"/></svg>
    </div>
  </div>
</section>
<script>
const MSG_TIME = ${JSON.stringify(options.messageTimeIso)};
const PREVIEW_PATH = ${JSON.stringify(options.previewImagePath ?? '')};
const state = ${JSON.stringify(options.state)};
{
  if (state.securityChallenge) {
    const blocker = document.createElement('div');
    blocker.setAttribute('data-fixture-challenge', 'true');
    blocker.textContent = 'Challenge active';
    document.body.append(blocker);
  }
  const self = document.querySelector('#self');
  Object.defineProperty(self, '__reactFiber$fixture', {
    value: { return: { memoizedProps: { uid: '100', secUid: 'self-sec' } } },
  });
  Object.defineProperty(document.querySelector('#header'), '__reactProps$fixture', {
    value: { children: { props: { conversation: { id: 'conv-a', _toParticipantSecUserId: 'peer-sec' } } } },
  });
  Object.defineProperty(document.querySelector('.conversation'), '__reactFiber$fixture', {
    value: { return: { memoizedProps: { conversation: { id: 'conv-a', _toParticipantSecUserId: 'peer-sec' } } } },
  });
  Object.defineProperty(document.querySelector('#native-controls'), '__reactFiber$fixture', {
    value: { return: { memoizedProps: { curConversation: { id: 'conv-a', _toParticipantSecUserId: 'peer-sec' } } } },
  });
  const body = document.querySelector('#dm-body');
  const rows = [];
  if (PREVIEW_PATH) {
    const box = document.createElement('div');
    box.className = 'box';
    const row = document.createElement('div');
    row.className = 'message';
    row.style.cssText = 'min-height:32px;width:320px';
    const img = document.createElement('img');
    img.src = PREVIEW_PATH;
    img.alt = 'fixture photo';
    img.style.cssText = 'display:inline-block;width:24px;height:24px';
    row.append(img);
    box.append(row);
    body.append(box);
    rows.push({ box, row, msg: { serverId: '9101', conversationId: 'conv-a', sender: '200', createdAt: new Date(MSG_TIME), serverStatus: 0, type: 7, _parsedContent: { text: '' } } });
  } else {
    const box = document.createElement('div');
    box.className = 'box';
    const row = document.createElement('div');
    row.className = 'message';
    const text = document.createElement('span');
    text.className = 'text';
    text.textContent = 'inbound hello';
    row.append(text);
    box.append(row);
    body.append(box);
    rows.push({ box, row, msg: { serverId: '101', conversationId: 'conv-a', sender: '200', createdAt: new Date(MSG_TIME), serverStatus: 0, type: 7, _parsedContent: { text: 'inbound hello' } } });
  }
  for (const out of state.outgoingReplies || []) {
    const box = document.createElement('div');
    box.className = 'box from-me';
    const row = document.createElement('div');
    row.className = 'message';
    const text = document.createElement('span');
    text.className = 'text';
    text.textContent = out.text;
    row.append(text);
    box.append(row);
    body.append(box);
    rows.push({ box, row, msg: { serverId: out.id, conversationId: 'conv-a', sender: '100', createdAt: new Date(out.createdAt), serverStatus: 0, type: 7, _parsedContent: { text: out.text } } });
  }
  const total = rows.length;
  rows.forEach((entry, index) => {
    entry.box.setAttribute('data-index', String(total - 1 - index));
    Object.defineProperty(entry.row, '__reactProps$fixture', {
      value: { children: { props: { message: entry.msg } } },
    });
  });
  if (state.injectHumanDraft) {
    document.querySelector('#native-editor').textContent = 'unsaved operator text';
  }
}
</script>
</body></html>`;
}

function buildCommentPageHtml(
  commentTimeSec: number,
  state: { commentReplies: { cid: string; text: string; createTimeSec: number }[] },
): string {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>comment parity fixture</title></head>
<body>
<a id="self">Self</a>
<section id="comment-list">
  <div class="comment" id="root-comment">
    <a class="author" href="/user/peer-sec">Peer</a>
    <div class="body">root fixture input</div>
    <div class="tooltip" id="tooltip_11">Actions</div>
  </div>
</section>
<script>
{
  const state = ${JSON.stringify(state)};
  Object.defineProperty(document.querySelector('#self'), '__reactFiber$fixture', {
    value: { return: { memoizedProps: { uid: '100', secUid: 'self-sec' } } },
  });
  const replies = state.commentReplies || [];
  const root = document.querySelector('#root-comment');
  Object.defineProperty(root, '__reactFiber$fixture', {
    value: {
      return: {
        memoizedProps: {
          commentInfo: {
            cid: '11',
            text: 'root fixture input',
            user: { uid: '200', secUid: 'peer-sec' },
            createTime: ${commentTimeSec},
            replyId: '0',
            replyTotal: replies.length,
            status: 1,
            replyComment: [],
          },
          level: 1,
          awemeInfo: { awemeId: '10' },
          userInfo: { uid: '100' },
        },
      },
    },
  });
  for (const reply of replies) {
    const child = document.createElement('div');
    child.className = 'comment';
    const author = document.createElement('a');
    author.className = 'author';
    author.href = '/user/self-sec';
    author.textContent = 'Self';
    const body = document.createElement('div');
    body.className = 'body';
    body.textContent = reply.text;
    const tip = document.createElement('div');
    tip.className = 'tooltip';
    tip.id = 'tooltip_' + reply.cid;
    tip.textContent = 'Actions';
    child.append(author, body, tip);
    Object.defineProperty(child, '__reactFiber$fixture', {
      value: {
        return: {
          memoizedProps: {
            commentInfo: {
              cid: reply.cid,
              text: reply.text,
              replyId: '11',
              createTime: reply.createTimeSec,
              user: { uid: '100', secUid: 'self-sec' },
              status: 1,
            },
            level: 2,
            awemeInfo: { awemeId: '10' },
          },
        },
      },
    });
    root.append(child);
  }
}
</script>
</body></html>`;
}

async function createDouyinBrowserFixture(options: {
  messageTimeIso: string;
  previewImagePath?: string;
  commentTimeSec?: number;
  migrateClientDb?: boolean;
}) {
  const root = await makeTempRoot('douyin-worker-parity-');
  const profileDir = join(root, 'profile');
  await mkdir(profileDir, { recursive: true });
  const state = {
    securityChallenge: false,
    injectHumanDraft: false,
    outgoingReplies: [] as { id: string; text: string; createdAt: string }[],
    commentReplies: [] as { cid: string; text: string; createTimeSec: number }[],
  };
  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/fixture-state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state));
      return;
    }
    if (url === '/preview.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(png1x1);
      return;
    }
    if (url.startsWith('/video/10')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(buildCommentPageHtml(options.commentTimeSec ?? Math.floor(Date.parse(options.messageTimeIso) / 1000), state));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(buildDmPageHtml({
      messageTimeIso: options.messageTimeIso,
      ...(options.previewImagePath ? { previewImagePath: options.previewImagePath } : {}),
      state,
    }));
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  const origin = `http://127.0.0.1:${address.port}`;
  const dmMap = dmReplyMapping(origin);
  const commentMap = commentReplyMapping(origin);
  const obsMap = observedMapping(origin);

  const relativeUrl = (p: string) => pathToFileURL(resolve(p)).href;
  const runtimeUrl = relativeUrl('src/config/runtime.ts');
  const entryTarget = relativeUrl('src/workers/browser-worker-entry.ts');
  const fixtureRuntime = `data:text/javascript,${encodeURIComponent(`
    export * from ${JSON.stringify(runtimeUrl)};
    export async function loadObservationMapping() { return ${JSON.stringify(obsMap)}; }
    export async function loadDmReplyMapping() { return ${JSON.stringify(dmMap)}; }
    export async function loadCommentReplyMapping() { return ${JSON.stringify(commentMap)}; }
  `)}`;
  const entryScript = join(root, 'parity-worker-entry.ts');
  await writeFile(entryScript, `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === '../config/runtime.js' && context.parentURL === ${JSON.stringify(entryTarget)}) {
          return { url: ${JSON.stringify(fixtureRuntime)}, shortCircuit: true };
        }
        return next(specifier, context);
      },
    });
    await import(${JSON.stringify(entryTarget)});
  `);

  const store = new EventStore(join(root, 'core.sqlite'), true);
  if (options.migrateClientDb !== false) {
    await migrateClient(store, join(root, 'client.sqlite'));
  }
  store.bindAccount('100');

  let connector: IsolatedDouyinConnector | undefined;
  const host = new BrowserWorkerHost({
    profileDir,
    accountRoot: root,
    platformId: DOUYIN_PLATFORM_ID,
    mode: 'browser',
    entryScript,
    onPermitCheck: binding => connector?.permitActiveSend(binding) ?? false,
  });
  connector = new IsolatedDouyinConnector(root, store, host, profileDir);

  cleanups.push(async () => {
    await connector?.close().catch(() => {});
    store.close();
    const closed = new Promise<void>(resolveClose => server.close(() => resolveClose()));
    server.closeAllConnections();
    await closed;
    await rm(root, { recursive: true, force: true });
  });

  return { root, origin, store, host, connector, state, obsMap };
}

test('isAllowedWorkerLoginUrl allows creator/main Douyin HTTPS URLs and rejects private or foreign domains', () => {
  expect(DOUYIN_WORKER_LOGIN_URL).toBe('https://creator.douyin.com/');
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://creator.douyin.com/')).toBe(true);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://creator.douyin.com/creator-micro/home')).toBe(true);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://www.douyin.com/')).toBe(true);

  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'http://creator.douyin.com/')).toBe(false);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://127.0.0.1/')).toBe(false);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://localhost/')).toBe(false);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://192.168.1.10/')).toBe(false);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://user:pass@creator.douyin.com/')).toBe(false);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://sub.creator.douyin.com/')).toBe(false);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'https://evil.example.com/')).toBe(false);
  expect(isAllowedWorkerLoginUrl(DOUYIN_PLATFORM_ID, 'not-a-url')).toBe(false);
});

test('Douyin Worker contracts, capabilities, workUrl, and runtimeWorkerMode parity', async () => {
  const root = await makeTempRoot('douyin-contract-');
  const store = new EventStore(join(root, 'contract.sqlite'), true);
  cleanups.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  expect(runtimeWorkerMode(store, undefined)).toBeUndefined();
  expect(runtimeWorkerMode(store, '')).toBeUndefined();
  expect(runtimeWorkerMode(store, '1')).toBe('browser');
  expect(runtimeWorkerMode(store, '0')).toBeUndefined();

  vi.stubEnv('INBORA_BROWSER_WORKER', '1');
  const connector = createRuntimeConnector(root, store, 'synthetic');
  expect(connector.capabilities).toMatchObject({
    channels: ['COMMENT_NOTIFICATION', 'DIRECT_MESSAGE'],
    loginRecovery: true,
    manualSecurityRecovery: true,
    preview: true,
    readback: true,
    transport: 'browser',
  });
  expect(connector.transportStatus()).toMatchObject({
    transport: 'browser',
    state: 'CLOSED',
    mode: 'headless',
    version: null,
  });

  await writeFile(join(root, 'observation-mapping.json'), JSON.stringify({
    ...observedMapping('https://www.douyin.com'),
    environment: 'douyin',
  }));
  const commentEvent = candidate({
    channel: 'COMMENT_NOTIFICATION',
    kind: 'COMMENT',
    videoId: '10',
    commentId: '11',
    conversationId: null,
  });
  await expect(connector.workUrl(commentEvent, store)).resolves.toBe('https://www.douyin.com/video/10');
  await expect(connector.workUrl(candidate(), store)).resolves.toBeNull();

  const ev = candidate();
  expect(() => WorkerCommandSchema.parse({
    action: 'verifyExisting',
    target: { handleId: randomUUID(), event: ev, ownId: '100' },
    text: 'hello',
    notBefore: new Date().toISOString(),
    kind: 'followup',
  })).not.toThrow();
  expect(() => WorkerCommandSchema.parse({
    action: 'capturePreview',
    event: ev,
    ownId: '100',
  })).not.toThrow();
  expect(() => WorkerCommandSchema.parse({
    action: 'capturePreview',
    event: ev,
    ownId: '100',
    png: 'deadbeef',
  })).toThrow();
  expect(() => WorkerCommandSchema.parse({
    action: 'capturePreview',
    event: ev,
    ownId: '',
  })).toThrow();
});

test('Douyin Worker supports headed open, creator login recovery, and completeLoginIfVerified', async () => {
  const root = await makeTempRoot('douyin-login-recovery-');
  const profileDir = join(root, 'profile');
  await mkdir(profileDir, { recursive: true });
  const store = new EventStore(join(root, 'login.sqlite'), true);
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

  const openSpy = vi.spyOn(host, 'open');
  await expect(host.start().then(() => host.open('headed', 'https://evil.example.com/')))
    .rejects.toThrow('INVALID_ORIGIN');
  await connector.close();
  openSpy.mockClear();

  // Manual headed open directly on IsolatedDouyinConnector.
  await connector.open('headed');
  expect(connector.resourceIdentity()).toMatchObject({ open: true, mode: 'headed' });
  expect(openSpy).toHaveBeenCalledWith({ mode: 'headed', entryUrl: 'https://creator.douyin.com/' });

  // Auto-finish login recovery flow blocks background headless open while recovering.
  await connector.beginLoginRecovery(true);
  expect(connector.loginRecovery).toBe(true);
  expect(connector.status()).toMatchObject({ state: 'LOGIN_RECOVERY', mode: 'headed', loginRecovery: true });
  expect(connector.transportStatus()).toMatchObject({ transport: 'browser', state: 'LOGIN_RECOVERY', mode: 'headed', loginRecovery: true });
  await expect(connector.open('headless')).rejects.toThrow('LOGIN_RECOVERY_IN_PROGRESS');

  // Failed identity check preserves loginRecovery so OnlineKeeper can retry.
  const identitySpy = vi.spyOn(host, 'identity').mockRejectedValueOnce(new Error('LOGIN_REQUIRED'));
  await expect(connector.completeLoginIfVerified('100')).rejects.toThrow('LOGIN_REQUIRED');
  expect(connector.loginRecovery).toBe(true);
  expect(connector.status()).toMatchObject({ state: 'LOGIN_RECOVERY', mode: 'headless', loginRecovery: true });
  identitySpy.mockRestore();

  // Succeeding identity finishes login recovery cleanly and populates channel identities.
  await expect(connector.completeLoginIfVerified('100')).resolves.toBe(true);
  expect(connector.loginRecovery).toBe(false);
  expect(connector.status()).toMatchObject({ state: 'OPEN', mode: 'headless' });
  expect(connector.identity('DIRECT_MESSAGE')).not.toBeNull();
  expect(connector.identity('COMMENT_NOTIFICATION')).not.toBeNull();

  // Manual visible flow completes cleanly on finishLoginRecovery.
  await connector.beginLoginRecovery(false);
  expect(connector.status()).toMatchObject({ state: 'MANUAL_VISIBLE', mode: 'headed', loginRecovery: true });
  await expect(connector.completeLoginIfVerified('100')).resolves.toBe(false);
  await expect(connector.finishLoginRecovery()).resolves.toBe(true);
  expect(connector.loginRecovery).toBe(false);
  expect(connector.status().mode).toBe('headless');
});

test('Douyin Worker verifyExisting supports DM initial, DM followup, comment reply, draft guard, and security holds via verifyPages', async () => {
  const baseTime = Date.now() - 10_000;
  const f = await createDouyinBrowserFixture({
    messageTimeIso: new Date(baseTime).toISOString(),
    commentTimeSec: Math.floor(baseTime / 1000),
    migrateClientDb: false,
  });

  await f.connector.open('headless');
  const beforeCount = f.connector.resourceIdentity().pageCount;

  // Observe inbound DM event into SQLite cleanly through the isolated Worker.
  const dmInbound: InboundEvent = {
    accountId: f.store.accountId,
    channel: 'DIRECT_MESSAGE',
    platformEventId: '101',
    actorId: '200',
    actorName: 'Fixture peer',
    text: 'inbound hello',
    occurredAt: new Date(baseTime).toISOString(),
    videoId: null,
    commentId: null,
    conversationId: 'conv-a',
    direction: 'INCOMING',
    kind: 'DM',
    evidenceId: 'fixture-ev',
  };
  f.store.observe('DIRECT_MESSAGE', 'conv-a', [], '100', 'fixture', new Date(baseTime - 2_000).toISOString());
  const [dmEventId] = f.store.observe('DIRECT_MESSAGE', 'conv-a', [dmInbound], '100', 'fixture');
  const dmDraft = f.store.saveDraft(dmEventId!, '已确认的首轮私信回复', 'fixture');
  const dmIntentAt = new Date(Date.now() - 6_000).toISOString();
  const dmSnapshot = { ...snapshot(dmInbound), ownId: '100', targetKey: targetKey(dmInbound) };
  f.store.approve(dmDraft.id, dmSnapshot, dmDraft.version, dmDraft.text);
  const intentId = f.store.recordIntent(dmDraft.id, dmSnapshot, false);
  f.store.db.prepare('UPDATE send_intents SET attempt_started_at=? WHERE id=?').run(dmIntentAt, intentId);
  f.store.receipt(intentId, 'UNCERTAIN', 'unknown-timeout');

  // Seed comment inbound draft & uncertain intent before migrating client tables.
  const commentInbound: InboundEvent = {
    accountId: f.store.accountId,
    channel: 'COMMENT_NOTIFICATION',
    platformEventId: '11',
    actorId: '200',
    actorName: 'Peer',
    text: 'root fixture input',
    occurredAt: new Date(Math.floor(baseTime / 1000) * 1000).toISOString(),
    videoId: '10',
    commentId: '11',
    conversationId: null,
    direction: 'INCOMING',
    kind: 'COMMENT',
    evidenceId: 'fixture-ev-comment',
  };
  f.store.observe('COMMENT_NOTIFICATION', 'work:10', [], '100', 'fixture', new Date(baseTime - 2_000).toISOString());
  const [commentEventId] = f.store.observe('COMMENT_NOTIFICATION', 'work:10', [commentInbound], '100', 'fixture');
  const commentDraft = f.store.saveDraft(commentEventId!, '评论跟进已送达', 'fixture');
  const commentIntentAt = new Date(Date.now() - 8_000).toISOString();
  const commentSnap = { ...snapshot(commentInbound), ownId: '100', targetKey: targetKey(commentInbound) };
  f.store.approve(commentDraft.id, commentSnap, commentDraft.version, commentDraft.text);
  const commentIntentId = f.store.recordIntent(commentDraft.id, commentSnap, false);
  f.store.db.prepare('UPDATE send_intents SET attempt_started_at=? WHERE id=?').run(commentIntentAt, commentIntentId);
  f.store.receipt(commentIntentId, 'UNCERTAIN', 'unknown-timeout');

  await migrateClient(f.store, join(f.root, 'client.sqlite'));
  await migrateFollowups(f.store, join(f.root, 'followup.sqlite'));
  await migrateAutomation(f.store, join(f.root, 'automation.sqlite'));

  // 1. Missing receipt -> verified: false and verifyPage closed.
  const initialMissing = await f.connector.verifyExisting(f.store, dmEventId!);
  expect(initialMissing).toMatchObject({ verified: false, evidenceId: expect.any(String) });
  expect(initialMissing).not.toHaveProperty('nativeIdDigest');
  expect(f.connector.resourceIdentity().pageCount).toBe(beforeCount);

  // 2. Confirmed DM reply rendered -> initial verifyExisting returns verified + nativeIdDigest and closes verifyPage.
  const dmSentAt = new Date(Date.parse(dmIntentAt) + 5_000).toISOString();
  f.state.outgoingReplies.push({ id: '801', text: '已确认的首轮私信回复', createdAt: dmSentAt });
  const initialConfirmed = await f.connector.verifyExisting(f.store, dmEventId!);
  expect(initialConfirmed).toMatchObject({
    verified: true,
    evidenceId: expect.any(String),
    nativeIdDigest: digest('801'),
  });
  expect(f.connector.resourceIdentity().pageCount).toBe(beforeCount);

  // 3. Human followup turn UNCERTAIN -> verifyExistingFollowup + commitFollowupVerificationResult confirms turn.
  const followupCommandId = randomUUID();
  const followupIntentId = randomUUID();
  const followupBoundary = new Date(Date.now() - 4_000).toISOString();
  const followupText = '人工跟进确认回复';
  const followupApproval = {
    version: 1,
    textDigest: digest(followupText),
    snapshot: dmSnapshot,
    approvedAt: followupBoundary,
    expiresAt: Date.now() + 60_000,
  };
  f.store.db.prepare(
    `INSERT INTO human_reply_turns (command_id,event_id,target_key,operator_id,input_digest,params,text,version,status,approval,intent_id,attempt_started_at,reason,proof_ref,verified_at,native_id_digest,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    followupCommandId,
    dmEventId,
    targetKey(dmInbound),
    'op-1',
    digest(followupText),
    '{}',
    followupText,
    1,
    'UNCERTAIN',
    JSON.stringify(followupApproval),
    followupIntentId,
    followupBoundary,
    'SUBMIT_TIMEOUT',
    null,
    null,
    null,
    Date.now() - 4_500,
  );
  f.state.outgoingReplies.push({
    id: '802',
    text: followupText,
    createdAt: new Date(Date.parse(followupBoundary) + 3_000).toISOString(),
  });
  const followupResult = await f.connector.verifyExistingFollowup(f.store, followupCommandId);
  expect(followupResult).toMatchObject({
    verified: true,
    evidenceId: expect.any(String),
    nativeIdDigest: digest('802'),
    proofDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
  });
  const followupJob: FollowupVerificationJob = {
    commandId: followupCommandId,
    intentId: followupIntentId,
    eventId: dmEventId!,
    channel: 'DIRECT_MESSAGE',
    targetKey: targetKey(dmInbound),
    boundary: followupBoundary,
    textDigest: digest(followupText),
    approvalDigest: digest(followupApproval),
    attempts: 0,
    deadline: Date.now() + 60_000,
  };
  const committed = commitFollowupVerificationResult(
    f.store,
    Date.now(),
    followupJob,
    securityRevision(f.store, 'DIRECT_MESSAGE'),
    followupResult,
  );
  expect(committed).toBe(true);
  const turnRow = f.store.db.prepare('SELECT status,native_id_digest FROM human_reply_turns WHERE command_id=?').get(followupCommandId) as {
    status: string;
    native_id_digest: string | null;
  };
  expect(turnRow).toEqual({ status: 'CONFIRMED', native_id_digest: digest('802') });
  expect(f.connector.resourceIdentity().pageCount).toBe(beforeCount);

  // 4. Comment verifyExisting on /video/10 verifies child comment reply and closes temporary verifyPage.
  f.state.commentReplies.push({
    cid: '501',
    text: '评论跟进已送达',
    createTimeSec: Math.ceil((Date.parse(commentIntentAt) + 5_000) / 1000),
  });
  const commentVerified = await f.connector.verifyExisting(f.store, commentEventId!);
  expect(commentVerified).toMatchObject({
    verified: true,
    evidenceId: expect.any(String),
    nativeIdDigest: digest('501'),
  });
  expect(f.connector.resourceIdentity().pageCount).toBe(beforeCount);

  // 5. Existing human draft on temporary verifyPage triggers error and preserves the page (no close!).
  f.state.injectHumanDraft = true;
  await expect(f.connector.verifyExisting(f.store, dmEventId!)).rejects.toMatchObject({ code: 'OBSERVATION_EXISTING_HUMAN_INPUT' });
  await f.connector.syncWorkerStatus();
  expect(f.connector.resourceIdentity().pageCount).toBe(beforeCount + 1);
  f.state.injectHumanDraft = false;

  // Reset worker after preserving dirty verify page, then test security challenge hold.
  await f.connector.close();
  await f.connector.open('headless');
  f.state.securityChallenge = true;
  await expect(f.connector.verifyExisting(f.store, dmEventId!)).rejects.toMatchObject({ code: 'OBSERVATION_SECURITY_SUSPECT' });
  expect(readSecurityHold(f.store, 'DIRECT_MESSAGE')?.reason).toBe('OBSERVATION_SECURITY_SUSPECT');
}, 45_000);

test('Douyin Worker capturePreview writes bounded 0o600 previews to private dir and returns only safe metadata over IPC', async () => {
  const baseTime = Date.now() - 10_000;
  const f = await createDouyinBrowserFixture({
    messageTimeIso: new Date(baseTime).toISOString(),
    previewImagePath: '/preview.png',
  });
  await migrateAutomation(f.store, join(f.root, 'automation.sqlite'));
  const data = new AutomationStore(f.store, () => Date.now());
  data.initialize(baseTime - 2_000);
  data.configureCollection({
    ownId: '100',
    comments: false,
    inbox: true,
    commentIntervalMs: 30_000,
    dmIntervalMs: 15_000,
  });

  await f.connector.open('headless');
  const captureSpy = vi.spyOn(f.host, 'capturePreview');
  const abortController = new AbortController();

  // Initial collect(dm) observes DM_CONTENT_UNVERIFIED IMAGE event and delegates capturePreview to Worker.
  await f.connector.collect(data, 'dm', abortController.signal);
  const events = f.store.events();
  expect(events).toHaveLength(1);
  const imageEvent = events[0]!.payload;
  expect(imageEvent.observationIssue).toBe('DM_CONTENT_UNVERIFIED');
  expect(imageEvent.contentType).toBe('IMAGE');

  expect(captureSpy).toHaveBeenCalledTimes(1);
  const ipcResult = await captureSpy.mock.results[0]!.value;
  expect(ipcResult).toEqual({ captured: true, changed: true });
  expect(Object.keys(ipcResult).sort()).toEqual(['captured', 'changed']);

  // Verify local PNG preview exists under <root>/evidence/message-previews/, bounded <=160KiB and <=512x512.
  const previewStore = new MessagePreviewStore(f.root);
  const attachments = previewStore.list(imageEvent, '100');
  expect(attachments).toHaveLength(1);
  expect(attachments[0]).toMatchObject({ kind: 'IMAGE', state: 'READY', label: 'fixture photo' });
  expect(attachments[0]!.width).toBeGreaterThanOrEqual(1);
  expect(attachments[0]!.height).toBeGreaterThanOrEqual(1);
  const previewId = attachments[0]!.previewId!;
  const previewFile = join(f.root, 'evidence', 'message-previews', `${previewId}.png`);
  const pngBytes = await readFile(previewFile);
  expect(pngBytes.length).toBeLessThanOrEqual(160 * 1024);
  expect(previewStore.read(imageEvent, '100', previewId).width).toBeLessThanOrEqual(512);
  expect(previewStore.read(imageEvent, '100', previewId).height).toBeLessThanOrEqual(512);
  if (process.platform !== 'win32') {
    expect((await stat(previewFile)).mode & 0o777).toBe(0o600);
  }
  const previewDirEntries = readdirSync(join(f.root, 'evidence', 'message-previews'));
  expect(previewDirEntries.some(name => name.endsWith('.json'))).toBe(true);
  const displayChangedAudits = f.store.db
    .prepare("SELECT count(*) AS n FROM audit_events WHERE event_type='MESSAGE_DISPLAY_CHANGED'")
    .get() as { n: number };
  expect(displayChangedAudits.n).toBe(1);

  // Calling capturePreview again on already-READY preview returns { captured: true, changed: false }.
  const repeat = await f.host.capturePreview(imageEvent, '100');
  expect(repeat).toEqual({ captured: true, changed: false });

  // prioritizeDisplayPreview schedules a priority worker preview turn cleanly.
  f.store.db.prepare(`INSERT INTO discovered_conversations (id, own_id, uid, sec_uid, title, first_seen, last_seen, last_read)
    VALUES ('conv-a', '100', '200', 'peer-sec', 'Fixture peer', 0, 0, 0)
    ON CONFLICT(id) DO NOTHING`).run();
  const target = resolvePreviewDisplay(f.store, events[0]!.id);
  expect(f.connector.prioritizeDisplayPreview(data, imageEvent, target.target)).toBe(true);
  await f.connector.collect(data, 'dm', abortController.signal);
  const attemptAudits = f.store.db
    .prepare("SELECT count(*) AS n FROM audit_events WHERE event_type LIKE 'MESSAGE_PREVIEW_TARGET_ATTEMPT_%'")
    .get() as { n: number };
  expect(attemptAudits.n).toBe(1);
}, 45_000);
