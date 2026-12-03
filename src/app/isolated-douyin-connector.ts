import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AccountActor } from '../browser/account-actor.js';
import { loadObservationMapping } from '../config/runtime.js';
import { DOUYIN_WORKER_LOGIN_URL } from '../config/web-platform-mapping.js';
import type { BrowserMode } from '../contracts/browser-resources.js';
import type { WorkerResourcePolicy, WorkerSendBinding } from '../contracts/browser-worker.js';
import type { ManualRecoveryCommand, ManualRecoveryResult } from '../contracts/manual-recovery.js';
import {
  Blocked, DEFAULT_ACCOUNT_ID, digest, eventBinding, requireSafe, targetKey,
  type Channel, type Draft, type InboundEvent, type SendProof, type TargetSnapshot,
} from '../core/contracts.js';
import { evidenceSchema, recordEvidence } from '../observability/evidence.js';
import { DOUYIN_PLATFORM_ID, DouyinPlatformConnector, douyinCapabilities } from '../platform/douyin-platform-connector.js';
import type {
  AdapterOptions, BrowserTransportStatus, CapabilityIdentity, CollectionSource,
  FollowupVerificationResult, ObservationSource, PlatformConnector, PreviewDisplayTarget,
  VerificationOptions, VerificationResult,
} from '../platform/platform-connector.js';
import type { AutomationStore } from '../storage/automation-store.js';
import { isEmergencyStopped, onEmergencyStop } from '../storage/emergency-stop.js';
import { MessagePreviewStore } from '../storage/message-previews.js';
import { MessageShareStore } from '../storage/message-shares.js';
import { assertSecurityChannelClear, holdSecurityChannel, readSecurityHold, resolveSecurityHold, securityRevision } from '../storage/security-holds.js';
import type { EventStore } from '../storage/store.js';
import { BrowserWorkerHost, type WorkerDispatchLedger } from '../workers/browser-worker-host.js';
import { workerTextDigest, type WorkerMode, type WorkerStatus } from '../workers/worker-protocol.js';
import { BrowserService } from './browser-service.js';
import { resolvePreviewDisplay } from './media-preview-request.js';
import { classifyStoredShares } from './message-disposition.js';
import { finishPreviewNormalTurn, preparePreviewRetry } from './preview-retry.js';

const previewObjectRetryMs = 120_000;
const accountHomeUrl = 'https://www.douyin.com/';

function hasTable(store: EventStore, table: string): boolean {
  return !!store.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(table);
}

export function writeAccountAudit(store: EventStore, event: string, entity: string, account: string, detail = {}): void {
  const id = randomUUID();
  store.db.prepare('INSERT INTO audit_events VALUES (?,?,?,?,?)')
    .run(id, new Date().toISOString(), event, entity, JSON.stringify(detail));
  if (hasTable(store, 'account_audit_links')) {
    store.db.prepare('INSERT INTO account_audit_links (audit_id, account_id) VALUES (?,?)').run(id, account);
  }
}

type WorkerIntent = {
  id: string; event_id: string; channel: Channel; target_key: string; target_digest: string | null;
  text_digest: string | null; text: string; version: number; approval: string | null;
  draft_id: string | null; operator_id: string | null;
};

function workerIntent(store: EventStore, notBefore: string, targetDigest: string, textDigest: string,
  filter: { eventId: string } | { intentId: string }): WorkerIntent {
  const { db, accountId } = store;
  const byEvent = 'eventId' in filter;
  const hasCommands = hasTable(store, 'manual_send_commands');
  const followup = hasTable(store, 'human_reply_turns') ? `
    UNION ALL SELECT t.intent_id,t.event_id,e.channel,t.target_key,NULL,NULL,t.text,t.version,t.approval,NULL,t.operator_id
    FROM human_reply_turns t JOIN inbound_events e ON e.id=t.event_id
    WHERE e.account_id=@accountId AND t.attempt_started_at=@notBefore AND t.status='INTENT_RECORDED'
      AND ${byEvent ? 't.event_id' : 't.intent_id'}=@id
  ` : '';
  const rows = db.prepare(`
    SELECT i.id,i.event_id,e.channel,i.target_key,i.target_digest,i.text_digest,d.text,d.version,d.approval,i.draft_id,
      ${hasCommands ? '(SELECT operator_id FROM manual_send_commands WHERE intent_id=i.id LIMIT 1)' : 'NULL'} AS operator_id
    FROM send_intents i JOIN inbound_events e ON e.id=i.event_id JOIN reply_drafts d ON d.id=i.draft_id AND d.event_id=e.id
    WHERE e.account_id=@accountId AND i.attempt_started_at=@notBefore AND i.status='INTENT_RECORDED'
      AND e.status='INTENT_RECORDED' AND d.status='APPROVED' AND ${byEvent ? 'i.event_id' : 'i.id'}=@id
    ${followup}`).all({ accountId, notBefore, id: byEvent ? filter.eventId : filter.intentId }) as WorkerIntent[];
  const matches = rows.filter(row => {
    if (!row.approval || workerTextDigest(row.text) !== textDigest) return false;
    const approval = JSON.parse(row.approval) as Draft['approval'];
    return approval && approval.version === row.version && approval.textDigest === digest(row.text) &&
      approval.snapshot.targetKey === row.target_key && approval.snapshot.eventBinding === store.event(row.event_id).binding &&
      approval.snapshot.accountId === accountId && digest(approval.snapshot) === targetDigest &&
      (row.draft_id === null || (row.target_digest === targetDigest && row.text_digest === approval.textDigest));
  });
  const [match] = matches;
  requireSafe(match && matches.length === 1, 'INTENT_BINDING_CHANGED');
  return match;
}

export function createWorkerDispatchLedger(store: EventStore): WorkerDispatchLedger {
  const hasDispatched = (intentId: string) => !!store.db.prepare(
    "SELECT 1 FROM audit_events WHERE event_type='BROWSER_WORKER_DISPATCHED' AND entity_id=? LIMIT 1",
  ).get(intentId);
  return {
    hasDispatched,
    recordDispatched: store.db.transaction((binding: WorkerSendBinding) => {
      requireSafe(!hasDispatched(binding.intentId), 'WORKER_CRASH_NO_REPLAY');
      const row = workerIntent(store, binding.notBefore, binding.targetDigest, binding.textDigest, { intentId: binding.intentId });
      assertSecurityChannelClear(store, row.channel);
      writeAccountAudit(store, 'BROWSER_WORKER_DISPATCHED', binding.intentId, store.accountId, binding);
    }).immediate,
  };
}

export function runtimeWorkerMode(store: EventStore, override = process.env.INBORA_BROWSER_WORKER): WorkerMode | undefined {
  if (override === '0') return undefined;
  if (override === '1') return 'browser';
  if (store.accountId !== DEFAULT_ACCOUNT_ID) return 'browser';
  if (store.schemaVersion() === 4 && store.db.prepare(`SELECT 1 FROM accounts
    WHERE status='ACTIVE' AND platform=? AND connector=? AND id<>? LIMIT 1`).get(DOUYIN_PLATFORM_ID, DOUYIN_PLATFORM_ID, DEFAULT_ACCOUNT_ID)) {
    return 'browser';
  }
  return undefined;
}

export function createRuntimeConnector(root: string, store: EventStore, workerMode: WorkerMode): IsolatedDouyinConnector;
export function createRuntimeConnector(root: string, store: EventStore): PlatformConnector;
export function createRuntimeConnector(root: string, store: EventStore, workerMode = runtimeWorkerMode(store)): PlatformConnector {
  if (!workerMode) return new DouyinPlatformConnector(new BrowserService(root, undefined, store.accountId));
  const profileDir = join(root, 'profile');
  let connector: IsolatedDouyinConnector | undefined;
  const host = new BrowserWorkerHost({
    profileDir,
    accountRoot: root,
    platformId: DOUYIN_PLATFORM_ID,
    mode: workerMode,
    ledger: createWorkerDispatchLedger(store),
    onPermitCheck: binding => connector?.permitActiveSend(binding) ?? false,
  });
  connector = new IsolatedDouyinConnector(root, store, host, profileDir);
  return connector;
}

const recoveryChannels = ['DIRECT_MESSAGE', 'COMMENT_NOTIFICATION'] as const;
type HeldChannel = ReturnType<typeof recoverySnapshot>;
type RecoveryStatus = {
  securityHolds: NonNullable<HeldChannel['hold']>[];
  manualRecovery: ReturnType<IsolatedDouyinConnector['manualRecoveryStatus']>;
};
function recoverySnapshot(store: EventStore, channel: Channel) {
  return { channel, revision: securityRevision(store, channel), hold: readSecurityHold(store, channel) };
}

export function readAccountHolds(store: Pick<EventStore, 'accountId' | 'db'>) {
  return recoveryChannels.flatMap(channel => readSecurityHold(store, channel) ?? []);
}

interface PreviewHint {
  ownId: string;
  conversationId: string;
  eventId?: string;
  display?: PreviewDisplayTarget;
  event?: InboundEvent;
  trigger: 'AUTOMATIC' | 'SELECTION';
}

/** Core owns approvals, account state and storage. Only the Worker touches browser pages. */
export class IsolatedDouyinConnector implements PlatformConnector {
  readonly platformId = DOUYIN_PLATFORM_ID;
  readonly capabilities = { ...douyinCapabilities, loginRecovery: true, manualSecurityRecovery: true, preview: true, readback: true };
  readonly actor = new AccountActor();
  onManualRecoveryClosed = () => {};
  private workerState: WorkerStatus | undefined;
  private opening: Promise<void> | undefined;
  private closing = false;
  private recoveringLogin = false;
  private finishingRecovery = false;
  private autoFinishLogin = true;
  private activeBrowserMode: BrowserMode = 'headless';
  private readonly identities = new Map<Channel, CapabilityIdentity>();
  private activeSend: { intentId: string; validate: () => void } | undefined;
  private recovery?: { id: string; token: string; ownId: string; snapshot: HeldChannel };
  private previewHint: PreviewHint | undefined;
  private lastPreviewPriority: { id: string; at: number } | undefined;
  private priorityNeedsNormal = false;

  constructor(
    readonly root: string,
    private readonly store: EventStore,
    private readonly host: BrowserWorkerHost,
    private readonly profileDir: string,
  ) {}

  get accountId() { return this.store.accountId; }
  get ownerEpoch() { return this.host.ownerEpoch; }
  get loginRecovery() { return this.recoveringLogin || this.finishingRecovery; }

  status() {
    const open = this.resourceIdentity().open;
    const state = !open
      ? (this.recoveringLogin ? (this.autoFinishLogin ? 'LOGIN_RECOVERY' : 'MANUAL_VISIBLE_PENDING') : 'CLOSED')
      : this.recoveringLogin
        ? (this.autoFinishLogin ? 'LOGIN_RECOVERY' : (this.activeBrowserMode === 'headed' ? 'MANUAL_VISIBLE' : 'LOGIN_RECOVERY'))
        : this.activeBrowserMode === 'headed'
          ? 'OPEN_IDENTITY_UNVERIFIED'
          : this.identities.size > 0
            ? 'OPEN'
            : 'OPEN_IDENTITY_UNVERIFIED';
    return {
      state,
      mode: open ? this.activeBrowserMode : ('headless' as const),
      version: this.host.pid ? this.workerState?.version ?? null : null,
      ...(this.loginRecovery ? { loginRecovery: true } : {}),
    };
  }

  transportStatus(): BrowserTransportStatus {
    const current = this.status();
    return {
      transport: 'browser',
      state: current.state,
      mode: current.mode,
      version: current.version,
      ...(current.loginRecovery !== undefined ? { loginRecovery: current.loginRecovery } : {}),
    };
  }

  resourceIdentity() {
    const open = !!this.host.pid && this.workerState?.state === 'OPEN' && !this.closing;
    return {
      open,
      epoch: this.ownerEpoch,
      mode: open ? this.activeBrowserMode : ('headless' as const),
      pageCount: open ? this.workerState?.pageCount ?? 0 : 0,
    };
  }

  async syncWorkerStatus(): Promise<void> {
    if (!this.host.pid || this.closing || this.opening) return;
    try {
      const live = await this.host.status();
      this.workerState = live;
      if (live.state === 'OPEN') {
        this.activeBrowserMode = live.browserMode ?? this.activeBrowserMode;
      } else {
        this.activeBrowserMode = 'headless';
        this.identities.clear();
      }
    } catch {
      this.workerState = undefined;
      this.activeBrowserMode = 'headless';
      this.identities.clear();
    }
  }

  isIdle() { return this.actor.idle && !this.opening && !this.closing; }
  abortInFlight() { void this.host.abortInFlight(); }
  abortReads() { void this.host.abortReads(); }
  private async withReadAbort<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    if (!signal) return run();
    const onAbort = () => { this.abortReads(); };
    signal.addEventListener('abort', onAbort, { once: true });
    try { return await run(); }
    finally { signal.removeEventListener('abort', onAbort); }
  }
  recheckInFlight() {
    try { this.activeSend?.validate(); }
    catch { this.abortInFlight(); }
  }
  permitActiveSend(binding: Readonly<WorkerSendBinding>): boolean {
    if (!this.activeSend || this.activeSend.intentId !== binding.intentId) return false;
    this.activeSend.validate();
    return true;
  }
  bindStore(store: EventStore) { requireSafe(store === this.store, 'ACCOUNT_CHANGED'); }
  setRuntimeInstance(_instanceId: string | null) {}
  get manualRecoveryActive() { return this.recovery !== undefined; }
  manualRecoveryStatus() {
    const hold = this.recovery?.snapshot.hold;
    return hold ? { active: true as const, channel: hold.channel, incidentId: hold.incidentId } : null;
  }
  async closeManualRecovery() {
    if (!this.recovery) return;
    delete this.recovery;
    this.onManualRecoveryClosed();
  }
  async recoverSecurityHolds(force = false, signal?: AbortSignal, check?: () => void) {
    if (!force) return;
    const held = recoveryChannels.map(channel => recoverySnapshot(this.store, channel)).filter(item => item.hold);
    if (!held.length) return;
    requireSafe(!this.manualRecoveryActive, 'MANUAL_RECOVERY_IN_PROGRESS');
    const ownId = this.store.accountOwnId();
    requireSafe(ownId, 'ACCOUNT_NOT_VERIFIED');
    await this.verifyRecovery(ownId, held, signal, check);
  }
  async verifyManualCheck(): Promise<never> { throw new Blocked('WORKER_MANUAL_RECOVERY_UNAVAILABLE'); }

  async beginLoginRecovery(autoFinish = true, signal?: AbortSignal, check?: () => void, useAccountHome = false): Promise<void> {
    requireSafe(!this.manualRecoveryActive, 'MANUAL_RECOVERY_IN_PROGRESS');
    requireSafe(!this.closing, 'BROWSER_CLOSED');
    check?.();
    signal?.throwIfAborted();
    if (this.resourceIdentity().open) {
      await this.host.assertNoUnsavedInput();
      check?.();
      signal?.throwIfAborted();
    }
    if (this.resourceIdentity().open || this.opening) await this.shutdownWorkerProcess();
    check?.();
    signal?.throwIfAborted();
    this.recoveringLogin = true;
    this.autoFinishLogin = autoFinish;
    try {
      await this.open('headed', signal, useAccountHome ? accountHomeUrl : DOUYIN_WORKER_LOGIN_URL);
    } catch (error) {
      this.recoveringLogin = false;
      this.autoFinishLogin = true;
      this.activeBrowserMode = 'headless';
      await this.close().catch(() => {});
      throw error;
    }
  }

  async finishLoginRecovery(): Promise<boolean> {
    if (!this.recoveringLogin) return false;
    if (this.resourceIdentity().open && this.activeBrowserMode !== 'headless') {
      await this.host.assertNoUnsavedInput();
    }
    this.finishingRecovery = true;
    this.recoveringLogin = false;
    this.autoFinishLogin = true;
    try {
      await this.shutdownWorkerProcess();
      await this.open('headless');
      for (const channel of recoveryChannels) {
        await this.refreshIdentity(channel).catch(() => null);
      }
      return true;
    } finally {
      this.finishingRecovery = false;
    }
  }

  async completeLoginIfVerified(ownId: string): Promise<boolean> {
    if (!this.recoveringLogin || this.finishingRecovery) return false;
    await this.syncWorkerStatus();
    if (!this.autoFinishLogin && this.resourceIdentity().open && this.activeBrowserMode === 'headed') return false;
    this.finishingRecovery = true;
    try {
      if (!this.resourceIdentity().open || this.activeBrowserMode !== 'headless') {
        if (this.resourceIdentity().open) {
          await this.host.assertNoUnsavedInput();
        }
        await this.shutdownWorkerProcess();
        await this.open('headless');
      }
      for (const channel of recoveryChannels) {
        const identity = await this.invoke(channel, () => this.host.identity(channel, ownId));
        if (!identity || identity.ownId !== ownId) return false;
        const { ownId: verifiedOwnId, ...proof } = identity;
        this.identities.set(channel, { ...proof, identityDigest: digest(verifiedOwnId), browserMode: 'headless' });
      }
      this.recoveringLogin = false;
      this.autoFinishLogin = true;
      return true;
    } finally {
      this.finishingRecovery = false;
    }
  }

  async openStoredMessage(): Promise<never> { throw new Blocked('WORKER_MANUAL_RECOVERY_UNAVAILABLE'); }

  async securityRecovery(command: ManualRecoveryCommand, token: string, check: () => void): Promise<ManualRecoveryResult>;
  async securityRecovery(command: { command: 'securityRecovery'; action: 'status' }, token: string, check: () => void): Promise<RecoveryStatus>;
  async securityRecovery(command: ManualRecoveryCommand | { action: 'status' }, token: string, check: () => void):
    Promise<ManualRecoveryResult | RecoveryStatus> {
    check();
    if (command.action === 'status') {
      return { securityHolds: readAccountHolds(this.store), manualRecovery: this.manualRecoveryStatus() };
    }
    const session = this.recovery;
    if (command.action === 'close') {
      if (session?.id === command.sessionId) {
        requireSafe(session.token === token, 'MANUAL_RECOVERY_OPERATOR_CHANGED');
        await this.closeManualRecovery();
      }
      return;
    }
    if (command.action === 'start') {
      const snapshot = recoverySnapshot(this.store, command.channel);
      if (!snapshot.hold) return { state: 'CLEARED' as const };
      const ownId = this.store.accountOwnId();
      requireSafe(ownId, 'ACCOUNT_NOT_VERIFIED');
      requireSafe(!session || session.token === token && session.snapshot.channel === command.channel,
        'MANUAL_RECOVERY_ALREADY_ACTIVE');
      if (!session || session.snapshot.revision !== snapshot.revision) {
        this.recovery = { id: randomUUID(), token, ownId, snapshot };
      }
      return { sessionId: this.recovery!.id, channel: command.channel, incidentId: snapshot.hold.incidentId };
    }
    requireSafe(command.action === 'finish', 'WORKER_MANUAL_RECOVERY_UNAVAILABLE');
    requireSafe(session?.id === command.sessionId, 'MANUAL_RECOVERY_SESSION_EXPIRED');
    requireSafe(session.token === token, 'MANUAL_RECOVERY_OPERATOR_CHANGED');
    await this.verifyRecovery(session.ownId, [session.snapshot], AbortSignal.timeout(30_000), () => {
      check();
      requireSafe(this.recovery === session, 'SECURITY_RECOVERY_CHANGED');
    });
    await this.closeManualRecovery();
  }

  async workUrl(event: InboundEvent, store?: EventStore): Promise<string | null> {
    requireSafe(event.accountId === this.accountId, 'ACCOUNT_CHANGED');
    store?.assertAccount(this.accountId);
    if (event.channel !== 'COMMENT_NOTIFICATION') return null;
    const observation = await loadObservationMapping(this.root);
    return (
      observation?.works.find(work => work.id === event.videoId)?.url
      ?? (store && hasTable(store, 'discovered_works')
        ? (store.db.prepare("SELECT url FROM discovered_works WHERE id=? AND own_id=? AND state='INCLUDED'")
          .get(event.videoId, observation?.self.uid) as { url: string } | undefined)?.url
        : null)
      ?? null
    );
  }

  prioritizePreview(data: AutomationStore, event: InboundEvent, eventId?: string): void {
    if (data.accountId !== this.accountId || event.accountId !== this.accountId) return;
    const state = data.state(), collection = state.collection;
    if (state.emergencyStopped || !collection?.inbox || event.channel !== 'DIRECT_MESSAGE' || !event.conversationId
      || event.observationIssue !== 'DM_CONTENT_UNVERIFIED' || !['IMAGE', 'MIXED'].includes(event.contentType ?? '')) return;
    const ownId = data.store.accountOwnId(this.accountId);
    const peer = hasTable(data.store, 'discovered_conversations')
      ? data.store.db.prepare('SELECT own_id FROM discovered_conversations WHERE id=?').get(event.conversationId) as { own_id: string } | undefined
      : undefined;
    if (ownId !== collection.ownId || (peer && peer.own_id !== collection.ownId)
      || new MessagePreviewStore(this.root).list(event, collection.ownId).some(item => item.state === 'READY')) return;
    if (this.lastPreviewPriority?.id === event.conversationId && data.now() - this.lastPreviewPriority.at < previewObjectRetryMs) return;
    this.previewHint = {
      ownId: collection.ownId,
      conversationId: event.conversationId,
      ...(eventId ? { eventId } : {}),
      event,
      trigger: 'SELECTION',
    };
  }

  prioritizeDisplayPreview(data: AutomationStore, event: InboundEvent, target: PreviewDisplayTarget): boolean {
    if (data.accountId !== this.accountId || event.accountId !== this.accountId) return false;
    const state = data.state(), collection = state.collection;
    if (state.emergencyStopped || !collection?.inbox || !event.conversationId || this.previewHint) return false;
    data.requireAccount(collection.ownId);
    if (this.lastPreviewPriority?.id === event.conversationId && data.now() - this.lastPreviewPriority.at < previewObjectRetryMs) return false;
    this.previewHint = {
      ownId: collection.ownId,
      conversationId: event.conversationId,
      eventId: target.eventId,
      display: target,
      event,
      trigger: 'SELECTION',
    };
    return true;
  }

  private scheduleRetryPreview(data: AutomationStore, conversationId: string, eventId: string): boolean {
    if (this.previewHint || this.lastPreviewPriority?.id === conversationId && data.now() - this.lastPreviewPriority.at < previewObjectRetryMs) {
      return false;
    }
    const event = data.store.event(eventId).payload;
    const ownId = data.store.accountOwnId(this.accountId);
    if (!ownId || event.channel !== 'DIRECT_MESSAGE' || event.conversationId !== conversationId) return false;
    this.previewHint = { ownId, conversationId, eventId, event, trigger: 'AUTOMATIC' };
    return true;
  }

  async open(mode: BrowserMode = 'headless', signal?: AbortSignal, entry?: string, resourcePolicy?: WorkerResourcePolicy): Promise<void> {
    if (mode === 'headless' && !this.finishingRecovery) requireSafe(!this.recoveringLogin, 'LOGIN_RECOVERY_IN_PROGRESS');
    requireSafe(!this.closing, 'BROWSER_CLOSED');
    signal?.throwIfAborted();
    if (this.opening) {
      await this.opening;
      signal?.throwIfAborted();
      requireSafe(!this.closing, 'BROWSER_CLOSED');
    }
    if (this.resourceIdentity().open) {
      if (this.activeBrowserMode === mode) return;
      await this.host.assertNoUnsavedInput();
      await this.shutdownWorkerProcess();
      signal?.throwIfAborted();
      requireSafe(!this.closing, 'BROWSER_CLOSED');
    }
    this.opening ??= (async () => {
      this.identities.clear();
      await mkdir(this.profileDir, { recursive: true });
      await this.host.start();
      const openOptions = mode === 'headed'
        ? { mode: 'headed' as const, entryUrl: entry ?? DOUYIN_WORKER_LOGIN_URL }
        : resourcePolicy
          ? { mode: 'headless' as const, resourcePolicy }
          : undefined;
      this.workerState = await this.host.open(openOptions);
      this.activeBrowserMode = this.workerState.browserMode ?? mode;
    })().finally(() => { this.opening = undefined; });
    await this.opening;
    signal?.throwIfAborted();
    requireSafe(!this.closing, 'BROWSER_CLOSED');
  }

  private async shutdownWorkerProcess(): Promise<void> {
    this.closing = true;
    this.abortInFlight();
    this.abortReads();
    try {
      await this.closeManualRecovery();
      await this.opening?.catch(() => {});
      await this.host.close();
    } finally {
      this.workerState = undefined;
      this.identities.clear();
      this.activeBrowserMode = 'headless';
      this.closing = false;
    }
  }

  async close(): Promise<void> {
    this.recoveringLogin = false;
    this.finishingRecovery = false;
    this.autoFinishLogin = true;
    this.previewHint = undefined;
    await this.shutdownWorkerProcess();
  }

  identity(channel: Channel): CapabilityIdentity | null {
    return this.loginRecovery || this.activeBrowserMode !== 'headless'
      ? null
      : this.resourceIdentity().open
        ? this.identities.get(channel) ?? null
        : null;
  }

  async refreshIdentity(channel: Channel): Promise<CapabilityIdentity | null> {
    if (this.loginRecovery || this.activeBrowserMode !== 'headless' || !this.resourceIdentity().open) return null;
    this.identities.delete(channel);
    const identity = await this.invoke(channel, () => this.host.identity(channel, this.store.accountOwnId() || undefined));
    if (!identity) return null;
    const { ownId, ...proof } = identity;
    const capability = { ...proof, identityDigest: digest(ownId), browserMode: 'headless' as const };
    this.identities.set(channel, capability);
    return capability;
  }

  async verifyEmergencyRecovery(ownId: string, signal: AbortSignal, check: () => void, complete?: () => void) {
    const snapshots = recoveryChannels.map(channel => recoverySnapshot(this.store, channel));
    await this.verifyRecovery(ownId, snapshots, signal, check, complete);
  }

  private async verifyRecovery(ownId: string, snapshots: HeldChannel[], signal?: AbortSignal, check?: () => void,
    complete?: () => void) {
    const active = () => {
      check?.();
      requireSafe(!signal?.aborted, 'SECURITY_RECOVERY_CANCELLED');
      requireSafe(this.store.accountOwnId() === ownId, 'ACCOUNT_CHANGED');
    };
    const unchanged = () => {
      active();
      for (const { channel, revision } of snapshots) {
        requireSafe(securityRevision(this.store, channel) === revision, 'SECURITY_RECOVERY_CHANGED');
      }
    };
    unchanged();
    await this.open('headless', signal);
    const epoch = this.ownerEpoch;
    await this.actor.run(async () => {
      const sameWorker = () => {
        active();
        requireSafe(this.resourceIdentity().open && this.ownerEpoch === epoch, 'BROWSER_CLOSED');
      };
      for (const { channel } of snapshots) {
        unchanged();
        sameWorker();
        const identity = await this.invoke(channel, () => this.host.identity(channel, ownId));
        requireSafe(identity?.ownId === ownId, 'ACCOUNT_CHANGED');
      }
      this.store.db.transaction(() => {
        unchanged();
        sameWorker();
        for (const { channel, hold } of snapshots) {
          if (hold) requireSafe(resolveSecurityHold(this.store, channel, hold.revision, undefined, sameWorker),
            'SECURITY_RECOVERY_CHANGED');
        }
        complete?.();
      }).immediate();
    });
  }

  async observe(store: EventStore, source: ObservationSource, signal?: AbortSignal) {
    const { newEventIds } = await this.runObserve(store, source, signal);
    return { newEventIds };
  }

  private async runObserve(
    store: EventStore,
    source: ObservationSource,
    signal?: AbortSignal,
    observedAt?: string,
    firstBoundary?: number,
  ): Promise<{ newEventIds: string[]; events: InboundEvent[] }> {
    this.bindStore(store);
    const channel = source === 'dm' ? 'DIRECT_MESSAGE' : 'COMMENT_NOTIFICATION';
    assertSecurityChannelClear(store, channel);
    await this.open('headless', signal);
    return this.actor.run(async () => {
      const newEventIds: string[] = [];
      const events: InboundEvent[] = [];
      for (let index = 0; ; index++) {
        signal?.throwIfAborted();
        assertSecurityChannelClear(store, channel);
        const batch = await this.withReadAbort(signal, () => this.invoke(channel, () => this.host.observe({ accountId: this.accountId, source, index })));
        signal?.throwIfAborted();
        assertSecurityChannelClear(store, channel);
        if (!batch) break;
        const ownId = store.accountOwnId();
        requireSafe(!ownId || ownId === batch.ownId, 'ACCOUNT_CHANGED');
        newEventIds.push(...store.observe(channel, batch.scope, batch.events, batch.ownId, batch.evidenceId, observedAt, firstBoundary));
        events.push(...batch.events);
      }
      return { newEventIds, events };
    }, 'background');
  }

  async collect(data: AutomationStore, source: CollectionSource, signal: AbortSignal) {
    this.bindStore(data.store);
    requireSafe(!signal.aborted && !data.state().emergencyStopped, 'COLLECTION_CANCELLED');
    const config = data.state().collection;
    requireSafe(config && (source === 'dm' ? config.inbox : config.comments), 'COLLECTION_NOT_CONFIGURED');
    data.requireAccount(config.ownId);
    const channel: Channel = source === 'dm' ? 'DIRECT_MESSAGE' : 'COMMENT_NOTIFICATION';
    assertSecurityChannelClear(data.store, channel);
    await this.open('headless', signal);
    if (source !== 'dm') {
      await this.runObserve(data.store, source, signal, new Date(data.now()).toISOString(), data.state().startedAt);
      return;
    }

    const hasCursorRow = hasTable(data.store, 'collection_progress')
      && !!data.store.db.prepare("SELECT 1 FROM collection_progress WHERE source='dm'").get();
    if (hasCursorRow && !this.previewHint?.display
      && preparePreviewRetry(data, this.root, !this.previewHint && !this.priorityNeedsNormal,
        (conversationId, eventId) => this.scheduleRetryPreview(data, conversationId, eventId))) {
      this.priorityNeedsNormal = true;
    }
    if (this.previewHint && !this.priorityNeedsNormal) {
      const hint = this.previewHint;
      this.previewHint = undefined;
      this.priorityNeedsNormal = true;
      this.lastPreviewPriority = { id: hint.conversationId, at: data.now() };
      await this.actor.run(async () => {
        signal.throwIfAborted();
        requireSafe(!isEmergencyStopped(data.store), 'EMERGENCY_STOPPED');
        assertSecurityChannelClear(data.store, 'DIRECT_MESSAGE');
        const targetEvent = hint.display
          ? resolvePreviewDisplay(data.store, hint.eventId!, hint.display.source).event
          : hint.event ?? data.store.event(hint.eventId!).payload;
        const result = await this.invoke('DIRECT_MESSAGE', () => this.host.capturePreview(targetEvent, hint.ownId));
        signal.throwIfAborted();
        requireSafe(!isEmergencyStopped(data.store), 'EMERGENCY_STOPPED');
        assertSecurityChannelClear(data.store, 'DIRECT_MESSAGE');
        if (result.changed) {
          data.store.audit('MESSAGE_DISPLAY_CHANGED', digest([this.accountId, `dm:${hint.conversationId}`]));
        }
        classifyStoredShares(data.store, this.root, hint.conversationId);
        if (hint.eventId) {
          const reason = result.captured ? 'FOUND' : 'NOT_FOUND';
          data.store.audit(`MESSAGE_PREVIEW_TARGET_ATTEMPT_${hint.trigger}_${reason}`, hint.eventId,
            { ...(hint.display ? { displayOnly: true } : {}) });
        }
      }, 'background');
      return;
    }

    try {
      const observed = await this.runObserve(data.store, source, signal, new Date(data.now()).toISOString(), data.state().startedAt);
      const previewStore = new MessagePreviewStore(this.root);
      const shareStore = new MessageShareStore(this.root);
      const pendingByBinding = new Map<string, InboundEvent>();
      for (const event of observed.events) {
        if (event.channel === 'DIRECT_MESSAGE'
          && event.observationIssue === 'DM_CONTENT_UNVERIFIED'
          && ['IMAGE', 'MIXED'].includes(event.contentType ?? '')
          && !shareStore.read(event, config.ownId)
          && !previewStore.list(event, config.ownId).some(item => item.state === 'READY')) {
          pendingByBinding.set(eventBinding(event), event);
        }
      }
      if (pendingByBinding.size > 0) {
        await this.actor.run(async () => {
          for (const event of pendingByBinding.values()) {
            signal.throwIfAborted();
            requireSafe(!isEmergencyStopped(data.store), 'EMERGENCY_STOPPED');
            assertSecurityChannelClear(data.store, 'DIRECT_MESSAGE');
            const result = await this.invoke('DIRECT_MESSAGE', () => this.host.capturePreview(event, config.ownId));
            signal.throwIfAborted();
            requireSafe(!isEmergencyStopped(data.store), 'EMERGENCY_STOPPED');
            assertSecurityChannelClear(data.store, 'DIRECT_MESSAGE');
            if (result.changed && event.conversationId) {
              data.store.audit('MESSAGE_DISPLAY_CHANGED', digest([this.accountId, `dm:${event.conversationId}`]));
            }
          }
        }, 'background');
      }
      signal.throwIfAborted();
      requireSafe(!isEmergencyStopped(data.store), 'EMERGENCY_STOPPED');
      classifyStoredShares(data.store, this.root);
    } finally {
      if (!signal.aborted && hasCursorRow) {
        this.priorityNeedsNormal = false;
        finishPreviewNormalTurn(data);
      }
    }
  }

  async adapter(event: InboundEvent, store = this.store, signal?: AbortSignal, options: AdapterOptions = {}):
  ReturnType<PlatformConnector['adapter']> {
    this.bindStore(store);
    requireSafe(event.accountId === this.accountId, 'ACCOUNT_CHANGED');
    requireSafe(!options.manualMedia, 'WORKER_MANUAL_MEDIA_UNAVAILABLE');
    assertSecurityChannelClear(store, event.channel);
    await this.open('headless', options.readonlySignal ?? signal);
    const ownId = store.accountOwnId();
    requireSafe(ownId, 'ACCOUNT_CHANGED');
    const epoch = this.ownerEpoch;
    const target = { handleId: randomUUID(), event, ownId };
    const binding = eventBinding(event);
    const eventId = store.db.prepare('SELECT id FROM inbound_events WHERE account_id=? AND channel=? AND source_key=?')
      .pluck().get(this.accountId, event.channel, event.platformEventId);
    requireSafe(typeof eventId === 'string' && store.event(eventId).binding === binding, 'NATIVE_REPLY_ORIGINAL_CHANGED');
    let disposed = false, snapshot: TargetSnapshot | undefined, text: string | undefined, intentId: string | undefined;
    const active = (current = event) => {
      requireSafe(!disposed && this.resourceIdentity().open && this.ownerEpoch === epoch, 'BROWSER_CLOSED');
      (options.readonlySignal ?? signal)?.throwIfAborted();
      requireSafe(eventBinding(current) === binding && store.event(eventId).binding === binding, 'NATIVE_REPLY_ORIGINAL_CHANGED');
    };
    const check = (current = event) => { active(current); assertSecurityChannelClear(store, event.channel); };
    const invoke = <T>(call: () => Promise<T>) => this.invoke(event.channel, call);
    return {
      adapter: {
        inspect: async current => {
          check(current);
          snapshot = await invoke(() => this.host.inspectTarget(target));
          check(current);
          requireSafe(snapshot.eventBinding === binding && snapshot.accountId === this.accountId &&
            snapshot.ownId === ownId && snapshot.targetKey === targetKey(event), 'INTENT_BINDING_CHANGED');
          return snapshot;
        },
        prepare: async (current, approvedText) => {
          check(current);
          requireSafe(snapshot && !options.readonlySignal, 'WORKER_NOT_PREPARED');
          await invoke(() => this.host.prepareSend(digest(snapshot), target, approvedText));
          text = approvedText;
        },
        verifyPrepared: async (current, approvedText) => {
          check(current);
          return invoke(() => this.host.verifyPrepared(target, approvedText));
        },
        baseline: async current => { check(current); return invoke(() => this.host.baseline(target)); },
        clickOnce: async (notBefore, authorize) => {
          check();
          requireSafe(snapshot && text !== undefined && notBefore && authorize && !options.readonlySignal, 'WORKER_NOT_PREPARED');
          const approvedText = text, targetDigest = digest(snapshot);
          const row = workerIntent(store, notBefore, targetDigest, workerTextDigest(approvedText), { eventId });
          const ownership = () => hasTable(store, 'thread_ownership') ? store.db.prepare(`
            SELECT generation FROM thread_ownership WHERE account_id=? AND channel=? AND target_key=?
          `).pluck().get(this.accountId, event.channel, targetKey(event)) : undefined;
          const generation = ownership();
          const validate = () => {
            check();
            authorize();
            requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
            if (hasTable(store, 'client_state')) requireSafe(!store.clientState().paused, 'ACCOUNT_PAUSED');
            store.assertTargetUnpaused(targetKey(event));
            requireSafe(ownership() === generation, 'OWNERSHIP_CHANGED');
            if (row.operator_id && hasTable(store, 'operator_sessions')) {
              requireSafe(store.db.prepare('SELECT 1 FROM operator_sessions WHERE id=? AND expires_at>?')
                .get(row.operator_id, Date.now()), 'OPERATOR_EXPIRED');
            }
          };
          validate();
          intentId = row.id;
          this.activeSend = { intentId: row.id, validate };
          const monitor = setInterval(() => this.recheckInFlight(), 25);
          const onAbort = () => this.abortInFlight();
          const detachEmergency = onEmergencyStop(store, onAbort);
          signal?.addEventListener('abort', onAbort, { once: true });
          try {
            await invoke(() => this.host.executeSend({
              intentId: row.id, notBefore, text: approvedText, targetDigest, permitExpiresAt: Date.now() + 1_500,
            }));
          } finally {
            clearInterval(monitor);
            detachEmergency();
            signal?.removeEventListener('abort', onAbort);
            this.activeSend = undefined;
          }
        },
        readback: async (current, approvedText, baseline, notBefore) => {
          // Accepted submissions may finish readback after a global stop.
          requireSafe(!disposed && this.host.pid && this.ownerEpoch === epoch && eventBinding(current) === binding, 'BROWSER_CLOSED');
          if (!intentId) return null;
          const result = await invoke(() => this.host.readback({ target, intentId: intentId!, baseline, notBefore, text: approvedText }));
          return result.verified ? result.proof ?? null : null;
        },
        cancelPreparation: async () => { if (this.host.pid && this.ownerEpoch === epoch) await this.host.cancelPreparation(target.handleId); },
      },
      dispose: async () => {
        disposed = true;
        if (this.host.pid && this.ownerEpoch === epoch) await this.host.disposeTarget(target.handleId);
      },
    };
  }

  private async runVerifyExisting(
    store: EventStore,
    event: InboundEvent,
    ownId: string,
    text: string,
    notBefore: string,
    taskId: string,
    kind: 'initial' | 'followup',
    options: VerificationOptions,
    contextDigest?: string,
  ): Promise<{ proof: SendProof | null; evidenceId: string }> {
    assertSecurityChannelClear(store, event.channel);
    await this.open('headless', options.signal);
    const epoch = this.ownerEpoch;
    const target = { handleId: randomUUID(), event, ownId };
    const result = await this.actor.run(async () => {
      requireSafe(!options.signal?.aborted, 'COLLECTION_CANCELLED');
      requireSafe(this.resourceIdentity().open && this.ownerEpoch === epoch, 'BROWSER_CLOSED');
      return this.withReadAbort(options.signal, () => this.invoke(event.channel, () => this.host.verifyExisting({
        target,
        text,
        notBefore,
        kind,
        ...(contextDigest && /^[a-f0-9]{64}$/u.test(contextDigest) ? { contextDigest } : {}),
      })));
    }, options.background ? 'background' : 'interactive');
    requireSafe(!options.signal?.aborted, 'VERIFICATION_CANCELLED');
    requireSafe(this.resourceIdentity().open && this.ownerEpoch === epoch, 'BROWSER_CLOSED');
    assertSecurityChannelClear(store, event.channel);
    const proof = result.verified ? result.proof : null;
    const rawVersion = this.status().version;
    const browserVersion = rawVersion && /^\d+\.\d+\.\d+\.\d+$/u.test(rawVersion) ? rawVersion : '0.0.0.0';
    const diagnostics = kind === 'followup'
      ? ['CLIENT_READ_ONLY_RECHECK', 'HUMAN_FOLLOWUP_RECHECK', 'ORIGINAL_RECEIPTS_RETAINED']
      : ['CLIENT_READ_ONLY_RECHECK', 'ORIGINAL_RECEIPTS_RETAINED'];
    const evidenceId = await recordEvidence(join(this.root, 'evidence'), {
      caseId: event.channel === 'DIRECT_MESSAGE' ? 'D05' : 'C05',
      browserVersion,
      mode: 'headless',
      taskId: evidenceSchema.shape.taskId.safeParse(taskId).success ? taskId : null,
      action: 'OBSERVE',
      result: proof ? 'PASS' : 'BLOCKED',
      source: 'AUTOMATED_REAL',
      diagnostics,
      proofDigest: proof ? digest(proof) : null,
    });
    return { proof, evidenceId };
  }

  async verifyExisting(
    store: EventStore,
    eventId: string,
    options: VerificationOptions = {},
  ): Promise<VerificationResult> {
    this.bindStore(store);
    requireSafe(!options.signal?.aborted, 'COLLECTION_CANCELLED');
    const event = store.event(eventId);
    const draft = store.db.prepare('SELECT id FROM reply_drafts WHERE event_id=?').get(eventId) as { id: string } | undefined;
    const intent = store.db.prepare('SELECT id FROM send_intents WHERE event_id=?').get(eventId) as { id: string } | undefined;
    assertSecurityChannelClear(store, event.payload.channel);
    if (options.commentDraftId !== undefined) {
      requireSafe(event.payload.channel === 'COMMENT_NOTIFICATION' && draft?.id === options.commentDraftId, 'COMMENT_REPLY_SCOPE_REQUIRED');
    }
    requireSafe(draft && intent, options.commentDraftId !== undefined ? 'COMMENT_REPLY_INTENT_REQUIRED' : 'INTENT_REQUIRED');
    const ownId = store.accountOwnId();
    requireSafe(ownId, 'ACCOUNT_CHANGED');
    const current = store.draft(draft.id);
    const retry = options.commentDraftId !== undefined
      ? (store.stats().manualRetries as { retryId: string; eventId: string }[]).find(item => item.eventId === eventId)
      : undefined;
    const notBefore = retry ? store.commentRetryBoundary(retry.retryId) : store.intentBoundary(intent.id);
    const { proof, evidenceId } = await this.runVerifyExisting(
      store, event.payload, ownId, current.text, notBefore, eventId, 'initial', options, current.approval?.snapshot.contextDigest,
    );
    return { verified: Boolean(proof), evidenceId, ...(proof ? { nativeIdDigest: digest(proof.id) } : {}) };
  }

  async verifyExistingFollowup(
    store: EventStore,
    commandId: string,
    options: VerificationOptions = {},
  ): Promise<FollowupVerificationResult> {
    this.bindStore(store);
    requireSafe(!options.signal?.aborted, 'COLLECTION_CANCELLED');
    requireSafe(hasTable(store, 'human_reply_turns'), 'INTENT_REQUIRED');
    const turn = store.db.prepare(`SELECT t.* FROM human_reply_turns t JOIN inbound_events e ON e.id=t.event_id
      WHERE t.command_id=? AND e.account_id=?`).get(commandId, this.accountId) as {
      event_id: string; text: string; status: string; approval: string | null; intent_id: string | null; attempt_started_at: string | null;
    } | undefined;
    let approval: Draft['approval'] | null = null;
    if (turn?.approval) {
      try { approval = JSON.parse(turn.approval) as Draft['approval']; } catch { approval = null; }
    }
    requireSafe(
      turn && turn.intent_id && turn.attempt_started_at && approval?.snapshot && turn.status === 'UNCERTAIN',
      'INTENT_REQUIRED',
    );
    const ownId = store.accountOwnId() ?? approval.snapshot.ownId;
    requireSafe(ownId && ownId === approval.snapshot.ownId, 'ACCOUNT_CHANGED');
    const event = store.event(turn.event_id);
    const { proof, evidenceId } = await this.runVerifyExisting(
      store, event.payload, ownId, turn.text, turn.attempt_started_at, turn.event_id, 'followup', options, approval.snapshot.contextDigest,
    );
    return {
      verified: Boolean(proof),
      evidenceId,
      ...(proof ? { proofDigest: digest(proof), nativeIdDigest: digest(proof.id) } : {}),
    };
  }

  private async invoke<T>(channel: Channel, operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (error instanceof Blocked && error.code === 'WORKER_BROWSER_CLOSED') this.workerState = undefined;
      if (error instanceof Blocked && error.code === 'OBSERVATION_SECURITY_SUSPECT') {
        holdSecurityChannel(this.store, channel, { incidentId: randomUUID(), reason: error.code, mode: 'headless' });
      }
      throw error;
    }
  }
}
