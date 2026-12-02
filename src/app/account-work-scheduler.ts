import type { ModelConcurrencyGate } from '../ai/model-concurrency-gate.js';
import type { DeepSeekProvider } from '../ai/deepseek.js';
import { isWebBrowserAccount, readAccountCollectionConfig, RESIDENT_AUTO_THRESHOLD, ResourceTierStore, resolveEffectiveResourceTiers } from '../storage/resource-tier-store.js';
import { AccountAiFeaturesStore } from '../storage/account-ai-features.js';
import { AccountStore } from '../storage/account-store.js';
import type { AccountCollectionProgressStore, AccountCollectionSource } from '../storage/account-collection-progress.js';
import type { AutomationStore } from '../storage/automation-store.js';
import { isEmergencyStopped } from '../storage/emergency-stop.js';
import { MessagePreviewStore } from '../storage/message-previews.js';
import { decodeEventRow, type EventRow, type EventStore } from '../storage/store.js';
import type { PlatformConnector } from '../platform/platform-connector.js';
import type { AccountId, PlatformTransport } from '../contracts/account.js';
import type {
  AccountPulseSnapshot,
  AccountResourceTier,
  AccountWorkKind,
} from '../contracts/diagnostics.js';
import { Blocked, isManualMediaCandidate } from '../core/contracts.js';
import { buildAccountAutoReplyHost } from './account-runtime-primitives.js';
import { resolveMediaStoreRoot } from './ai-runtime-commands.js';
import type { WorkbenchAuthority } from './authority.js';
import { runServiceAutomaticReply } from './automatic-reply.js';
import { MIN_ROTATING_INTERVAL_MS, type BrowserSlotScheduler } from './browser-slot-scheduler.js';
import type { AiSettings } from './contracts.js';
import type { HumanReplyWorkflow } from './human-reply-workflow.js';
import type { SharedMockModels } from './mock-account-runtime.js';
import type { ModelProviderController } from './model-provider-controller.js';
import { loadEffectivePipelineConfig } from './reply-pipeline-commands.js';
import type { PlatformAutoSendStagger } from './reply-pipeline/platform-stagger.js';
import type { RuntimeEventBus } from './runtime-event-bus.js';
import { clientError } from './service-guards.js';

export type { AccountPulseSnapshot, AccountResourceTier, AccountWorkKind };
export const DEFAULT_WORK_TICK_INTERVAL_MS = 1_000;
export const DEFAULT_WORK_TIMEOUT_MS = 45_000;

const PRIORITY_ORDER: readonly AccountWorkKind[] = [
  'leaseRenew',
  'autoReply',
  'verify',
  'collect',
  'keepalive',
];
const PRIORITY_RANK = new Map<AccountWorkKind, number>(PRIORITY_ORDER.map((kind, index) => [kind, index]));
const TIMED_WORK_KINDS = new Set<AccountWorkKind>(['collect', 'verify']);
const PULSE_STATUS_KINDS = new Set<AccountWorkKind>(['collect', 'autoReply', 'verify']);

export interface AccountWorkResult {
  readonly nextWakeAtMs?: number | null | undefined;
  readonly processed?: number | undefined;
}

export interface AccountWorkHandler {
  /** 下一次计划到期时间戳 (ms)；返回 null 或 Infinity 表示无定时计划（仅事件唤醒）。 */
  readonly nextDueAt?: (() => number | null) | undefined;
  /** 可选前置许可判断（如关闭中、登录恢复中或无待处理队列时返回 false）。 */
  readonly canRun?: (() => boolean) | undefined;
  readonly run: (signal: AbortSignal) => Promise<void | AccountWorkResult>;
}

export interface ManagedAccountWork {
  readonly accountId: AccountId;
  readonly platformId: string;
  readonly transport: PlatformTransport | null;
  readonly effectiveTier?: AccountResourceTier | null | undefined;
  readonly configuredTier?: AccountResourceTier | null | undefined;
  readonly hibernating?: boolean | undefined;
  readonly autoReplyReady?: boolean | undefined;
  readonly getPulseState?: (() => Partial<Omit<AccountPulseSnapshot, 'accountId' | 'platformId' | 'transport' | 'activeWork'>>) | undefined;
  readonly works: Partial<Record<AccountWorkKind, AccountWorkHandler>>;
  readonly onStateChanged?: ((kind: AccountWorkKind, error: string | null) => void) | undefined;
}

export interface AccountWorkSchedulerSnapshot {
  readonly accounts: AccountPulseSnapshot[];
  readonly activeCount: number;
  readonly pausedByEmergency: boolean;
}

export interface AccountWorkSchedulerOptions {
  readonly bus?: RuntimeEventBus | undefined;
  readonly now?: (() => number) | undefined;
  readonly tickIntervalMs?: number | undefined;
  readonly workTimeoutMs?: number | undefined;
  readonly isEmergencyStopped?: (() => boolean) | undefined;
}

interface AccountEntry {
  work: ManagedAccountWork;
  activeKind: AccountWorkKind | null;
  activeAbort: AbortController | null;
  activeTask: Promise<void> | null;
  wakes: Map<AccountWorkKind, number>;
  lastSuccessAt: number | null;
  lastError: string | null;
}

function workErrorCode(error: unknown, signal: AbortSignal): string {
  if (error instanceof Blocked) return error.code;
  if (signal.aborted && signal.reason instanceof Blocked) return signal.reason.code;
  return 'OPERATION_FAILED_PRIVATE_DIAGNOSTICS';
}

function readHandlerDue(handler: AccountWorkHandler | undefined): number | null {
  if (!handler?.nextDueAt) return null;
  const due = handler.nextDueAt();
  return typeof due === 'number' && Number.isFinite(due) ? due : null;
}

/** 统一账号作业调度核：单共享时钟 + 事件即时唤醒 + 单号互斥 + 跨号按 nextDueAt 并发派发。 */
export class AccountWorkScheduler {
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly workTimeoutMs: number;
  private readonly entries = new Map<AccountId, AccountEntry>();
  private readonly unsubscribers: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private wakeTimer: ReturnType<typeof setTimeout> | undefined;
  private wakeTimerAt: number | null = null;
  private followUpTimer: ReturnType<typeof setTimeout> | undefined;
  private tickScheduled = false;
  private emergencyStopped = false;
  private closed = false;

  constructor(private readonly options: AccountWorkSchedulerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.tickIntervalMs = Math.max(50, Math.trunc(options.tickIntervalMs ?? DEFAULT_WORK_TICK_INTERVAL_MS));
    this.workTimeoutMs = Math.max(100, Math.trunc(options.workTimeoutMs ?? DEFAULT_WORK_TIMEOUT_MS));
    this.emergencyStopped = Boolean(options.isEmergencyStopped?.());
    const bus = options.bus;
    if (bus) {
      this.unsubscribers.push(
        bus.on('inbound_persisted', event => {
          this.wake(event.accountId, 'autoReply', event.at ?? this.now());
        }),
        bus.on('emergency_changed', event => {
          this.setEmergencyStopped(event.stopped);
        }),
        bus.on('account_config_changed', event => {
          if (this.timer && this.entries.has(event.accountId) && !this.closed && !this.isPaused()) {
            this.scheduleImmediateTick();
          }
        }),
      );
    }
  }

  private isPaused(): boolean {
    return this.emergencyStopped || Boolean(this.options.isEmergencyStopped?.());
  }

  private abortAllActive(reasonCode: string): void {
    for (const entry of this.entries.values()) {
      entry.activeAbort?.abort(new Blocked(reasonCode));
    }
  }

  private scheduleImmediateTick(): void {
    if (this.closed || this.tickScheduled || this.isPaused()) return;
    this.tickScheduled = true;
    queueMicrotask(() => {
      this.tickScheduled = false;
      if (!this.closed && !this.isPaused()) {
        void this.tick(!this.timer).catch(() => {});
      }
    });
  }

  private scheduleFollowUpTick(delayMs = 0): void {
    if (this.closed || this.followUpTimer || this.isPaused()) return;
    const ms = Math.max(0, Math.trunc(delayMs));
    this.followUpTimer = setTimeout(() => {
      this.followUpTimer = undefined;
      if (!this.closed && !this.isPaused()) {
        void this.tick(!this.timer).catch(() => {});
      }
    }, ms);
    this.followUpTimer.unref?.();
  }

  private emitSchedulerUpdated(accountId?: AccountId, reason?: string): void {
    if (this.closed) return;
    this.options.bus?.emit({
      type: 'scheduler_updated',
      ...(accountId ? { accountId } : {}),
      ...(reason ? { reason } : {}),
      at: this.now(),
    });
  }

  register(work: ManagedAccountWork): void {
    if (this.closed) return;
    const existing = this.entries.get(work.accountId);
    if (existing) {
      existing.work = work;
      return;
    }
    this.entries.set(work.accountId, {
      work,
      activeKind: null,
      activeAbort: null,
      activeTask: null,
      wakes: new Map(),
      lastSuccessAt: null,
      lastError: null,
    });
  }

  unregister(accountId: AccountId): void {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    entry.activeAbort?.abort(new Blocked('ACCOUNT_UNREGISTERED'));
    entry.wakes.clear();
    this.entries.delete(accountId);
  }

  get(accountId: AccountId): ManagedAccountWork | undefined {
    return this.entries.get(accountId)?.work;
  }

  private clearWakeTimer(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
    }
    this.wakeTimerAt = null;
  }

  private clearFollowUpTimer(): void {
    if (this.followUpTimer) {
      clearTimeout(this.followUpTimer);
      this.followUpTimer = undefined;
    }
  }

  private scheduleNextWakeTimer(): void {
    if (!this.timer || this.closed || this.isPaused()) {
      this.clearWakeTimer();
      return;
    }
    const now = this.now();
    let earliest = Infinity;
    for (const entry of this.entries.values()) {
      if (entry.activeKind !== null) continue;
      for (const [kind, due] of entry.wakes) {
        const handler = entry.work.works[kind];
        if (!handler) continue;
        if (handler.canRun && !handler.canRun()) continue;
        if (Number.isFinite(due) && due > now && due < earliest) {
          earliest = due;
        }
      }
    }
    if (!Number.isFinite(earliest)) {
      this.clearWakeTimer();
      return;
    }
    const delay = Math.max(1, Math.min(earliest - now, 60_000));
    const targetAt = now + delay;
    if (this.wakeTimer && this.wakeTimerAt !== null && this.wakeTimerAt <= targetAt) return;
    this.clearWakeTimer();
    this.wakeTimerAt = targetAt;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      this.wakeTimerAt = null;
      if (!this.closed && !this.isPaused()) {
        void this.tick().catch(() => {});
      }
    }, delay);
    this.wakeTimer.unref?.();
  }

  wake(accountId: AccountId, kind: AccountWorkKind, dueAtMs = this.now()): void {
    if (this.closed) return;
    const entry = this.entries.get(accountId);
    if (!entry || !entry.work.works[kind]) return;
    const prev = entry.wakes.get(kind);
    const target = prev === undefined ? dueAtMs : Math.min(prev, dueAtMs);
    entry.wakes.set(kind, target);
    if (this.timer && target <= this.now() && !this.isPaused() && entry.activeKind === null) {
      this.scheduleImmediateTick();
      return;
    }
    this.scheduleNextWakeTimer();
  }

  setEmergencyStopped(stopped: boolean): void {
    const prev = this.emergencyStopped;
    this.emergencyStopped = stopped;
    if (stopped) {
      this.clearWakeTimer();
      this.clearFollowUpTimer();
      this.abortAllActive('EMERGENCY_STOPPED');
      if (!prev) this.emitSchedulerUpdated(undefined, 'emergency_stopped');
      return;
    }
    if (prev && !this.closed && !this.isPaused()) {
      this.emitSchedulerUpdated(undefined, 'emergency_resumed');
      this.scheduleImmediateTick();
      this.scheduleNextWakeTimer();
    }
  }

  start(intervalMs = this.tickIntervalMs): void {
    if (this.timer || this.closed) return;
    const ms = Math.max(50, Math.trunc(intervalMs));
    this.timer = setInterval(() => {
      if (!this.closed && !this.isPaused()) {
        void this.tick().catch(() => {});
      }
    }, ms);
    this.timer.unref?.();
    if (!this.isPaused()) {
      this.scheduleImmediateTick();
      this.scheduleNextWakeTimer();
    }
  }

  private pickDueWork(entry: AccountEntry, now: number, wokenOnly = false): { kind: AccountWorkKind; dueAt: number } | null {
    const dueCandidates: { kind: AccountWorkKind; dueAt: number; priorityGroup: number; rank: number }[] = [];
    for (const kind of PRIORITY_ORDER) {
      const handler = entry.work.works[kind];
      if (!handler) continue;
      if (handler.canRun && !handler.canRun()) continue;
      const wakeDue = entry.wakes.get(kind);
      if (wokenOnly && wakeDue === undefined) continue;
      const handlerDue = wokenOnly ? null : readHandlerDue(handler);
      let effectiveDue: number | null = null;
      if (wakeDue !== undefined && handlerDue !== null) effectiveDue = Math.min(wakeDue, handlerDue);
      else if (wakeDue !== undefined) effectiveDue = wakeDue;
      else if (handlerDue !== null) effectiveDue = handlerDue;
      if (effectiveDue === null || effectiveDue > now) continue;
      dueCandidates.push({
        kind,
        dueAt: effectiveDue,
        priorityGroup: kind === 'leaseRenew' || kind === 'autoReply' ? 0 : 1,
        rank: PRIORITY_RANK.get(kind) ?? 99,
      });
    }
    if (dueCandidates.length === 0) return null;
    dueCandidates.sort((a, b) =>
      (a.priorityGroup - b.priorityGroup)
      || (a.dueAt - b.dueAt)
      || (a.rank - b.rank));
    const chosen = dueCandidates[0]!;
    return { kind: chosen.kind, dueAt: chosen.dueAt };
  }

  private launchWork(entry: AccountEntry, kind: AccountWorkKind, startedAt: number): Promise<void> {
    const handler = entry.work.works[kind]!;
    const wakeAt = entry.wakes.get(kind);
    if (wakeAt !== undefined && wakeAt <= startedAt) entry.wakes.delete(kind);

    const abort = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (TIMED_WORK_KINDS.has(kind)) {
      timeoutId = setTimeout(() => {
        abort.abort(new Blocked('WORK_TIMEOUT'));
      }, this.workTimeoutMs);
      timeoutId.unref?.();
    }

    entry.activeKind = kind;
    entry.activeAbort = abort;
    let workResult: void | AccountWorkResult | undefined;
    const task = Promise.resolve().then(async () => {
      if (this.closed || this.isPaused() || abort.signal.aborted) return;
      workResult = await handler.run(abort.signal);
    }).then(
      () => {
        if (!abort.signal.aborted) {
          if (PULSE_STATUS_KINDS.has(kind)) {
            entry.lastSuccessAt = this.now();
            entry.lastError = null;
          }
          const nextWakeAtMs = workResult && typeof workResult === 'object' ? workResult.nextWakeAtMs : undefined;
          if (typeof nextWakeAtMs === 'number' && Number.isFinite(nextWakeAtMs)) {
            const finishedAt = this.now();
            // 同一作业在刚结束时若返回已过期唤醒时间戳，至少让出 20ms 宏任务窗口，防止微任务/零延时饿死 I/O。
            const guardedTarget = nextWakeAtMs <= finishedAt ? finishedAt + 20 : nextWakeAtMs;
            const prev = entry.wakes.get(kind);
            const target = prev === undefined ? guardedTarget : Math.min(prev, guardedTarget);
            entry.wakes.set(kind, target);
          }
          try {
            entry.work.onStateChanged?.(kind, null);
          } catch {
            // Isolate callback errors.
          }
        }
      },
      error => {
        const code = workErrorCode(error, abort.signal);
        entry.lastError = code;
        try {
          entry.work.onStateChanged?.(kind, code);
        } catch {
          // Isolate callback errors.
        }
      },
    ).finally(() => {
      if (timeoutId) clearTimeout(timeoutId);
      if (entry.activeTask === task) {
        entry.activeKind = null;
        entry.activeAbort = null;
        entry.activeTask = null;
      }
      this.emitSchedulerUpdated(entry.work.accountId, `work_${kind}_finished`);
      if (this.timer && !this.closed && !this.isPaused() && this.entries.get(entry.work.accountId) === entry) {
        const now = this.now();
        const immediateDues = [...entry.wakes.values()].filter(due => due <= now);
        if (immediateDues.length > 0) {
          this.scheduleFollowUpTick(0);
        }
        this.scheduleNextWakeTimer();
      }
    });

    entry.activeTask = task;
    return task;
  }

  async tick(wokenOnly = false): Promise<void> {
    if (this.closed) return;
    if (this.isPaused()) {
      this.abortAllActive('EMERGENCY_STOPPED');
      return;
    }
    const now = this.now();
    const ready: { entry: AccountEntry; kind: AccountWorkKind; dueAt: number }[] = [];
    for (const entry of this.entries.values()) {
      if (entry.activeKind !== null) continue;
      const picked = this.pickDueWork(entry, now, wokenOnly);
      if (picked) ready.push({ entry, kind: picked.kind, dueAt: picked.dueAt });
    }
    if (ready.length === 0) return;
    ready.sort((a, b) => (a.dueAt - b.dueAt) || a.entry.work.accountId.localeCompare(b.entry.work.accountId));
    const tasks = ready.map(item => this.launchWork(item.entry, item.kind, now));
    await Promise.allSettled(tasks);
  }

  private hasDueWake(): boolean {
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (entry.activeKind !== null) continue;
      for (const [kind, due] of entry.wakes) {
        const handler = entry.work.works[kind];
        if (!handler || due > now) continue;
        if (!handler.canRun || handler.canRun()) return true;
      }
    }
    return false;
  }

  async drain(): Promise<void> {
    while (true) {
      const active = [...this.entries.values()]
        .map(entry => entry.activeTask)
        .filter((task): task is Promise<void> => task !== null);
      if (active.length > 0) {
        await Promise.allSettled(active);
        continue;
      }
      if (this.tickScheduled) {
        await new Promise<void>(resolve => queueMicrotask(resolve));
        continue;
      }
      if (this.followUpTimer && !this.closed && !this.isPaused()) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        continue;
      }
      if (!this.timer && !this.closed && !this.isPaused() && this.hasDueWake()) {
        await this.tick(true);
        continue;
      }
      return;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearWakeTimer();
    this.clearFollowUpTimer();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    while (this.unsubscribers.length > 0) {
      this.unsubscribers.pop()!();
    }
    this.abortAllActive('CLIENT_CLOSING');
    await this.drain();
    this.entries.clear();
  }

  snapshot(): AccountWorkSchedulerSnapshot {
    const accounts: AccountPulseSnapshot[] = [];
    let activeCount = 0;
    for (const entry of [...this.entries.values()].sort((a, b) => a.work.accountId.localeCompare(b.work.accountId))) {
      if (entry.activeKind !== null) activeCount += 1;
      let dynamic: Partial<Omit<AccountPulseSnapshot, 'accountId' | 'platformId' | 'transport' | 'activeWork'>> | undefined;
      try {
        dynamic = entry.work.getPulseState?.();
      } catch {
        dynamic = undefined;
      }
      const nextDueCandidates: number[] = [];
      for (const kind of PRIORITY_ORDER) {
        const handlerDue = readHandlerDue(entry.work.works[kind]);
        if (handlerDue !== null) nextDueCandidates.push(handlerDue);
        const wakeDue = entry.wakes.get(kind);
        if (wakeDue !== undefined && Number.isFinite(wakeDue)) nextDueCandidates.push(wakeDue);
      }
      const computedNextPollAt = nextDueCandidates.length > 0 ? Math.min(...nextDueCandidates) : null;
      accounts.push({
        accountId: entry.work.accountId,
        platformId: entry.work.platformId,
        transport: entry.work.transport,
        effectiveTier: dynamic?.effectiveTier !== undefined ? dynamic.effectiveTier : (entry.work.effectiveTier ?? null),
        configuredTier: dynamic?.configuredTier !== undefined ? dynamic.configuredTier : (entry.work.configuredTier ?? null),
        hibernating: dynamic?.hibernating ?? entry.work.hibernating ?? false,
        activeWork: entry.activeKind,
        lastSuccessAt: dynamic?.lastSuccessAt !== undefined ? dynamic.lastSuccessAt : entry.lastSuccessAt,
        nextPollAt: dynamic?.nextPollAt !== undefined ? dynamic.nextPollAt : computedNextPollAt,
        lastError: dynamic?.lastError !== undefined ? dynamic.lastError : entry.lastError,
        autoReplyReady: dynamic?.autoReplyReady ?? entry.work.autoReplyReady ?? false,
        ...(dynamic?.autoReplyActive !== undefined ? { autoReplyActive: dynamic.autoReplyActive } : {}),
      });
    }
    return {
      accounts,
      activeCount,
      pausedByEmergency: this.isPaused(),
    };
  }
}

export function hasPendingAutoReplyWork(store: EventStore, mediaRoot?: string): boolean {
  const { db, accountId } = store;
  if (
    db.prepare(`SELECT 1 FROM inbound_events e WHERE e.account_id=? AND e.status='AWAITING_DRAFT'
      AND NOT EXISTS(SELECT 1 FROM automation_jobs j WHERE j.event_id=e.id)
      AND NOT EXISTS(SELECT 1 FROM reply_drafts d WHERE d.event_id=e.id)
      AND NOT EXISTS(SELECT 1 FROM send_intents i WHERE i.event_id=e.id) LIMIT 1`).get(accountId)
    || db.prepare(`SELECT 1 FROM automation_jobs j JOIN inbound_events e ON e.id=j.event_id
      WHERE e.account_id=? AND j.state='PREPARING' LIMIT 1`).get(accountId)
    || db.prepare(`SELECT 1 FROM automation_jobs j JOIN inbound_events e ON e.id=j.event_id
      WHERE e.account_id=? AND j.state='REVIEW' AND j.draft_version=0
      AND j.reason IN ('COMMENT_REPLY_ROOT_NOT_UNIQUE','DM_CONTENT_UNVERIFIED','OBSERVATION_DM_CONTENT_DOM_NOT_READY','COMMENT_ROOT_CONTEXT_REQUIRED','COMMENT_THREAD_CONTEXT_UNVERIFIED','SECURITY_CHANNEL_HELD')
      AND NOT EXISTS(SELECT 1 FROM grant_reservations r WHERE r.job_key=j.event_id)
      AND NOT EXISTS(SELECT 1 FROM audit_events a WHERE a.event_type='AUTO_QUALIFICATION_RESUMED' AND a.entity_id=j.event_id)
      AND NOT EXISTS(SELECT 1 FROM send_intents i WHERE i.event_id=j.event_id) LIMIT 1`).get(accountId)
  ) {
    return true;
  }
  try {
    if (!new AccountAiFeaturesStore(db, accountId).get().visionEnabled) return false;
    const ownId = store.accountOwnId();
    const candidates = db.prepare(`SELECT e.id,e.payload,e.binding,e.status FROM inbound_events e
      WHERE e.account_id=? AND e.status='MANUAL_REVIEW' AND e.channel='DIRECT_MESSAGE'
      AND NOT EXISTS(SELECT 1 FROM automation_jobs j WHERE j.event_id=e.id)
      AND NOT EXISTS(SELECT 1 FROM reply_drafts d WHERE d.event_id=e.id)
      AND NOT EXISTS(SELECT 1 FROM send_intents i WHERE i.event_id=e.id) ORDER BY e.rowid DESC`).all(accountId) as EventRow[];
    if (candidates.length === 0) return false;
    const previews = mediaRoot && ownId ? new MessagePreviewStore(resolveMediaStoreRoot(store, mediaRoot)) : null;
    for (const row of candidates) {
      const event = decodeEventRow(row, accountId);
      if (!isManualMediaCandidate(event.payload) || event.payload.contentType !== 'IMAGE') continue;
      if (!previews || !ownId) return true;
      if (previews.list(event.payload, ownId).some(item => item.state === 'READY' && item.previewId)) return true;
    }
  } catch {
    // Missing optional feature/preview tables in minimal schemas means no ready vision DM work.
  }
  return false;
}

export function isAccountAutoReplyReady(options: {
  readonly store: EventStore;
  readonly automation: AutomationStore | null;
  readonly models: ModelProviderController | null;
  readonly keyPresent: boolean;
  readonly modelId: string;
  readonly calibrated?: boolean | undefined;
}): boolean {
  if (options.calibrated === false || !options.automation || !options.models) return false;
  try {
    const grant = options.models.guard.eligibleGrant('AUTO_REPLY');
    if (!grant || grant.scope.model !== options.modelId) return false;
    if (!options.automation.allowance(grant.version, 'SEND')) return false;
    const allowFaqDirect = Boolean(loadEffectivePipelineConfig(options.store).handoff?.exactFaqDirectReply);
    const hasModel = options.automation.allowance(grant.version, 'MODEL') && options.keyPresent;
    return hasModel || allowFaqDirect;
  } catch {
    return false;
  }
}

export async function runAccountAutoReplyTurn(options: {
  readonly store: EventStore;
  readonly authority: WorkbenchAuthority;
  readonly automation: AutomationStore;
  readonly browser: PlatformConnector;
  readonly models: ModelProviderController | null;
  readonly provider: DeepSeekProvider;
  readonly humanReplies: HumanReplyWorkflow;
  readonly modelPending: Set<string>;
  readonly automaticSignal: AbortSignal;
  readonly modelSignal: AbortSignal;
  readonly isClosing: () => boolean;
  readonly keyPresent: boolean;
  readonly settings: () => AiSettings;
  readonly knowledgeContext: (event: import('../core/contracts.js').InboundEvent, queryText?: string) => import('../knowledge/contracts.js').ReplyKnowledgeContext | null;
  readonly updated: () => void;
  readonly stop: (code: string) => void;
  readonly beforeWork?: () => void;
  readonly statusUpdated: () => void;
  readonly modelGate?: ModelConcurrencyGate | undefined;
  readonly platformStagger?: PlatformAutoSendStagger | undefined;
  readonly activePlatformAccountCount?: (() => number) | undefined;
}): Promise<AccountWorkResult | undefined> {
  const result = await runServiceAutomaticReply({
    ...buildAccountAutoReplyHost(options),
    ...(options.modelGate ? { modelGate: options.modelGate } : {}),
    ...(options.platformStagger ? { platformStagger: options.platformStagger } : {}),
    ...(options.activePlatformAccountCount ? { activePlatformAccountCount: options.activePlatformAccountCount } : {}),
  });
  return {
    processed: result.processed,
    ...(result.nextWakeAtMs !== null ? { nextWakeAtMs: result.nextWakeAtMs } : {}),
  };
}

export async function observeSourceWithProgress(options: {
  readonly store: EventStore;
  readonly connector: PlatformConnector;
  readonly source: 'dm' | 'works';
  readonly intervalMs: number;
  readonly signal: AbortSignal;
  readonly stopSignal: AbortSignal;
  readonly now: () => number;
  readonly isClosing: () => boolean;
  readonly progressStore?: AccountCollectionProgressStore | undefined;
  readonly bus?: RuntimeEventBus | undefined;
  readonly busSource?: 'dm' | 'works' | 'official_sync' | undefined;
  readonly track?: <T>(task: Promise<T>) => Promise<T>;
  readonly onUpdated: () => void;
}): Promise<string[]> {
  const startedAt = options.now();
  const track = options.track ?? (<T>(p: Promise<T>) => p);
  const progressSource: AccountCollectionSource = options.busSource === 'official_sync' ? 'official_sync' : options.source;
  const eventSource = options.busSource ?? options.source;
  try {
    const result = await track(
      options.connector.observe(options.store, options.source, AbortSignal.any([options.signal, options.stopSignal])),
    );
    const finishedAt = options.now();
    options.progressStore?.recordSuccess(options.store.accountId, progressSource, {
      intervalMs: options.intervalMs,
      elapsedMs: Math.max(0, finishedAt - startedAt),
      now: finishedAt,
    });
    options.onUpdated();
    const eventIds = Array.isArray(result?.newEventIds) ? result.newEventIds : [];
    if (eventIds.length > 0) {
      options.bus?.emit({
        type: 'inbound_persisted',
        accountId: options.store.accountId,
        eventIds,
        source: eventSource,
        at: finishedAt,
      });
    }
    return eventIds;
  } catch (error) {
    const finishedAt = options.now();
    const elapsedMs = Math.max(0, finishedAt - startedAt);
    if (options.signal.aborted || options.stopSignal.aborted || options.isClosing() || isEmergencyStopped(options.store)) {
      options.progressStore?.recordCancelled(options.store.accountId, progressSource, {
        intervalMs: options.intervalMs,
        elapsedMs,
        now: finishedAt,
      });
    } else {
      options.progressStore?.recordFailure(options.store.accountId, progressSource, {
        error: clientError(error),
        intervalMs: options.intervalMs,
        elapsedMs,
        now: finishedAt,
      });
    }
    throw error;
  }
}

export function resolveWebAccountTiers(
  store: EventStore,
  runtimeRoot: string,
  now: () => number,
  slotScheduler?: BrowserSlotScheduler,
): { configured: AccountResourceTier | null; effective: AccountResourceTier } {
  const configured = new ResourceTierStore(store.db, now).get(store.accountId)?.tier ?? null;
  const slotTier = slotScheduler?.getSlot(store.accountId)?.tier;
  if (slotTier) return { configured, effective: slotTier };
  if (configured) return { configured, effective: configured };
  if (store.db.pragma('user_version', { simple: true }) === 4) {
    const accounts = new AccountStore(store.db, now, runtimeRoot).listAccounts();
    const c = readAccountCollectionConfig(store.db, store.accountId);
    const intervals = c ? [...(c.comments ? [c.commentIntervalMs] : []), ...(c.inbox ? [c.dmIntervalMs] : [])] : [];
    const minMs = intervals.length > 0 ? Math.min(...intervals) : 0;
    const highFreq = minMs > 0 && minMs < MIN_ROTATING_INTERVAL_MS ? new Set([store.accountId]) : undefined;
    const resolved = resolveEffectiveResourceTiers(accounts, new Map(), highFreq);
    const tier = resolved.get(store.accountId);
    if (tier) return { configured, effective: tier };
    return { configured, effective: accounts.length <= RESIDENT_AUTO_THRESHOLD ? 'RESIDENT' : 'ROTATING' };
  }
  return { configured, effective: isWebBrowserAccount({ platform: 'douyin', connector: 'douyin' }) ? 'RESIDENT' : 'ROTATING' };
}

export function computeWebCollectNextDueAt(
  store: EventStore,
  slotScheduler: BrowserSlotScheduler | undefined,
  progressStore: AccountCollectionProgressStore | undefined,
): number | null {
  const accountId = store.accountId;
  const cfg = readAccountCollectionConfig(store.db, accountId);
  const enabled: ('dm' | 'works')[] = cfg
    ? [...(cfg.inbox ? ['dm' as const] : []), ...(cfg.comments ? ['works' as const] : [])]
    : [];
  if (enabled.length === 0) return null;
  const slotDue = slotScheduler?.getSlot(accountId) ? slotScheduler.collectionDueAt(accountId) : 0;
  if (slotDue === null) return null;
  if (slotDue > 0) return slotDue;
  const persisted = enabled.map(s => progressStore?.get(accountId, s) ?? null);
  if (persisted.every((item): item is NonNullable<typeof item> => item !== null)) {
    return Math.min(...persisted.map(item => item.nextAt));
  }
  return 0;
}

export function computeWebVerifyNextDueAt(
  store: EventStore,
  now: number,
  lastFollowupVerifyAt: number,
): number | null {
  const { db, accountId } = store;
  const row = db.prepare(`SELECT MIN(j.next_at) FROM verification_jobs j JOIN inbound_events e ON e.id=j.event_id
    WHERE e.account_id=? AND j.state='PENDING' AND j.attempts<2 AND j.deadline>?`).pluck().get(accountId, now) as number | null;
  if (typeof row === 'number' && Number.isFinite(row)) return row;
  if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='human_reply_turns'").get()
    && db.prepare(`SELECT 1 FROM human_reply_turns t JOIN inbound_events e ON e.id=t.event_id
      WHERE e.account_id=? AND t.status='UNCERTAIN' AND t.intent_id IS NOT NULL LIMIT 1`).get(accountId)) {
    return lastFollowupVerifyAt + 5_000;
  }
  return null;
}

export function buildWebAccountPulseState(options: {
  readonly store: EventStore;
  readonly runtimeRoot: string;
  readonly now: () => number;
  readonly slotScheduler?: BrowserSlotScheduler | undefined;
  readonly slotHooksStatus?: (() => { hibernating: boolean; nextPollAt: number | null } | null) | undefined;
  readonly progressStore?: AccountCollectionProgressStore | undefined;
  readonly autoReplyReady: boolean;
}): Partial<Omit<AccountPulseSnapshot, 'accountId' | 'platformId' | 'transport' | 'activeWork'>> {
  const { configured, effective } = resolveWebAccountTiers(options.store, options.runtimeRoot, options.now, options.slotScheduler);
  const slotStatus = options.slotScheduler?.statusFor(options.store.accountId) ?? options.slotHooksStatus?.() ?? null;
  const records = options.progressStore?.listByAccount(options.store.accountId) ?? [];
  const successes = records.map(r => r.lastSuccess).filter((v): v is number => typeof v === 'number');
  const errors = records.map(r => r.lastError).filter((v): v is string => typeof v === 'string' && v.length > 0);
  return {
    effectiveTier: effective,
    configuredTier: configured,
    hibernating: slotStatus?.hibernating ?? false,
    ...(successes.length > 0 ? { lastSuccessAt: Math.max(...successes) } : {}),
    nextPollAt: slotStatus?.nextPollAt ?? computeWebCollectNextDueAt(options.store, options.slotScheduler, options.progressStore),
    ...(errors.length > 0 ? { lastError: errors[0]! } : {}),
    autoReplyReady: options.autoReplyReady,
  };
}

export function resolveSharedModelState(shared: SharedMockModels, modelRoute: ModelProviderController['guard'] | null, modelBusy: boolean, recovering: boolean) {
  return {
    ...shared.state,
    recovering,
    modelBusy,
    modelRoute,
  };
}
