import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Page } from 'playwright';
import { DomAdapter } from '../adapters/dom-adapter.js';
import { ObservedReader } from '../adapters/observed-reader.js';
import type { BrowserProfileOwner } from '../browser/profile-owner.js';
import {
  loadCommentReplyMapping,
  loadDmReplyMapping,
  loadMapping,
  loadObservationMapping,
} from '../config/runtime.js';
import { observedSecurityBlockers, type ObservationMapping, type SiteMapping } from '../config/site-mapping.js';
import { DEFAULT_ACCOUNT_ID, type AccountId } from '../contracts/account.js';
import type { BrowserMode } from '../contracts/browser-resources.js';
import { Blocked, digest, requireSafe, type Channel } from '../core/contracts.js';
import type { CapabilityIdentity } from '../platform/platform-connector.js';
import { AccountStore } from '../storage/account-store.js';
import {
  emergencyRevision,
  isEmergencyStopped,
  recordEmergencyStop,
  resumeEmergency,
} from '../storage/emergency-stop.js';
import type { EventStore } from '../storage/store.js';
import type { WorkbenchAuthority } from './authority.js';

const DOUYIN_ORIGIN = 'https://www.douyin.com';
const NATIVE_UID_RE = /^\d{1,64}$/u;
const SEC_UID_RE = /^[A-Za-z0-9_-]{1,300}$/u;
const SESSION_COOKIE_NAMES = new Set(['sessionid', 'sessionid_ss']);
const FIBER_WAIT_TIMEOUT_MS = 2500;

export type SecondaryDouyinState =
  | 'OPEN'
  | 'OPEN_IDENTITY_UNVERIFIED'
  | 'ACCOUNT_CHANGED'
  | 'ACCOUNT_IDENTITY_CONFLICT';

export interface SecondaryDouyinVerifyContext {
  readonly accountId: AccountId;
  readonly accountRoot: string;
  readonly runtimeRoot?: string | undefined;
  readonly owner: BrowserProfileOwner;
  readonly store?: EventStore | undefined;
  readonly currentState?: string | undefined;
  readonly allowAccountChangedRecheck?: boolean | undefined;
  readonly now?: (() => number) | undefined;
  readonly isCurrent: () => boolean;
  readonly refreshChannelIdentity: (channel: Channel) => Promise<CapabilityIdentity | null>;
  readonly clearIdentities: () => void;
}

export interface SecondaryDouyinVerifyResult {
  readonly state: SecondaryDouyinState;
  readonly uid: string | null;
  readonly errorCode: 'ACCOUNT_CHANGED' | 'ACCOUNT_IDENTITY_CONFLICT' | null;
}

interface PageProbeResult {
  readonly uid: string | null;
  readonly secUid: string | null;
  readonly blocked: boolean;
  readonly evaluated: boolean;
}

interface RawDomProbe {
  uid?: unknown;
  secUid?: unknown;
  blocked?: unknown;
  loginRequired?: unknown;
  state?: unknown;
}

function ignoreEnoent(error: unknown): null {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
  throw error;
}

export async function readDouyinChannelIdentity(
  root: string,
  owner: BrowserProfileOwner,
  mode: BrowserMode,
  channel: Channel,
): Promise<CapabilityIdentity | null> {
  const native =
    channel === 'DIRECT_MESSAGE'
      ? await loadDmReplyMapping(root)
      : await loadCommentReplyMapping(root);
  const mapping = native ?? await loadMapping(root).catch(ignoreEnoent);
  if (!mapping) return null;
  const own = native ? native.observation.self.uid : (mapping as Awaited<ReturnType<typeof loadMapping>>).ownId;
  return {
    identityDigest: digest(own),
    mappingDigest: digest(mapping),
    browserVersion: owner.version(),
    browserMode: mode,
  };
}

function resolveRuntimeRoot(ctx: SecondaryDouyinVerifyContext): string | undefined {
  if (ctx.runtimeRoot) return ctx.runtimeRoot;
  const dbName = ctx.store?.db.name;
  if (dbName && dbName !== ':memory:') return dirname(dbName);
  return undefined;
}

function isLoginOrChallengeUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl === 'about:blank') return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  return host !== 'www.douyin.com'
    || path === '/login'
    || path.startsWith('/login/')
    || path.includes('/passport')
    || path.includes('/sso');
}

function sameOrigin(rawUrl: string, origin: string): boolean {
  try {
    return new URL(rawUrl).origin === origin;
  } catch {
    return false;
  }
}

/** Runs inside page.evaluate strictly read-only without calling site getters or mutating DOM. */
function evaluateDouyinPageProbe(input: {
  selfAvatar?: string | undefined;
  selfFiberDepth?: number | undefined;
  securityBlockers: string;
}): RawDomProbe {
  const titleBlocked = /(?:验证码|安全验证|访问受限)/u.test(document.title);
  let blockerVisible = false;
  for (const node of document.querySelectorAll(input.securityBlockers)) {
    if (!node.isConnected) continue;
    let shown = true;
    for (let current: Element | null = node; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) {
        shown = false;
        break;
      }
    }
    if (shown && node.getClientRects().length > 0) {
      blockerVisible = true;
      break;
    }
  }
  let uid: string | null = null;
  let secUid: string | null = null;
  if (input.selfAvatar && typeof input.selfFiberDepth === 'number') {
    const nodes = document.querySelectorAll(input.selfAvatar);
    if (nodes.length === 1) {
      const keys = Object.getOwnPropertyNames(nodes[0]!).filter(k => k.startsWith('__reactFiber$'));
      if (keys.length === 1) {
        let fiber = Object.getOwnPropertyDescriptor(nodes[0]!, keys[0]!)?.value;
        let ok = true;
        for (let n = 0; n < input.selfFiberDepth; n++) {
          const desc = fiber && Object.getOwnPropertyDescriptor(fiber, 'return');
          if (!desc || !Object.hasOwn(desc, 'value')) {
            ok = false;
            break;
          }
          fiber = desc.value;
        }
        const propsDesc = ok && fiber ? Object.getOwnPropertyDescriptor(fiber, 'memoizedProps') : undefined;
        const props = propsDesc && Object.hasOwn(propsDesc, 'value') ? propsDesc.value : undefined;
        const uidDesc = props ? Object.getOwnPropertyDescriptor(props, 'uid') : undefined;
        const secDesc = props ? Object.getOwnPropertyDescriptor(props, 'secUid') : undefined;
        if (uidDesc && Object.hasOwn(uidDesc, 'value') && typeof uidDesc.value === 'string') {
          uid = uidDesc.value;
        }
        if (secDesc && Object.hasOwn(secDesc, 'value') && typeof secDesc.value === 'string') {
          secUid = secDesc.value;
        }
      }
    }
  }
  return { uid, secUid, blocked: titleBlocked || blockerVisible };
}

function waitForSelfFiberInDom(input: { selector: string; depth: number }): boolean {
  const nodes = document.querySelectorAll(input.selector);
  if (nodes.length !== 1) return false;
  const keys = Object.getOwnPropertyNames(nodes[0]!).filter(k => k.startsWith('__reactFiber$'));
  if (keys.length !== 1) return false;
  let fiber = Object.getOwnPropertyDescriptor(nodes[0]!, keys[0]!)?.value;
  for (let n = 0; n < input.depth; n++) {
    const desc = fiber && Object.getOwnPropertyDescriptor(fiber, 'return');
    if (!desc || !Object.hasOwn(desc, 'value')) return false;
    fiber = desc.value;
  }
  const propsDesc = fiber ? Object.getOwnPropertyDescriptor(fiber, 'memoizedProps') : undefined;
  const props = propsDesc && Object.hasOwn(propsDesc, 'value') ? propsDesc.value : undefined;
  const uidDesc = props ? Object.getOwnPropertyDescriptor(props, 'uid') : undefined;
  return Boolean(uidDesc && Object.hasOwn(uidDesc, 'value') && typeof uidDesc.value === 'string' && /^\d{1,64}$/u.test(uidDesc.value));
}

async function hasDouyinSessionCookie(
  owner: BrowserProfileOwner,
  now: () => number,
): Promise<{ supported: boolean; hasSession: boolean }> {
  const context = owner.context as { cookies?: (urls?: string | string[]) => Promise<{ name?: string; value?: string; expires?: number }[]> } | undefined;
  if (typeof context?.cookies !== 'function') return { supported: false, hasSession: false };
  try {
    const cookies = await context.cookies([DOUYIN_ORIGIN]);
    if (!Array.isArray(cookies)) return { supported: true, hasSession: false };
    const currentMs = now();
    const hasSession = cookies.some(cookie =>
      Boolean(cookie)
      && typeof cookie.name === 'string'
      && SESSION_COOKIE_NAMES.has(cookie.name)
      && typeof cookie.value === 'string'
      && cookie.value.trim().length > 0
      && (cookie.expires === undefined || cookie.expires <= 0 || cookie.expires * 1000 > currentMs),
    );
    return { supported: true, hasSession };
  } catch {
    return { supported: true, hasSession: false };
  }
}

async function probeSinglePage(
  page: Page,
  options: {
    selfAvatar?: string | undefined;
    selfFiberDepth?: number | undefined;
    securityBlockers: string;
    expectedOrigin?: string | undefined;
    waitForFiber?: boolean | undefined;
  },
): Promise<PageProbeResult> {
  if (!page || page.isClosed?.()) return { uid: null, secUid: null, blocked: false, evaluated: false };
  const rawUrl = page.url();
  if (!rawUrl || rawUrl === 'about:blank') return { uid: null, secUid: null, blocked: false, evaluated: false };
  if (isLoginOrChallengeUrl(rawUrl)) return { uid: null, secUid: null, blocked: true, evaluated: false };
  if (options.expectedOrigin && !sameOrigin(rawUrl, options.expectedOrigin)) {
    return { uid: null, secUid: null, blocked: false, evaluated: false };
  }
  const runEval = async (): Promise<RawDomProbe | null> => {
    try {
      const result = await page.evaluate(evaluateDouyinPageProbe, {
        selfAvatar: options.selfAvatar,
        selfFiberDepth: options.selfFiberDepth,
        securityBlockers: options.securityBlockers,
      });
      return result && typeof result === 'object' ? (result as RawDomProbe) : null;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/(?:CHALLENGE_REQUIRED|LOGIN_REQUIRED|OBSERVATION_SECURITY_SUSPECT|SECURITY_VERIFICATION_CONFIRMED)/u.test(message)) {
        return { blocked: true };
      }
      return null;
    }
  };
  let probe = await runEval();
  const rawUid = typeof probe?.uid === 'string' && NATIVE_UID_RE.test(probe.uid) ? probe.uid : null;
  if (
    !rawUid
    && !probe?.blocked
    && options.waitForFiber
    && options.selfAvatar
    && typeof options.selfFiberDepth === 'number'
    && typeof page.waitForFunction === 'function'
  ) {
    await page.waitForFunction(
      waitForSelfFiberInDom,
      { selector: options.selfAvatar, depth: options.selfFiberDepth },
      { timeout: FIBER_WAIT_TIMEOUT_MS },
    ).catch(() => {});
    probe = await runEval();
  }
  const uid = typeof probe?.uid === 'string' && NATIVE_UID_RE.test(probe.uid) ? probe.uid : null;
  const secUid = typeof probe?.secUid === 'string' && SEC_UID_RE.test(probe.secUid) ? probe.secUid : null;
  const blocked = Boolean(probe?.blocked || probe?.loginRequired || probe?.state === 'SUSPECT');
  return { uid, secUid, blocked, evaluated: probe !== null && !blocked };
}

async function probeOpenDouyinPages(
  owner: BrowserProfileOwner,
  isCurrent: () => boolean,
  options: {
    selfAvatar?: string | undefined;
    selfFiberDepth?: number | undefined;
    securityBlockers: string;
    expectedOrigin?: string | undefined;
    waitForFiber?: boolean | undefined;
  },
): Promise<{
  uid: string | null;
  secUid: string | null;
  uidConflict: boolean;
  blocked: boolean;
  matchedPage: Page | null;
  evaluatedCount: number;
}> {
  return owner.actor.run(async () => {
    if (!isCurrent()) return { uid: null, secUid: null, uidConflict: false, blocked: false, matchedPage: null, evaluatedCount: 0 };
    const pages = [owner.dm, owner.notification];
    const uids = new Set<string>();
    const secUids = new Set<string>();
    let matchedPage: Page | null = null;
    let blocked = false;
    let evaluatedCount = 0;
    for (const page of pages) {
      if (!isCurrent()) break;
      const result = await probeSinglePage(page, options);
      if (result.blocked) blocked = true;
      if (result.evaluated) evaluatedCount++;
      if (result.uid) {
        uids.add(result.uid);
        if (!matchedPage) matchedPage = page;
      }
      if (result.secUid) secUids.add(result.secUid);
    }
    if (uids.size > 1) return { uid: null, secUid: null, uidConflict: true, blocked, matchedPage: null, evaluatedCount };
    return {
      uid: [...uids][0] ?? null,
      secUid: secUids.size === 1 ? ([...secUids][0] ?? null) : null,
      uidConflict: false,
      blocked,
      matchedPage,
      evaluatedCount,
    };
  }, 'background');
}

function bindOwnIdSafely(
  accountStore: AccountStore | null,
  accountId: AccountId,
  uid: string,
): 'OK' | 'ACCOUNT_CHANGED' | 'ACCOUNT_IDENTITY_CONFLICT' {
  if (!accountStore) return 'OK';
  try {
    accountStore.bindAccountOwnId(accountId, uid);
    return 'OK';
  } catch (error) {
    if (error instanceof Blocked) {
      if (error.code === 'ACCOUNT_CHANGED') return 'ACCOUNT_CHANGED';
      if (error.code === 'ACCOUNT_IDENTITY_CONFLICT') return 'ACCOUNT_IDENTITY_CONFLICT';
    }
    throw error;
  }
}

async function copyIfMissing(targetFile: string, payload: unknown): Promise<void> {
  try {
    await writeFile(targetFile, `${JSON.stringify(payload, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

async function syncSameUidMappingsFromRoot(
  runtimeRoot: string,
  accountRoot: string,
  uid: string,
  rootObservation: ObservationMapping,
): Promise<boolean> {
  if (rootObservation.self.uid !== uid) return false;
  const [dmReply, commentReply, legacyMapping] = await Promise.all([
    loadDmReplyMapping(runtimeRoot).catch(() => null),
    loadCommentReplyMapping(runtimeRoot).catch(() => null),
    loadMapping(runtimeRoot).catch(() => null),
  ]);
  await mkdir(accountRoot, { recursive: true });
  await copyIfMissing(join(accountRoot, 'observation-mapping.json'), rootObservation);
  let copiedCalibrated = false;
  if (dmReply && dmReply.observation.self.uid === uid) {
    await copyIfMissing(join(accountRoot, 'dm-reply-mapping.json'), dmReply);
    copiedCalibrated = true;
  }
  if (commentReply && commentReply.observation.self.uid === uid) {
    await copyIfMissing(join(accountRoot, 'comment-reply-mapping.json'), commentReply);
    copiedCalibrated = true;
  }
  if (legacyMapping && legacyMapping.ownId === uid) {
    await copyIfMissing(join(accountRoot, 'site-mapping.json'), legacyMapping);
    copiedCalibrated = true;
  }
  return copiedCalibrated;
}

async function runObservedGuard(
  owner: BrowserProfileOwner,
  page: Page,
  mapping: ObservationMapping,
  accountId: AccountId,
): Promise<'OK' | 'ACCOUNT_CHANGED' | 'UNVERIFIED'> {
  try {
    await owner.actor.run(
      () => new ObservedReader(page, mapping, undefined, undefined, accountId).guard(),
      'background',
    );
    return 'OK';
  } catch (error) {
    const msg = error instanceof Blocked ? error.code : error instanceof Error ? error.message : '';
    if (/ACCOUNT_CHANGED/u.test(msg)) return 'ACCOUNT_CHANGED';
    return 'UNVERIFIED';
  }
}

async function runLegacyDomGuard(
  owner: BrowserProfileOwner,
  mapping: SiteMapping,
  accountId: AccountId,
): Promise<'OK' | 'ACCOUNT_CHANGED' | 'UNVERIFIED'> {
  try {
    return await owner.actor.run(async () => {
      const candidates = ([
        ['DIRECT_MESSAGE', owner.dm],
        ['COMMENT_NOTIFICATION', owner.notification],
      ] as const).filter(([, page]) => Boolean(page && !page.isClosed?.() && page.url() && page.url() !== 'about:blank'));
      if (candidates.length === 0) return 'UNVERIFIED';
      for (const [channel, page] of candidates) {
        await new DomAdapter(page, channel, mapping, undefined, accountId).guard();
      }
      return 'OK';
    }, 'background');
  } catch (error) {
    const msg = error instanceof Blocked ? error.code : error instanceof Error ? error.message : '';
    if (/ACCOUNT_CHANGED/u.test(msg)) return 'ACCOUNT_CHANGED';
    return 'UNVERIFIED';
  }
}

function writeAccountIdentityAudit(
  store: Pick<EventStore, 'db' | 'schemaVersion'>,
  eventType: 'ACCOUNT_IDENTITY_LOCKED' | 'ACCOUNT_IDENTITY_CLEARED',
  accountId: AccountId,
  now: number,
): void {
  const id = randomUUID();
  const time = new Date(now).toISOString();
  store.db.transaction(() => {
    store.db.prepare('INSERT INTO audit_events VALUES (?,?,?,?,?)')
      .run(id, time, eventType, accountId, JSON.stringify({ accountId }));
    if (store.schemaVersion() >= 4) {
      store.db.prepare('INSERT OR IGNORE INTO account_audit_links (audit_id, account_id) VALUES (?, ?)')
        .run(id, accountId);
    }
  }).immediate();
}

export function isAccountChangedEmergencyStopped(
  store: Pick<EventStore, 'db'> | undefined,
  accountId: AccountId,
): boolean {
  if (!store) return false;
  const row = store.db.prepare(
    "SELECT event_type FROM audit_events WHERE entity_id=? AND event_type IN ('ACCOUNT_IDENTITY_LOCKED','ACCOUNT_IDENTITY_CLEARED') ORDER BY rowid DESC LIMIT 1",
  ).get(accountId) as { event_type: string } | undefined;
  return row?.event_type === 'ACCOUNT_IDENTITY_LOCKED';
}

export function isPrimaryAccountActiveAndBound(
  db: EventStore['db'],
  primaryAccountId: AccountId = DEFAULT_ACCOUNT_ID,
): boolean {
  const version = Number(db.pragma('user_version', { simple: true }) ?? 0);
  if (version >= 4) {
    const row = db.prepare('SELECT own_id, status FROM accounts WHERE id=?').get(primaryAccountId) as
      { own_id: string | null; status: string } | undefined;
    return Boolean(row && row.status === 'ACTIVE' && typeof row.own_id === 'string' && row.own_id.length > 0);
  }
  const row = db.prepare('SELECT own_id FROM accounts WHERE id=?').get(primaryAccountId) as
    { own_id: string | null } | undefined;
  return Boolean(row && typeof row.own_id === 'string' && row.own_id.length > 0);
}

export function hasPendingAccountIdentityLocks(db: EventStore['db']): boolean {
  const version = Number(db.pragma('user_version', { simple: true }) ?? 0);
  if (version < 4) return false;
  const hasAccounts = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'").get(),
  );
  if (!hasAccounts) return false;
  const row = db.prepare(`
    SELECT 1 FROM audit_events a
    WHERE a.event_type='ACCOUNT_IDENTITY_LOCKED'
      AND EXISTS (SELECT 1 FROM accounts acc WHERE acc.id = a.entity_id AND acc.status = 'ACTIVE')
      AND a.rowid=(
        SELECT MAX(b.rowid) FROM audit_events b
        WHERE b.entity_id=a.entity_id AND b.event_type IN ('ACCOUNT_IDENTITY_LOCKED','ACCOUNT_IDENTITY_CLEARED')
      )
    LIMIT 1
  `).get();
  return Boolean(row);
}

export async function recoverSecondaryGlobalEmergency(input: {
  events: EventStore;
  primaryAccountId: AccountId;
  storage: AccountStore | null;
  primaryAuthority: WorkbenchAuthority;
  parentToken: string;
  now: () => number;
  onGlobalEmergencyResumed: () => void;
  emitPrimaryUpdate: () => void;
  globalRecover?: ((parentToken: string) => Promise<void>) | undefined;
}): Promise<void> {
  if (hasPendingAccountIdentityLocks(input.events.db)) throw new Blocked('ACCOUNT_CHANGED');
  const primaryAccount = input.storage?.getAccount(input.primaryAccountId);
  const primaryBound = isPrimaryAccountActiveAndBound(input.events.db, input.primaryAccountId);
  if (primaryBound) {
    requireSafe(input.globalRecover, 'EMERGENCY_STOPPED');
    await input.globalRecover(input.parentToken);
    return;
  }
  input.events.db.transaction(() => {
    requireSafe(!hasPendingAccountIdentityLocks(input.events.db), 'ACCOUNT_CHANGED');
    if (isEmergencyStopped(input.events)) {
      const revision = emergencyRevision(input.events);
      requireSafe(resumeEmergency(input.events, revision, input.now()), 'EMERGENCY_RECOVERY_CHANGED');
    }
  }).immediate();
  if (primaryAccount?.status === 'ACTIVE') {
    input.primaryAuthority.pause(input.parentToken, null, false);
  }
  input.onGlobalEmergencyResumed();
  input.emitPrimaryUpdate();
}

function unverifiedResult(ctx: SecondaryDouyinVerifyContext): SecondaryDouyinVerifyResult {
  ctx.clearIdentities();
  return { state: 'OPEN_IDENTITY_UNVERIFIED', uid: null, errorCode: null };
}

function conflictResult(
  ctx: SecondaryDouyinVerifyContext,
  code: 'ACCOUNT_CHANGED' | 'ACCOUNT_IDENTITY_CONFLICT',
): SecondaryDouyinVerifyResult {
  ctx.clearIdentities();
  if (code === 'ACCOUNT_CHANGED' && ctx.store) {
    const at = (ctx.now ?? Date.now)();
    if (!isAccountChangedEmergencyStopped(ctx.store, ctx.accountId)) {
      writeAccountIdentityAudit(ctx.store, 'ACCOUNT_IDENTITY_LOCKED', ctx.accountId, at);
    }
    recordEmergencyStop(ctx.store, true, at, 'ACCOUNT_CHANGED', 'CONNECTION');
  }
  return { state: code, uid: null, errorCode: code };
}

const syncQueues = new WeakMap<object, Promise<void>>();

export async function runSerializedSecondarySync(
  key: object,
  allowParallel: boolean,
  task: () => Promise<void>,
): Promise<void> {
  if (allowParallel) {
    await task();
    return;
  }
  const queued = (syncQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(task);
  syncQueues.set(key, queued);
  try {
    await queued;
  } finally {
    if (syncQueues.get(key) === queued) syncQueues.delete(key);
  }
}

export async function syncSecondaryDouyinIdentity(
  input: SecondaryDouyinVerifyContext & {
    readonly key: object;
    readonly allowOpening: boolean;
    readonly forResume?: boolean | undefined;
    readonly applyState: (next: SecondaryDouyinState) => void;
  },
): Promise<void> {
  await runSerializedSecondarySync(input.key, input.allowOpening, async () => {
    if (!input.isCurrent()) {
      if (input.forResume) throw new Blocked('BROWSER_CLOSED');
      return;
    }
    const res = await verifySecondaryDouyinAccount({
      ...input,
      allowAccountChangedRecheck: input.forResume,
    });
    if (!input.isCurrent()) {
      if (input.forResume) throw new Blocked('BROWSER_CLOSED');
      return;
    }
    if (!input.forResume) {
      input.applyState(res.state);
      return;
    }
    const now = input.now ?? Date.now;
    const runtimeRoot = resolveRuntimeRoot(input);
    const hasSelfLock = input.currentState === 'ACCOUNT_CHANGED' || isAccountChangedEmergencyStopped(input.store, input.accountId);
    const boundOwnId = input.store && input.store.schemaVersion() === 4
      ? new AccountStore(input.store.db, now, runtimeRoot).getAccount(input.accountId)?.ownId ?? null
      : null;
    const verified = hasSelfLock
      ? res.state === 'OPEN' && typeof res.uid === 'string' && res.uid.length > 0 && (!boundOwnId || res.uid === boundOwnId)
      : res.state === 'OPEN' && (!boundOwnId || !res.uid || res.uid === boundOwnId);
    if (!verified) {
      if (res.state === 'ACCOUNT_CHANGED' || res.state === 'ACCOUNT_IDENTITY_CONFLICT') {
        input.applyState(res.state);
        throw new Blocked(res.state);
      }
      input.clearIdentities();
      if (hasSelfLock) {
        input.applyState('ACCOUNT_CHANGED');
      } else {
        input.applyState(res.state);
      }
      throw new Blocked('ACCOUNT_NOT_VERIFIED');
    }
    if (input.store && isAccountChangedEmergencyStopped(input.store, input.accountId)) {
      writeAccountIdentityAudit(input.store, 'ACCOUNT_IDENTITY_CLEARED', input.accountId, now());
    }
    input.applyState('OPEN');
  });
}

export async function verifySecondaryDouyinAccount(
  ctx: SecondaryDouyinVerifyContext,
): Promise<SecondaryDouyinVerifyResult> {
  if (!ctx.isCurrent()) return unverifiedResult(ctx);
  if (!ctx.allowAccountChangedRecheck && (ctx.currentState === 'ACCOUNT_CHANGED' || isAccountChangedEmergencyStopped(ctx.store, ctx.accountId))) {
    ctx.clearIdentities();
    return { state: 'ACCOUNT_CHANGED', uid: null, errorCode: 'ACCOUNT_CHANGED' };
  }
  const now = ctx.now ?? Date.now;
  const runtimeRoot = resolveRuntimeRoot(ctx);
  const accountStore = ctx.store && ctx.store.schemaVersion() === 4
    ? new AccountStore(ctx.store.db, now, runtimeRoot)
    : null;
  if (accountStore) {
    const account = accountStore.getAccount(ctx.accountId);
    if (!account || account.status !== 'ACTIVE') return unverifiedResult(ctx);
  }

  const [dmReply, commentReply, localObs, legacyMapping] = await Promise.all([
    loadDmReplyMapping(ctx.accountRoot).catch(() => null),
    loadCommentReplyMapping(ctx.accountRoot).catch(() => null),
    loadObservationMapping(ctx.accountRoot).catch(() => null),
    loadMapping(ctx.accountRoot).catch(() => null),
  ]);
  if (!ctx.isCurrent()) return unverifiedResult(ctx);

  const cookieProbe = await hasDouyinSessionCookie(ctx.owner, now);
  if (!ctx.isCurrent()) return unverifiedResult(ctx);
  if (ctx.allowAccountChangedRecheck && cookieProbe.supported && !cookieProbe.hasSession) {
    return unverifiedResult(ctx);
  }

  // Path A: accountRoot already has calibrated reply or legacy mapping.
  if (dmReply || commentReply || legacyMapping) {
    const mappingUids = new Set(
      [dmReply?.observation.self.uid, commentReply?.observation.self.uid, localObs?.self.uid, legacyMapping?.ownId]
        .filter((value): value is string => typeof value === 'string' && value.length > 0),
    );
    if (mappingUids.size !== 1) return conflictResult(ctx, 'ACCOUNT_CHANGED');
    const mappingUid = [...mappingUids][0]!;
    const obsMapping = localObs ?? dmReply?.observation ?? commentReply?.observation ?? null;
    const domProbe = await probeOpenDouyinPages(ctx.owner, ctx.isCurrent, {
      selfAvatar: obsMapping?.selectors.selfAvatar,
      selfFiberDepth: obsMapping?.selectors.selfFiberDepth,
      securityBlockers: obsMapping?.securityBlockers ?? observedSecurityBlockers,
      expectedOrigin: obsMapping?.origin ?? legacyMapping?.origin,
      waitForFiber: Boolean(obsMapping && cookieProbe.hasSession),
    });
    if (!ctx.isCurrent()) return unverifiedResult(ctx);
    if (domProbe.blocked) return unverifiedResult(ctx);
    if (domProbe.uidConflict) return conflictResult(ctx, 'ACCOUNT_CHANGED');
    if (obsMapping) {
      if (!domProbe.uid) return unverifiedResult(ctx);
      if (domProbe.uid !== mappingUid || (domProbe.secUid && domProbe.secUid !== obsMapping.self.secUid)) {
        return conflictResult(ctx, 'ACCOUNT_CHANGED');
      }
      const guardResult = await runObservedGuard(ctx.owner, domProbe.matchedPage ?? ctx.owner.dm, obsMapping, ctx.accountId);
      if (guardResult === 'ACCOUNT_CHANGED') return conflictResult(ctx, 'ACCOUNT_CHANGED');
      if (guardResult === 'UNVERIFIED') return unverifiedResult(ctx);
    } else if (legacyMapping) {
      const guardResult = await runLegacyDomGuard(ctx.owner, legacyMapping, ctx.accountId);
      if (guardResult === 'ACCOUNT_CHANGED') return conflictResult(ctx, 'ACCOUNT_CHANGED');
      if (guardResult === 'UNVERIFIED') return unverifiedResult(ctx);
    } else {
      return unverifiedResult(ctx);
    }
    const bindOutcome = bindOwnIdSafely(accountStore, ctx.accountId, mappingUid);
    if (bindOutcome !== 'OK') return conflictResult(ctx, bindOutcome);
    for (const channel of ['COMMENT_NOTIFICATION', 'DIRECT_MESSAGE'] as const) {
      await ctx.refreshChannelIdentity(channel).catch(() => null);
    }
    if (!ctx.isCurrent()) return unverifiedResult(ctx);
    return { state: 'OPEN', uid: mappingUid, errorCode: null };
  }

  // Path B: accountRoot has no calibrated mapping; probe via runtimeRoot private observation-mapping.json.
  const rootObs = localObs ?? (runtimeRoot && runtimeRoot !== ctx.accountRoot
    ? await loadObservationMapping(runtimeRoot).catch(() => null)
    : null);
  if (!ctx.isCurrent()) return unverifiedResult(ctx);

  let alreadyCheckedSecurity = false;
  let evaluatedCount = 0;
  if (rootObs) {
    const domProbe = await probeOpenDouyinPages(ctx.owner, ctx.isCurrent, {
      selfAvatar: rootObs.selectors.selfAvatar,
      selfFiberDepth: rootObs.selectors.selfFiberDepth,
      securityBlockers: rootObs.securityBlockers,
      expectedOrigin: rootObs.origin,
      waitForFiber: cookieProbe.hasSession,
    });
    alreadyCheckedSecurity = true;
    evaluatedCount = domProbe.evaluatedCount;
    if (!ctx.isCurrent()) return unverifiedResult(ctx);
    if (domProbe.blocked) return unverifiedResult(ctx);
    if (domProbe.uidConflict) return conflictResult(ctx, 'ACCOUNT_CHANGED');
    if (domProbe.uid) {
      const bindOutcome = bindOwnIdSafely(accountStore, ctx.accountId, domProbe.uid);
      if (bindOutcome !== 'OK') return conflictResult(ctx, bindOutcome);
      if (
        runtimeRoot
        && runtimeRoot !== ctx.accountRoot
        && domProbe.uid === rootObs.self.uid
        && (!domProbe.secUid || domProbe.secUid === rootObs.self.secUid)
      ) {
        const synced = await syncSameUidMappingsFromRoot(runtimeRoot, ctx.accountRoot, domProbe.uid, rootObs);
        if (synced) {
          for (const channel of ['COMMENT_NOTIFICATION', 'DIRECT_MESSAGE'] as const) {
            await ctx.refreshChannelIdentity(channel).catch(() => null);
          }
          return { state: 'OPEN', uid: domProbe.uid, errorCode: null };
        }
      }
      ctx.clearIdentities();
      return { state: 'OPEN', uid: domProbe.uid, errorCode: null };
    }
  }

  // Path C: no usable mapping or DOM UID — read-only Douyin login session cookie check (never fabricate own_id).
  if (!cookieProbe.hasSession) return unverifiedResult(ctx);
  if (!alreadyCheckedSecurity) {
    const securityProbe = await probeOpenDouyinPages(ctx.owner, ctx.isCurrent, {
      securityBlockers: observedSecurityBlockers,
    });
    if (!ctx.isCurrent() || securityProbe.blocked) return unverifiedResult(ctx);
    evaluatedCount = securityProbe.evaluatedCount;
  }
  if (evaluatedCount === 0) return unverifiedResult(ctx);
  ctx.clearIdentities();
  return { state: 'OPEN', uid: null, errorCode: null };
}
