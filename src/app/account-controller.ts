import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { BrowserProfileOwner } from '../browser/profile-owner.js';
import { hasCalibratedWebReplyMapping } from '../config/web-platform-mapping.js';
import { ModelConcurrencyGate } from '../ai/model-concurrency-gate.js';
import {
  DOUYIN_PLATFORM_ID, isOfficialApiPlatform, isSecondaryWebBrowserAccount,
  type AddableWebPlatformId,
} from '../contracts/account.js';
import {
  Blocked, DEFAULT_ACCOUNT_ID, MOCK_PLATFORM_ID, digest, requireSafe,
  type AccountId, type AccountsCommand, type AccountSummary,
} from '../core/contracts.js';
import type { EmergencySource } from '../core/emergency-stop.js';
import { douyinCapabilities } from '../platform/douyin-platform-connector.js';
import { MockPlatformConnector, mockCapabilities } from '../platform/mock-platform-connector.js';
import { PlatformConnectorRegistry } from '../platform/platform-connector-registry.js';
import type { PlatformConnector } from '../platform/platform-connector.js';
import { webPlatformCapabilities } from '../platform/web-platform-worker-connector.js';
import { AccountCollectionProgressStore } from '../storage/account-collection-progress.js';
import { hasUnresolvedAccountSends } from '../storage/account-purge.js';
import {
  AccountStore, canonicalAccountDataPath, canonicalResolvedProfilePath, pathsOverlap, resolveWebProfileDir,
} from '../storage/account-store.js';
import { isEmergencyStopped, recordEmergencyStop } from '../storage/emergency-stop.js';
import { hasActiveMediaUploads } from '../storage/media-asset-store.js';
import { isWebBrowserAccount, ResourceTierStore } from '../storage/resource-tier-store.js';
import { EventStore } from '../storage/store.js';
import type { WorkerMode } from '../workers/worker-protocol.js';
import {
  cleanupDeletedAccountFiles, collectAccountCleanupTargets, flushPendingAccountCleanups,
  hasCalibratedDouyinMapping, hasPendingCleanupOverlap,
} from './account-cleanup.js';
import { ASSISTANT_ALLOWED_ACCOUNT_COMMANDS } from './account-runtime-primitives.js';
import { AccountWorkScheduler } from './account-work-scheduler.js';
import { WorkbenchAuthority } from './authority.js';
import type { ClientCommand } from './contracts.js';
import {
  createRuntimeConnector, createWorkerDispatchLedger, IsolatedDouyinConnector,
  readAccountHolds, runtimeWorkerMode, writeAccountAudit,
} from './isolated-douyin-connector.js';
import { MockAccountRuntime, type SharedMockModels } from './mock-account-runtime.js';
import { OfficialChannelManager, type OfficialChannelManagerOptions } from './official-channel-manager.js';
import { PlatformAutoSendStagger } from './reply-pipeline/platform-stagger.js';
import { RuntimeEventBus } from './runtime-event-bus.js';
import { type BrowserSlotScheduler, createAccountSlotScheduler, mergeAccountSlotStatus, startAccountSlotLifecycle, syncAccountControllerSlots } from './browser-slot-scheduler.js';
import { attachFleetBrowserResources, detachFleetBrowserResources, type FleetBrowserResources } from '../observability/fleet-browser-resources.js';
import { readAccountAvatarPreview, readAnalyticsSummary } from './service-guards.js';
import { recoverSecondaryGlobalEmergency } from './douyin-account-identity.js';
import { WebAccountRuntime } from './web-account-runtime.js';

export { createRuntimeConnector, createWorkerDispatchLedger, runtimeWorkerMode };

type RegisterAccount = Extract<AccountsCommand, { action: 'registerAccount' }>;
type DisconnectAccount = Extract<AccountsCommand, { action: 'disconnectAccount' }>;
type ReactivateAccount = Extract<AccountsCommand, { action: 'reactivateAccount' }>;
type DeleteAccount = Extract<AccountsCommand, { action: 'deleteAccount' }>;

function copyCapabilities(capabilities: PlatformConnector['capabilities']): AccountSummary['capabilities'] {
  return { ...capabilities, channels: [...capabilities.channels] };
}

export function isAccountWrite(command: AccountsCommand): boolean {
  return command.action !== 'listAccounts'
    && command.action !== 'getAccountStatus'
    && command.action !== 'getOfficialChannelConfig';
}

function isAccountLifecycleWrite(command: AccountsCommand): command is RegisterAccount | DisconnectAccount | ReactivateAccount | DeleteAccount {
  return command.action === 'registerAccount'
    || command.action === 'disconnectAccount'
    || command.action === 'reactivateAccount'
    || command.action === 'deleteAccount';
}

function hasTable(store: EventStore, table: string): boolean {
  return !!store.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(table);
}

export function findProtocolCommand(storage: AccountStore, commandId: string) {
  const exact = storage.getProtocolCommand(commandId);
  if (exact) return exact;
  // Older ledgers accepted uppercase UUIDs. Look them up without rewriting historic results.
  const legacy = storage.db.prepare('SELECT command_id FROM protocol_v2_commands WHERE lower(command_id)=? LIMIT 1')
    .pluck().get(commandId);
  return typeof legacy === 'string' ? storage.getProtocolCommand(legacy) : null;
}

export function auditPage(store: EventStore, page: number) {
  const followups = hasTable(store, 'human_reply_turns') ? `
    UNION ALL SELECT t.command_id,e.account_id FROM human_reply_turns t JOIN inbound_events e ON e.id=t.event_id
    UNION ALL SELECT t.intent_id,e.account_id FROM human_reply_turns t JOIN inbound_events e ON e.id=t.event_id
  ` : '';
  const explicit = hasTable(store, 'account_audit_links');
  const legacy = store.accountId === DEFAULT_ACCOUNT_ID && hasTable(store, 'schema4_migration_meta');
  const items = store.db.prepare(`WITH subjects(entity, account) AS (
    SELECT id,id FROM accounts
    UNION ALL SELECT id,account_id FROM inbound_events
    UNION ALL SELECT d.id,e.account_id FROM reply_drafts d JOIN inbound_events e ON e.id=d.event_id
    UNION ALL SELECT i.id,e.account_id FROM send_intents i JOIN inbound_events e ON e.id=i.event_id
    UNION ALL SELECT s.id,e.account_id FROM ai_suggestions s JOIN inbound_events e ON e.id=s.event_id
    UNION ALL SELECT c.command_id,e.account_id FROM manual_send_commands c JOIN inbound_events e ON e.id=c.event_id
    UNION ALL SELECT id||':DIRECT_MESSAGE',id FROM accounts
    UNION ALL SELECT id||':COMMENT_NOTIFICATION',id FROM accounts
    ${followups}
  )
    SELECT a.time,a.event_type,a.entity_id,a.detail_redacted FROM audit_events a
    ${explicit ? 'LEFT JOIN account_audit_links l ON l.audit_id=a.id' : ''}
    WHERE ${explicit ? 'l.account_id=@account OR (l.audit_id IS NULL AND (' : ''}
      NOT EXISTS (SELECT 1 FROM subjects WHERE entity=a.entity_id AND account<>@account)
      AND COALESCE(CASE WHEN json_valid(a.detail_redacted) THEN json_extract(a.detail_redacted,'$.accountId') END,@account)=@account
      AND (EXISTS (SELECT 1 FROM subjects WHERE entity=a.entity_id AND account=@account)
        OR a.entity_id=@account
        OR (CASE WHEN json_valid(a.detail_redacted) THEN json_extract(a.detail_redacted,'$.accountId') END)=@account
        ${legacy ? 'OR a.time < (SELECT upgraded_at FROM schema4_migration_meta WHERE id=1)' : ''})
    ${explicit ? '))' : ''}
    ORDER BY a.rowid DESC LIMIT 50 OFFSET @offset`)
    .all({ account: store.accountId, offset: page * 50 });
  return { items, page };
}

export interface AccountControllerOptions {
  readonly bus?: RuntimeEventBus | undefined;
  readonly workScheduler?: AccountWorkScheduler | undefined;
  readonly modelGate?: ModelConcurrencyGate | undefined;
  readonly platformStagger?: PlatformAutoSendStagger | undefined;
  readonly progressStore?: AccountCollectionProgressStore | undefined;
}

export class AccountController {
  readonly updates = new EventEmitter();
  readonly bus: RuntimeEventBus;
  readonly workScheduler: AccountWorkScheduler;
  readonly modelGate: ModelConcurrencyGate;
  readonly platformStagger: PlatformAutoSendStagger;
  readonly progressStore: AccountCollectionProgressStore;
  private readonly ownsWorkScheduler: boolean;
  private abortingWorkerSends = false;
  private accountStore: AccountStore | null = null;
  private registry = new PlatformConnectorRegistry();
  private readonly temporary = new Map<AccountId, MockPlatformConnector>();
  private readonly mockRuntimes = new Map<AccountId, MockAccountRuntime>();
  private readonly webRuntimes = new Map<AccountId, WebAccountRuntime>();
  private readonly closingWebAccounts = new Set<AccountId>();
  private readonly deletingAccounts = new Set<AccountId>();
  private readonly webTransitions = new Map<AccountId, Promise<unknown>>();
  private readonly recoveringWebAccounts = new Set<AccountId>();
  private webOptions: {
    workerMode?: WorkerMode; allowFixture?: boolean; entryScript?: string; douyinLaunch?: typeof BrowserProfileOwner.launch;
  } = {};
  private primaryHooks?: { isIdle: () => boolean; prepareDelete: () => Promise<void> };
  private globalRecover?: (parentToken: string) => Promise<void>;
  private officialManager: OfficialChannelManager | null = null;
  private officialOptions: OfficialChannelManagerOptions = {};
  readonly slotScheduler: BrowserSlotScheduler;
  private fleet: FleetBrowserResources | null = null;
  private closing: Promise<void> | null = null;
  private readonly isSlotExcluded = (accountId: AccountId): boolean =>
    this.closingWebAccounts.has(accountId) || this.deletingAccounts.has(accountId);
  private readonly syncActiveSlots = (): void => {
    if (!this.closing && this.events.db.open) {
      syncAccountControllerSlots(this.slotScheduler, this.events.db, this.now, this.primary, this.webRuntimes, this.isSlotExcluded);
    }
  };

  constructor(private readonly events: EventStore, private readonly primary: PlatformConnector,
    private readonly now: () => number, private readonly primaryAuthority: WorkbenchAuthority,
    private readonly sharedModels: () => SharedMockModels, options: AccountControllerOptions = {}) {
    this.bus = options.bus ?? new RuntimeEventBus();
    this.ownsWorkScheduler = !options.workScheduler;
    this.workScheduler = options.workScheduler ?? new AccountWorkScheduler({
      bus: this.bus, now, isEmergencyStopped: () => isEmergencyStopped(this.events),
    });
    this.modelGate = options.modelGate ?? new ModelConcurrencyGate({ perConnectionCap: 2, now });
    this.platformStagger = options.platformStagger ?? new PlatformAutoSendStagger({ now });
    this.progressStore = options.progressStore ?? new AccountCollectionProgressStore(events.db, now);
    this.registry.register(primary);
    this.slotScheduler = createAccountSlotScheduler(events, now,
      id => this.updates.emit('update', id, { event: 'status_updated' }), () => this.abortWorkerSends());
  }

  activePlatformAccountCount(platformId: string): number {
    if (!this.storage) return 1;
    const row = this.events.db.prepare("SELECT count(*) n FROM accounts WHERE platform=? AND status='ACTIVE'")
      .get(platformId) as { n: number } | undefined;
    return Math.max(1, row?.n ?? 1);
  }

  private triggerGlobalEmergencyStop(code: string, source: EmergencySource): void {
    recordEmergencyStop(this.events, true, this.now(), code, source);
    this.abortWorkerSends();
  }

  configurePrimaryLifecycle(hooks: { isIdle: () => boolean; prepareDelete: () => Promise<void> }): void {
    this.primaryHooks = hooks;
  }

  configureOfficialOptions(options: OfficialChannelManagerOptions): void {
    requireSafe(!this.officialManager, 'OFFICIAL_CHANNEL_ALREADY_INITIALIZED');
    this.officialOptions = options;
  }

  configureWebOptions(options: {
    workerMode?: WorkerMode; allowFixture?: boolean; entryScript?: string; douyinLaunch?: typeof BrowserProfileOwner.launch;
  }): void {
    requireSafe(this.webRuntimes.size === 0, 'WEB_RUNTIME_ALREADY_INITIALIZED');
    this.webOptions = options;
  }

  configureGlobalRecovery(recover: (parentToken: string) => Promise<void>): void {
    this.globalRecover = recover;
  }

  onGlobalEmergencyResumed(): void {
    this.slotScheduler.setEmergencyStopped(false);
    this.bus.emit({ type: 'emergency_changed', stopped: false, at: this.now() });
    for (const [accountId, runtime] of this.webRuntimes) {
      if (this.recoveringWebAccounts.has(accountId)) continue;
      if (readAccountHolds({ accountId, db: this.events.db }).length > 0) {
        runtime.resetGlobalStopAbortIfResumed();
        continue;
      }
      runtime.onGlobalEmergencyResumed();
    }
  }

  getWebRuntime(accountId: AccountId): WebAccountRuntime | undefined {
    return this.webRuntimes.get(accountId);
  }

  private get official(): OfficialChannelManager {
    return this.officialManager ??= new OfficialChannelManager({
      root: this.primary.root,
      events: this.events,
      now: this.now,
      sharedModels: this.sharedModels,
      emit: (accountId, event) => this.updates.emit('update', accountId, { event }),
      readAudit: auditPage,
      hasInFlightIntent: accountId => this.hasInFlightIntent(accountId),
      onRegistryChanged: () => this.rebuildRegistry(),
    }, {
      bus: this.bus,
      workScheduler: this.workScheduler,
      progressStore: this.progressStore,
      modelGate: this.modelGate,
      platformStagger: this.platformStagger,
      activePlatformAccountCount: platformId => this.activePlatformAccountCount(platformId),
      onEmergencyTriggered: code => this.triggerGlobalEmergencyStop(code, 'AUTOMATIC_REPLY'),
      ...this.officialOptions,
    });
  }

  get schemaVersion(): number { return this.events.db.pragma('user_version', { simple: true }) as number; }

  get storage(): AccountStore | null {
    if (this.schemaVersion !== 4) return null;
    return this.accountStore ??= new AccountStore(this.events.db, this.now, dirname(this.events.db.name));
  }

  initialize(): void {
    const disconnectedOfficial: AccountId[] = [];
    const runtimeRoot = dirname(this.events.db.name);
    const seenPaths: string[] = [
      canonicalResolvedProfilePath(runtimeRoot, this.primary.accountId, this.primary.platformId, ''),
    ];
    for (const account of this.storage?.listAccounts() ?? []) {
      this.attachMock(account);
      if (account.status === 'ACTIVE' && this.usesWebBrowser(account)) {
        const profileCanon = canonicalResolvedProfilePath(runtimeRoot, account.id, account.platform, account.profileRef);
        const accountDirCanon = canonicalAccountDataPath(runtimeRoot, account.id);
        if (profileCanon && !seenPaths.some(item => pathsOverlap(item, profileCanon) || pathsOverlap(item, accountDirCanon))) {
          try {
            this.attachWeb(account);
            seenPaths.push(profileCanon, accountDirCanon);
          } catch {
            /* Leave colliding or invalid secondary web runtime unavailable without aborting startup. */
          }
        }
      }
      if (account.status === 'DISCONNECTED' && isOfficialApiPlatform(account.platform)) {
        disconnectedOfficial.push(account.id);
      }
    }
    if (disconnectedOfficial.length > 0) {
      void this.official.cleanupDisconnectedCredentials(disconnectedOfficial);
    }
    if (this.storage) {
      void flushPendingAccountCleanups(runtimeRoot, this.protectedAccountPaths(this.storage)).catch(() => {});
    }
    startAccountSlotLifecycle(this.slotScheduler, this.events, this.now, this.primary, this.webRuntimes, this.isSlotExcluded, this.syncActiveSlots);
    this.fleet = attachFleetBrowserResources(this.events.db, runtimeRoot, this.now, this.slotScheduler, this.fleet, this.syncActiveSlots);
  }

  getMockConnector(accountId: AccountId): MockPlatformConnector | undefined {
    return this.temporary.get(accountId);
  }

  securityStatus(accountId: AccountId) {
    return {
      securityHolds: readAccountHolds({ accountId, db: this.events.db }),
      manualRecovery: accountId === this.primary.accountId
        ? this.primary.manualRecoveryStatus()
        : this.webRuntimes.get(accountId)?.connector.manualRecoveryStatus() ?? null,
    };
  }

  async dispatchPureRead(
    accountId: AccountId,
    parentToken: string,
    command: Extract<ClientCommand, { command: 'getAnalytics' | 'getAvatarPreview' }>,
  ): Promise<unknown> {
    if (accountId === this.primary.accountId) {
      this.primaryAuthority.checkReadOnlyOperator(parentToken, 'READ');
    } else {
      this.primaryAuthority.requirePureReadGuiControl(parentToken, 'READ');
      const account = this.storage?.getAccount(accountId);
      requireSafe(account, 'ACCOUNT_NOT_FOUND');
      requireSafe(account.status === 'ACTIVE', account.status === 'DISCONNECTED' ? 'ACCOUNT_DISCONNECTED' : 'ACCOUNT_NOT_ACTIVE');
    }
    const scopedStore = {
      db: this.events.db,
      accountId,
      schemaVersion: () => this.events.schemaVersion(),
    };
    return command.command === 'getAnalytics'
      ? readAnalyticsSummary(scopedStore, command.range, this.now)
      : readAccountAvatarPreview(scopedStore, command.role, command.key);
  }

  isDeleting(accountId: AccountId): boolean {
    return this.deletingAccounts.has(accountId);
  }

  assertPrimaryDispatchAllowed(command: ClientCommand['command']): void {
    if (command === 'accounts' || command === 'emergencyStop') return;
    requireSafe(!this.deletingAccounts.has(this.primary.accountId), 'ACCOUNT_DELETE_BUSY');
    const activePrimaryCommands = new Set<ClientCommand['command']>([
      'browser', 'observe', 'syncInbox', 'openHumanDialog', 'submitManualSend',
      'sendHumanReply', 'sendHumanFollowup', 'setAutomaticReply', 'setMode',
      'setReplyPolicy', 'enableReplyPolicy', 'configureCollection',
    ]);
    if (!activePrimaryCommands.has(command) || !this.storage || this.storage.getAccount(this.primary.accountId)) return;
    const deleted = this.events.db.prepare(
      "SELECT 1 FROM audit_events WHERE event_type='ACCOUNT_DELETED' AND entity_id=? LIMIT 1",
    ).get(this.primary.accountId);
    requireSafe(!deleted && this.storage.listAccounts().length === 0, 'ACCOUNT_NOT_FOUND');
  }

  async dispatchMock(accountId: AccountId, parentToken: string, command: ClientCommand): Promise<unknown> {
    if (command.command === 'getAnalytics' || command.command === 'getAvatarPreview') {
      return this.dispatchPureRead(accountId, parentToken, command);
    }
    requireSafe(!this.deletingAccounts.has(accountId), 'ACCOUNT_DELETE_BUSY');
    const account = this.storage?.getAccount(accountId);
    requireSafe(account, 'ACCOUNT_NOT_FOUND');
    requireSafe(account.status === 'ACTIVE', account.status === 'DISCONNECTED' ? 'ACCOUNT_DISCONNECTED' : 'ACCOUNT_NOT_ACTIVE');
    let operator: ReturnType<WorkbenchAuthority['operator']>;
    let assistantGrantVersion: number | null = null;
    let checkReadOperator: () => void;
    let checkControlOperator: () => void;
    try {
      operator = this.primaryAuthority.operator(parentToken, 'READ');
      const primaryAssistantVer = this.primaryAuthority.assistantVersion(parentToken);
      if (primaryAssistantVer !== null) {
        requireSafe(ASSISTANT_ALLOWED_ACCOUNT_COMMANDS.has(command.command), 'ASSISTANT_PERMISSION_REQUIRED');
        assistantGrantVersion = primaryAssistantVer;
      }
      checkReadOperator = () => { this.primaryAuthority.operator(parentToken, 'READ'); };
      checkControlOperator = () => { this.primaryAuthority.requireGuiControl(parentToken, 'CONTROL'); };
    } catch (primaryErr) {
      if (primaryErr instanceof Blocked && primaryErr.code === 'ASSISTANT_PERMISSION_REQUIRED') throw primaryErr;
      if (this.schemaVersion < 4) throw primaryErr;
      const scopedStore = EventStore.scopedView(this.events, accountId);
      const scopedAuth = new WorkbenchAuthority(scopedStore, this.now, accountId);
      operator = scopedAuth.operator(parentToken, 'READ');
      const scopedAssistantVer = scopedAuth.assistantVersion(parentToken);
      requireSafe(scopedAssistantVer !== null, 'ASSISTANT_PERMISSION_REQUIRED');
      requireSafe(ASSISTANT_ALLOWED_ACCOUNT_COMMANDS.has(command.command), 'ASSISTANT_PERMISSION_REQUIRED');
      assistantGrantVersion = scopedAssistantVer;
      checkReadOperator = () => { scopedAuth.operator(parentToken, 'READ'); };
      checkControlOperator = () => { requireSafe(false, 'ASSISTANT_PERMISSION_REQUIRED'); };
    }
    if (isOfficialApiPlatform(account.platform) && account.connector === account.platform) {
      return this.official.dispatch(account, operator, command, checkReadOperator, assistantGrantVersion);
    }
    if (this.usesWebBrowser(account)) {
      requireSafe(!this.closingWebAccounts.has(accountId), 'ACCOUNT_OPERATION_IN_PROGRESS');
      const runtime = this.webRuntimes.get(accountId);
      requireSafe(runtime, 'ACCOUNT_COMMAND_NOT_SUPPORTED');
      return runtime.dispatch(
        operator,
        command,
        checkReadOperator,
        this.globalRecover ? async () => {
          this.recoveringWebAccounts.add(accountId);
          try {
            await recoverSecondaryGlobalEmergency({ events: this.events, primaryAccountId: this.primary.accountId, storage: this.storage, primaryAuthority: this.primaryAuthority, parentToken, now: this.now, onGlobalEmergencyResumed: () => this.onGlobalEmergencyResumed(), emitPrimaryUpdate: () => { this.updates.emit('update', this.primary.accountId, { event: 'status_updated' }); }, globalRecover: this.globalRecover });
          } finally { this.recoveringWebAccounts.delete(accountId); }
        } : undefined,
        checkControlOperator,
        assistantGrantVersion,
      );
    }
    const connector = this.getMockConnector(accountId);
    requireSafe(this.usesMock(account) && connector, 'ACCOUNT_COMMAND_NOT_SUPPORTED');
    let runtime = this.mockRuntimes.get(accountId);
    if (!runtime) {
      runtime = new MockAccountRuntime(this.events.db.name, connector, this.now, this.sharedModels,
        event => this.updates.emit('update', accountId, { event }), auditPage);
      this.mockRuntimes.set(accountId, runtime);
    }
    return runtime.dispatch(operator, command, checkReadOperator, assistantGrantVersion);
  }

  hasMultipleActiveAccounts(): boolean {
    if (!this.storage) return false;
    return !!this.events.db.prepare("SELECT 1 FROM accounts WHERE status='ACTIVE' LIMIT 1 OFFSET 1").get();
  }

  abortWorkerSends(): void {
    if (this.abortingWorkerSends) return;
    this.abortingWorkerSends = true;
    try {
      this.slotScheduler.setEmergencyStopped(true);
      if (this.primary instanceof IsolatedDouyinConnector) this.primary.abortInFlight();
      this.officialManager?.onEmergencyStop();
      for (const runtime of this.webRuntimes.values()) runtime.abortInFlight();
      this.bus.emit({ type: 'emergency_changed', stopped: true, at: this.now() });
    } finally {
      this.abortingWorkerSends = false;
    }
  }

  abortWorkerReads(): void {
    this.slotScheduler.abortActive();
    if (this.primary instanceof IsolatedDouyinConnector) this.primary.abortReads();
    for (const runtime of this.webRuntimes.values()) runtime.abortReads();
  }

  recheckWorkerSend(): void {
    if (this.primary instanceof IsolatedDouyinConnector) this.primary.recheckInFlight();
    for (const runtime of this.webRuntimes.values()) runtime.recheckInFlight();
  }

  validateProtocolWrite(command: AccountsCommand): void {
    if (!isAccountLifecycleWrite(command)) return;
    const storage = this.storage;
    const previous = storage && findProtocolCommand(storage, command.commandId.toLowerCase());
    if (!previous) return;
    // Match the existing AccountStore digest format, including records written by v1.
    const { action } = command;
    const accountRef = action === 'registerAccount' ? null : command.accountRef;
    const requestDigest = action === 'registerAccount'
      ? digest([command.platform, command.connector, command.accountId, command.ownId, command.displayLabel, command.profileRef])
      : digest([accountRef, command.confirmed]);
    requireSafe(previous.command === 'accounts' && previous.action === action && previous.accountRef === accountRef &&
      previous.scopeKind === (accountRef === null ? 'GLOBAL' : 'ACCOUNT') && previous.requestDigest === requestDigest, 'COMMAND_ID_CONFLICT');
  }

  async dispatch(command: AccountsCommand): Promise<unknown> {
    const storage = this.storage;
    if (command.action === 'listAccounts') {
      return { accounts: (storage?.listAccounts() ?? []).map(account => this.withCapabilities(account)),
        schemaVersion: this.schemaVersion };
    }
    requireSafe(storage, 'SCHEMA4_REQUIRED');
    if ('commandId' in command) command = { ...command, commandId: command.commandId.toLowerCase() };
    switch (command.action) {
      case 'registerAccount': {
        const runtimeRoot = dirname(this.events.db.name);
        const candidateId = command.accountId ?? `account_${command.commandId}`;
        if (!findProtocolCommand(storage, command.commandId)) {
          await flushPendingAccountCleanups(runtimeRoot, this.protectedAccountPaths(storage)).catch(() => {});
          const candidateDirs = [resolve(runtimeRoot, 'accounts', candidateId)];
          if (isSecondaryWebBrowserAccount(candidateId, command.platform)) {
            const profileDir = resolveWebProfileDir(runtimeRoot, candidateId, command.profileRef);
            candidateDirs.push(profileDir);
            if (command.accountId) {
              this.assertNoDirCollision(join(runtimeRoot, 'accounts'), command.accountId);
            }
            if (command.accountId || command.profileRef?.trim()) {
              this.assertNoDirCollision(dirname(profileDir), basename(profileDir));
              const primaryProfile = canonicalResolvedProfilePath(runtimeRoot, this.primary.accountId, this.primary.platformId, '');
              const candidateCanon = canonicalResolvedProfilePath(runtimeRoot, candidateId, command.platform, command.profileRef);
              requireSafe(!pathsOverlap(candidateCanon, primaryProfile), 'ACCOUNT_PROFILE_CONFLICT');
            }
          }
          requireSafe(!hasPendingCleanupOverlap(runtimeRoot, candidateDirs), 'ACCOUNT_PROFILE_CONFLICT');
        }
        const account = this.change(storage, command, (_fresh, commandId) => {
          requireSafe(command.ownId === undefined || command.ownId.trim(), 'ACCOUNT_REQUIRED');
          return storage.registerAccount({ ...command, commandId });
        }, 'ACCOUNT_REGISTERED');
        const current = storage.getAccount(account.id);
        if (current) {
          this.attachMock(current);
          this.attachWeb(current);
        }
        // Registration replays describe the original registration, even after a later disconnect.
        return this.usesMock(account)
          ? { ...account, capabilities: copyCapabilities(mockCapabilities) }
          : this.usesWebBrowser(account)
            ? {
              ...account,
              capabilities: copyCapabilities(account.platform === DOUYIN_PLATFORM_ID ? douyinCapabilities : webPlatformCapabilities),
            }
            : account;
      }
      case 'getAccountStatus': {
        const initialAccount = storage.getAccount(command.accountRef);
        requireSafe(initialAccount, 'ACCOUNT_NOT_FOUND');
        if (this.usesWebBrowser(initialAccount)) {
          const webRuntime = this.webRuntimes.get(initialAccount.id);
          if (webRuntime && !this.closingWebAccounts.has(initialAccount.id)) {
            await webRuntime.syncLiveStatus();
          }
        }
        const account = storage.getAccount(command.accountRef);
        requireSafe(account, 'ACCOUNT_NOT_FOUND');
        const connector = this.connectorFor(account);
        const transport = connector?.transportStatus?.();
        const pendingWebClose = this.usesWebBrowser(account)
          && (this.closingWebAccounts.has(account.id) || (account.status === 'DISCONNECTED' && this.webRuntimes.has(account.id)));
        const rawConnectorState = connector?.status().state;
        const connectorState = transport?.transport === 'official_api'
          ? transport.state
          : this.usesWebBrowser(account)
            ? (pendingWebClose
              ? 'CLOSING'
              : account.status === 'DISCONNECTED'
                ? 'DISCONNECTED'
                : connector
                  ? (connector.loginRecovery
                    ? (rawConnectorState === 'MANUAL_VISIBLE' ? 'MANUAL_VISIBLE' : 'LOGIN_RECOVERY')
                    : rawConnectorState === 'OPEN_IDENTITY_UNVERIFIED'
                      ? 'OPEN_UNVERIFIED'
                      : rawConnectorState)
                  : 'UNAVAILABLE')
            : rawConnectorState ?? (account.status === 'DISCONNECTED' ? 'DISCONNECTED' : 'UNAVAILABLE');
        const connected = transport?.transport === 'official_api'
          ? transport.state === 'CONNECTED'
          : this.usesWebBrowser(account)
            ? !pendingWebClose
              && (connectorState === 'OPEN' || connectorState === 'OPEN_LAST_READ_VERIFIED')
              && (connector?.resourceIdentity().open ?? false)
            : connectorState !== 'ACCOUNT_CHANGED' && (connector?.resourceIdentity().open ?? false);
        const calibrated = this.usesWebBrowser(account)
          ? (account.platform === DOUYIN_PLATFORM_ID
            ? await hasCalibratedDouyinMapping(join(this.primary.root, 'accounts', account.id))
            : await hasCalibratedWebReplyMapping(
              join(this.primary.root, 'accounts', account.id),
              account.platform as Exclude<AddableWebPlatformId, typeof DOUYIN_PLATFORM_ID>,
              this.webOptions.allowFixture !== undefined ? { allowFixture: this.webOptions.allowFixture } : undefined,
            ))
          : undefined;
        return mergeAccountSlotStatus(this.slotScheduler, account.id, this.usesWebBrowser(account), {
          ...this.withCapabilities(account, connector), connected, connectorState,
          ...(calibrated !== undefined ? { calibrated } : {}),
          ...(transport?.transport === 'official_api' ? { transportStatus: transport } : {}),
        });
      }
      case 'getOfficialChannelConfig': {
        const account = storage.getAccount(command.accountRef);
        requireSafe(account, 'ACCOUNT_NOT_FOUND');
        return this.official.getConfig(account);
      }
      case 'configureOfficialChannel': {
        const account = storage.getAccount(command.accountRef);
        requireSafe(account, 'ACCOUNT_NOT_FOUND');
        return this.official.configure(account, command);
      }
      case 'connectOfficialChannel': {
        const account = storage.getAccount(command.accountRef);
        requireSafe(account, 'ACCOUNT_NOT_FOUND');
        return this.official.connect(account);
      }
      case 'disconnectOfficialChannel': {
        const account = storage.getAccount(command.accountRef);
        requireSafe(account, 'ACCOUNT_NOT_FOUND');
        return this.official.disconnectTransport(account);
      }
      case 'setResourceTier': {
        const account = storage.getAccount(command.accountRef);
        requireSafe(account, 'ACCOUNT_NOT_FOUND');
        requireSafe(account.status === 'ACTIVE', account.status === 'DISCONNECTED' ? 'ACCOUNT_DISCONNECTED' : 'ACCOUNT_NOT_ACTIVE');
        requireSafe(isWebBrowserAccount(account), 'ACCOUNT_COMMAND_NOT_SUPPORTED');
        const saved = new ResourceTierStore(this.events.db, this.now).save(account.id, {
          tier: command.tier,
          ...(command.maxIdleMs !== undefined ? { maxIdleMs: command.maxIdleMs } : {}),
        });
        this.syncActiveSlots();
        this.bus.emit({ type: 'account_config_changed', accountId: account.id, scope: 'tier', at: this.now() });
        this.updates.emit('update', account.id, { event: 'accounts_updated' });
        this.updates.emit('update', account.id, { event: 'status_updated' });
        return { ...saved, effectiveTier: this.slotScheduler.getSlot(account.id)?.tier ?? saved.tier };
      }
      case 'disconnectAccount': {
        return this.sequenceWebAccount(command.accountRef, async () => {
          requireSafe(command.confirmed === true, 'ACCOUNT_DISCONNECT_CONFIRMATION_REQUIRED');
          const connector = this.temporary.get(command.accountRef);
          const runtime = this.mockRuntimes.get(command.accountRef);
          const webRuntime = this.webRuntimes.get(command.accountRef);
          const existing = storage.getAccount(command.accountRef);
          let wasFresh = false;
          const account = this.change(storage, command, (fresh, commandId) => {
            wasFresh = fresh;
            if (fresh) {
              requireSafe(command.accountRef !== DEFAULT_ACCOUNT_ID && command.accountRef !== this.primary.accountId,
                'PRIMARY_ACCOUNT_DISCONNECT_BLOCKED');
              requireSafe((!connector || connector.isIdle()) && (!runtime || runtime.isIdle())
                && (!webRuntime || webRuntime.isIdle() || existing?.status === 'DISCONNECTED')
                && !this.closingWebAccounts.has(command.accountRef)
                && !this.slotScheduler.isBusy(command.accountRef)
                && (!this.officialManager || this.officialManager.isIdle(command.accountRef))
                && !this.hasInFlightIntent(command.accountRef), 'ACCOUNT_OPERATION_IN_PROGRESS');
            }
            return storage.disconnectAccount({ ...command, commandId });
          }, 'ACCOUNT_DISCONNECTED');
          if (storage.getAccount(account.id)?.status === 'DISCONNECTED') {
            if (wasFresh && connector) {
              this.temporary.delete(account.id);
              this.mockRuntimes.delete(account.id);
              this.rebuildRegistry();
              await (runtime?.close() ?? connector.close());
            }
            if (webRuntime) {
              this.closingWebAccounts.add(account.id);
              this.slotScheduler.unregister(account.id);
              try {
                await webRuntime.close();
                this.webRuntimes.delete(account.id);
                syncAccountControllerSlots(this.slotScheduler, this.events.db, this.now, this.primary, this.webRuntimes, this.isSlotExcluded);
                this.rebuildRegistry();
              } finally {
                this.closingWebAccounts.delete(account.id);
              }
            }
            if (wasFresh && isOfficialApiPlatform(account.platform)) {
              await this.official.onAccountDisconnected(account.id);
            }
          }
          return account;
        });
      }
      case 'reactivateAccount': {
        return this.sequenceWebAccount(command.accountRef, async () => {
          requireSafe(command.confirmed === true, 'ACCOUNT_DISCONNECT_CONFIRMATION_REQUIRED');
          const existing = storage.getAccount(command.accountRef);
          requireSafe(
            !this.closingWebAccounts.has(command.accountRef)
            && !(existing?.status === 'DISCONNECTED' && this.webRuntimes.has(command.accountRef)),
            'ACCOUNT_OPERATION_IN_PROGRESS',
          );
          const replay = findProtocolCommand(storage, command.commandId);
          if (!replay) {
            if (existing && existing.status === 'DISCONNECTED' && isOfficialApiPlatform(existing.platform)) {
              await this.official.purgeDisconnectedCredentials(existing.id);
            }
          }
          const reactivated = this.change(storage, command, (_fresh, commandId) =>
            storage.reactivateAccount({ ...command, commandId }), 'ACCOUNT_REACTIVATED');
          const current = storage.getAccount(reactivated.id);
          if (current) this.attachWeb(current);
          return current ? this.withCapabilities(current) : reactivated;
        });
      }
      case 'deleteAccount': {
        return this.sequenceWebAccount(command.accountRef, async () => {
          requireSafe(command.confirmed === true, 'ACCOUNT_DISCONNECT_CONFIRMATION_REQUIRED');
          const runtimeRoot = dirname(this.events.db.name);
          const commandId = command.commandId;
          if (findProtocolCommand(storage, commandId)) {
            const replayed = storage.deleteAccount({ ...command, commandId }).account;
            const fallbackEntry = collectAccountCleanupTargets({
              runtimeRoot,
              account: replayed,
              primaryAccountId: this.primary.accountId,
              mediaFileNames: [],
            });
            const flushed = await flushPendingAccountCleanups(runtimeRoot, this.protectedAccountPaths(storage), fallbackEntry);
            return flushed.pendingAccounts.includes(replayed.id) ? { ...replayed, cleanupPending: true } : replayed;
          }
          const existing = storage.getAccount(command.accountRef);
          if (!existing || hasUnresolvedAccountSends(this.events.db, command.accountRef)) {
            return storage.deleteAccount({ ...command, commandId }).account;
          }
          this.deletingAccounts.add(command.accountRef);
          try {
            const connector = this.temporary.get(command.accountRef);
            const runtime = this.mockRuntimes.get(command.accountRef);
            const webRuntime = this.webRuntimes.get(command.accountRef);
            if (command.accountRef === this.primary.accountId) {
              requireSafe(
                this.primary.isIdle()
                && (!this.primaryHooks || this.primaryHooks.isIdle())
                && !this.slotScheduler.isBusy(command.accountRef)
                && !hasActiveMediaUploads(command.accountRef, this.now())
                && !this.hasInFlightIntent(command.accountRef),
                'ACCOUNT_DELETE_BUSY',
              );
              this.slotScheduler.unregister(command.accountRef);
              if (this.primaryHooks) await this.primaryHooks.prepareDelete();
              else await this.primary.close();
            } else {
              requireSafe(
                (!connector || connector.isIdle())
                && (!runtime || runtime.isIdle())
                && (!webRuntime || webRuntime.isIdle())
                && !this.closingWebAccounts.has(command.accountRef)
                && !this.slotScheduler.isBusy(command.accountRef)
                && (!this.officialManager || this.officialManager.isIdle(command.accountRef))
                && !hasActiveMediaUploads(command.accountRef, this.now())
                && !this.hasInFlightIntent(command.accountRef),
                'ACCOUNT_DELETE_BUSY',
              );
              if (connector) {
                await (runtime?.close() ?? connector.close());
                this.temporary.delete(command.accountRef);
                this.mockRuntimes.delete(command.accountRef);
                this.rebuildRegistry();
              }
              if (webRuntime) {
                this.closingWebAccounts.add(command.accountRef);
                this.slotScheduler.unregister(command.accountRef);
                try {
                  await webRuntime.close();
                  this.webRuntimes.delete(command.accountRef);
                  this.rebuildRegistry();
                } finally {
                  this.closingWebAccounts.delete(command.accountRef);
                }
              }
              if (isOfficialApiPlatform(existing.platform)) {
                await this.official.onAccountDisconnected(command.accountRef);
              }
            }
            const { account, mediaFileNames, fresh } = storage.deleteAccount({ ...command, commandId });
            if (fresh) {
              if (isOfficialApiPlatform(account.platform)) {
                await this.official.purgeDisconnectedCredentials(account.id).catch(() => {});
              }
              const cleanup = await cleanupDeletedAccountFiles({
                runtimeRoot,
                account,
                primaryAccountId: this.primary.accountId,
                mediaFileNames,
                protectedPaths: this.protectedAccountPaths(storage),
              });
              if (cleanup.cleanupPending) {
                this.events.db.prepare('INSERT INTO audit_events VALUES (?,?,?,?,?)').run(
                  randomUUID(),
                  new Date(this.now()).toISOString(),
                  'ACCOUNT_CLEANUP_PENDING',
                  account.id,
                  JSON.stringify({ accountId: account.id }),
                );
              }
              this.updates.emit('update', account.id, { event: 'accounts_updated' });
              return cleanup.cleanupPending ? { ...account, cleanupPending: true } : account;
            }
            return account;
          } finally {
            this.deletingAccounts.delete(command.accountRef);
            syncAccountControllerSlots(this.slotScheduler, this.events.db, this.now, this.primary, this.webRuntimes, this.isSlotExcluded);
          }
        });
      }
    }
  }

  private change(storage: AccountStore, command: RegisterAccount | DisconnectAccount | ReactivateAccount,
    write: (fresh: boolean, commandId: string) => AccountSummary, audit: string): AccountSummary {
    const outcome = storage.db.transaction(() => {
      const previous = findProtocolCommand(storage, command.commandId);
      const fresh = !previous;
      let account: AccountSummary;
      try { account = write(fresh, previous?.commandId ?? command.commandId); }
      catch (error) {
        // AccountStore persists terminal business failures. Commit that record with no account change.
        if (error instanceof Blocked) return error;
        throw error;
      }
      if (fresh) writeAccountAudit(this.events, audit, account.id, account.id);
      return account;
    }).immediate();
    if (outcome instanceof Blocked) throw outcome;
    return outcome;
  }

  private hasInFlightIntent(accountId: AccountId): boolean {
    const { db } = this.events;
    if (db.prepare(`SELECT 1 FROM send_intents i JOIN inbound_events e ON e.id=i.event_id
      WHERE e.account_id=? AND i.status='INTENT_RECORDED' LIMIT 1`).get(accountId)) return true;
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='human_reply_turns'").get()) return false;
    return !!db.prepare(`SELECT 1 FROM human_reply_turns t JOIN inbound_events e ON e.id=t.event_id
      WHERE e.account_id=? AND t.status='INTENT_RECORDED' LIMIT 1`).get(accountId);
  }

  private usesMock(account: AccountSummary): boolean {
    return account.platform === MOCK_PLATFORM_ID && account.connector === MOCK_PLATFORM_ID;
  }

  private usesWebBrowser(account: AccountSummary): boolean {
    return isSecondaryWebBrowserAccount(account.id, account.platform) && account.connector === account.platform;
  }

  private attachMock(account: AccountSummary): void {
    if (account.status !== 'ACTIVE' || !this.usesMock(account) || account.id === this.primary.accountId ||
      this.temporary.has(account.id)) return;
    const connector = new MockPlatformConnector({ accountId: account.id, ownId: account.ownId ?? account.id });
    this.registry.register(connector);
    this.temporary.set(account.id, connector);
  }

  private protectedAccountPaths(storage: AccountStore): string[] {
    const runtimeRoot = dirname(this.events.db.name);
    const paths: string[] = [];
    for (const item of storage.listAccounts()) {
      paths.push(resolve(runtimeRoot, 'accounts', item.id));
      if (item.id === this.primary.accountId) paths.push(resolve(runtimeRoot, 'profile'));
      else if (this.usesWebBrowser(item)) paths.push(resolveWebProfileDir(runtimeRoot, item.id, item.profileRef));
    }
    return paths;
  }

  private assertNoDirCollision(parentDir: string, name: string): void {
    if (!existsSync(parentDir)) return;
    const lower = name.toLowerCase();
    const collision = readdirSync(parentDir).some(entry => entry.toLowerCase() === lower && entry !== name);
    requireSafe(!collision, 'ACCOUNT_PROFILE_CONFLICT');
  }

  private sequenceWebAccount<T>(accountId: AccountId, operation: () => Promise<T>): Promise<T> {
    const previous = this.webTransitions.get(accountId) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(operation);
    const tail = task.then(() => undefined, () => undefined);
    this.webTransitions.set(accountId, tail);
    void tail.finally(() => {
      if (this.webTransitions.get(accountId) === tail) this.webTransitions.delete(accountId);
    });
    return task;
  }

  private attachWeb(account: AccountSummary): void {
    if (account.status !== 'ACTIVE' || !this.usesWebBrowser(account) || account.id === this.primary.accountId ||
      this.webRuntimes.has(account.id)) return;
    const runtime = new WebAccountRuntime({
      file: this.events.db.name,
      account,
      now: this.now,
      sharedModels: this.sharedModels,
      emit: event => this.updates.emit('update', account.id, { event }),
      readAudit: auditPage,
      parentStore: this.events,
      bus: this.bus,
      workScheduler: this.workScheduler,
      slotScheduler: this.slotScheduler,
      progressStore: this.progressStore,
      modelGate: this.modelGate,
      platformStagger: this.platformStagger,
      activePlatformAccountCount: () => this.activePlatformAccountCount(account.platform),
      onEmergencyTriggered: (code, source) => this.triggerGlobalEmergencyStop(code, source),
      ...this.webOptions,
    });
    this.registry.register(runtime.connector);
    this.webRuntimes.set(account.id, runtime);
    syncAccountControllerSlots(this.slotScheduler, this.events.db, this.now, this.primary, this.webRuntimes, this.isSlotExcluded);
  }

  private connectorFor(account: AccountSummary): PlatformConnector | undefined {
    if (account.status === 'DISCONNECTED') return;
    if (
      (account.id === this.primary.accountId && account.platform === this.primary.platformId)
      || this.temporary.has(account.id)
      || this.webRuntimes.has(account.id)
      || this.officialManager?.getConnector(account.id)
    ) {
      return this.registry.resolve(account.platform, account.id);
    }
  }

  private withCapabilities(account: AccountSummary, connector = this.connectorFor(account)): AccountSummary {
    return connector ? { ...account, capabilities: copyCapabilities(connector.capabilities) } : account;
  }

  private rebuildRegistry(): void {
    this.registry = new PlatformConnectorRegistry();
    this.registry.register(this.primary);
    for (const connector of this.temporary.values()) this.registry.register(connector);
    for (const runtime of this.webRuntimes.values()) this.registry.register(runtime.connector);
    for (const connector of this.officialManager?.activeConnectors() ?? []) this.registry.register(connector);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const task = (async () => {
      const workClosed = this.ownsWorkScheduler ? this.workScheduler.close() : Promise.resolve();
      this.abortWorkerReads();
      await workClosed;
      await this.slotScheduler.close();
      await detachFleetBrowserResources(this.events.db, this.fleet, this.slotScheduler);
      const closing = [...this.temporary].map(([id, connector]) =>
        (this.mockRuntimes.get(id)?.close() ?? connector.close()).then(() => {
          this.temporary.delete(id); this.mockRuntimes.delete(id);
        }));
      const closingWeb = [...this.webRuntimes].map(([id, runtime]) =>
        runtime.close().then(() => { this.webRuntimes.delete(id); }));
      const results = await Promise.allSettled([...closing, ...closingWeb, this.officialManager?.close() ?? Promise.resolve()]);
      this.rebuildRegistry();
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed) throw failed.reason;
    })().finally(() => { if (this.closing === task) this.closing = null; });
    return (this.closing = task);
  }
}
