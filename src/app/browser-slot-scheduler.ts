import type Database from 'better-sqlite3';
import os from 'node:os';
import { dirname } from 'node:path';
import { DOUYIN_PLATFORM_ID, isWebBrowserPlatform, type AccountId } from '../contracts/account.js';
import { Blocked } from '../core/contracts.js';
import { shouldStopGlobally } from '../core/emergency-stop.js';
import type { PlatformConnector } from '../platform/platform-connector.js';
import { AccountStore } from '../storage/account-store.js';
import { isEmergencyStopped } from '../storage/emergency-stop.js';
import {
  DEFAULT_MAX_IDLE_MS, hasAccountPendingSendOrDraft, readAccountCollectionConfig, RESIDENT_AUTO_THRESHOLD,
  ResourceTierStore, resolveEffectiveResourceTiers, type ResourceTier,
} from '../storage/resource-tier-store.js';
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
  Math.min(MAX_BACKOFF_MS, Math.max(pollMs, MIN_ROTATING_INTERVAL_MS) * 2 ** Math.min(failures - 1, 5));

const webSlotStates = new WeakMap<ManagedWebSlot, { nextPollAt: number | null; failures: number }>();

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
  runScheduledTurn(signal: AbortSignal): Promise<void>;
  onWakeFailed(code: string): void;
  adoptStateFrom?: ((prev: ManagedWebSlot) => void) | undefined;
}

export interface BrowserSlotSchedulerOptions {
  readonly now?: (() => number) | undefined;
  readonly maxRotatingSlots?: number | undefined;
  readonly getMemoryPressure?: (() => boolean) | undefined;
  readonly onUpdated?: ((accountId: AccountId) => void) | undefined;
  readonly onGlobalStop?: ((code: string, accountId: AccountId) => void) | undefined;
}

export interface SlotSchedulerSummary { readonly activeResidentCount: number; readonly activeRotatingSlots: number; readonly hibernatingCount: number }
export interface SlotRuntimeStatus { readonly hibernating: boolean; readonly nextPollAt: number | null }

interface SlotEntry {
  slot: ManagedWebSlot;
  openedAt: number | null;
  lastActiveAt: number | null;
  hibernating: boolean;
  turning: boolean;
  failures: number;
  retryAt: number;
  abort?: AbortController | undefined;
}

/** 多网页账号冷热休眠与公平轮转槽位调度器。 */
export class BrowserSlotScheduler {
  private readonly now: () => number;
  private readonly maxRotatingSlots: number;
  private getMemoryPressure: () => boolean;
  private readonly entries = new Map<AccountId, SlotEntry>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: Promise<void> | null = null;
  private emergencyStopped = false;
  private closed = false;

  constructor(private readonly options: BrowserSlotSchedulerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxRotatingSlots = Math.max(1, options.maxRotatingSlots ?? DEFAULT_MAX_ROTATING_SLOTS);
    this.getMemoryPressure = options.getMemoryPressure ?? defaultMemoryPressure;
  }

  getSlot(accountId: AccountId): ManagedWebSlot | undefined { return this.entries.get(accountId)?.slot; }
  registeredIds(): AccountId[] { return [...this.entries.keys()]; }
  setMemoryPressureProvider(provider: (() => boolean) | undefined): void { this.getMemoryPressure = provider ?? defaultMemoryPressure; }
  setEmergencyStopped(stopped: boolean): void {
    this.emergencyStopped = stopped;
    if (stopped) for (const entry of this.entries.values()) entry.abort?.abort();
  }
  register(slot: ManagedWebSlot): void {
    const prev = this.entries.get(slot.accountId), open = slot.connector.resourceIdentity().open;
    if (prev) {
      slot.adoptStateFrom?.(prev.slot);
      prev.slot = slot;
      if (slot.tier === 'RESIDENT' || open) prev.hibernating = false;
      if (open && prev.openedAt === null) { prev.openedAt = this.now(); prev.lastActiveAt ??= prev.openedAt; }
      else if (!open && !prev.turning) prev.openedAt = null;
      return;
    }
    const openedAt = open ? this.now() : null;
    this.entries.set(slot.accountId, { slot, openedAt, lastActiveAt: openedAt, hibernating: false, turning: false, failures: 0, retryAt: 0 });
  }
  unregister(accountId: AccountId): void {
    const entry = this.entries.get(accountId);
    if (entry) { entry.abort?.abort(); this.entries.delete(accountId); }
  }
  statusFor(accountId: AccountId): SlotRuntimeStatus | null {
    const entry = this.entries.get(accountId);
    if (!entry) return null;
    if (entry.slot.tier === 'RESIDENT' || entry.slot.pollIntervalMs() <= 0) return { hibernating: false, nextPollAt: null };
    const open = entry.turning || entry.slot.connector.resourceIdentity().open;
    const due = Math.max(entry.retryAt, entry.slot.nextDueAt());
    return { hibernating: entry.hibernating && !open, nextPollAt: Number.isFinite(due) ? due : null };
  }
  summary(): SlotSchedulerSummary {
    let activeResidentCount = 0, activeRotatingSlots = 0, hibernatingCount = 0;
    for (const e of this.entries.values()) {
      if (e.slot.tier === 'RESIDENT') activeResidentCount++;
      else if (e.turning || e.slot.connector.resourceIdentity().open) activeRotatingSlots++;
      else if (e.hibernating) hibernatingCount++;
    }
    return { activeResidentCount, activeRotatingSlots, hibernatingCount };
  }
  /** 休眠前 5 重强门禁：任一条件不满足则拒绝休眠。 */
  async canHibernate(slot: ManagedWebSlot, now = this.now()): Promise<boolean> {
    if (slot.tier !== 'ROTATING' || !slot.isIdle() || this.entries.get(slot.accountId)?.turning) return false;
    if (slot.hasInFlightIntent() || slot.connector.loginRecovery || slot.connector.manualRecoveryActive) return false;
    const openedAt = this.entries.get(slot.accountId)?.openedAt ?? null;
    if (openedAt === null || now - openedAt < MIN_RESIDENT_MS || slot.pollIntervalMs() < MIN_ROTATING_INTERVAL_MS) return false;
    return !(await slot.hasUnsavedHumanDraft());
  }
  start(intervalMs = 15_000): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), Math.max(1_000, intervalMs));
    this.timer.unref?.();
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    for (const entry of this.entries.values()) entry.abort?.abort();
    await this.ticking;
  }
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    const task = this.runTick().finally(() => { if (this.ticking === task) this.ticking = null; });
    return (this.ticking = task);
  }
  private async runTick(): Promise<void> {
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (entry.slot.connector.resourceIdentity().open) { entry.openedAt ??= now; entry.hibernating = false; }
      else if (!entry.turning) entry.openedAt = null;
    }
    if (this.closed || this.emergencyStopped) return;
    let underPressure = false;
    try {
      underPressure = Boolean(this.getMemoryPressure());
    } catch {
      underPressure = false;
    }
    const cap = underPressure ? MEMORY_PRESSURE_SLOT_CAP : this.maxRotatingSlots;
    const isRotatingOpen = (e: SlotEntry) => e.slot.tier === 'ROTATING' && (e.turning || e.slot.connector.resourceIdentity().open);
    const dueEntries = (at: number, excluded: Set<AccountId>) => [...this.entries.values()]
      .filter(e => e.slot.tier === 'ROTATING' && !e.turning && !excluded.has(e.slot.accountId)
        && e.slot.pollIntervalMs() > 0 && e.retryAt <= at && e.slot.nextDueAt() <= at
        && !e.slot.connector.loginRecovery && !e.slot.connector.manualRecoveryActive)
      .sort((a, b) => (a.slot.nextDueAt() - b.slot.nextDueAt())
        || ((a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0)) || a.slot.accountId.localeCompare(b.slot.accountId));
    const openList = [...this.entries.values()].filter(isRotatingOpen);
    let openCount = openList.length;
    const closedDue = dueEntries(now, new Set()).filter(e => !e.slot.connector.resourceIdentity().open).length;
    const compareDueDesc = (a: SlotEntry, b: SlotEntry) => { const da = a.slot.nextDueAt(), db = b.slot.nextDueAt(); return da === db ? (a.lastActiveAt ?? a.openedAt ?? 0) - (b.lastActiveAt ?? b.openedAt ?? 0) : (db > da ? 1 : -1); };
    for (const entry of openList.filter(e => !e.turning).sort(compareDueDesc)) {
      const id = entry.slot.accountId;
      const idleExpired = now - (entry.lastActiveAt ?? entry.openedAt ?? now) >= Math.max(MIN_RESIDENT_MS, entry.slot.maxIdleMs);
      const needSlot = openCount > cap || (openCount + closedDue > cap && entry.slot.nextDueAt() > now);
      if ((!idleExpired && !needSlot) || !(await this.canHibernate(entry.slot, now))) continue;
      if (this.closed || this.emergencyStopped || this.entries.get(id) !== entry || entry.slot.tier !== 'ROTATING') continue;
      try { await entry.slot.connector.close(); } catch { continue; }
      if (this.entries.get(id) === entry) { entry.openedAt = null; entry.hibernating = true; openCount--; if (!this.closed) this.options.onUpdated?.(id); }
    }
    const attempted = new Set<AccountId>();
    while (!this.closed && !this.emergencyStopped) {
      const turnAt = this.now(), activeCount = [...this.entries.values()].filter(isRotatingOpen).length;
      const next = dueEntries(turnAt, attempted).find(e => e.slot.connector.resourceIdentity().open || activeCount < cap);
      if (!next) break;
      const id = next.slot.accountId, abort = new AbortController(), wasOpen = next.slot.connector.resourceIdentity().open;
      attempted.add(id);
      next.turning = true; next.hibernating = false; next.abort = abort;
      try {
        await next.slot.runScheduledTurn(abort.signal);
        if (this.entries.get(id) === next) {
          if (next.slot.connector.resourceIdentity().open) next.openedAt = wasOpen ? (next.openedAt ?? turnAt) : turnAt;
          next.lastActiveAt = this.now(); next.failures = 0; next.retryAt = 0;
        }
      } catch (error) {
        if (this.entries.get(id) === next && !this.closed && !abort.signal.aborted) {
          const code = error instanceof Blocked ? error.code : 'OPERATION_FAILED_PRIVATE_DIAGNOSTICS';
          next.failures += 1;
          next.retryAt = this.now() + nextBackoffMs(next.slot.pollIntervalMs(), next.failures);
          next.slot.onWakeFailed(code);
          if (!next.slot.connector.resourceIdentity().open) next.openedAt = null;
          if (shouldStopGlobally(code)) { this.emergencyStopped = true; this.options.onGlobalStop?.(code, id); }
        }
      } finally {
        if (this.entries.get(id) === next) { next.turning = false; next.abort = undefined; if (!this.closed) this.options.onUpdated?.(id); }
      }
    }
  }
}

export function createWebRuntimeSlot(
  runtime: ReturnType<WebAccountRuntime['slotContext']>, tier: ResourceTier, maxIdleMs: number, now: () => number,
): ManagedWebSlot {
  let state = { nextPollAt: null as number | null, failures: 0 };
  const readCollection = () => readAccountCollectionConfig(runtime.store.db, runtime.accountId);
  const pollIntervalMs = () => {
    const c = readCollection();
    const intervals = c ? [...(c.comments ? [c.commentIntervalMs] : []), ...(c.inbox ? [c.dmIntervalMs] : [])] : [];
    return intervals.length > 0 ? Math.min(...intervals) : 0;
  };
  const slot: ManagedWebSlot = {
    accountId: runtime.accountId, platformId: runtime.platformId, connector: runtime.connector, tier, maxIdleMs,
    isIdle: () => runtime.isIdle(), pollIntervalMs,
    nextDueAt: () => pollIntervalMs() <= 0 ? Number.POSITIVE_INFINITY : (state.nextPollAt ?? 0),
    hasInFlightIntent: () => hasAccountPendingSendOrDraft(runtime.store.db, runtime.accountId, 'intent'),
    hasUnsavedHumanDraft: async () => runtime.hasOpenDialog() || !runtime.isIdle() || hasAccountPendingSendOrDraft(runtime.store.db, runtime.accountId, 'draft'),
    adoptStateFrom: prev => { const s = webSlotStates.get(prev); if (s) { state = s; webSlotStates.set(slot, s); } },
    runScheduledTurn: async signal => {
      if (runtime.isClosing() || isEmergencyStopped(runtime.store)) return;
      const c = readCollection();
      if (!c || (!c.inbox && !c.comments)) return;
      await runtime.connector.open('headless', signal);
      if (c.inbox) await runtime.runObserve('dm', signal);
      if (c.comments) await runtime.runObserve('works', signal);
      state.failures = 0; state.nextPollAt = now() + Math.max(pollIntervalMs(), 1);
    },
    onWakeFailed: () => { state.failures += 1; state.nextPollAt = now() + nextBackoffMs(pollIntervalMs(), state.failures); },
  };
  webSlotStates.set(slot, state);
  return slot;
}

export function syncAccountControllerSlots(
  scheduler: BrowserSlotScheduler, db: Database.Database, now: () => number,
  primary: PlatformConnector, webRuntimes: ReadonlyMap<AccountId, WebAccountRuntime>,
): void {
  if (db.pragma('user_version', { simple: true }) !== 4) return;
  const accounts = new AccountStore(db, now, dirname(db.name)).listAccounts();
  const records = new ResourceTierStore(db, now).list();
  const byId = new Map(records.map(r => [r.accountId, r] as const));
  const tiers = resolveEffectiveResourceTiers(accounts, new Map(records.map(r => [r.accountId, r.tier] as const)));
  const desired = new Set<AccountId>();
  if (primary.platformId === DOUYIN_PLATFORM_ID || isWebBrowserPlatform(primary.platformId)) {
    desired.add(primary.accountId);
    if (!scheduler.getSlot(primary.accountId)) scheduler.register({
      accountId: primary.accountId, platformId: primary.platformId, connector: primary, tier: 'RESIDENT',
      maxIdleMs: DEFAULT_MAX_IDLE_MS, isIdle: () => primary.isIdle(), hasUnsavedHumanDraft: async () => false,
      pollIntervalMs: () => 0, nextDueAt: () => Number.POSITIVE_INFINITY, hasInFlightIntent: () => false,
      runScheduledTurn: async () => {}, onWakeFailed: () => {},
    });
  }
  for (const [accountId, runtime] of webRuntimes) {
    const tier = tiers.get(accountId);
    if (!tier) continue;
    const maxIdleMs = byId.get(accountId)?.maxIdleMs ?? DEFAULT_MAX_IDLE_MS;
    desired.add(accountId);
    const existing = scheduler.getSlot(accountId);
    if (!existing || existing.tier !== tier || existing.maxIdleMs !== maxIdleMs) {
      scheduler.register(createWebRuntimeSlot(runtime.slotContext(), tier, maxIdleMs, now));
    }
    runtime.setSlotStatusProvider(() => scheduler.statusFor(accountId));
  }
  for (const id of scheduler.registeredIds()) if (!desired.has(id)) scheduler.unregister(id);
}

export function mergeAccountSlotStatus<T extends Record<string, unknown>>(
  scheduler: BrowserSlotScheduler, accountId: AccountId, isWeb: boolean, base: T,
): T {
  const slot = isWeb ? scheduler.statusFor(accountId) : null;
  return slot ? { ...base, hibernating: slot.hibernating, nextPollAt: slot.nextPollAt } : base;
}
