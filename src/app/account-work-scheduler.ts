import type { AccountId, PlatformTransport } from '../contracts/account.js';
import { Blocked } from '../core/contracts.js';
import type { ResourceTier } from '../storage/resource-tier-store.js';
import type { RuntimeEventBus } from './runtime-event-bus.js';

export type AccountWorkKind = 'collect' | 'autoReply' | 'verify' | 'keepalive' | 'leaseRenew';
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

export interface AccountPulseSnapshot {
  readonly accountId: AccountId;
  readonly platformId: string;
  readonly transport: PlatformTransport;
  readonly effectiveTier: ResourceTier | null;
  readonly configuredTier: ResourceTier | null;
  readonly hibernating: boolean;
  readonly activeWork: AccountWorkKind | null;
  readonly lastSuccessAt: number | null;
  readonly nextPollAt: number | null;
  readonly lastError: string | null;
  readonly autoReplyReady: boolean;
}

export interface AccountWorkHandler {
  /** 下一次计划到期时间戳 (ms)；返回 null 或 Infinity 表示无定时计划（仅事件唤醒）。 */
  readonly nextDueAt?: (() => number | null) | undefined;
  /** 可选前置许可判断（如关闭中、登录恢复中或无待处理队列时返回 false）。 */
  readonly canRun?: (() => boolean) | undefined;
  readonly run: (signal: AbortSignal) => Promise<void>;
}

export interface ManagedAccountWork {
  readonly accountId: AccountId;
  readonly platformId: string;
  readonly transport: PlatformTransport;
  readonly effectiveTier?: ResourceTier | null | undefined;
  readonly configuredTier?: ResourceTier | null | undefined;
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
          if (this.entries.has(event.accountId) && !this.closed && !this.isPaused()) {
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
        void this.tick().catch(() => {});
      }
    });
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

  wake(accountId: AccountId, kind: AccountWorkKind, dueAtMs = this.now()): void {
    if (this.closed) return;
    const entry = this.entries.get(accountId);
    if (!entry || !entry.work.works[kind]) return;
    const prev = entry.wakes.get(kind);
    const target = prev === undefined ? dueAtMs : Math.min(prev, dueAtMs);
    entry.wakes.set(kind, target);
    if (target <= this.now() && !this.isPaused() && entry.activeKind === null) {
      this.scheduleImmediateTick();
    }
  }

  setEmergencyStopped(stopped: boolean): void {
    const prev = this.emergencyStopped;
    this.emergencyStopped = stopped;
    if (stopped) {
      this.abortAllActive('EMERGENCY_STOPPED');
      if (!prev) this.emitSchedulerUpdated(undefined, 'emergency_stopped');
      return;
    }
    if (prev && !this.closed && !this.isPaused()) {
      this.emitSchedulerUpdated(undefined, 'emergency_resumed');
      this.scheduleImmediateTick();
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
    if (!this.isPaused()) this.scheduleImmediateTick();
  }

  private pickDueWork(entry: AccountEntry, now: number): { kind: AccountWorkKind; dueAt: number } | null {
    const dueCandidates: { kind: AccountWorkKind; dueAt: number; priorityGroup: number; rank: number }[] = [];
    for (const kind of PRIORITY_ORDER) {
      const handler = entry.work.works[kind];
      if (!handler) continue;
      if (handler.canRun && !handler.canRun()) continue;
      const wakeDue = entry.wakes.get(kind);
      const handlerDue = readHandlerDue(handler);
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
    const task = Promise.resolve().then(async () => {
      if (this.closed || this.isPaused() || abort.signal.aborted) return;
      await handler.run(abort.signal);
    }).then(
      () => {
        if (!abort.signal.aborted) {
          if (PULSE_STATUS_KINDS.has(kind)) {
            entry.lastSuccessAt = this.now();
            entry.lastError = null;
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
      if (!this.closed && !this.isPaused() && this.entries.get(entry.work.accountId) === entry) {
        const hasImmediateWake = [...entry.wakes.values()].some(due => due <= this.now());
        if (hasImmediateWake) this.scheduleImmediateTick();
      }
    });

    entry.activeTask = task;
    return task;
  }

  async tick(): Promise<void> {
    if (this.closed) return;
    if (this.isPaused()) {
      this.abortAllActive('EMERGENCY_STOPPED');
      return;
    }
    const now = this.now();
    const ready: { entry: AccountEntry; kind: AccountWorkKind; dueAt: number }[] = [];
    for (const entry of this.entries.values()) {
      if (entry.activeKind !== null) continue;
      const picked = this.pickDueWork(entry, now);
      if (picked) ready.push({ entry, kind: picked.kind, dueAt: picked.dueAt });
    }
    if (ready.length === 0) return;
    ready.sort((a, b) => (a.dueAt - b.dueAt) || a.entry.work.accountId.localeCompare(b.entry.work.accountId));
    const tasks = ready.map(item => this.launchWork(item.entry, item.kind, now));
    await Promise.allSettled(tasks);
  }

  async drain(): Promise<void> {
    while (true) {
      const active = [...this.entries.values()]
        .map(entry => entry.activeTask)
        .filter((task): task is Promise<void> => task !== null);
      if (active.length === 0) return;
      await Promise.allSettled(active);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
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
      });
    }
    return {
      accounts,
      activeCount,
      pausedByEmergency: this.isPaused(),
    };
  }
}
