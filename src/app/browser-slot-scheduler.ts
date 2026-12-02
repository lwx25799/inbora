import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import os from 'node:os';
import { dirname } from 'node:path';
import { DOUYIN_PLATFORM_ID, isWebBrowserPlatform, type AccountId } from '../contracts/account.js';
import type { BrowserStatus } from '../contracts/browser-resources.js';
import { Blocked } from '../core/contracts.js';
import { shouldStopGlobally, type EmergencySource } from '../core/emergency-stop.js';
import type { CollectionSource, PlatformConnector } from '../platform/platform-connector.js';
import { AccountStore } from '../storage/account-store.js';
import { isEmergencyStopped, onEmergencyStop, recordEmergencyStop } from '../storage/emergency-stop.js';
import {
  DEFAULT_MAX_IDLE_MS, hasAccountPendingSendOrDraft, readAccountCollectionConfig, RESIDENT_AUTO_THRESHOLD,
  ResourceTierStore, resolveEffectiveResourceTiers, type ResourceTier,
} from '../storage/resource-tier-store.js';
import { holdSecurityChannel } from '../storage/security-holds.js';
import type { EventStore } from '../storage/store.js';
import { readAccountHolds } from './isolated-douyin-connector.js';
import type { WebAccountRuntime } from './web-account-runtime.js';

export { RESIDENT_AUTO_THRESHOLD };
export const DEFAULT_MAX_ROTATING_SLOTS = 2;
export const MEMORY_PRESSURE_SLOT_CAP = 1;
export const MIN_RESIDENT_MS = 90_000;
export const MIN_ROTATING_INTERVAL_MS = 120_000;
export const SLOT_TURN_TIMEOUT_MS = 45_000;
export const SLOT_ACQUIRE_TIMEOUT_MS = 45_000;
const MAX_BACKOFF_MS = 3_600_000;
const defaultMemoryPressure = () => {
  try {
    return os.freemem() < 1_073_741_824;
  } catch {
    return false;
  }
};
const nextBackoffMs = (pollMs: number, failures: number) =>
  Math.min(MAX_BACKOFF_MS, Math.max(pollMs, MIN_ROTATING_INTERVAL_MS) * 2 ** Math.min(Math.max(failures, 1) - 1, 5));
const isRotatingManaged = (slot: ManagedWebSlot) =>
  slot.tier === 'ROTATING' && (slot.pollIntervalMs() === 0 || slot.pollIntervalMs() >= MIN_ROTATING_INTERVAL_MS);
export const canHibernateSlot = (slot: ManagedWebSlot): boolean => isRotatingManaged(slot);
export const canCollectSlot = (slot: ManagedWebSlot): boolean => slot.pollIntervalMs() > 0;
export type SlotAcquirePriority = 'interactive' | 'background';

interface SourcePollState { nextPollAt: number | null; lastSuccessAt: number | null; failures: number }
type WebSlotSourceStates = Record<CollectionSource, SourcePollState> & { sawContextClosed: boolean };
const webSlotStates = new WeakMap<ManagedWebSlot, WebSlotSourceStates>();
interface EmergencyHook {
  attach: () => void;
  detach: (clearExtras?: boolean) => void;
  syncStore: (accountId: AccountId, store?: EventStore) => void;
}
const emergencyHooks = new WeakMap<BrowserSlotScheduler, EmergencyHook>();

class SourceTurnError extends Blocked {
  constructor(
    code: string,
    readonly emergencySource: EmergencySource,
    readonly sourceBackedOff: boolean,
  ) {
    super(code);
  }
}

export interface ManagedWebSlot {
  readonly accountId: AccountId;
  readonly platformId: string;
  readonly connector: PlatformConnector;
  readonly tier: ResourceTier;
  readonly maxIdleMs: number;
  isIdle(): boolean;
  hasUnsavedHumanDraft(): Promise<boolean>;
  pollIntervalMs(): number;
  nextDueAt(): number;
  hasInFlightIntent(): boolean;
  hasSecurityHold?: (() => boolean) | undefined;
  recordSecurityHold?: ((code: string, source: EmergencySource) => void) | undefined;
  runScheduledTurn(signal: AbortSignal, onOpened?: (reopened?: boolean) => void): Promise<void>;
  onWakeFailed(code: string): void;
  adoptStateFrom?: ((prev: ManagedWebSlot) => void) | undefined;
}

export interface BrowserSlotSchedulerOptions {
  readonly now?: (() => number) | undefined;
  readonly maxRotatingSlots?: number | undefined;
  readonly getMemoryPressure?: (() => boolean) | undefined;
  readonly isEmergencyStopped?: (() => boolean) | undefined;
  readonly onUpdated?: ((accountId: AccountId) => void) | undefined;
  readonly onGlobalStop?: ((code: string, accountId: AccountId, source?: EmergencySource) => void) | undefined;
  readonly turnTimeoutMs?: number | undefined;
  readonly acquireTimeoutMs?: number | undefined;
  readonly collectResidentSlots?: boolean | undefined;
}

export interface SlotSchedulerSummary { readonly activeResidentCount: number; readonly activeRotatingSlots: number; readonly hibernatingCount: number }
export interface SlotRuntimeStatus { readonly hibernating: boolean; readonly nextPollAt: number | null }

interface SlotEntry {
  slot: ManagedWebSlot;
  openedAt: number | null;
  openedEpoch: number | null;
  lastActiveAt: number | null;
  hibernating: boolean;
  wakingFromHibernation: boolean;
  turning: boolean;
  closing: boolean;
  activeLeases: number;
  pendingResidentReopen: boolean;
  failures: number;
  retryAt: number;
  abort?: AbortController | undefined;
}

interface AcquireWaiter {
  readonly accountId: AccountId;
  readonly priority: SlotAcquirePriority;
  readonly allowDuringEmergency: boolean;
  readonly seq: number;
  readonly signal?: AbortSignal | undefined;
  readonly onAbort?: (() => void) | undefined;
  readonly timeoutId: ReturnType<typeof setTimeout>;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
}

/** 同步账号浏览器当前开启状态与 ownerEpoch，避免沿用已重开实例的旧计时。 */
function syncEntryOpenState(entry: SlotEntry, now: number, openedAtOverride?: number, forceReset = false): void {
  const id = entry.slot.connector.resourceIdentity();
  if (id.open) {
    if (forceReset || entry.openedAt === null || entry.openedEpoch !== id.epoch) {
      const ts = openedAtOverride ?? now;
      entry.openedAt = ts;
      entry.openedEpoch = id.epoch;
      entry.lastActiveAt = Math.max(entry.lastActiveAt ?? 0, ts);
    }
    entry.hibernating = false;
    entry.pendingResidentReopen = false;
  } else if (!entry.turning && !entry.closing) {
    entry.openedAt = null;
    entry.openedEpoch = null;
  }
}

/** 多网页账号冷热休眠与公平轮转槽位调度器。 */
export class BrowserSlotScheduler {
  private readonly now: () => number;
  private readonly maxRotatingSlots: number;
  private readonly turnTimeoutMs: number;
  private readonly acquireTimeoutMs: number;
  private getMemoryPressure: () => boolean;
  private readonly entries = new Map<AccountId, SlotEntry>();
  private readonly waitQueue: AcquireWaiter[] = [];
  private waiterSeq = 0;
  private drainingQueue = false;
  private drainPending = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: Promise<void> | null = null;
  private startingTick = false;
  private beforeTickSync: (() => void) | undefined;
  private emergencyStopped = false;
  private closed = false;

  constructor(private readonly options: BrowserSlotSchedulerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxRotatingSlots = Math.max(1, options.maxRotatingSlots ?? DEFAULT_MAX_ROTATING_SLOTS);
    this.turnTimeoutMs = Math.max(100, Math.trunc(options.turnTimeoutMs ?? SLOT_TURN_TIMEOUT_MS));
    this.acquireTimeoutMs = Math.max(100, Math.trunc(options.acquireTimeoutMs ?? SLOT_ACQUIRE_TIMEOUT_MS));
    this.getMemoryPressure = options.getMemoryPressure ?? defaultMemoryPressure;
  }

  private isStopped(): boolean { return this.emergencyStopped || Boolean(this.options.isEmergencyStopped?.()); }
  private abortActive(): void { for (const entry of this.entries.values()) entry.abort?.abort(); }
  private currentRotatingCap(): number {
    let underPressure = false;
    try { underPressure = Boolean(this.getMemoryPressure()); } catch { underPressure = false; }
    return underPressure ? MEMORY_PRESSURE_SLOT_CAP : this.maxRotatingSlots;
  }
  private isOccupyingRotating(entry: SlotEntry): boolean {
    return isRotatingManaged(entry.slot) && (entry.activeLeases > 0 || entry.turning || entry.slot.connector.resourceIdentity().open);
  }
  private occupiedRotatingCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (this.isOccupyingRotating(entry)) count += 1;
    return count;
  }
  private settleWaiter(waiter: AcquireWaiter, outcome: { lease: () => void } | { error: unknown }): void {
    if (waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timeoutId);
    if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort);
    const idx = this.waitQueue.indexOf(waiter);
    if (idx >= 0) this.waitQueue.splice(idx, 1);
    if ('lease' in outcome) waiter.resolve(outcome.lease);
    else waiter.reject(outcome.error);
  }
  private rejectWaiters(errorCode: string, accountId?: AccountId, keepEmergencyInteractive = false): void {
    for (const waiter of [...this.waitQueue]) {
      if (keepEmergencyInteractive && waiter.allowDuringEmergency) continue;
      if (accountId === undefined || waiter.accountId === accountId) {
        this.settleWaiter(waiter, { error: new Blocked(errorCode) });
      }
    }
  }
  private createLease(entry: SlotEntry): () => void {
    entry.activeLeases += 1;
    entry.lastActiveAt = this.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.entries.get(entry.slot.accountId) === entry) {
        entry.activeLeases = Math.max(0, entry.activeLeases - 1);
        entry.lastActiveAt = this.now();
      }
      void this.drainAcquireQueue().catch(() => {});
    };
  }
  private triggerGlobalStop(code: string, accountId: AccountId, source: EmergencySource = 'CONNECTION'): void {
    this.entries.get(accountId)?.slot.recordSecurityHold?.(code, source);
    this.emergencyStopped = true;
    this.abortActive();
    this.rejectWaiters('EMERGENCY_STOPPED', undefined, true);
    this.options.onGlobalStop?.(code, accountId, source);
  }

  getSlot(accountId: AccountId): ManagedWebSlot | undefined { return this.entries.get(accountId)?.slot; }
  isBusy(accountId: AccountId): boolean { const e = this.entries.get(accountId); return Boolean(e && (e.turning || e.closing || e.activeLeases > 0)); }
  registeredIds(): AccountId[] { return [...this.entries.keys()]; }
  setBeforeTickSync(sync: (() => void) | undefined): void { this.beforeTickSync = sync; }
  wakeAcquireQueue(): void { if (!this.closed) void this.drainAcquireQueue().catch(() => {}); }
  setMemoryPressureProvider(provider: (() => boolean) | undefined): void { this.getMemoryPressure = provider ?? defaultMemoryPressure; }
  setEmergencyStopped(stopped: boolean): void {
    this.emergencyStopped = stopped;
    if (stopped) { this.abortActive(); this.rejectWaiters('EMERGENCY_STOPPED', undefined, true); }
    else void this.drainAcquireQueue().catch(() => {});
  }

  register(slot: ManagedWebSlot): void {
    const prev = this.entries.get(slot.accountId), id = slot.connector.resourceIdentity();
    if (prev) {
      const sameConnector = prev.slot.connector === slot.connector;
      if (sameConnector) slot.adoptStateFrom?.(prev.slot);
      else {
        prev.openedAt = null; prev.openedEpoch = null; prev.lastActiveAt = null;
        prev.hibernating = false; prev.wakingFromHibernation = false; prev.closing = false;
        prev.pendingResidentReopen = false; prev.failures = 0; prev.retryAt = 0;
      }
      const wasHibernatingOrClosing = prev.hibernating || prev.closing || prev.wakingFromHibernation;
      prev.slot = slot;
      if (slot.tier === 'ROTATING') prev.pendingResidentReopen = false;
      syncEntryOpenState(prev, this.now());
      if (!id.open && slot.tier === 'RESIDENT') {
        prev.hibernating = false;
        if (wasHibernatingOrClosing) prev.pendingResidentReopen = true;
      }
      if (prev.pendingResidentReopen && this.timer && !this.closed && !this.isStopped()) {
        void this.tick().catch(() => {});
      }
      void this.drainAcquireQueue().catch(() => {});
      return;
    }
    const openedAt = id.open ? this.now() : null;
    this.entries.set(slot.accountId, {
      slot, openedAt, openedEpoch: id.open ? id.epoch : null, lastActiveAt: openedAt,
      hibernating: false, wakingFromHibernation: false, turning: false, closing: false,
      activeLeases: 0, pendingResidentReopen: false, failures: 0, retryAt: 0,
    });
  }

  unregister(accountId: AccountId): void {
    emergencyHooks.get(this)?.syncStore(accountId);
    const entry = this.entries.get(accountId);
    if (entry) { entry.abort?.abort(); this.entries.delete(accountId); }
    this.rejectWaiters('SLOT_UNREGISTERED', accountId);
    void this.drainAcquireQueue().catch(() => {});
  }

  statusFor(accountId: AccountId): SlotRuntimeStatus | null {
    const entry = this.entries.get(accountId);
    if (!entry) return null;
    if (!isRotatingManaged(entry.slot)) return { hibernating: false, nextPollAt: null };
    const open = entry.turning || entry.slot.connector.resourceIdentity().open;
    const due = Math.max(entry.retryAt, entry.slot.nextDueAt());
    return { hibernating: entry.hibernating && !open, nextPollAt: Number.isFinite(due) ? due : null };
  }

  collectionDueAt(accountId: AccountId): number | null {
    const entry = this.entries.get(accountId);
    if (!entry || !canCollectSlot(entry.slot)) return null;
    const due = Math.max(entry.retryAt, entry.slot.nextDueAt());
    return Number.isFinite(due) ? due : null;
  }

  summary(): SlotSchedulerSummary {
    let activeResidentCount = 0, activeRotatingSlots = 0, hibernatingCount = 0;
    for (const e of this.entries.values()) {
      const activeOpen = e.turning || e.activeLeases > 0 || e.slot.connector.resourceIdentity().open;
      if (e.slot.tier === 'RESIDENT') activeResidentCount++;
      else if (!isRotatingManaged(e.slot)) { if (activeOpen) activeResidentCount++; }
      else if (activeOpen) activeRotatingSlots++;
      else if (e.hibernating) hibernatingCount++;
    }
    return { activeResidentCount, activeRotatingSlots, hibernatingCount };
  }

  private isSlotIdleForClose(entry: SlotEntry, duringTurn = false, allowStopped = false): boolean {
    const id = entry.slot.connector.resourceIdentity();
    return id.open && (allowStopped || !this.isStopped()) && this.entries.get(entry.slot.accountId) === entry
      && (duringTurn || (!entry.turning && entry.activeLeases === 0)) && !entry.closing
      && entry.slot.isIdle() && !entry.slot.hasInFlightIntent()
      && !entry.slot.connector.loginRecovery && !entry.slot.connector.manualRecoveryActive;
  }

  /** 休眠前 5 重强门禁：仅对 ROTATING 且 >=120s 槽位生效，任一条件不满足则拒绝休眠。 */
  async canHibernate(slot: ManagedWebSlot, now = this.now(), allowStopped = false): Promise<boolean> {
    const entry = this.entries.get(slot.accountId), id = slot.connector.resourceIdentity();
    if (!entry || !isRotatingManaged(slot) || !this.isSlotIdleForClose(entry, false, allowStopped)) return false;
    if (entry.openedAt === null || entry.openedEpoch !== id.epoch || now - entry.openedAt < MIN_RESIDENT_MS) return false;
    return !(await slot.hasUnsavedHumanDraft());
  }

  /** 受控槽位租借闸门：RESIDENT 直接放行并更新活跃时间；ROTATING 按上限排队且 interactive 优先。 */
  async acquireSlot(
    accountId: AccountId,
    priority: SlotAcquirePriority = 'background',
    signal?: AbortSignal,
    allowDuringEmergency = false,
  ): Promise<() => void> {
    const bypassEmergency = allowDuringEmergency && priority === 'interactive';
    if (this.closed) throw new Blocked('CLIENT_CLOSING');
    if (this.isStopped() && !bypassEmergency) throw new Blocked('EMERGENCY_STOPPED');
    signal?.throwIfAborted();
    const entry = this.entries.get(accountId);
    if (!entry) throw new Blocked('SLOT_NOT_REGISTERED');
    if (entry.slot.tier === 'RESIDENT') return this.createLease(entry);
    if (this.waitQueue.length === 0 && (this.isOccupyingRotating(entry) || this.occupiedRotatingCount() < this.currentRotatingCap())) {
      return this.createLease(entry);
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: AcquireWaiter = {
        accountId, priority, allowDuringEmergency: bypassEmergency, seq: ++this.waiterSeq, signal, resolve, reject, settled: false,
        timeoutId: setTimeout(() => this.settleWaiter(waiter, { error: new Blocked('SLOT_ACQUIRE_TIMEOUT') }), this.acquireTimeoutMs),
        ...(signal ? {
          onAbort: () => this.settleWaiter(waiter, {
            error: signal.reason instanceof Error ? signal.reason : new Blocked('SLOT_ACQUIRE_CANCELLED'),
          }),
        } : {}),
      };
      waiter.timeoutId.unref?.();
      if (waiter.onAbort) signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.waitQueue.push(waiter);
      void this.drainAcquireQueue().catch(() => {});
    });
  }

  private async tryHibernateEntry(entry: SlotEntry, now: number, allowStopped = false): Promise<boolean> {
    const id = entry.slot.accountId;
    const beforeEpoch = entry.slot.connector.resourceIdentity().epoch;
    if (!(await this.canHibernate(entry.slot, now, allowStopped))) return false;
    const identity = entry.slot.connector.resourceIdentity();
    if (this.closed || !isRotatingManaged(entry.slot) || !this.isSlotIdleForClose(entry, false, allowStopped)
      || identity.epoch !== beforeEpoch || entry.openedEpoch !== identity.epoch) return false;
    entry.closing = true;
    let closedOk = false;
    try {
      await entry.slot.connector.close();
      closedOk = !entry.slot.connector.resourceIdentity().open;
    } catch { closedOk = false; } finally {
      if (this.entries.get(id) === entry) entry.closing = false;
    }
    if (!closedOk || this.entries.get(id) !== entry) return false;
    entry.openedAt = null; entry.openedEpoch = null;
    if (entry.slot.tier === 'ROTATING') entry.hibernating = true;
    else { entry.hibernating = false; entry.pendingResidentReopen = true; }
    if (!this.closed) this.options.onUpdated?.(id);
    return true;
  }

  private async drainAcquireQueue(): Promise<void> {
    if (this.drainingQueue) {
      this.drainPending = true;
      return;
    }
    this.drainingQueue = true;
    try {
      do {
        this.drainPending = false;
        while (this.waitQueue.length > 0) {
          if (this.closed) { this.rejectWaiters('CLIENT_CLOSING'); break; }
          if (this.isStopped()) {
            this.rejectWaiters('EMERGENCY_STOPPED', undefined, true);
            if (this.waitQueue.length === 0) break;
          }
          this.waitQueue.sort((a, b) =>
            (a.priority === b.priority ? 0 : a.priority === 'interactive' ? -1 : 1) || (a.seq - b.seq));
          let grantedAny = false;
          for (const waiter of [...this.waitQueue]) {
            if (waiter.settled) { this.settleWaiter(waiter, { error: new Blocked('SLOT_ACQUIRE_CANCELLED') }); continue; }
            if (this.isStopped() && !waiter.allowDuringEmergency) {
              this.settleWaiter(waiter, { error: new Blocked('EMERGENCY_STOPPED') });
              continue;
            }
            const entry = this.entries.get(waiter.accountId);
            if (!entry) {
              this.settleWaiter(waiter, { error: new Blocked('SLOT_UNREGISTERED') });
              continue;
            }
            const cap = this.currentRotatingCap();
            let ready = !isRotatingManaged(entry.slot) || this.isOccupyingRotating(entry) || this.occupiedRotatingCount() < cap;
            if (!ready) {
              const evictable = [...this.entries.values()]
                .filter(e => e !== entry && isRotatingManaged(e.slot) && !e.turning && !e.closing && e.activeLeases === 0 && e.slot.connector.resourceIdentity().open)
                .sort((a, b) => (b.slot.nextDueAt() - a.slot.nextDueAt()) || ((a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0)));
              for (const candidate of evictable) {
                if (waiter.settled || (this.isStopped() && !waiter.allowDuringEmergency)) break;
                if (await this.tryHibernateEntry(candidate, this.now(), waiter.allowDuringEmergency) && this.occupiedRotatingCount() < this.currentRotatingCap()) {
                  ready = true;
                  break;
                }
              }
            }
            if (waiter.settled || this.closed || (this.isStopped() && !waiter.allowDuringEmergency)) continue;
            const latest = this.entries.get(waiter.accountId);
            if (!latest || (isRotatingManaged(latest.slot) && !this.isOccupyingRotating(latest) && this.occupiedRotatingCount() >= this.currentRotatingCap())) {
              continue;
            }
            if (!ready) continue;
            this.settleWaiter(waiter, { lease: this.createLease(latest) });
            grantedAny = true;
            break;
          }
          if (!grantedAny) break;
        }
      } while (this.drainPending && this.waitQueue.length > 0);
    } finally {
      this.drainPending = false;
      this.drainingQueue = false;
    }
  }

  start(intervalMs = 15_000): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), Math.max(1_000, intervalMs));
    this.timer.unref?.();
  }

  reopen(): void {
    if (this.ticking) throw new Blocked('SCHEDULER_CLOSING');
    this.closed = false;
    this.emergencyStopped = Boolean(this.options.isEmergencyStopped?.());
    emergencyHooks.get(this)?.attach();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    this.beforeTickSync = undefined;
    this.abortActive();
    this.rejectWaiters('CLIENT_CLOSING');
    await this.ticking;
    emergencyHooks.get(this)?.detach(true);
    this.entries.clear();
  }

  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    if (this.startingTick) return Promise.resolve();
    this.startingTick = true;
    try {
      const task = this.runTick().finally(() => { if (this.ticking === task) this.ticking = null; });
      return (this.ticking = task);
    } finally {
      this.startingTick = false;
    }
  }

  private dueSlotEntries(at: number, excluded: Set<AccountId>, rotatingOnly: boolean): SlotEntry[] {
    return [...this.entries.values()]
      .filter(e => (rotatingOnly ? isRotatingManaged(e.slot) : e.slot.tier === 'RESIDENT' && canCollectSlot(e.slot))
        && !e.turning && !e.closing && e.activeLeases === 0 && !excluded.has(e.slot.accountId)
        && e.retryAt <= at && e.slot.nextDueAt() <= at && !e.slot.hasSecurityHold?.()
        && !e.slot.connector.loginRecovery && !e.slot.connector.manualRecoveryActive)
      .sort((a, b) => (a.slot.nextDueAt() - b.slot.nextDueAt())
        || ((a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0)) || a.slot.accountId.localeCompare(b.slot.accountId));
  }

  private async runTick(): Promise<void> {
    if (!this.closed) { try { this.beforeTickSync?.(); } catch { /* 只读刷新失败不得中断周期调度 */ } }
    const now = this.now();
    for (const entry of this.entries.values()) syncEntryOpenState(entry, now);
    if (this.closed || this.isStopped()) {
      this.abortActive();
      if (!this.closed && this.waitQueue.length > 0) void this.drainAcquireQueue().catch(() => {});
      return;
    }
    const cap = this.currentRotatingCap();
    const isRotatingOpen = (e: SlotEntry) => isRotatingManaged(e.slot) && (e.turning || e.activeLeases > 0 || e.slot.connector.resourceIdentity().open);
    const openList = [...this.entries.values()].filter(isRotatingOpen);
    let openCount = openList.length;
    const closedDue = this.dueSlotEntries(now, new Set(), true).filter(e => !e.slot.connector.resourceIdentity().open).length;
    const compareDueDesc = (a: SlotEntry, b: SlotEntry) => {
      const da = a.slot.nextDueAt(), db = b.slot.nextDueAt();
      return da === db ? (a.lastActiveAt ?? a.openedAt ?? 0) - (b.lastActiveAt ?? b.openedAt ?? 0) : (db > da ? 1 : -1);
    };
    for (const entry of openList.filter(e => !e.turning && !e.closing && e.activeLeases === 0).sort(compareDueDesc)) {
      const id = entry.slot.accountId;
      if (this.closed || this.isStopped() || this.entries.get(id) !== entry) continue;
      const idleExpired = now - (entry.lastActiveAt ?? entry.openedAt ?? now) >= Math.max(MIN_RESIDENT_MS, entry.slot.maxIdleMs);
      const needSlot = openCount > cap || (openCount + closedDue > cap && entry.slot.nextDueAt() > now);
      if ((!idleExpired && !needSlot)) continue;
      const wasRotating = entry.slot.tier === 'ROTATING';
      if (await this.tryHibernateEntry(entry, now) && wasRotating) openCount--;
    }
    await this.reopenPromotedResidents();
    const attempted = new Set<AccountId>();
    while (!this.closed && !this.isStopped()) {
      const turnAt = this.now(), activeCount = [...this.entries.values()].filter(isRotatingOpen).length;
      const next = this.dueSlotEntries(turnAt, attempted, true).find(e => e.slot.connector.resourceIdentity().open || activeCount < cap);
      if (!next) break;
      await this.runSingleWakeTurn(next, attempted);
    }
    if (this.options.collectResidentSlots && !this.closed && !this.isStopped()) {
      await this.collectDueResidents();
    }
    void this.drainAcquireQueue().catch(() => {});
  }

  /** 驱动已到期的常驻副号执行定时采集；常驻槽位只做采集，永不纳入休眠驱逐。 */
  async collectDueResidents(signal?: AbortSignal): Promise<AccountId[]> {
    if (this.closed || this.isStopped() || signal?.aborted) return [];
    const attempted = new Set<AccountId>();
    const ran: AccountId[] = [];
    while (!this.closed && !this.isStopped() && !signal?.aborted) {
      const next = this.dueSlotEntries(this.now(), attempted, false)[0];
      if (!next) break;
      ran.push(next.slot.accountId);
      await this.runSingleWakeTurn(next, attempted, signal);
    }
    return ran;
  }

  /** 按优先级租借槽位后执行单账号受控采集（供 AccountWorkScheduler 或外部按需驱动）。 */
  async collectSlot(
    accountId: AccountId,
    priority: SlotAcquirePriority = 'background',
    signal?: AbortSignal,
  ): Promise<boolean> {
    const entry = this.entries.get(accountId);
    if (!entry || !canCollectSlot(entry.slot)) return false;
    const release = await this.acquireSlot(accountId, priority, signal);
    try {
      const current = this.entries.get(accountId);
      const now = this.now();
      if (!current || this.closed || this.isStopped() || signal?.aborted || current.turning || current.closing
        || current.retryAt > now || current.slot.nextDueAt() > now || current.slot.hasSecurityHold?.()
        || current.slot.connector.loginRecovery || current.slot.connector.manualRecoveryActive) {
        return false;
      }
      await this.runSingleWakeTurn(current, new Set(), signal);
      return true;
    } finally {
      release();
    }
  }

  private async reopenPromotedResidents(): Promise<void> {
    for (const entry of [...this.entries.values()]) {
      if (this.closed || this.isStopped()) break;
      const id = entry.slot.accountId;
      if (this.entries.get(id) !== entry) continue;
      if (entry.slot.tier !== 'RESIDENT' || !entry.pendingResidentReopen || entry.turning || entry.closing
        || entry.retryAt > this.now() || entry.slot.hasSecurityHold?.()) continue;
      if (entry.slot.connector.resourceIdentity().open) { syncEntryOpenState(entry, this.now()); continue; }
      if (entry.slot.connector.loginRecovery || entry.slot.connector.manualRecoveryActive) continue;
      const abort = new AbortController();
      entry.turning = true; entry.hibernating = false; entry.abort = abort;
      try {
        await entry.slot.connector.open('headless', abort.signal);
        if (this.entries.get(id) === entry && entry.slot.connector.resourceIdentity().open) {
          syncEntryOpenState(entry, this.now(), this.now(), true);
          entry.failures = 0; entry.retryAt = 0;
        }
      } catch (error) {
        const code = error instanceof Blocked ? error.code : 'OPERATION_FAILED_PRIVATE_DIAGNOSTICS';
        if (this.entries.get(id) === entry && !this.closed && (shouldStopGlobally(code) || !abort.signal.aborted)) {
          entry.failures += 1;
          entry.retryAt = this.now() + nextBackoffMs(MIN_ROTATING_INTERVAL_MS, entry.failures);
          if (shouldStopGlobally(code)) this.triggerGlobalStop(code, id, 'CONNECTION');
        }
      } finally {
        if (this.entries.get(id) === entry) {
          entry.turning = false; entry.abort = undefined;
          if (!this.closed) this.options.onUpdated?.(id);
        }
      }
    }
  }

  private async runSingleWakeTurn(next: SlotEntry, attempted: Set<AccountId>, externalSignal?: AbortSignal): Promise<void> {
    const id = next.slot.accountId, abort = new AbortController();
    const signal = externalSignal ? AbortSignal.any([abort.signal, externalSignal]) : abort.signal;
    const beforeId = next.slot.connector.resourceIdentity(), wasOpen = beforeId.open, beforeEpoch = beforeId.epoch;
    let openedAtTime: number | null = null, forceResetOpenedAt = false, timedOut = false;
    const turnTimeout = setTimeout(() => { timedOut = true; abort.abort(new Blocked('SLOT_TURN_TIMEOUT')); }, this.turnTimeoutMs);
    turnTimeout.unref?.();
    attempted.add(id);
    next.wakingFromHibernation = next.hibernating;
    next.turning = true; next.hibernating = false; next.abort = abort;
    try {
      await next.slot.runScheduledTurn(signal, reopened => {
        openedAtTime = this.now();
        if (reopened) forceResetOpenedAt = true;
      });
      if (this.entries.get(id) === next) {
        next.wakingFromHibernation = false;
        const afterId = next.slot.connector.resourceIdentity();
        if (afterId.open) {
          if (!wasOpen || forceResetOpenedAt || next.openedAt === null || next.openedEpoch !== afterId.epoch || afterId.epoch !== beforeEpoch) {
            next.openedAt = openedAtTime ?? this.now();
            next.openedEpoch = afterId.epoch;
          }
        } else { next.openedAt = null; next.openedEpoch = null; }
        next.lastActiveAt = this.now(); next.failures = 0; next.retryAt = 0;
      }
    } catch (error) {
      const code = error instanceof Blocked ? error.code
        : timedOut ? 'SLOT_TURN_TIMEOUT' : 'OPERATION_FAILED_PRIVATE_DIAGNOSTICS';
      const preemptedByRecovery = !shouldStopGlobally(code)
        && (code === 'LOGIN_RECOVERY_IN_PROGRESS' || next.slot.connector.loginRecovery);
      const externallyAborted = (abort.signal.aborted && !timedOut) || Boolean(externalSignal?.aborted);
      if (this.entries.get(id) === next && !this.closed && !externallyAborted && !preemptedByRecovery) {
        const sourceBackedOff = error instanceof SourceTurnError && error.sourceBackedOff;
        const stopSource = error instanceof SourceTurnError ? error.emergencySource : 'CONNECTION';
        if (!sourceBackedOff) {
          next.failures += 1;
          next.retryAt = this.now() + nextBackoffMs(next.slot.pollIntervalMs(), next.failures);
          next.slot.onWakeFailed(code);
        }
        if (shouldStopGlobally(code)) this.triggerGlobalStop(code, id, stopSource);
        await this.rollbackFailedOpen(next, id, wasOpen, openedAtTime, forceResetOpenedAt);
        if (this.entries.get(id) === next && !next.slot.connector.resourceIdentity().open
          && next.slot.tier === 'RESIDENT' && next.wakingFromHibernation) {
          next.pendingResidentReopen = true;
        }
      }
    } finally {
      clearTimeout(turnTimeout);
      if (this.entries.get(id) === next) {
        next.turning = false; next.wakingFromHibernation = false; next.abort = undefined;
        if (!this.closed) this.options.onUpdated?.(id);
      }
    }
  }

  private async rollbackFailedOpen(
    entry: SlotEntry, id: AccountId, wasOpen: boolean, openedAtTime: number | null, forceResetOpenedAt: boolean,
  ): Promise<void> {
    const curId = entry.slot.connector.resourceIdentity();
    if (!curId.open) { entry.openedAt = null; entry.openedEpoch = null; return; }
    const canClose = !wasOpen && !this.closed && entry.slot.tier === 'ROTATING' && this.isSlotIdleForClose(entry, true);
    const safeToClose = canClose && !(await entry.slot.hasUnsavedHumanDraft());
    const recheck = entry.slot.connector.resourceIdentity();
    if (safeToClose && !this.closed && entry.slot.tier === 'ROTATING' && recheck.epoch === curId.epoch && this.isSlotIdleForClose(entry, true)) {
      entry.closing = true;
      try { await entry.slot.connector.close(); } catch { /* Best-effort rollback of freshly opened failed browser. */ }
      finally { if (this.entries.get(id) === entry) entry.closing = false; }
    }
    if (this.entries.get(id) !== entry) return;
    if (!entry.slot.connector.resourceIdentity().open) { entry.openedAt = null; entry.openedEpoch = null; }
    else syncEntryOpenState(entry, openedAtTime ?? this.now(), openedAtTime ?? this.now(), forceResetOpenedAt);
  }
}

export function createAccountSlotScheduler(
  events: EventStore, now: () => number, onUpdated: (accountId: AccountId) => void, onAbortAll: () => void,
): BrowserSlotScheduler {
  let unsub: (() => void) | undefined;
  const extraStores = new Map<AccountId, { store: EventStore; unsub?: (() => void) | undefined }>();
  const scheduler = new BrowserSlotScheduler({
    now, onUpdated,
    isEmergencyStopped: () => isEmergencyStopped(events),
    onGlobalStop: (code, _id, source) => {
      recordEmergencyStop(events, true, now(), code, source ?? 'CONNECTION');
      onAbortAll();
    },
  });
  const hook: EmergencyHook = {
    attach: () => {
      unsub ??= onEmergencyStop(events, onAbortAll);
      for (const item of extraStores.values()) item.unsub ??= onEmergencyStop(item.store, onAbortAll);
    },
    detach: (clearExtras = false) => {
      unsub?.(); unsub = undefined;
      for (const item of extraStores.values()) { item.unsub?.(); item.unsub = undefined; }
      if (clearExtras) extraStores.clear();
    },
    syncStore: (accountId, store) => {
      const current = extraStores.get(accountId);
      if (!store) { current?.unsub?.(); extraStores.delete(accountId); return; }
      if (current?.store === store) return;
      current?.unsub?.();
      extraStores.set(accountId, { store, unsub: onEmergencyStop(store, onAbortAll) });
    },
  };
  hook.attach();
  emergencyHooks.set(scheduler, hook);
  return scheduler;
}

export function createWebRuntimeSlot(
  runtime: ReturnType<WebAccountRuntime['slotContext']>, tier: ResourceTier, maxIdleMs: number, now: () => number,
): ManagedWebSlot {
  let state: WebSlotSourceStates = {
    dm: { nextPollAt: null, lastSuccessAt: null, failures: 0 },
    works: { nextPollAt: null, lastSuccessAt: null, failures: 0 },
    sawContextClosed: false,
  };
  const enabledSources = () => {
    const c = readAccountCollectionConfig(runtime.store.db, runtime.accountId);
    if (!c) return [] as { source: CollectionSource; intervalMs: number }[];
    return [
      ...(c.inbox ? [{ source: 'dm' as const, intervalMs: c.dmIntervalMs }] : []),
      ...(c.comments ? [{ source: 'works' as const, intervalMs: c.commentIntervalMs }] : []),
    ];
  };
  const effectiveDue = (s: { source: CollectionSource; intervalMs: number }) => {
    const st = state[s.source];
    if (st.failures > 0) return st.nextPollAt ?? 0;
    if (st.lastSuccessAt !== null) return st.lastSuccessAt + Math.max(s.intervalMs, 1);
    return st.nextPollAt ?? 0;
  };
  const pollIntervalMs = () => {
    const sources = enabledSources();
    return sources.length > 0 ? Math.min(...sources.map(s => s.intervalMs)) : 0;
  };
  const nextDueAt = () => {
    const sources = enabledSources();
    if (sources.length === 0) return Number.POSITIVE_INFINITY;
    return Math.min(...sources.map(effectiveDue));
  };
  const supportsSyntheticHold = runtime.platformId !== DOUYIN_PLATFORM_ID;
  const holdSecondaryChannels = (code: string, emergencySource: EmergencySource) => {
    if (!supportsSyntheticHold || !shouldStopGlobally(code)) return;
    const t = Math.max(1, Math.trunc(now()));
    for (const channel of runtime.connector.capabilities.channels) {
      holdSecurityChannel(runtime.store, channel, {
        incidentId: randomUUID(), reason: code, mode: 'headless', source: emergencySource,
      }, t);
    }
  };
  const slot: ManagedWebSlot = {
    accountId: runtime.accountId, platformId: runtime.platformId, connector: runtime.connector, tier, maxIdleMs,
    isIdle: () => runtime.isIdle(), pollIntervalMs, nextDueAt,
    hasInFlightIntent: () => hasAccountPendingSendOrDraft(runtime.store.db, runtime.accountId, 'intent'),
    hasUnsavedHumanDraft: async () => runtime.hasOpenDialog() || !runtime.isIdle() || hasAccountPendingSendOrDraft(runtime.store.db, runtime.accountId, 'draft'),
    hasSecurityHold: () => readAccountHolds(runtime.store).length > 0,
    recordSecurityHold: holdSecondaryChannels,
    adoptStateFrom: prev => { const s = webSlotStates.get(prev); if (s) { state = s; webSlotStates.set(slot, s); } },
    runScheduledTurn: async (signal, onOpened) => {
      if (runtime.isClosing() || isEmergencyStopped(runtime.store) || readAccountHolds(runtime.store).length > 0) return;
      const startAt = now();
      const due = enabledSources().filter(s => effectiveDue(s) <= startAt);
      if (due.length === 0) return;
      const wasClosedBeforeTurn = !runtime.connector.resourceIdentity().open;
      try { await runtime.openHeadless(signal); } catch (error) {
        const code = error instanceof Blocked ? error.code : 'OPERATION_FAILED_PRIVATE_DIAGNOSTICS';
        if (!runtime.isClosing() && !runtime.connector.loginRecovery && code !== 'LOGIN_RECOVERY_IN_PROGRESS' && (shouldStopGlobally(code) || !signal.aborted)) {
          holdSecondaryChannels(code, 'CONNECTION');
        }
        throw error;
      }
      if ((wasClosedBeforeTurn || state.sawContextClosed) && runtime.connector.resourceIdentity().open) {
        state.sawContextClosed = false;
        onOpened?.(true);
      } else onOpened?.(false);
      let succeeded = 0;
      let firstError: { code: string; source: EmergencySource } | null = null;
      for (const s of due) {
        if (runtime.isClosing() || isEmergencyStopped(runtime.store) || readAccountHolds(runtime.store).length > 0 || signal.aborted) break;
        const latest = enabledSources().find(x => x.source === s.source);
        if (!latest || effectiveDue(latest) > now()) continue;
        const st = state[s.source], openBeforeSource = runtime.connector.resourceIdentity().open;
        let threwContextClosed = false;
        try {
          await runtime.runObserve(s.source, signal);
          const finishAt = now();
          st.failures = 0; st.lastSuccessAt = finishAt; st.nextPollAt = finishAt + Math.max(latest.intervalMs, 1);
          succeeded += 1;
        } catch (error) {
          const code = error instanceof Blocked ? error.code : 'OPERATION_FAILED_PRIVATE_DIAGNOSTICS';
          const emergencySource: EmergencySource = s.source === 'works' ? 'COLLECTION_COMMENTS' : 'COLLECTION_DM';
          if (!runtime.isClosing() && shouldStopGlobally(code)) holdSecondaryChannels(code, emergencySource);
          if (signal.aborted || runtime.isClosing() || runtime.connector.loginRecovery || code === 'LOGIN_RECOVERY_IN_PROGRESS') throw error;
          if (code === 'WORKER_BROWSER_CLOSED') { state.sawContextClosed = true; threwContextClosed = true; }
          st.failures += 1;
          st.nextPollAt = now() + nextBackoffMs(latest.intervalMs, st.failures);
          firstError ??= { code, source: emergencySource };
          if (shouldStopGlobally(code)) throw new SourceTurnError(code, emergencySource, true);
        } finally {
          if (!threwContextClosed && (!openBeforeSource || state.sawContextClosed) && runtime.connector.resourceIdentity().open) {
            state.sawContextClosed = false;
            onOpened?.(true);
          }
        }
      }
      if (succeeded === 0 && firstError) throw new SourceTurnError(firstError.code, firstError.source, true);
    },
    onWakeFailed: () => {
      const t = now();
      for (const s of enabledSources()) {
        const st = state[s.source];
        st.failures += 1;
        st.nextPollAt = t + nextBackoffMs(s.intervalMs, st.failures);
      }
    },
  };
  webSlotStates.set(slot, state);
  return slot;
}

export function startAccountSlotLifecycle(
  scheduler: BrowserSlotScheduler, events: EventStore, now: () => number,
  primary: PlatformConnector, webRuntimes: ReadonlyMap<AccountId, WebAccountRuntime>,
  isExcluded?: (accountId: AccountId) => boolean,
  beforeTickSync?: () => void,
): void {
  scheduler.reopen();
  scheduler.setBeforeTickSync(beforeTickSync);
  syncAccountControllerSlots(scheduler, events.db, now, primary, webRuntimes, isExcluded);
  scheduler.start();
}

export function syncAccountControllerSlots(
  scheduler: BrowserSlotScheduler, db: Database.Database, now: () => number,
  primary: PlatformConnector, webRuntimes: ReadonlyMap<AccountId, WebAccountRuntime>,
  isExcluded?: (accountId: AccountId) => boolean,
): void {
  if (db.pragma('user_version', { simple: true }) !== 4) return;
  const accounts = new AccountStore(db, now, dirname(db.name)).listAccounts();
  const primaryIsWeb = primary.platformId === DOUYIN_PLATFORM_ID || isWebBrowserPlatform(primary.platformId);
  const primaryActive = primaryIsWeb && !isExcluded?.(primary.accountId)
    && accounts.some(a => a.id === primary.accountId && a.status === 'ACTIVE');
  const managedAccounts = accounts.filter(a => (primaryActive && a.id === primary.accountId)
    || (webRuntimes.has(a.id) && !isExcluded?.(a.id)));
  const records = new ResourceTierStore(db, now).list();
  const byId = new Map(records.map(r => [r.accountId, r] as const));
  const highFrequencyIds = new Set<AccountId>();
  for (const [accountId] of webRuntimes) {
    if (isExcluded?.(accountId)) continue;
    const c = readAccountCollectionConfig(db, accountId);
    const intervals = c ? [...(c.comments ? [c.commentIntervalMs] : []), ...(c.inbox ? [c.dmIntervalMs] : [])] : [];
    const minMs = intervals.length > 0 ? Math.min(...intervals) : 0;
    if (minMs > 0 && minMs < MIN_ROTATING_INTERVAL_MS) highFrequencyIds.add(accountId);
  }
  const tiers = resolveEffectiveResourceTiers(managedAccounts, new Map(records.map(r => [r.accountId, r.tier] as const)), highFrequencyIds);
  const desired = new Set<AccountId>();
  if (primaryActive) {
    desired.add(primary.accountId);
    const existingPrimary = scheduler.getSlot(primary.accountId);
    if (!existingPrimary || existingPrimary.connector !== primary) scheduler.register({
      accountId: primary.accountId, platformId: primary.platformId, connector: primary, tier: 'RESIDENT',
      maxIdleMs: DEFAULT_MAX_IDLE_MS, isIdle: () => primary.isIdle(), hasUnsavedHumanDraft: async () => false,
      pollIntervalMs: () => 0, nextDueAt: () => Number.POSITIVE_INFINITY, hasInFlightIntent: () => false,
      runScheduledTurn: async () => {}, onWakeFailed: () => {},
    });
  }
  for (const [accountId, runtime] of webRuntimes) {
    if (isExcluded?.(accountId)) continue;
    const tier = tiers.get(accountId);
    if (!tier) continue;
    const maxIdleMs = byId.get(accountId)?.maxIdleMs ?? DEFAULT_MAX_IDLE_MS;
    desired.add(accountId);
    const existing = scheduler.getSlot(accountId);
    if (!existing || existing.connector !== runtime.connector || existing.tier !== tier || existing.maxIdleMs !== maxIdleMs) {
      scheduler.register(createWebRuntimeSlot(runtime.slotContext(), tier, maxIdleMs, now));
    }
    runtime.setSlotStatusProvider(() => scheduler.statusFor(accountId), () => syncAccountControllerSlots(scheduler, db, now, primary, webRuntimes, isExcluded));
    emergencyHooks.get(scheduler)?.syncStore(accountId, runtime.slotContext().store);
  }
  for (const id of scheduler.registeredIds()) if (!desired.has(id)) scheduler.unregister(id);
}

export function mergeAccountSlotStatus<T extends Record<string, unknown>>(
  scheduler: BrowserSlotScheduler, accountId: AccountId, isWeb: boolean, base: T,
): T {
  const slot = isWeb ? scheduler.statusFor(accountId) : null;
  return slot ? { ...base, hibernating: slot.hibernating, nextPollAt: slot.nextPollAt } : base;
}

export function mergeRuntimeSlotStatus<T extends { browser: BrowserStatus }>(
  base: T, slot: SlotRuntimeStatus | null | undefined,
): T {
  return slot ? { ...base, browser: { ...base.browser, hibernating: slot.hibernating, nextPollAt: slot.nextPollAt } } : base;
}
