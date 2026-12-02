import type Database from 'better-sqlite3';
import { dirname } from 'node:path';
import type { ModelConcurrencyGate } from '../ai/model-concurrency-gate.js';
import {
  WECHAT_KF_PLATFORM_ID, type AccountId, type AccountSummary,
} from '../contracts/account.js';
import { Blocked, requireSafe, type Channel } from '../core/contracts.js';
import { shouldStopGlobally } from '../core/emergency-stop.js';
import type { PlatformConnector } from '../platform/platform-connector.js';
import type { WeChatKfCursorStore } from '../platform/wechat-kf/types.js';
import type { AccountCollectionProgressStore } from '../storage/account-collection-progress.js';
import { AutomationStore } from '../storage/automation-store.js';
import { isEmergencyStopped } from '../storage/emergency-stop.js';
import { ModelProviderStore } from '../storage/model-provider-store.js';
import { readAccountCollectionConfig } from '../storage/resource-tier-store.js';
import { EventStore } from '../storage/store.js';
import {
  AccountDialogLeaseTracker, DEFAULT_DIALOG_LEASE_RENEW_INTERVAL_MS, deliverAccountCommand,
  ensureRuntimeSession, type RuntimeSessionState,
} from './account-runtime-primitives.js';
import {
  type AccountWorkScheduler, hasPendingAutoReplyWork, isAccountAutoReplyReady, observeSourceWithProgress,
  resolveSharedModelState, runAccountAutoReplyTurn,
} from './account-work-scheduler.js';
import { WorkbenchAuthority } from './authority.js';
import type { ClientCommand, SendParams } from './contracts.js';
import { readDiagnostics } from './diagnostics.js';
import { HumanFollowups } from './human-followup.js';
import { HumanReplyWorkflow } from './human-reply-workflow.js';
import { markInboxRead } from './inbox-read-state.js';
import { InboxSyncRunner } from './inbox-sync-runner.js';
import type { SharedMockModels } from './mock-account-runtime.js';
import { ModelProviderController } from './model-provider-controller.js';
import { ModelRouteGuard } from './model-route-guard.js';
import type { PlatformAutoSendStagger } from './reply-pipeline/platform-stagger.js';
import type { RuntimeEventBus } from './runtime-event-bus.js';
import {
  previewSendCommand, reconcileUncertainCommand, sendResultCommand, type DeliveryContext,
} from './service-delivery.js';
import {
  clientError, dismissSuggestion, handleConfigWriteCommand, isReadOnlySidecarCommand,
  readAccountAvatarPreview, readAnalyticsSummary, type ConfigWriteCommand,
} from './service-guards.js';
import { handleReplyPipelineCommand } from './reply-pipeline-commands.js';
import { handleAiRuntimeCommand } from './ai-runtime-commands.js';
import { AccountAiFeaturesStore } from '../storage/account-ai-features.js';
import { MediaAssetStore } from '../storage/media-asset-store.js';
import { BUSINESS_TOOL_IDS } from '../contracts/ai-runtime.js';
import { generateSuggestion } from './suggestion-generation.js';
import { WorkbenchQueries } from './workbench-queries.js';

export const DEFAULT_WECHAT_KF_POLL_INTERVAL_MS = 15_000;

export interface OfficialAccountRuntimeOptions {
  readonly parentStore?: EventStore | undefined;
  readonly bus?: RuntimeEventBus | undefined;
  readonly workScheduler?: AccountWorkScheduler | undefined;
  readonly progressStore?: AccountCollectionProgressStore | undefined;
  readonly modelGate?: ModelConcurrencyGate | undefined;
  readonly platformStagger?: PlatformAutoSendStagger | undefined;
  readonly activePlatformAccountCount?: (() => number) | undefined;
  readonly onEmergencyTriggered?: ((code: string) => void) | undefined;
}

export type ParentOperator = ReturnType<WorkbenchAuthority['operator']>;

/** Schema4 account_cursors-backed durable cursor store for WeChat KF /kf/sync_msg pagination. */
export class SqliteWeChatKfCursorStore implements WeChatKfCursorStore {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  load(accountId: AccountId, openKfId: string): string | null {
    const scope = `wechat-kf:${openKfId}`;
    const row = this.db.prepare(
      "SELECT cursor_data FROM account_cursors WHERE account_id=? AND channel='DIRECT_MESSAGE' AND scope=?",
    ).pluck().get(accountId, scope);
    return typeof row === 'string' && row.length > 0 ? row : null;
  }

  save(accountId: AccountId, openKfId: string, cursor: string): void {
    const scope = `wechat-kf:${openKfId}`;
    const updatedAt = new Date(this.now()).toISOString();
    this.db.prepare(`
      INSERT INTO account_cursors (account_id, channel, scope, cursor_data, updated_at)
      VALUES (?, 'DIRECT_MESSAGE', ?, ?, ?)
      ON CONFLICT(account_id, channel, scope)
      DO UPDATE SET cursor_data=excluded.cursor_data, updated_at=excluded.updated_at
    `).run(accountId, scope, cursor, updatedAt);
  }
}

/** Read-only local SQLite queries served even while an official channel is offline or emergency-stopped. */
export function dispatchOfflineOfficialRead(
  dbPath: string,
  account: AccountSummary,
  parent: ParentOperator,
  command: ClientCommand,
  now: () => number,
  sharedModels: () => SharedMockModels,
  readAudit: (store: EventStore, page: number) => unknown,
): unknown {
  const supported = command.command === 'getStatus'
    || command.command === 'getDiagnostics'
    || command.command === 'getInbox'
    || command.command === 'getThread'
    || command.command === 'getAudit'
    || command.command === 'getSendResult'
    || (command.command === 'replyPipeline' && (command.action === 'getConfig' || command.action === 'dryRun'))
    || (command.command === 'accountAiFeatures' && command.action === 'get')
    || (command.command === 'mediaAssets' && command.action === 'list')
    || (command.command === 'businessTools' && command.action === 'list')
    || command.command === 'getAnalytics'
    || command.command === 'getAvatarPreview';
  requireSafe(supported, 'OFFICIAL_CHANNEL_NOT_CONNECTED');

  const store = new EventStore(dbPath, false, undefined, account.id);
  try {
    const authority = new WorkbenchAuthority(store, now, account.id);
    // Pure read-only view: reuse the verified parent operator without inserting new operator_sessions rows
    // or rotating operator.id across polls.
    const readonlyAuthority = Object.assign(Object.create(authority) as WorkbenchAuthority, {
      operator(_token: string, required: 'READ' | 'EDIT' | 'SEND' | 'CONTROL' = 'READ') {
        requireSafe(parent.expires_at > now(), 'OPERATOR_EXPIRED');
        requireSafe(parent.permissions.includes(required), 'OPERATOR_PERMISSION_DENIED');
        return parent;
      },
    });
    const offlineBrowser = {
      accountId: account.id,
      platformId: account.platform,
      capabilities: account.capabilities,
      status: () => ({ state: 'CLOSED', mode: 'headless' as const, version: null }),
      identity: () => null,
    } as unknown as PlatformConnector;
    const queries = new WorkbenchQueries(store, readonlyAuthority, offlineBrowser);
    const automation = new AutomationStore(store, now);
    const token = 'offline-readonly';
    switch (command.command) {
      case 'getStatus': {
        const shared = sharedModels();
        return {
          ...queries.status(token, {
            settings: shared.state.settings,
            keyPresent: shared.state.keyPresent,
            modelAuthorized: shared.state.modelAuthorized,
            modelBusy: false,
            modelRoute: null,
            modelUnavailable: shared.state.modelUnavailable ?? null,
            keyStored: false,
            keyStorageError: null,
            automation,
            collector: undefined,
            inboxRevision: 0,
            sync: { runId: null, running: false, cancelled: false, source: null, results: [] },
          }),
          schema: 4,
        };
      }
      case 'getInbox':
        return queries.inbox(command);
      case 'getDiagnostics':
        readonlyAuthority.operator(token, 'READ');
        return readDiagnostics(store, account.id);
      case 'getThread': {
        const shared = sharedModels();
        return {
          ...queries.thread(token, command.eventId, automation, command.timelineBefore, {
            ...shared.state, recovering: false, modelBusy: false, modelRoute: null,
          }),
          workUrl: null,
        };
      }
      case 'getAudit':
        return readAudit(store, command.page);
      case 'getSendResult': {
        const followups = new HumanFollowups(store, readonlyAuthority, offlineBrowser, () => false, () => {}, clientError);
        return sendResultCommand(store, readonlyAuthority, followups, token, command.commandId);
      }
      case 'replyPipeline':
        return handleReplyPipelineCommand({
          store, authority: readonlyAuthority, automation,
          knowledgeContext: (event, queryText) => {
            const shared = sharedModels();
            return shared.knowledge.available() ? shared.knowledge.context(event.accountId, event.channel, queryText) : null;
          },
          now,
        }, token, command);
      case 'accountAiFeatures':
        return new AccountAiFeaturesStore(store.db, store.accountId, now).get();
      case 'mediaAssets': {
        return { assets: new MediaAssetStore(store.db, store.accountId, dirname(dbPath), now).list() };
      }
      case 'businessTools': {
        const features = new AccountAiFeaturesStore(store.db, store.accountId, now).get();
        return {
          tools: BUSINESS_TOOL_IDS.map(id => ({
            id,
            enabled: features.enabledBusinessTools.includes(id),
            endpointConfigured: Boolean(features.toolEndpoints[id]),
          })),
        };
      }
      case 'getAnalytics':
        readonlyAuthority.operator(token, 'READ');
        return readAnalyticsSummary(store, command.range, now);
      case 'getAvatarPreview':
        readonlyAuthority.operator(token, 'READ');
        return readAccountAvatarPreview(store, command.role, command.key);
    }
  } finally {
    store.close();
  }
}

/** Account-scoped Core runtime for an active official API channel (WeCom AI Bot / WeChat KF). */
export class OfficialAccountRuntime {
  private readonly store: EventStore;
  private readonly authority: WorkbenchAuthority;
  private readonly automation: AutomationStore;
  private readonly queries: WorkbenchQueries;
  private readonly followups: HumanFollowups;
  private readonly humanReplies: HumanReplyWorkflow;
  private readonly sync: InboxSyncRunner;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly modelPending = new Set<string>();
  private readonly dialogs: AccountDialogLeaseTracker;
  private humanQueue: Promise<void> = Promise.resolve();
  private modelAbort = new AbortController();
  private automaticAbort = new AbortController();
  private readonly stopAbort = new AbortController();
  private modelController?: { primary: ModelProviderController; scoped: ModelProviderController };
  private session?: RuntimeSessionState;
  private closing = false;
  private inboxRevision = 0;
  private lastLeaseRenewAt = 0;
  private connectedAt = 0;
  private autoReplyDueAt: number | null = null;
  private autoReplyIdleUntil = 0;
  private lastAutoAttemptAt = 0;
  private unsubBus: (() => void) | undefined;
  private readonly runtimeRoot: string;

  constructor(
    file: string,
    readonly connector: PlatformConnector,
    now: () => number,
    private readonly sharedModels: () => SharedMockModels,
    private readonly emit: (event: string) => void,
    private readonly readAudit: (store: EventStore, page: number) => unknown,
    private readonly options: OfficialAccountRuntimeOptions = {},
  ) {
    this.runtimeRoot = options.parentStore ? dirname(options.parentStore.db.name || file) : dirname(file);
    const store = this.store = options.parentStore
      ? EventStore.scopedView(options.parentStore, connector.accountId)
      : new EventStore(file, false, undefined, connector.accountId);
    try {
      this.authority = new WorkbenchAuthority(store, now, connector.accountId);
      this.authority.recover();
      connector.bindStore(store);
      this.automation = new AutomationStore(store, now, connector.accountId);
      this.dialogs = new AccountDialogLeaseTracker(this.authority);
      this.queries = new WorkbenchQueries(store, this.authority, connector);
      this.followups = new HumanFollowups(
        store, this.authority, connector, () => this.closing,
        () => this.updated('send_status_updated'), clientError,
      );
      this.humanReplies = new HumanReplyWorkflow(
        store, this.authority, connector, () => this.closing,
        (token, id, params) => this.deliver(token, id, params),
        event => this.updated(event), clientError,
      );
      this.sync = new InboxSyncRunner({
        store, authority: this.authority, browser: connector,
        getAutomation: () => this.automation, getCollector: () => null,
        isClosing: () => this.closing, emit: event => this.updated(event),
        track: task => this.track(task), errorCode: clientError,
      });
      this.unsubBus = options.bus?.on('inbound_persisted', event => {
        if (event.accountId === connector.accountId) this.autoReplyIdleUntil = 0;
      });
      this.registerWorkScheduler();
    } catch (error) {
      this.unsubBus?.();
      this.unsubBus = undefined;
      store.close();
      throw error;
    }
  }

  isIdle(): boolean {
    return this.pending.size === 0 && this.connector.isIdle();
  }

  async openAndAttest(signal?: AbortSignal): Promise<void> {
    const combined = signal ? AbortSignal.any([signal, this.stopAbort.signal]) : this.stopAbort.signal;
    await this.connector.open('headless', combined);
    combined.throwIfAborted();
    for (const channel of this.connector.capabilities.channels) {
      await this.refreshCapability(channel);
    }
    this.connectedAt = this.authority.now();
  }

  abortNow(reason = 'EMERGENCY_STOPPED'): void {
    if (!this.stopAbort.signal.aborted) {
      this.stopAbort.abort(new Blocked(reason));
    }
    this.stopAutomaticReply(reason);
    this.sync.stop();
    this.modelAbort.abort(new Blocked(reason));
  }

  async close(): Promise<void> {
    this.closing = true;
    this.unsubBus?.();
    this.unsubBus = undefined;
    this.options.workScheduler?.unregister(this.connector.accountId);
    this.abortNow('CLIENT_CLOSING');
    this.dialogs.close();
    this.modelController?.scoped.close();
    await Promise.allSettled([...this.pending]);
    try {
      this.authority.expireOperators('ALL');
    } finally {
      try { await this.connector.close(); }
      finally { this.store.close(); }
    }
  }

  dispatch(
    parent: ParentOperator,
    command: ClientCommand,
    checkOperator: () => void,
    assistantGrantVersion?: number | null,
  ): Promise<unknown> {
    requireSafe(!this.closing, 'CLIENT_CLOSING');
    if (command.command === 'getAnalytics' || command.command === 'getAvatarPreview') {
      requireSafe(parent.expires_at > this.authority.now(), 'OPERATOR_EXPIRED');
      requireSafe(parent.permissions.includes('READ'), 'OPERATOR_PERMISSION_DENIED');
      checkOperator();
      return Promise.resolve(
        command.command === 'getAnalytics'
          ? readAnalyticsSummary(this.store, command.range, this.authority.now)
          : readAccountAvatarPreview(this.store, command.role, command.key),
      );
    }
    this.session = ensureRuntimeSession(
      this.authority,
      this.session,
      parent,
      assistantGrantVersion,
      isReadOnlySidecarCommand(command),
    );
    return this.track(this.handle(this.session.token, command, checkOperator));
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task);
    const remove = () => this.pending.delete(task);
    void task.then(remove, remove);
    return task;
  }

  private enqueueHuman(operation: () => Promise<void>): Promise<void> {
    const task = this.humanQueue.then(operation);
    this.humanQueue = task.catch(() => {});
    return task;
  }

  private updated(event: string): void {
    this.inboxRevision++;
    if (event === 'inbox_updated') this.autoReplyIdleUntil = 0;
    this.emit(event);
  }

  private scopedModels(primary: ModelProviderController | null) {
    if (this.modelController?.primary !== primary) {
      this.modelController?.scoped.close();
      const scoped = primary ? new ModelProviderController(
        new ModelRouteGuard(new ModelProviderStore(this.store.db, this.authority.now), this.automation),
        primary.credentials, primary.transport, () => this.emit('status_updated'),
      ) : null;
      if (primary && scoped) this.modelController = { primary, scoped };
      else delete this.modelController;
      this.authority.modelRoute = scoped?.guard ?? null;
    }
    return this.modelController?.scoped ?? null;
  }

  private modelState(shared = this.sharedModels()) {
    return resolveSharedModelState(shared, this.scopedModels(shared.models)?.guard ?? null, this.modelPending.size > 0, false);
  }

  private isConnected(allowDegraded = false): boolean {
    const status = this.connector.transportStatus?.();
    if (status?.transport === 'official_api') {
      if (status.state === 'CONNECTED') return true;
      if (!allowDegraded) return false;
      return status.state === 'DEGRADED'
        || (this.connector.platformId === WECHAT_KF_PLATFORM_ID && status.state === 'ERROR');
    }
    return this.connector.resourceIdentity().open;
  }

  private autoReplyReady(shared = this.sharedModels()): boolean {
    return isAccountAutoReplyReady({
      store: this.store,
      automation: this.automation,
      models: this.scopedModels(shared.models),
      keyPresent: shared.state.keyPresent,
      modelId: shared.state.settings.model,
    });
  }

  private wechatKfIntervalMs(): number | null {
    if (this.connector.platformId !== WECHAT_KF_PLATFORM_ID) return null;
    try {
      const cfg = readAccountCollectionConfig(this.store.db, this.connector.accountId);
      if (cfg) return cfg.inbox ? Math.max(1_000, cfg.dmIntervalMs) : null;
    } catch {
      // Fallback to default official poll cadence if collection config cannot be read.
    }
    return DEFAULT_WECHAT_KF_POLL_INTERVAL_MS;
  }

  private wechatKfNextDueAt(): number | null {
    const intervalMs = this.wechatKfIntervalMs();
    if (intervalMs === null) return null;
    const progress = this.options.progressStore?.get(this.connector.accountId, 'official_sync');
    if (progress) return progress.nextAt;
    return this.isConnected(true) && this.connectedAt > 0 ? this.connectedAt + intervalMs : null;
  }

  private autoReplyNextDueAt(): number | null {
    if (this.autoReplyDueAt !== null) return this.autoReplyDueAt;
    if (!hasPendingAutoReplyWork(this.store)) return null;
    const now = this.authority.now();
    if (this.autoReplyIdleUntil > now) return this.autoReplyIdleUntil;
    return this.lastAutoAttemptAt > 0 ? this.lastAutoAttemptAt + 1_000 : 0;
  }

  private registerWorkScheduler(): void {
    const scheduler = this.options.workScheduler;
    if (!scheduler) return;
    const accountId = this.connector.accountId;
    const isKf = this.connector.platformId === WECHAT_KF_PLATFORM_ID;
    scheduler.register({
      accountId,
      platformId: this.connector.platformId,
      transport: 'official_api',
      effectiveTier: null,
      configuredTier: null,
      hibernating: false,
      getPulseState: () => {
        const progress = isKf ? this.options.progressStore?.get(accountId, 'official_sync') : null;
        const ready = this.isConnected() && this.autoReplyReady();
        return {
          effectiveTier: null,
          configuredTier: null,
          hibernating: false,
          autoReplyReady: ready,
          autoReplyActive: ready && this.authority.mode() === 'LIMITED_AUTO'
            && !this.authority.paused() && !isEmergencyStopped(this.store),
          ...(isKf
            ? {
                ...(progress ? { lastSuccessAt: progress.lastSuccess, lastError: progress.lastError } : {}),
                nextPollAt: progress ? progress.nextAt : null,
              }
            : { nextPollAt: null }),
        };
      },
      works: {
        leaseRenew: {
          canRun: () => !this.closing && this.dialogs.hasAny(),
          nextDueAt: () => (this.dialogs.hasAny() ? this.lastLeaseRenewAt + DEFAULT_DIALOG_LEASE_RENEW_INTERVAL_MS : null),
          run: async () => {
            this.dialogs.renewAll();
            this.lastLeaseRenewAt = this.authority.now();
          },
        },
        autoReply: {
          canRun: () => !this.closing
            && !isEmergencyStopped(this.store)
            && this.isConnected()
            && this.authority.mode() === 'LIMITED_AUTO'
            && !this.authority.paused()
            && !this.modelPending.size
            && this.autoReplyReady(),
          nextDueAt: () => this.autoReplyNextDueAt(),
          run: async () => {
            this.autoReplyDueAt = null;
            this.lastAutoAttemptAt = this.authority.now();
            const shared = this.sharedModels();
            const res = await runAccountAutoReplyTurn({
              store: this.store,
              authority: this.authority,
              automation: this.automation,
              browser: this.connector,
              models: this.scopedModels(shared.models),
              provider: shared.provider,
              humanReplies: this.humanReplies,
              modelPending: this.modelPending,
              automaticSignal: this.automaticAbort.signal,
              modelSignal: AbortSignal.any([shared.signal, shared.models?.signal ?? shared.signal, this.modelAbort.signal]),
              isClosing: () => this.closing,
              keyPresent: shared.state.keyPresent,
              settings: () => shared.state.settings,
              knowledgeContext: (event, queryText) => (shared.knowledge.available()
                ? shared.knowledge.context(event.accountId, event.channel, queryText ?? event.text)
                : null),
              updated: () => this.updated('inbox_updated'),
              stop: code => {
                this.stopAutomaticReply(code);
                this.options.onEmergencyTriggered?.(code);
              },
              statusUpdated: () => this.emit('status_updated'),
              modelGate: this.options.modelGate,
              platformStagger: this.options.platformStagger,
              activePlatformAccountCount: this.options.activePlatformAccountCount,
            });
            if (res?.nextWakeAtMs !== undefined && res.nextWakeAtMs !== null) {
              this.autoReplyDueAt = res.nextWakeAtMs;
              this.autoReplyIdleUntil = 0;
              return { nextWakeAtMs: res.nextWakeAtMs };
            }
            this.autoReplyIdleUntil = res?.processed === 0 ? this.authority.now() + 60_000 : 0;
            return undefined;
          },
        },
        ...(isKf
          ? {
              collect: {
                canRun: () => !this.closing
                  && !isEmergencyStopped(this.store)
                  && this.isConnected(true)
                  && this.wechatKfIntervalMs() !== null,
                nextDueAt: () => this.wechatKfNextDueAt(),
                run: async signal => {
                  const intervalMs = this.wechatKfIntervalMs();
                  if (intervalMs === null) return;
                  try {
                    await observeSourceWithProgress({
                      store: this.store,
                      connector: this.connector,
                      source: 'dm',
                      intervalMs,
                      signal,
                      stopSignal: this.stopAbort.signal,
                      now: this.authority.now,
                      isClosing: () => this.closing,
                      progressStore: this.options.progressStore,
                      bus: this.options.bus,
                      busSource: 'official_sync',
                      onUpdated: () => this.updated('inbox_updated'),
                    });
                    return { nextWakeAtMs: this.authority.now() + intervalMs };
                  } catch (error) {
                    const code = clientError(error);
                    if (!signal.aborted && !this.stopAbort.signal.aborted && !this.closing && !isEmergencyStopped(this.store) && shouldStopGlobally(code)) {
                      this.options.onEmergencyTriggered?.(code);
                    }
                    throw error;
                  }
                },
              },
            }
          : {}),
      },
    });
  }

  private stopAutomaticReply(reason = 'MANUAL_PAUSE'): void {
    if (!this.automaticAbort.signal.aborted) {
      this.automaticAbort.abort(new Blocked(reason));
    }
  }

  private resetAutomaticAbort(force = false): void {
    if (this.closing || isEmergencyStopped(this.store)) return;
    if (force || this.automaticAbort.signal.aborted) {
      this.automaticAbort = new AbortController();
    }
  }

  private abortModel(): void {
    this.modelAbort.abort(new Blocked('MODEL_CANCELLED'));
    this.modelAbort = new AbortController();
  }

  private status(token: string) {
    const state = this.modelState();
    return {
      ...this.queries.status(token, {
        ...state, modelUnavailable: state.modelUnavailable ?? null,
        keyStored: false, keyStorageError: null, automation: this.automation,
        collector: undefined, inboxRevision: this.inboxRevision, sync: this.sync.snapshot(),
      }),
      schema: 4,
    };
  }

  private thread(token: string, eventId: string, timelineBefore?: string) {
    return {
      ...this.queries.thread(token, eventId, this.automation, timelineBefore, this.modelState()),
      workUrl: null,
    };
  }

  private async refreshCapability(channel: Channel) {
    const identity = await this.connector.refreshIdentity(channel);
    const { reason } = this.authority.capability(channel, identity);
    if (identity && ['CAPABILITY_UNVERIFIED', 'CAPABILITY_EXPIRED_OR_CHANGED'].includes(reason)) {
      this.authority.attest(channel, 'SEND_AVAILABLE', identity, this.connector.platformId);
    }
    return identity;
  }

  private deliveryContext(): DeliveryContext {
    return {
      store: this.store, authority: this.authority, browser: this.connector,
      getAutomation: () => this.automation, getVerification: () => null, isClosing: () => this.closing,
      suspendForVisible: () => { throw new Blocked('OFFICIAL_CHANNEL_OPERATION_UNSUPPORTED'); },
      resetOnlineAbort: () => { throw new Blocked('OFFICIAL_CHANNEL_OPERATION_UNSUPPORTED'); },
      resumeAfterLogin: () => {}, bumpInboxRevision: () => { this.inboxRevision++; },
      emit: this.emit, errorCode: clientError,
    };
  }

  private async handle(token: string, c: ClientCommand, checkOperator: () => void): Promise<unknown> {
    const { store, authority, connector } = this;
    authority.operator(token);
    switch (c.command) {
      case 'getStatus':
        for (const channel of connector.capabilities.channels) await this.refreshCapability(channel);
        return this.status(token);
      case 'getDiagnostics':
        return readDiagnostics(store, store.accountId);
      case 'observe': {
        requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        const startedAt = authority.now();
        await this.sync.observe(token, c.source, this.stopAbort.signal);
        const intervalMs = this.wechatKfIntervalMs();
        if (c.source === 'dm' && intervalMs !== null) {
          const finishedAt = authority.now();
          this.options.progressStore?.recordSuccess(this.connector.accountId, 'official_sync', {
            intervalMs,
            elapsedMs: Math.max(0, finishedAt - startedAt),
            now: finishedAt,
          });
        }
        return this.status(token);
      }
      case 'syncInbox':
        requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        authority.operator(token, 'CONTROL');
        this.sync.start(token);
        return this.status(token);
      case 'getInbox':
        return this.queries.inbox(c);
      case 'markInboxRead': {
        authority.operator(token, 'EDIT');
        const result = markInboxRead(store);
        this.updated('inbox_updated');
        return result;
      }
      case 'getThread':
        return this.thread(token, c.eventId, c.timelineBefore);
      case 'openHumanDialog': {
        authority.operator(token, 'EDIT');
        authority.select(token, c.eventId, c.selectionId);
        this.dialogs.closeOthers(token, c.eventId);
        const event = store.event(c.eventId);
        if (
          c.editing !== false &&
          (!store.db.prepare('SELECT id FROM send_intents WHERE event_id=?').get(c.eventId)
            || this.followups.view(c.eventId)?.queueReady)
        ) {
          const current = authority.ownership(event);
          const owner = current.operator_id === authority.operator(token).id && current.lease_expires_at > authority.now()
            ? current
            : authority.claim(token, c.eventId, current.generation);
          this.dialogs.track(c.eventId, token, owner.generation);
        }
        this.emit('takeover_updated');
        return this.thread(token, c.eventId);
      }
      case 'closeHumanDialog':
        this.dialogs.release(token, c.eventId, c.generation);
        this.emit('takeover_updated');
        return this.thread(token, c.eventId);
      case 'sendHumanReply': {
        requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        await this.refreshCapability(store.event(c.input.eventId).payload.channel);
        checkOperator();
        const input = { ...c.input, text: c.input.text.replace(/\r\n?/gu, '\n') };
        const fresh = this.humanReplies.queue(token, c.commandId, input);
        if (fresh) this.track(this.enqueueHuman(() => this.humanReplies.prepare(token, c.commandId)));
        return sendResultCommand(store, authority, this.followups, token, c.commandId);
      }
      case 'saveHumanFollowupDraft':
        authority.requireGuiControl(token, 'EDIT');
        return this.followups.save(token, c.eventId, c.generation, c.expectedVersion, c.text, c.suggestionId);
      case 'sendHumanFollowup': {
        requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        authority.requireGuiControl(token, 'SEND');
        await this.refreshCapability(store.event(c.input.eventId).payload.channel);
        checkOperator();
        const fresh = this.followups.queue(token, c.commandId, c.input);
        if (fresh) this.track(this.enqueueHuman(() => this.followups.prepare(token, c.commandId)));
        return this.followups.result(token, c.commandId);
      }
      case 'selectTarget':
        this.dialogs.closeOthers(token, c.eventId);
        authority.select(token, c.eventId, c.selectionId);
        return { selected: true };
      case 'claimHuman': {
        const owner = authority.claim(token, c.eventId, c.generation);
        this.emit('takeover_updated');
        return owner;
      }
      case 'renewHuman':
        return authority.renew(token, c.eventId, c.generation);
      case 'releaseHuman':
        this.dialogs.release(token, c.eventId, c.generation);
        this.emit('takeover_updated');
        return { released: true };
      case 'saveDraft': {
        const draft = authority.save(token, c.eventId, c.generation, c.expectedVersion, c.text, c.suggestionId);
        this.emit('draft_updated');
        return draft;
      }
      case 'generateSuggestion': {
        const shared = this.sharedModels();
        const models = this.scopedModels(shared.models);
        return generateSuggestion({
          store, authority, automation: this.automation, models, provider: shared.provider, pending: this.modelPending,
          ...(this.options.modelGate ? { modelGate: this.options.modelGate } : {}),
          state: () => { checkOperator(); return this.modelState(); },
          signal: () => AbortSignal.any([shared.signal, shared.models?.signal ?? shared.signal, this.modelAbort.signal]),
          knowledgeContext: event => shared.knowledge.available() ? shared.knowledge.context(event.accountId, event.channel, event.text) : null,
          emit: this.emit, cancelMaintenance: () => {},
        }, token, c);
      }
      case 'dismissSuggestion': {
        const result = dismissSuggestion(store, authority, token, c.suggestionId);
        this.emit('suggestion_updated');
        return result;
      }
      case 'setModelGrant':
      case 'setReplyPolicy':
      case 'enableReplyPolicy':
      case 'setAutomaticReply':
      case 'setMode': {
        const enablesAuto = (c.command === 'setMode' && c.mode === 'LIMITED_AUTO')
          || (c.command === 'setAutomaticReply' && c.enabled)
          || c.command === 'enableReplyPolicy';
        if (enablesAuto) {
          requireSafe(this.isConnected(), 'OFFICIAL_CHANNEL_NOT_CONNECTED');
        }
        const shared = this.sharedModels();
        const result = await handleConfigWriteCommand(token, c as ConfigWriteCommand, {
          store,
          authority,
          automation: this.automation,
          root: this.runtimeRoot,
          isClosing: () => this.closing,
          getSettings: () => shared.state.settings,
          setSettings: () => {},
          models: this.scopedModels(shared.models),
          abortModel: () => this.abortModel(),
          stopAutomaticReply: reason => this.stopAutomaticReply(reason),
          resetAutomaticAbort: force => this.resetAutomaticAbort(force),
          cancelCollector: () => {},
          emit: event => this.emit(event),
          status: t => this.status(t),
        });
        this.autoReplyIdleUntil = 0;
        this.options.bus?.emit({
          type: 'account_config_changed',
          accountId: this.connector.accountId,
          scope: 'policy',
          at: authority.now(),
        });
        if (enablesAuto) {
          this.options.workScheduler?.wake(this.connector.accountId, 'autoReply', authority.now());
        }
        return result;
      }
      case 'configureCollection': {
        authority.requireGuiControl(token);
        this.automation.configureCollection(c.settings);
        this.options.bus?.emit({
          type: 'account_config_changed',
          accountId: this.connector.accountId,
          scope: 'collection',
          at: authority.now(),
        });
        this.options.workScheduler?.wake(this.connector.accountId, 'collect', authority.now());
        this.emit('status_updated');
        return this.status(token);
      }
      case 'previewSend':
        requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        authority.operator(token, 'SEND');
        await this.refreshCapability(store.event(c.params.eventId).payload.channel);
        return previewSendCommand(this.deliveryContext(), token, c.params);
      case 'submitManualSend': {
        requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        const identity = await this.refreshCapability(store.event(c.params.eventId).payload.channel);
        checkOperator();
        if (authority.queue(token, c.commandId, c.params, identity)) {
          this.track(this.deliver(token, c.commandId, c.params, checkOperator));
        }
        return sendResultCommand(store, authority, this.followups, token, c.commandId);
      }
      case 'getSendResult':
        return sendResultCommand(store, authority, this.followups, token, c.commandId);
      case 'pause':
      case 'resume':
        if (c.command === 'resume') requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        authority.pause(token, c.eventId, c.command === 'pause');
        if (c.command === 'pause' && c.eventId === null) {
          this.stopAutomaticReply('MANUAL_PAUSE');
          this.abortModel();
        }
        if (c.command === 'resume' && c.eventId === null) {
          if (authority.mode() === 'LIMITED_AUTO') {
            this.autoReplyIdleUntil = 0;
            this.resetAutomaticAbort(false);
            this.options.workScheduler?.wake(this.connector.accountId, 'autoReply', authority.now());
          }
        }
        this.emit('takeover_updated');
        this.emit('send_status_updated');
        return this.status(token);
      case 'getAudit':
        return this.readAudit(store, c.page);
      case 'getAnalytics':
        return readAnalyticsSummary(store, c.range, authority.now);
      case 'getAvatarPreview':
        return readAccountAvatarPreview(store, c.role, c.key);
      case 'reconcileUncertain':
        store.event(c.eventId);
        return reconcileUncertainCommand(this.deliveryContext(), token, c.eventId);
      case 'replyPipeline':
        return handleReplyPipelineCommand({
          store, authority, automation: this.automation,
          knowledgeContext: (event, queryText) => {
            const shared = this.sharedModels();
            return shared.knowledge.available() ? shared.knowledge.context(event.accountId, event.channel, queryText) : null;
          },
          onConfigSaved: () => this.emit('status_updated'),
        }, token, c);
      case 'accountAiFeatures':
      case 'mediaAssets':
      case 'businessTools':
        return handleAiRuntimeCommand({
          store, authority, root: this.runtimeRoot, now: authority.now,
          onUpdated: () => this.emit('status_updated'),
        }, token, c);
      default:
        throw new Blocked('ACCOUNT_COMMAND_NOT_SUPPORTED');
    }
  }

  private async deliver(token: string, id: string, p: SendParams, checkOperator?: () => void): Promise<void> {
    const isAutomatic = Boolean(this.store.db.prepare('SELECT 1 FROM policy_commands WHERE command_id=?').get(id));
    await deliverAccountCommand({
      store: this.store,
      authority: this.authority,
      browser: this.connector,
      mediaRoot: this.runtimeRoot,
      isClosing: () => this.closing,
      emit: this.emit,
      errorCode: clientError,
      signal: isAutomatic ? AbortSignal.any([this.stopAbort.signal, this.automaticAbort.signal]) : this.stopAbort.signal,
      checkOperator,
      refreshIdentity: false,
      completeTrialOnConfirm: false,
      onPerformance: false,
    }, token, id, p);
  }
}
