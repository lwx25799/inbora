import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ModelConcurrencyGate } from '../ai/model-concurrency-gate.js';
import { resolveWebProfileDir } from '../storage/account-store.js';
import { createWorkerDispatchLedger, IsolatedDouyinConnector, readAccountHolds, runtimeWorkerMode } from './isolated-douyin-connector.js';
import { hasCalibratedWebReplyMapping } from '../config/web-platform-mapping.js';
import {
  DOUYIN_PLATFORM_ID,
  XIAOHONGSHU_PLATFORM_ID,
  type AccountSummary,
  type AddableWebPlatformId,
} from '../contracts/account.js';
import { Blocked, requireSafe, type Channel } from '../core/contracts.js';
import type { EmergencySource } from '../core/emergency-stop.js';
import { BrowserProfileOwner } from '../browser/profile-owner.js';
import { BilibiliPlatformConnector } from '../platform/bilibili/connector.js';
import { DouyinPlatformConnector } from '../platform/douyin-platform-connector.js';
import type { PlatformConnector } from '../platform/platform-connector.js';
import { XiaohongshuPlatformConnector } from '../platform/xiaohongshu/connector.js';
import type { AccountCollectionProgressStore } from '../storage/account-collection-progress.js';
import { AutomationStore } from '../storage/automation-store.js';
import { isEmergencyStopped, recordEmergencyStop } from '../storage/emergency-stop.js';
import { ModelProviderStore } from '../storage/model-provider-store.js';
import { readAccountCollectionConfig } from '../storage/resource-tier-store.js';
import { EventStore } from '../storage/store.js';
import { BrowserWorkerHost } from '../workers/browser-worker-host.js';
import type { WorkerMode } from '../workers/worker-protocol.js';
import {
  AccountDialogLeaseTracker, DEFAULT_DIALOG_LEASE_RENEW_INTERVAL_MS, deliverAccountCommand,
  ensureRuntimeSession, type RuntimeSessionState,
} from './account-runtime-primitives.js';
import {
  type AccountWorkScheduler, buildWebAccountPulseState, computeWebCollectNextDueAt,
  computeWebVerifyNextDueAt, hasPendingAutoReplyWork, isAccountAutoReplyReady, observeSourceWithProgress,
  resolveSharedModelState, runAccountAutoReplyTurn,
} from './account-work-scheduler.js';
import { hasCalibratedDouyinMapping } from './account-cleanup.js';
import { handleBrowserCommand } from './browser-command.js';
import { BrowserService } from './browser-service.js';
import { readDiagnostics } from './diagnostics.js';
import { isAccountChangedEmergencyStopped, isPrimaryAccountActiveAndBound } from './douyin-account-identity.js';
import { handleAiRuntimeCommand } from './ai-runtime-commands.js';
import { WorkbenchAuthority } from './authority.js';
import { type BrowserSlotScheduler, mergeRuntimeSlotStatus } from './browser-slot-scheduler.js';
import type { ClientCommand, SendParams } from './contracts.js';
import { HumanFollowups } from './human-followup.js';
import { HumanReplyWorkflow } from './human-reply-workflow.js';
import { markInboxRead } from './inbox-read-state.js';
import { InboxSyncRunner } from './inbox-sync-runner.js';
import type { SharedMockModels } from './mock-account-runtime.js';
import { ModelProviderController } from './model-provider-controller.js';
import { ModelRouteGuard } from './model-route-guard.js';
import type { ParentOperator } from './official-account-runtime.js';
import { handleReplyPipelineCommand } from './reply-pipeline-commands.js';
import type { PlatformAutoSendStagger } from './reply-pipeline/platform-stagger.js';
import type { RuntimeEventBus } from './runtime-event-bus.js';
import {
  previewSendCommand,
  reconcileUncertainCommand,
  sendResultCommand,
  type DeliveryContext,
} from './service-delivery.js';
import {
  clientError,
  dismissSuggestion,
  handleConfigWriteCommand,
  isReadOnlySidecarCommand,
  readAccountAvatarPreview,
  readAnalyticsSummary,
  type ConfigWriteCommand,
} from './service-guards.js';
import { generateSuggestion } from './suggestion-generation.js';
import { VerificationScheduler } from './verification-scheduler.js';
import { WorkbenchQueries } from './workbench-queries.js';

const KEEPALIVE_INTERVAL_MS = 60_000;

export interface WebAccountRuntimeOptions {
  readonly file: string;
  readonly account: AccountSummary;
  readonly now: () => number;
  readonly sharedModels: () => SharedMockModels;
  readonly emit: (event: string) => void;
  readonly readAudit: (store: EventStore, page: number) => unknown;
  readonly parentStore?: EventStore | undefined;
  readonly bus?: RuntimeEventBus | undefined;
  readonly workScheduler?: AccountWorkScheduler | undefined;
  readonly slotScheduler?: BrowserSlotScheduler | undefined;
  readonly progressStore?: AccountCollectionProgressStore | undefined;
  readonly modelGate?: ModelConcurrencyGate | undefined;
  readonly platformStagger?: PlatformAutoSendStagger | undefined;
  readonly activePlatformAccountCount?: (() => number) | undefined;
  readonly onEmergencyTriggered?: ((code: string, source: EmergencySource) => void) | undefined;
  readonly workerMode?: WorkerMode | undefined;
  readonly allowFixture?: boolean | undefined;
  readonly entryScript?: string | undefined;
  readonly douyinLaunch?: typeof BrowserProfileOwner.launch | undefined;
}

function accountStartBoundaryMs(account: AccountSummary, fallbackNow: () => number): number {
  const created = Date.parse(account.createdAt);
  if (Number.isSafeInteger(created) && created > 0) return created;
  return Math.max(1, Math.trunc(fallbackNow()));
}

function assertNoCaseInsensitiveDirCollision(parentDir: string, name: string): void {
  if (!existsSync(parentDir)) return;
  const lower = name.toLowerCase();
  const collision = readdirSync(parentDir).some(entry => entry.toLowerCase() === lower && entry !== name);
  requireSafe(!collision, 'ACCOUNT_PROFILE_CONFLICT');
}

/** Account-scoped Core runtime for isolated web browser connectors (个人抖音 / 小红书 / B 站). */
export class WebAccountRuntime {
  readonly connector: PlatformConnector;
  readonly profileDir: string;
  readonly accountRoot: string;
  readonly platformId: AddableWebPlatformId;
  private readonly douyinBrowser?: BrowserService;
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
  private readonly verification: VerificationScheduler;
  private humanQueue: Promise<void> = Promise.resolve();
  private modelAbort = new AbortController();
  private automaticAbort = new AbortController();
  private stopAbort = new AbortController();
  private modelController?: { primary: ModelProviderController; scoped: ModelProviderController };
  private readonly sessions = new Map<string, RuntimeSessionState>();
  private slotHooks: { status: () => { hibernating: boolean; nextPollAt: number | null } | null; onConfig?: (() => void) | undefined } | undefined;
  private closing = false;
  private inboxRevision = 0;
  private calibratedCache: boolean | null = null;
  private lastLeaseRenewAt = 0;
  private lastKeepaliveAt = 0;
  private lastFollowupVerifyAt = 0;
  private autoReplyDueAt: number | null = null;
  private autoReplyIdleUntil = 0;
  private lastAutoAttemptAt = 0;
  private syncSlotRelease: (() => void) | undefined;
  private syncStartRowId = 0;
  private readonly runtimeRoot: string;
  private readonly allowFixture: boolean;
  private readonly options: WebAccountRuntimeOptions;

  constructor(options: WebAccountRuntimeOptions) {
    this.options = options;
    this.runtimeRoot = options.parentStore ? dirname(options.parentStore.db.name || options.file) : dirname(options.file);
    const resolvedProfile = resolveWebProfileDir(this.runtimeRoot, options.account.id, options.account.profileRef);
    assertNoCaseInsensitiveDirCollision(join(this.runtimeRoot, 'accounts'), options.account.id);
    assertNoCaseInsensitiveDirCollision(dirname(resolvedProfile), basename(resolvedProfile));
    this.accountRoot = join(this.runtimeRoot, 'accounts', options.account.id);
    this.profileDir = resolvedProfile;
    this.platformId = options.account.platform as AddableWebPlatformId;
    this.allowFixture = options.allowFixture ?? false;
    const store = this.store = options.parentStore
      ? EventStore.scopedView(options.parentStore, options.account.id)
      : new EventStore(options.file, false, undefined, options.account.id);
    try {
      this.authority = new WorkbenchAuthority(store, options.now, options.account.id);
      this.authority.recover();
      if (this.platformId === DOUYIN_PLATFORM_ID) {
        if (options.douyinLaunch || !runtimeWorkerMode(store)) {
          this.douyinBrowser = new BrowserService(
            this.accountRoot,
            options.douyinLaunch,
            options.account.id,
            this.profileDir,
            this.runtimeRoot,
            options.now,
          );
          this.connector = new DouyinPlatformConnector(this.douyinBrowser);
        } else {
          const mode = options.workerMode ?? runtimeWorkerMode(store) ?? 'browser';
          let isolated!: IsolatedDouyinConnector;
          const host = new BrowserWorkerHost({
            profileDir: this.profileDir,
            accountRoot: this.accountRoot,
            platformId: DOUYIN_PLATFORM_ID,
            mode,
            allowFixture: this.allowFixture,
            ...(options.entryScript ? { entryScript: options.entryScript } : {}),
            ledger: createWorkerDispatchLedger(store),
            onPermitCheck: binding => isolated.permitActiveSend(binding),
          });
          isolated = new IsolatedDouyinConnector(this.accountRoot, store, host, this.profileDir);
          this.connector = isolated;
        }
      } else {
        const connectorOptions = {
          accountId: options.account.id,
          root: this.accountRoot,
          profileDir: this.profileDir,
          store,
          mode: options.workerMode ?? 'browser',
          allowFixture: this.allowFixture,
          firstRunAt: accountStartBoundaryMs(options.account, options.now),
          ...(options.entryScript ? { entryScript: options.entryScript } : {}),
        };
        this.connector = this.platformId === XIAOHONGSHU_PLATFORM_ID
          ? new XiaohongshuPlatformConnector(connectorOptions)
          : new BilibiliPlatformConnector(connectorOptions);
      }
      this.connector.onManualRecoveryClosed = () => {
        this.resumeLoginAbortIfSafe();
        this.emit('status_updated');
      };
      this.connector.bindStore(store);
      this.automation = new AutomationStore(store, options.now, options.account.id);
      this.dialogs = new AccountDialogLeaseTracker(this.authority);
      this.queries = new WorkbenchQueries(store, this.authority, this.connector);
      this.followups = new HumanFollowups(
        store,
        this.authority,
        this.connector,
        () => this.closing,
        () => this.updated('send_status_updated'),
        clientError,
      );
      this.followups.recover();
      this.humanReplies = new HumanReplyWorkflow(
        store,
        this.authority,
        this.connector,
        () => this.closing,
        (token, id, params) => this.deliver(token, id, params),
        event => this.updated(event),
        clientError,
      );
      this.sync = new InboxSyncRunner({
        store,
        authority: this.authority,
        browser: this.connector,
        getAutomation: () => this.automation,
        getCollector: () => null,
        isClosing: () => this.closing,
        emit: event => this.updated(event),
        track: task => this.track(task),
        errorCode: clientError,
      });
      this.verification = new VerificationScheduler(
        this.automation,
        (eventId, signal) => this.connector.verifyExisting(this.store, eventId, { signal, background: true }),
        () => this.updated('send_status_updated'),
        (commandId, signal) => this.connector.verifyExistingFollowup(this.store, commandId, { signal, background: true }),
      );
    } catch (error) {
      store.close();
      throw error;
    }
    this.sharedModels = options.sharedModels;
    this.emit = options.emit;
    this.readAudit = options.readAudit;
    void this.refreshCalibrated().catch(() => {});
    this.registerWorkScheduler();
  }

  private readonly sharedModels: () => SharedMockModels;
  private readonly emit: (event: string) => void;
  private readonly readAudit: (store: EventStore, page: number) => unknown;

  isIdle(): boolean {
    return this.pending.size === 0 && this.connector.isIdle();
  }

  setSlotStatusProvider(status: () => { hibernating: boolean; nextPollAt: number | null } | null, onConfig?: () => void): void { this.slotHooks = { status, onConfig }; }

  slotContext() {
    return {
      accountId: this.store.accountId, platformId: this.platformId, connector: this.connector, store: this.store,
      isIdle: () => this.isIdle(), hasOpenDialog: () => this.dialogs.hasAny(), isClosing: () => this.closing,
      openHeadless: (signal: AbortSignal) => this.connector.open('headless', AbortSignal.any([signal, this.stopAbort.signal])),
      runObserve: async (source: 'works' | 'dm', signal: AbortSignal) => {
        const cfg = readAccountCollectionConfig(this.store.db, this.store.accountId);
        const intervalMs = Math.max(1_000, source === 'works' ? (cfg?.commentIntervalMs ?? 60_000) : (cfg?.dmIntervalMs ?? 60_000));
        await observeSourceWithProgress({
          store: this.store,
          connector: this.connector,
          source,
          intervalMs,
          signal,
          stopSignal: this.stopAbort.signal,
          now: this.authority.now,
          isClosing: () => this.closing,
          progressStore: this.options.progressStore,
          bus: this.options.bus,
          busSource: source,
          track: task => this.track(task),
          onUpdated: () => this.updated('inbox_updated'),
        });
      },
    };
  }

  async isCalibrated(): Promise<boolean> {
    if (this.platformId === DOUYIN_PLATFORM_ID) {
      return hasCalibratedDouyinMapping(this.accountRoot);
    }
    return hasCalibratedWebReplyMapping(
      this.accountRoot,
      this.platformId,
      { allowFixture: this.allowFixture },
    );
  }

  private async refreshCalibrated(): Promise<boolean> {
    const calibrated = await this.isCalibrated();
    this.calibratedCache = calibrated;
    return calibrated;
  }

  abortInFlight(reason = 'EMERGENCY_STOPPED'): void {
    if ('abortInFlight' in this.connector && typeof this.connector.abortInFlight === 'function') {
      this.connector.abortInFlight();
    }
    if (!this.stopAbort.signal.aborted) {
      this.stopAbort.abort(new Blocked(reason));
    }
    this.stopAutomaticReply(reason);
    this.sync.stop();
    this.verification.cancel();
    this.modelAbort.abort(new Blocked(reason));
  }

  recheckInFlight(): void {
    if ('recheckInFlight' in this.connector && typeof this.connector.recheckInFlight === 'function') {
      this.connector.recheckInFlight();
    }
  }

  private resumeLoginAbortIfSafe(): void {
    if (this.closing || isEmergencyStopped(this.store)) return;
    const reason = this.stopAbort.signal.reason;
    if (this.stopAbort.signal.aborted && reason instanceof Blocked && reason.code === 'LOGIN_RECOVERY_IN_PROGRESS') {
      this.stopAbort = new AbortController();
    }
  }

  async syncLiveStatus(): Promise<void> {
    if (this.closing) return;
    if ('syncWorkerStatus' in this.connector && typeof this.connector.syncWorkerStatus === 'function') {
      await this.connector.syncWorkerStatus();
    }
    if (this.douyinBrowser) {
      await this.douyinBrowser.syncSecondaryIdentity();
    }
    await this.refreshCalibrated().catch(() => false);
    if (!this.connector.loginRecovery) {
      this.resumeLoginAbortIfSafe();
    }
  }

  resetGlobalStopAbortIfResumed(): void {
    if (this.closing || isEmergencyStopped(this.store)) return;
    const reason = this.stopAbort.signal.reason;
    if (this.stopAbort.signal.aborted && (!(reason instanceof Blocked) || reason.code === 'EMERGENCY_STOPPED')) {
      this.stopAbort = new AbortController();
    }
  }

  onGlobalEmergencyResumed(): void {
    if (this.closing || isEmergencyStopped(this.store)) return;
    if (this.stopAbort.signal.aborted) this.stopAbort = new AbortController();
    if (this.modelAbort.signal.aborted) this.modelAbort = new AbortController();
    if (this.authority.mode() === 'LIMITED_AUTO' && this.automaticAbort.signal.aborted) {
      this.automaticAbort = new AbortController();
      this.options.workScheduler?.wake(this.store.accountId, 'autoReply', this.authority.now());
    }
    this.douyinBrowser?.clearAccountChangedOnResume();
  }

  abortReads(): void {
    this.verification.cancel();
    if ('abortReads' in this.connector && typeof this.connector.abortReads === 'function') {
      this.connector.abortReads();
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    this.options.workScheduler?.unregister(this.store.accountId);
    this.releaseSyncSlotLease();
    this.abortInFlight('CLIENT_CLOSING');
    this.abortReads();
    this.dialogs.close();
    this.modelController?.scoped.close();
    await this.verification.close();
    await Promise.allSettled([...this.pending]);
    this.authority.expireOperators('ALL');
    this.sessions.clear();
    await this.connector.close();
    this.store.close();
  }

  dispatch(
    parent: ParentOperator,
    command: ClientCommand,
    checkOperator: () => void,
    onGlobalRecover?: () => Promise<void>,
    checkControl?: () => void,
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
    const session = ensureRuntimeSession(
      this.authority,
      this.sessions,
      parent,
      assistantGrantVersion,
      isReadOnlySidecarCommand(command),
    );
    return this.track(this.handle(session.token, command, checkOperator, onGlobalRecover, checkControl));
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

  private syncStartSource: 'dm' | 'works' = 'dm';

  private releaseSyncSlotLease(): void {
    const release = this.syncSlotRelease;
    this.syncSlotRelease = undefined;
    release?.();
  }

  private updated(event: string): void {
    this.inboxRevision++;
    if (event === 'inbox_updated') {
      this.autoReplyIdleUntil = 0;
      this.options.workScheduler?.wake(this.store.accountId, 'autoReply', this.authority.now());
    }
    this.recheckInFlight();
    if (!this.sync.busy && this.syncSlotRelease) {
      this.emitNewInboundSince(this.syncStartRowId, this.syncStartSource);
      this.releaseSyncSlotLease();
    }
    this.emit(event);
  }

  private maxEventRowId(): number {
    const row = this.store.db.prepare('SELECT COALESCE(MAX(rowid), 0) FROM inbound_events WHERE account_id=?')
      .pluck().get(this.store.accountId);
    return typeof row === 'number' ? row : 0;
  }

  private emitNewInboundSince(sinceRowId: number, source: 'dm' | 'works'): void {
    const rows = this.store.db.prepare(
      'SELECT id FROM inbound_events WHERE account_id=? AND rowid>? ORDER BY rowid ASC',
    ).all(this.store.accountId, sinceRowId) as { id: string }[];
    if (rows.length === 0) return;
    this.options.bus?.emit({
      type: 'inbound_persisted',
      accountId: this.store.accountId,
      eventIds: rows.map(r => r.id),
      source,
      at: this.authority.now(),
    });
  }

  private autoReplyReady(shared = this.sharedModels()): boolean {
    return isAccountAutoReplyReady({
      store: this.store,
      automation: this.automation,
      models: this.scopedModels(shared.models),
      keyPresent: shared.state.keyPresent,
      modelId: shared.state.settings.model,
      calibrated: Boolean(this.calibratedCache),
    });
  }

  private collectNextDueAt(): number | null {
    return computeWebCollectNextDueAt(this.store, this.options.slotScheduler, this.options.progressStore);
  }

  private verifyNextDueAt(): number | null {
    return computeWebVerifyNextDueAt(this.store, this.authority.now(), this.lastFollowupVerifyAt);
  }

  private autoReplyNextDueAt(): number | null {
    if (this.autoReplyDueAt !== null) return this.autoReplyDueAt;
    if (!hasPendingAutoReplyWork(this.store, this.accountRoot)) return null;
    const now = this.authority.now();
    if (this.autoReplyIdleUntil > now) return this.autoReplyIdleUntil;
    return this.lastAutoAttemptAt > 0 ? this.lastAutoAttemptAt + 1_000 : 0;
  }

  private async withInteractiveSlot<T>(
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
    allowDuringEmergency = false,
  ): Promise<T> {
    const slot = this.options.slotScheduler?.getSlot(this.store.accountId);
    if (!this.options.slotScheduler || !slot) return work();
    const release = await this.options.slotScheduler.acquireSlot(
      this.store.accountId,
      'interactive',
      signal,
      ...(allowDuringEmergency ? [true] : []),
    );
    try { return await work(); }
    finally { release(); }
  }

  private async openAndRunInteractiveSend(
    channel: Channel,
    checkOperator: () => void,
    enqueue: () => Promise<void> | null,
  ): Promise<void> {
    requireSafe(!isEmergencyStopped(this.store), 'EMERGENCY_STOPPED');
    const release = this.options.slotScheduler?.getSlot(this.store.accountId)
      ? await this.options.slotScheduler.acquireSlot(this.store.accountId, 'interactive', this.stopAbort.signal)
      : undefined;
    let task: Promise<void> | null = null;
    try {
      await this.connector.open('headless', this.stopAbort.signal);
      await this.refreshCapability(channel);
      checkOperator();
      task = enqueue();
      if (task) this.track(task.finally(() => { release?.(); }));
    } finally {
      if (!task) release?.();
    }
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

  private registerWorkScheduler(): void {
    const scheduler = this.options.workScheduler;
    if (!scheduler) return;
    const accountId = this.store.accountId;
    scheduler.register({
      accountId,
      platformId: this.platformId,
      transport: 'browser',
      getPulseState: () => {
        const ready = this.autoReplyReady();
        return {
          ...buildWebAccountPulseState({
            store: this.store,
            runtimeRoot: this.runtimeRoot,
            now: this.authority.now,
            slotScheduler: this.options.slotScheduler,
            slotHooksStatus: this.slotHooks?.status,
            progressStore: this.options.progressStore,
            autoReplyReady: ready,
          }),
          autoReplyActive: this.authority.mode() === 'LIMITED_AUTO',
        };
      },
      works: {
        leaseRenew: {
          canRun: () => !this.closing && this.dialogs.hasAny(),
          nextDueAt: () => (this.dialogs.hasAny() ? this.lastLeaseRenewAt + DEFAULT_DIALOG_LEASE_RENEW_INTERVAL_MS : null),
          run: async () => { this.dialogs.renewAll(); this.lastLeaseRenewAt = this.authority.now(); },
        },
        autoReply: {
          canRun: () => !this.closing && !isEmergencyStopped(this.store) && !this.connector.loginRecovery
            && !this.connector.manualRecoveryActive && this.authority.mode() === 'LIMITED_AUTO'
            && !this.authority.paused() && !this.modelPending.size && this.autoReplyReady(),
          nextDueAt: () => this.autoReplyNextDueAt(),
          run: async signal => {
            this.autoReplyDueAt = null;
            this.lastAutoAttemptAt = this.authority.now();
            if (!(await this.refreshCalibrated())) {
              this.autoReplyIdleUntil = this.authority.now() + 5_000;
              return;
            }
            const slot = this.options.slotScheduler?.getSlot(accountId);
            if (slot?.tier === 'ROTATING' && !this.connector.resourceIdentity().open && !hasPendingAutoReplyWork(this.store, this.accountRoot)) return;
            const release = slot?.tier === 'ROTATING' && this.options.slotScheduler
              ? await this.options.slotScheduler.acquireSlot(accountId, 'background', signal)
              : undefined;
            try {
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
                automaticSignal: AbortSignal.any([this.automaticAbort.signal, signal]),
                modelSignal: AbortSignal.any([shared.signal, shared.models?.signal ?? shared.signal, this.modelAbort.signal]),
                isClosing: () => this.closing,
                keyPresent: shared.state.keyPresent,
                settings: () => shared.state.settings,
                knowledgeContext: (event, queryText) => (shared.knowledge.available()
                  ? shared.knowledge.context(event.accountId, event.channel, queryText ?? event.text)
                  : null),
                updated: () => { this.inboxRevision++; this.recheckInFlight(); this.emit('inbox_updated'); },
                stop: code => {
                  this.stopAutomaticReply(code);
                  recordEmergencyStop(this.store, true, this.authority.now(), code, 'AUTOMATIC_REPLY');
                  this.options.onEmergencyTriggered?.(code, 'AUTOMATIC_REPLY');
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
            } finally {
              release?.();
            }
          },
        },
        verify: {
          canRun: () => !this.closing && !isEmergencyStopped(this.store) && !this.connector.loginRecovery
            && !this.connector.manualRecoveryActive && this.verifyNextDueAt() !== null,
          nextDueAt: () => this.verifyNextDueAt(),
          run: async signal => {
            this.lastFollowupVerifyAt = this.authority.now();
            const slot = this.options.slotScheduler?.getSlot(accountId);
            const release = slot?.tier === 'ROTATING' && this.options.slotScheduler
              ? await this.options.slotScheduler.acquireSlot(accountId, 'background', signal)
              : undefined;
            try { await this.verification.tick(); }
            finally { release?.(); }
          },
        },
        collect: {
          canRun: () => !this.closing && !isEmergencyStopped(this.store) && !this.connector.loginRecovery
            && !this.connector.manualRecoveryActive && readAccountHolds(this.store).length === 0
            && !this.sync.busy && this.collectNextDueAt() !== null,
          nextDueAt: () => this.collectNextDueAt(),
          run: async signal => {
            if (this.options.slotScheduler?.getSlot(accountId)) {
              const ran = await this.options.slotScheduler.collectSlot(accountId, 'background', signal);
              const now = this.authority.now();
              const next = this.collectNextDueAt();
              if (!ran) {
                return { nextWakeAtMs: next !== null && next > now ? next : now + 1_000 };
              }
              return next !== null ? { nextWakeAtMs: Math.max(next, now + 50) } : undefined;
            }
            const cfg = readAccountCollectionConfig(this.store.db, accountId);
            if (!cfg) return;
            await this.connector.open('headless', AbortSignal.any([signal, this.stopAbort.signal]));
            if (cfg.inbox) await this.slotContext().runObserve('dm', signal);
            if (cfg.comments) await this.slotContext().runObserve('works', signal);
            const next = this.collectNextDueAt();
            return next !== null ? { nextWakeAtMs: Math.max(next, this.authority.now() + 50) } : undefined;
          },
        },
        keepalive: {
          canRun: () => !this.closing && !isEmergencyStopped(this.store) && !this.connector.loginRecovery
            && !this.connector.manualRecoveryActive && readAccountHolds(this.store).length === 0
            && this.connector.resourceIdentity().open,
          nextDueAt: () => (this.connector.resourceIdentity().open ? this.lastKeepaliveAt + KEEPALIVE_INTERVAL_MS : null),
          run: async () => { await this.syncLiveStatus(); this.lastKeepaliveAt = this.authority.now(); },
        },
      },
    });
  }

  private scopedModels(primary: ModelProviderController | null) {
    if (this.modelController?.primary !== primary) {
      this.modelController?.scoped.close();
      const scoped = primary ? new ModelProviderController(
        new ModelRouteGuard(new ModelProviderStore(this.store.db, this.authority.now), this.automation),
        primary.credentials,
        primary.transport,
        () => this.emit('status_updated'),
      ) : null;
      if (primary && scoped) this.modelController = { primary, scoped };
      else delete this.modelController;
      this.authority.modelRoute = scoped?.guard ?? null;
    }
    return this.modelController?.scoped ?? null;
  }

  private modelState(shared = this.sharedModels()) {
    return resolveSharedModelState(shared, this.scopedModels(shared.models)?.guard ?? null, this.modelPending.size > 0, this.connector.loginRecovery);
  }

  private abortModel(): void {
    this.modelAbort.abort(new Blocked('MODEL_CANCELLED'));
    this.modelAbort = new AbortController();
  }

  private async status(token: string) {
    const state = this.modelState();
    return {
      ...mergeRuntimeSlotStatus(this.queries.status(token, {
        ...state,
        modelUnavailable: state.modelUnavailable ?? null,
        keyStored: false,
        keyStorageError: null,
        automation: this.automation,
        collector: undefined,
        inboxRevision: this.inboxRevision,
        sync: this.sync.snapshot(),
      }), this.slotHooks?.status()),
      schema: 4,
      calibrated: await this.isCalibrated(),
      manualRecovery: this.connector.manualRecoveryStatus(),
      securityHolds: readAccountHolds(this.store),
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
      store: this.store,
      authority: this.authority,
      browser: this.connector,
      getAutomation: () => this.automation,
      getVerification: () => this.verification,
      isClosing: () => this.closing,
      suspendForVisible: () => {
        if (!this.stopAbort.signal.aborted) this.stopAbort.abort(new Blocked('LOGIN_RECOVERY_IN_PROGRESS'));
        this.sync.stop();
        this.verification.cancel();
      },
      resetOnlineAbort: () => {
        if (!this.closing && !isEmergencyStopped(this.store) && this.stopAbort.signal.aborted) {
          this.stopAbort = new AbortController();
        }
        return this.stopAbort.signal;
      },
      resumeAfterLogin: () => {
        if (!this.closing && !isEmergencyStopped(this.store) && this.stopAbort.signal.aborted) {
          this.stopAbort = new AbortController();
        }
      },
      bumpInboxRevision: () => { this.inboxRevision++; },
      emit: this.emit,
      errorCode: clientError,
    };
  }

  private async handle(
    token: string,
    c: ClientCommand,
    checkOperator: () => void,
    onGlobalRecover?: () => Promise<void>,
    checkControl?: () => void,
  ): Promise<unknown> {
    const { store, authority, connector } = this;
    authority.operator(token);
    switch (c.command) {
      case 'getStatus':
        await this.syncLiveStatus();
        if (connector.resourceIdentity().open && !connector.loginRecovery) {
          for (const channel of connector.capabilities.channels) await this.refreshCapability(channel);
        }
        return this.status(token);
      case 'getDiagnostics':
        return readDiagnostics(store, store.accountId);
      case 'browser': {
        authority.requireGuiControl(token);
        const wasOpen = connector.resourceIdentity().open;
        const wasRecovering = connector.loginRecovery;
        const runBrowser = () => handleBrowserCommand({
          command: c,
          token,
          store,
          authority,
          browser: connector,
          suspend: () => {
            if (!this.stopAbort.signal.aborted) this.stopAbort.abort(new Blocked('LOGIN_RECOVERY_IN_PROGRESS'));
            this.sync.stop();
            this.verification.cancel();
          },
          resume: () => {
            this.resumeLoginAbortIfSafe();
          },
          cancel: () => {
            this.sync.stop();
          },
          resetRetry: () => {},
        });
        let result: Awaited<ReturnType<typeof handleBrowserCommand>>;
        const needsSlot = !('action' in c) && c.open;
        try {
          result = needsSlot
            ? await this.withInteractiveSlot(undefined, runBrowser, true)
            : await runBrowser();
        } finally {
          if (!connector.loginRecovery) this.resumeLoginAbortIfSafe();
          if (!needsSlot) this.options.slotScheduler?.wakeAcquireQueue();
        }
        if (result.status && connector.resourceIdentity().open && !connector.loginRecovery) {
          if (this.douyinBrowser && 'open' in c && c.open && wasOpen && !wasRecovering) {
            await this.douyinBrowser.syncSecondaryIdentity();
          }
          for (const channel of connector.capabilities.channels) await this.refreshCapability(channel);
        }
        this.emit('status_updated');
        return result.status ? this.status(token) : result.value;
      }
      case 'securityRecovery': {
        const check = () => {
          authority.requireGuiControl(token, 'CONTROL', 'ASSISTANT_CANNOT_CONTROL_VERIFICATION');
          requireSafe(!this.closing, 'CLIENT_CLOSING');
        };
        check();
        const runRecovery = () => connector.securityRecovery(c, token, check);
        const slotSignal = connector.loginRecovery ? undefined : this.stopAbort.signal;
        const result = c.action === 'finish'
          ? await this.withInteractiveSlot(slotSignal, runRecovery)
          : await runRecovery();
        this.emit('status_updated');
        return c.action === 'close' || c.action === 'finish' ? this.status(token) : result;
      }
      case 'observe': {
        requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        const sinceRowId = this.maxEventRowId();
        await this.withInteractiveSlot(this.stopAbort.signal, async () => {
          await this.syncLiveStatus();
          await this.sync.observe(token, c.source, this.stopAbort.signal);
        });
        this.emitNewInboundSince(sinceRowId, c.source === 'works' ? 'works' : 'dm');
        return this.status(token);
      }
      case 'syncInbox': {
        requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        authority.operator(token, 'CONTROL');
        const assistantVersion = authority.assistantVersion(token);
        if (assistantVersion !== null) authority.assistant.require('editControl', assistantVersion);
        if (this.sync.busy) return this.status(token);
        const slotRelease = this.options.slotScheduler?.getSlot(store.accountId)
          ? await this.options.slotScheduler.acquireSlot(store.accountId, 'interactive', this.stopAbort.signal)
          : undefined;
        try {
          if (this.sync.busy) {
            slotRelease?.();
            return this.status(token);
          }
          await this.syncLiveStatus();
          await connector.open('headless', this.stopAbort.signal);
          for (const channel of connector.capabilities.channels) await this.refreshCapability(channel);
          if (this.sync.busy) {
            slotRelease?.();
            return this.status(token);
          }
          this.syncStartRowId = this.maxEventRowId();
          this.syncStartSource = 'dm';
          this.sync.start(token);
          if (!this.syncSlotRelease && this.sync.busy && slotRelease) {
            this.syncSlotRelease = slotRelease;
          } else {
            slotRelease?.();
          }
          return this.status(token);
        } catch (error) {
          slotRelease?.();
          throw error;
        }
      }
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
          c.editing !== false
          && (!store.db.prepare('SELECT id FROM send_intents WHERE event_id=?').get(c.eventId)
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
        await this.openAndRunInteractiveSend(store.event(c.input.eventId).payload.channel, checkOperator, () => {
          const input = { ...c.input, text: c.input.text.replace(/\r\n?/gu, '\n') };
          return this.humanReplies.queue(token, c.commandId, input)
            ? this.enqueueHuman(() => this.humanReplies.prepare(token, c.commandId))
            : null;
        });
        return sendResultCommand(store, authority, this.followups, token, c.commandId);
      }
      case 'saveHumanFollowupDraft':
        authority.requireGuiControl(token, 'EDIT');
        return this.followups.save(token, c.eventId, c.generation, c.expectedVersion, c.text, c.suggestionId);
      case 'sendHumanFollowup': {
        authority.requireGuiControl(token, 'SEND');
        await this.openAndRunInteractiveSend(store.event(c.input.eventId).payload.channel, checkOperator, () =>
          this.followups.queue(token, c.commandId, c.input)
            ? this.enqueueHuman(() => this.followups.prepare(token, c.commandId))
            : null,
        );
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
          store,
          authority,
          automation: this.automation,
          models,
          provider: shared.provider,
          pending: this.modelPending,
          ...(this.options.modelGate ? { modelGate: this.options.modelGate } : {}),
          state: () => { checkOperator(); return this.modelState(); },
          signal: () => AbortSignal.any([shared.signal, shared.models?.signal ?? shared.signal, this.modelAbort.signal]),
          knowledgeContext: event => shared.knowledge.available()
            ? shared.knowledge.context(event.accountId, event.channel, event.text)
            : null,
          emit: this.emit,
          cancelMaintenance: () => {},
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
          const calibrated = await this.refreshCalibrated();
          requireSafe(calibrated, 'PLATFORM_MAPPING_UNCALIBRATED');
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
          accountId: this.store.accountId,
          scope: 'policy',
          at: authority.now(),
        });
        if (enablesAuto) {
          this.options.workScheduler?.wake(this.store.accountId, 'autoReply', authority.now());
        }
        return result;
      }
      case 'previewSend':
        requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
        authority.operator(token, 'SEND');
        return await this.withInteractiveSlot(this.stopAbort.signal, async () => {
          await connector.open('headless', this.stopAbort.signal);
          await this.refreshCapability(store.event(c.params.eventId).payload.channel);
          return previewSendCommand(this.deliveryContext(), token, c.params);
        });
      case 'submitManualSend': {
        await this.openAndRunInteractiveSend(store.event(c.params.eventId).payload.channel, checkOperator, () => {
          const identity = connector.identity(store.event(c.params.eventId).payload.channel);
          return authority.queue(token, c.commandId, c.params, identity)
            ? this.deliver(token, c.commandId, c.params, checkOperator)
            : null;
        });
        return sendResultCommand(store, authority, this.followups, token, c.commandId);
      }
      case 'getSendResult':
        return sendResultCommand(store, authority, this.followups, token, c.commandId);
      case 'pause':
      case 'resume':
        if (c.command === 'resume') {
          if (c.eventId === null) {
            authority.operator(token, 'CONTROL');
            checkControl?.();
            const needsSelfIdentityCheck = Boolean(
              this.douyinBrowser && (
                this.douyinBrowser.status().state === 'ACCOUNT_CHANGED'
                || isAccountChangedEmergencyStopped(store, store.accountId)
                || (isEmergencyStopped(store) && !isPrimaryAccountActiveAndBound(store.db))
              ),
            );
            if (needsSelfIdentityCheck) {
              await this.douyinBrowser!.verifyAccountChangedForResume();
            }
            if (isEmergencyStopped(store)) {
              requireSafe(onGlobalRecover, 'EMERGENCY_STOPPED');
              await onGlobalRecover();
            }
            requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
            const signal = this.stopAbort.signal.aborted ? new AbortController().signal : this.stopAbort.signal;
            await connector.recoverSecurityHolds(true, signal, () => {
              requireSafe(!this.closing, 'CLIENT_CLOSING');
              checkControl?.();
              authority.operator(token, 'CONTROL');
            });
            checkControl?.();
          } else {
            requireSafe(!isEmergencyStopped(store), 'EMERGENCY_STOPPED');
          }
        }
        authority.pause(token, c.eventId, c.command === 'pause');
        if (c.command === 'resume' && c.eventId === null) {
          this.onGlobalEmergencyResumed();
          await this.syncLiveStatus();
          if (connector.resourceIdentity().open && !connector.loginRecovery) {
            for (const channel of connector.capabilities.channels) await this.refreshCapability(channel);
          }
        }
        if (c.command === 'pause' && c.eventId === null) {
          this.stopAutomaticReply('MANUAL_PAUSE');
          this.abortModel();
        }
        if (c.command === 'resume' && c.eventId === null && authority.mode() === 'LIMITED_AUTO') {
          this.autoReplyIdleUntil = 0;
          this.resetAutomaticAbort(false);
          this.options.workScheduler?.wake(this.store.accountId, 'autoReply', authority.now());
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
        return await this.withInteractiveSlot(this.stopAbort.signal, () => reconcileUncertainCommand(this.deliveryContext(), token, c.eventId));
      case 'replyPipeline':
        return handleReplyPipelineCommand({
          store,
          authority,
          automation: this.automation,
          knowledgeContext: (event, queryText) => {
            const shared = this.sharedModels();
            return shared.knowledge.available()
              ? shared.knowledge.context(event.accountId, event.channel, queryText)
              : null;
          },
          onConfigSaved: () => this.emit('status_updated'),
        }, token, c);
      case 'accountAiFeatures':
      case 'mediaAssets':
      case 'businessTools':
        return handleAiRuntimeCommand({
          store,
          authority,
          root: this.runtimeRoot,
          now: authority.now,
          onUpdated: () => this.emit('status_updated'),
        }, token, c);
      case 'configureCollection':
        authority.requireGuiControl(token);
        checkControl?.();
        this.automation.configureCollection(c.settings);
        this.slotHooks?.onConfig?.();
        this.options.bus?.emit({
          type: 'account_config_changed',
          accountId: this.store.accountId,
          scope: 'collection',
          at: authority.now(),
        });
        this.options.workScheduler?.wake(this.store.accountId, 'collect', authority.now());
        this.emit('status_updated');
        return this.status(token);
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
      verification: this.verification,
      checkOperator,
      refreshIdentity: false,
      completeTrialOnConfirm: false,
      onPerformance: false,
    }, token, id, p);
    const hasPendingVerify = this.verifyNextDueAt();
    if (hasPendingVerify !== null) {
      this.options.workScheduler?.wake(this.store.accountId, 'verify', hasPendingVerify);
    }
  }
}
