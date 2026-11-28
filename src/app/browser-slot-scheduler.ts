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
const isRotatingManaged = (slot: ManagedWebSlot) => slot.tier === 'ROTATING' && slot.pollIntervalMs() >= MIN_ROTATING_INTERVAL_MS;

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
  pendingResidentReopen: boolean;
  failures: number;
  retryAt: number;
  abort?: AbortController | undefined;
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
  private getMemoryPressure: () => boolean;
  private readonly entries = new Map<AccountId, SlotEntry>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: Promise<void> | null = null;
  private startingTick = false;
  private beforeTickSync: (() => void) | undefined;
  private emergencyStopped = false;
  private closed = false;

  constructor(private readonly options: BrowserSlotSchedulerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxRotatingSlots = Math.max(1, options.maxRotatingSlots ?? DEFAULT_MAX_ROTATING_SLOTS);
    this.getMemoryPressure = options.getMemoryPressure ?? defaultMemoryPressure;
  }

  private isStopped(): boolean { return this.emergencyStopped || Boolean(this.options.isEmergencyStopped?.()); }
  private abortActive(): void { for (const entry of this.entries.values()) entry.abort?.abort(); }
  private triggerGlobalStop(code: string, accountId: AccountId, source: EmergencySource = 'CONNECTION'): void {
    this.entries.get(accountId)?.slot.recordSecurityHold?.(code, source);
    this.emergencyStopped = true;
    this.abortActive();
    this.options.onGlobalStop?.(code, accountId, source);
  }

  getSlot(accountId: AccountId): ManagedWebSlot | undefined { return this.entries.get(accountId)?.slot; }
  isBusy(accountId: AccountId): boolean { const e = this.entries.get(accountId); return Boolean(e && (e.turning || e.closing)); }
  registeredIds(): AccountId[] { return [...this.entries.keys()]; }
  setBeforeTickSync(sync: (() => void) | undefined): void { this.beforeTickSync = sync; }
  setMemoryPressureProvider(provider: (() => boolean) | undefined): void { this.getMemoryPressure = provider ?? defaultMemoryPressure; }
  setEmergencyStopped(stopped: boolean): void {
    this.emergencyStopped = stopped;
    if (stopped) this.abortActive();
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
      return;
    }
    const openedAt = id.open ? this.now() : null;
    this.entries.set(slot.accountId, {
      slot, openedAt, openedEpoch: id.open ? id.epoch : null, lastActiveAt: openedAt,
      hibernating: false, wakingFromHibernation: false, turning: false, closing: false,
      pendingResidentReopen: false, failures: 0, retryAt: 0,
    });
  }

  unregister(accountId: AccountId): void {
    emergencyHooks.get(this)?.syncStore(accountId);
    const entry = this.entries.get(accountId);
    if (entry) { entry.abort?.abort(); this.entries.delete(accountId); }
  }

  statusFor(accountId: AccountId): SlotRuntimeStatus | null {
    const entry = this.entries.get(accountId);
    if (!entry) return null;
    if (!isRotatingManaged(entry.slot)) return { hibernating: false, nextPollAt: null };
    const open = entry.turning || entry.slot.connector.resourceIdentity().open;
    const due = Math.max(entry.retryAt, entry.slot.nextDueAt());
    return { hibernating: entry.hibernating && !open, nextPollAt: Number.isFinite(due) ? due : null };
  }

  summary(): SlotSchedulerSummary {
    let activeResidentCount = 0, activeRotatingSlots = 0, hibernatingCount = 0;
    for (const e of this.entries.values()) {
      const activeOpen = e.turning || e.slot.connector.resourceIdentity().open;
      if (e.slot.tier === 'RESIDENT') activeResidentCount++;
      else if (e.slot.pollIntervalMs() < MIN_ROTATING_INTERVAL_MS) { if (activeOpen) activeResidentCount++; }
      else if (activeOpen) activeRotatingSlots++;
      else if (e.hibernating) hibernatingCount++;
    }
    return { activeResidentCount, activeRotatingSlots, hibernatingCount };
  }

  /** 休眠前 5 重强门禁：任一条件不满足则拒绝休眠。 */
  async canHibernate(slot: ManagedWebSlot, now = this.now()): Promise<boolean> {
    const entry = this.entries.get(slot.accountId), id = slot.connector.resourceIdentity();
    if (!entry || !isRotatingManaged(slot) || this.isStopped() || !id.open || !slot.isIdle() || entry.turning || entry.closing) return false;
    if (slot.hasInFlightIntent() || slot.connector.loginRecovery || slot.connector.manualRecoveryActive) return false;
    if (entry.openedAt === null || entry.openedEpoch !== id.epoch || now - entry.openedAt < MIN_RESIDENT_MS) return false;
    return !(await slot.hasUnsavedHumanDraft());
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

  private async runTick(): Promise<void> {
    if (!this.closed) { try { this.beforeTickSync?.(); } catch { /* 只读刷新失败不得中断周期调度 */ } }
    const now = this.now();
    for (const entry of this.entries.values()) syncEntryOpenState(entry, now);
    if (this.closed || this.isStopped()) { this.abortActive(); return; }
    let underPressure = false;
    try { underPressure = Boolean(this.getMemoryPressure()); } catch { underPressure = false; }
    const cap = underPressure ? MEMORY_PRESSURE_SLOT_CAP : this.maxRotatingSlots;
    const isRotatingOpen = (e: SlotEntry) => isRotatingManaged(e.slot) && (e.turning || e.slot.connector.resourceIdentity().open);
    const dueEntries = (at: number, excluded: Set<AccountId>) => [...this.entries.values()]
      .filter(e => isRotatingManaged(e.slot) && !e.turning && !e.closing && !excluded.has(e.slot.accountId)
        && e.retryAt <= at && e.slot.nextDueAt() <= at && !e.slot.hasSecurityHold?.()
        && !e.slot.connector.loginRecovery && !e.slot.connector.manualRecoveryActive)
      .sort((a, b) => (a.slot.nextDueAt() - b.slot.nextDueAt())
        || ((a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0)) || a.slot.accountId.localeCompare(b.slot.accountId));
    const openList = [...this.entries.values()].filter(isRotatingOpen);
    let openCount = openList.length;
    const closedDue = dueEntries(now, new Set()).filter(e => !e.slot.connector.resourceIdentity().open).length;
    const compareDueDesc = (a: SlotEntry, b: SlotEntry) => {
      const da = a.slot.nextDueAt(), db = b.slot.nextDueAt();
      return da === db ? (a.lastActiveAt ?? a.openedAt ?? 0) - (b.lastActiveAt ?? b.openedAt ?? 0) : (db > da ? 1 : -1);
    };
    for (const entry of openList.filter(e => !e.turning && !e.closing).sort(compareDueDesc)) {
      const id = entry.slot.accountId;
      if (this.closed || this.isStopped() || this.entries.get(id) !== entry) continue;
      const beforeEpoch = entry.slot.connector.resourceIdentity().epoch;
      const idleExpired = now - (entry.lastActiveAt ?? entry.openedAt ?? now) >= Math.max(MIN_RESIDENT_MS, entry.slot.maxIdleMs);
      const needSlot = openCount > cap || (openCount + closedDue > cap && entry.slot.nextDueAt() > now);
      if ((!idleExpired && !needSlot) || !(await this.canHibernate(entry.slot, now))) continue;
      const identity = entry.slot.connector.resourceIdentity();
      if (this.closed || this.isStopped() || this.entries.get(id) !== entry || !isRotatingManaged(entry.slot)
        || entry.turning || entry.closing || !identity.open || identity.epoch !== beforeEpoch || entry.openedEpoch !== identity.epoch
        || !entry.slot.isIdle() || entry.slot.hasInFlightIntent() || entry.slot.connector.loginRecovery
        || entry.slot.connector.manualRecoveryActive) continue;
      entry.closing = true;
      let closedOk = false;
      try {
        await entry.slot.connector.close();
        closedOk = !entry.slot.connector.resourceIdentity().open;
      } catch { closedOk = false; } finally {
        if (this.entries.get(id) === entry) entry.closing = false;
      }
      if (!closedOk || this.entries.get(id) !== entry) continue;
      entry.openedAt = null; entry.openedEpoch = null;
      if (entry.slot.tier === 'ROTATING') { entry.hibernating = true; openCount--; }
      else { entry.hibernating = false; entry.pendingResidentReopen = true; }
      if (!this.closed) this.options.onUpdated?.(id);
    }
    await this.reopenPromotedResidents();
    const attempted = new Set<AccountId>();
    while (!this.closed && !this.isStopped()) {
      const turnAt = this.now(), activeCount = [...this.entries.values()].filter(isRotatingOpen).length;
      const next = dueEntries(turnAt, attempted).find(e => e.slot.connector.resourceIdentity().open || activeCount < cap);
      if (!next) break;
      await this.runSingleWakeTurn(next, attempted);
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

  private async runSingleWakeTurn(next: SlotEntry, attempted: Set<AccountId>): Promise<void> {
    const id = next.slot.accountId, abort = new AbortController();
    const beforeId = next.slot.connector.resourceIdentity(), wasOpen = beforeId.open, beforeEpoch = beforeId.epoch;
    let openedAtTime: number | null = null, forceResetOpenedAt = false;
    attempted.add(id);
    next.wakingFromHibernation = next.hibernating;
    next.turning = true; next.hibernating = false; next.abort = abort;
    try {
      await next.slot.runScheduledTurn(abort.signal, reopened => {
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
      const code = error instanceof Blocked ? error.code : 'OPERATION_FAILED_PRIVATE_DIAGNOSTICS';
      const preemptedByRecovery = !shouldStopGlobally(code)
        && (code === 'LOGIN_RECOVERY_IN_PROGRESS' || next.slot.connector.loginRecovery);
      if (this.entries.get(id) === next && !this.closed && !abort.signal.aborted && !preemptedByRecovery) {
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
    const safeToClose = !wasOpen && !this.closed && !this.isStopped() && this.entries.get(id) === entry
      && entry.slot.tier === 'ROTATING' && entry.slot.isIdle() && !entry.slot.hasInFlightIntent()
      && !entry.slot.connector.loginRecovery && !entry.slot.connector.manualRecoveryActive
      && !(await entry.slot.hasUnsavedHumanDraft());
    const recheck = entry.slot.connector.resourceIdentity();
    if (safeToClose && !this.closed && !this.isStopped() && this.entries.get(id) === entry && entry.slot.tier === 'ROTATING'
      && recheck.open && recheck.epoch === curId.epoch && entry.slot.isIdle() && !entry.slot.hasInFlightIntent()
      && !entry.slot.connector.loginRecovery && !entry.slot.connector.manualRecoveryActive) {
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
