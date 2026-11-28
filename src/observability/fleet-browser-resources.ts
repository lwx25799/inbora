import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { MOCK_PLATFORM_ID } from '../contracts/account.js';
import {
  browserResourceReasons,
  type BrowserResourceReason,
  type BrowserResourceWindow,
  type FleetBrowserResourceLatest,
  type FleetBrowserResourcesSnapshot,
  type FleetSlotSummary,
} from '../contracts/browser-resources.js';
import {
  BrowserProcessSampler,
  type BrowserProcessFailure,
  type BrowserProcessRow,
} from './browser-metrics.js';

export type {
  FleetBrowserResourceLatest,
  FleetBrowserResourcesSnapshot,
  FleetSlotSummary,
} from '../contracts/browser-resources.js';

export interface FleetBrowserProcessSample {
  readonly treeCount: number;
  readonly processCount: number;
  readonly workingSetBytes: number;
  readonly privateBytes: number;
  readonly cpuSeconds: number;
}

export type FleetBrowserProcessResult =
  | { ok: true; value: FleetBrowserProcessSample }
  | { ok: false; reason: BrowserProcessFailure };

export interface FleetBrowserResourcesOptions {
  root: string;
  now?: () => number;
  sample?: (signal: AbortSignal, options?: { maxAgeMs?: number }) => Promise<FleetBrowserProcessResult>;
  onUpdated?: () => void;
  getSlotSummary?: (() => FleetSlotSummary | null) | undefined;
  hasActiveBrowser?: (() => boolean) | undefined;
  beforeSnapshot?: (() => void) | undefined;
  memoryPressureBytes?: number;
  freeMemoryBytes?: () => number;
  minFreeMemoryBytes?: number;
}

interface FleetResourceSample extends FleetBrowserResourceLatest {
  sampledAt: number;
}

const INTERVAL_MS = 60_000;
const STALE_MS = 150_000;
const RETENTION_MS = 86_400_000;
const MAX_SAMPLES = 1_440;
const MAX_REPORT_BYTES = 2_097_152;
const SAMPLE_TIMEOUT_MS = 5_000;
const DEFAULT_MIN_FREE_MEMORY_BYTES = 1_073_741_824;
const DEFAULT_MEMORY_PRESSURE_BYTES = 2_147_483_648;

function summarize(samples: readonly FleetResourceSample[]): BrowserResourceWindow | null {
  if (samples.length === 0) return null;
  const distribution = (key: 'workingSetBytes' | 'privateBytes') => {
    const values = samples.map((sample) => sample[key]).sort((a, b) => a - b);
    return {
      p50: values[Math.ceil(values.length * 0.5) - 1]!,
      p95: values[Math.ceil(values.length * 0.95) - 1]!,
      max: values.at(-1)!,
    };
  };
  return {
    samples: samples.length,
    workingSetBytes: distribution('workingSetBytes'),
    privateBytes: distribution('privateBytes'),
  };
}

/** 旁路多树纯函数归因：聚合同一 Sidecar 下的所有 msedge.exe 进程树，绝不返回 PROCESS_AMBIGUOUS。 */
export function attributeFleetBrowserProcesses(
  rows: readonly BrowserProcessRow[],
  sidecarPid: number,
  sidecarCreatedAt: number,
): FleetBrowserProcessResult {
  const byPid = new Map<number, BrowserProcessRow>();
  for (const row of rows) {
    if (byPid.has(row.pid)) return { ok: false, reason: 'INVALID_SAMPLE' };
    byPid.set(row.pid, row);
  }
  const sidecar = byPid.get(sidecarPid);
  if (!sidecar || sidecar.createdAt !== sidecarCreatedAt) {
    return { ok: false, reason: 'PROCESS_UNAVAILABLE' };
  }

  const descendants = new Set<number>([sidecarPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      const parent = byPid.get(row.parentPid);
      if (parent && descendants.has(parent.pid) && row.createdAt >= parent.createdAt && !descendants.has(row.pid)) {
        descendants.add(row.pid);
        changed = true;
      }
    }
  }

  const browsers = rows.filter(
    (row) => descendants.has(row.pid) && row.name.toLowerCase() === 'msedge.exe',
  );
  if (browsers.length === 0) {
    return { ok: false, reason: 'PROCESS_UNAVAILABLE' };
  }

  const browserSet = new Set(browsers.map((row) => row.pid));
  const roots = new Set<number>();
  for (const browser of browsers) {
    let topPid = browser.pid;
    const seen = new Set<number>([browser.pid]);
    let parent = byPid.get(browser.parentPid);
    while (parent && parent.pid !== sidecarPid && !seen.has(parent.pid)) {
      seen.add(parent.pid);
      if (browserSet.has(parent.pid)) {
        topPid = parent.pid;
      }
      parent = byPid.get(parent.parentPid);
    }
    roots.add(topPid);
  }

  if (
    browsers.some(
      (row) =>
        row.workingSetBytes === null ||
        row.privateBytes === null ||
        row.cpuSeconds === null ||
        row.statCreatedAt !== row.createdAt,
    )
  ) {
    return { ok: false, reason: 'PROCESS_UNAVAILABLE' };
  }

  const workingSetBytes = browsers.reduce((sum, row) => sum + row.workingSetBytes!, 0);
  const privateBytes = browsers.reduce((sum, row) => sum + row.privateBytes!, 0);
  const cpuSeconds = browsers.reduce((sum, row) => sum + row.cpuSeconds!, 0);

  if (
    !Number.isSafeInteger(workingSetBytes) ||
    !Number.isSafeInteger(privateBytes) ||
    workingSetBytes <= 0 ||
    privateBytes <= 0 ||
    !Number.isFinite(cpuSeconds) ||
    cpuSeconds < 0
  ) {
    return { ok: false, reason: 'INVALID_SAMPLE' };
  }

  return {
    ok: true,
    value: {
      treeCount: roots.size,
      processCount: browsers.length,
      workingSetBytes,
      privateBytes,
      cpuSeconds,
    },
  };
}

/** 多浏览器进程树单飞采样、内存压力判定与严格脱敏只读缓存。 */
export class FleetBrowserResources {
  private readonly now: () => number;
  private readonly sampler: BrowserProcessSampler;
  private readonly sample: (signal: AbortSignal, options?: { maxAgeMs?: number }) => Promise<FleetBrowserProcessResult>;
  private readonly directory: string;
  private readonly report: string;
  private readonly temporary: string;
  private readonly freeMemoryBytes: () => number;
  private readonly minFreeMemoryBytes: number;
  private readonly memoryPressureBytes: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private closed = false;
  private started = false;
  private state: FleetBrowserResourcesSnapshot['state'] = 'WAITING';
  private reason: BrowserResourceReason | null = 'NO_OWNER';
  private samples: FleetResourceSample[] = [];
  private latestSample: FleetResourceSample | null = null;

  constructor(private readonly options: FleetBrowserResourcesOptions) {
    this.now = options.now ?? Date.now;
    this.sampler = new BrowserProcessSampler();
    this.sample =
      options.sample ??
      (async (signal, sampling) => {
        const raw = await this.sampler.sampleRows(signal, sampling);
        return raw.ok ? attributeFleetBrowserProcesses(raw.rows, process.pid, raw.sidecarCreatedAt) : raw;
      });
    this.directory = join(resolve(options.root), 'reports');
    this.report = join(this.directory, 'fleet-browser-resources.json');
    this.temporary = `${this.report}.tmp`;
    this.freeMemoryBytes = options.freeMemoryBytes ?? (() => os.freemem());
    this.minFreeMemoryBytes = options.minFreeMemoryBytes ?? DEFAULT_MIN_FREE_MEMORY_BYTES;
    this.memoryPressureBytes = options.memoryPressureBytes ?? DEFAULT_MEMORY_PRESSURE_BYTES;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.timer = setInterval(() => {
      if (!this.options.hasActiveBrowser || this.safeHasActiveBrowser()) {
        void this.sampleOnce();
      }
    }, INTERVAL_MS);
    this.timer.unref();
    if (this.safeHasActiveBrowser() === true) {
      void this.sampleOnce();
    }
  }

  ownerReady(): void {
    if (this.closed) return;
    if (this.options.hasActiveBrowser && !this.safeHasActiveBrowser()) return;
    void this.sampleOnce();
  }

  sampleOnce(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.inflight) return this.inflight;
    const operation = this.collect();
    this.inflight = operation;
    void operation.finally(() => {
      if (this.inflight === operation) this.inflight = null;
    });
    return operation;
  }

  isMemoryUnderPressure(): boolean {
    let freeBytes: number;
    try {
      freeBytes = this.freeMemoryBytes();
    } catch {
      try {
        freeBytes = os.freemem();
      } catch {
        freeBytes = Number.POSITIVE_INFINITY;
      }
    }
    if (Number.isFinite(freeBytes) && freeBytes >= 0 && freeBytes < this.minFreeMemoryBytes) {
      return true;
    }
    if (!this.closed && this.state === 'AVAILABLE' && this.latestSample !== null) {
      const age = this.now() - this.latestSample.sampledAt;
      if (age >= 0 && age <= STALE_MS && this.latestSample.workingSetBytes >= this.memoryPressureBytes) {
        return true;
      }
    }
    return false;
  }

  snapshot(): FleetBrowserResourcesSnapshot {
    if (this.closed) {
      const slots = this.readSlotSummary();
      return {
        state: 'CLOSED',
        reason: 'CLOSED',
        intervalMs: INTERVAL_MS,
        sampledAt: null,
        latest: null,
        hour: null,
        run: null,
        slots,
      };
    }
    try { this.options.beforeSnapshot?.(); } catch { /* 只读同步刷新失败不得阻塞诊断输出 */ }
    const slots = this.readSlotSummary();
    const now = this.now();
    const validSamples = this.samples.filter((sample) => sample.sampledAt >= now - RETENTION_MS);
    const last = this.latestSample;
    const stale = last !== null && now - last.sampledAt > STALE_MS;
    return {
      state: stale ? 'STALE' : this.state,
      reason: stale ? 'SAMPLE_STALE' : this.reason,
      intervalMs: INTERVAL_MS,
      sampledAt: last?.sampledAt ?? null,
      latest: last
        ? {
            treeCount: last.treeCount,
            processCount: last.processCount,
            workingSetBytes: last.workingSetBytes,
            privateBytes: last.privateBytes,
            cpuSeconds: last.cpuSeconds,
            elapsedMs: last.elapsedMs,
          }
        : null,
      hour: summarize(validSamples.filter((sample) => sample.sampledAt >= now - 3_600_000)),
      run: summarize(validSamples),
      slots,
    };
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      this.closed = true;
      if (this.timer !== null) {
        clearInterval(this.timer);
        this.timer = null;
      }
      this.samples = [];
      this.latestSample = null;
      this.controller?.abort();
      await Promise.all([this.inflight, this.sampler.close()]);
    })();
    return this.closing;
  }

  private safeHasActiveBrowser(): boolean {
    try {
      return Boolean(this.options.hasActiveBrowser?.());
    } catch {
      return false;
    }
  }

  private readSlotSummary(): FleetSlotSummary | null {
    if (!this.options.getSlotSummary) return null;
    try {
      const summary = this.options.getSlotSummary();
      if (!summary) return null;
      const { activeResidentCount, activeRotatingSlots, hibernatingCount } = summary;
      if (
        !Number.isSafeInteger(activeResidentCount) ||
        activeResidentCount < 0 ||
        !Number.isSafeInteger(activeRotatingSlots) ||
        activeRotatingSlots < 0 ||
        !Number.isSafeInteger(hibernatingCount) ||
        hibernatingCount < 0
      ) {
        return null;
      }
      return {
        activeResidentCount,
        activeRotatingSlots,
        hibernatingCount,
      };
    } catch {
      return null;
    }
  }

  private updated(): void {
    if (!this.closed) {
      try {
        this.options.onUpdated?.();
      } catch {
        /* 订阅者回调异常不得影响采样主流程 */
      }
    }
  }

  private trim(now: number): void {
    this.samples = this.samples.filter((sample) => sample.sampledAt >= now - RETENTION_MS).slice(-MAX_SAMPLES);
  }

  private async collect(): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, SAMPLE_TIMEOUT_MS);
    timeout.unref();
    const started = performance.now();
    try {
      const cancelled = new Promise<FleetBrowserProcessResult>((resolveResult) => {
        controller.signal.addEventListener(
          'abort',
          () => resolveResult({ ok: false, reason: timedOut ? 'TIMEOUT' : 'CANCELLED' }),
          { once: true },
        );
      });
      const sampling = this.state === 'AVAILABLE' ? undefined : { maxAgeMs: 0 };
      const result = await Promise.race([this.sample(controller.signal, sampling), cancelled]);
      if (this.closed) return;
      if (!result.ok) {
        this.state = 'UNAVAILABLE';
        this.reason = browserResourceReasons.includes(result.reason) ? result.reason : 'INVALID_SAMPLE';
        return;
      }
      const value = result.value;
      const sampledAt = this.now();
      if (
        ![value.treeCount, value.processCount, value.workingSetBytes, value.privateBytes].every(
          (n) => Number.isSafeInteger(n) && n > 0,
        ) ||
        !Number.isFinite(value.cpuSeconds) ||
        value.cpuSeconds < 0 ||
        !Number.isSafeInteger(sampledAt) ||
        sampledAt < 0
      ) {
        this.state = 'UNAVAILABLE';
        this.reason = 'INVALID_SAMPLE';
        return;
      }
      this.latestSample = {
        sampledAt,
        treeCount: value.treeCount,
        processCount: value.processCount,
        workingSetBytes: value.workingSetBytes,
        privateBytes: value.privateBytes,
        cpuSeconds: value.cpuSeconds,
        elapsedMs: Math.max(0, Math.round(performance.now() - started)),
      };
      this.samples.push(this.latestSample);
      this.trim(sampledAt);
      this.state = 'AVAILABLE';
      this.reason = null;
      if (!(await this.saveReport()) && !this.closed) {
        this.reason = 'REPORT_WRITE_FAILED';
      }
    } catch {
      if (!this.closed) {
        this.state = 'UNAVAILABLE';
        this.reason = 'PROCESS_UNAVAILABLE';
      }
    } finally {
      clearTimeout(timeout);
      if (this.controller === controller) this.controller = null;
      await this.sampler.close();
      this.updated();
    }
  }

  private async saveReport(): Promise<boolean> {
    const body = JSON.stringify({ version: 1, ...this.snapshot(), samples: this.samples });
    if (Buffer.byteLength(body) > MAX_REPORT_BYTES) return false;
    try {
      await mkdir(this.directory, { recursive: true });
      const directory = await lstat(this.directory);
      if (!directory.isDirectory() || directory.isSymbolicLink()) return false;
      for (const path of [this.report, this.temporary]) {
        try {
          const existing = await lstat(path);
          if (!existing.isFile() || existing.isSymbolicLink()) return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        }
      }
      if (this.closed) return false;
      await unlink(this.temporary).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
      if (this.closed) return false;
      await writeFile(this.temporary, body, { mode: 0o600, flag: 'wx' });
      if (this.closed) return false;
      await rename(this.temporary, this.report);
      return true;
    } catch {
      return false;
    } finally {
      await unlink(this.temporary).catch(() => {});
    }
  }
}

const fleetRegistry = new WeakMap<object, FleetBrowserResources>();

export function registerFleetBrowserResources(db: object, fleet: FleetBrowserResources): void {
  fleetRegistry.set(db, fleet);
}

export function unregisterFleetBrowserResources(db: object): void {
  fleetRegistry.delete(db);
}

export function getFleetBrowserResources(db: object): FleetBrowserResources | undefined {
  return fleetRegistry.get(db);
}

export interface FleetSlotSchedulerPort {
  summary(): FleetSlotSummary;
  registeredIds(): readonly string[];
  getSlot(
    accountId: string,
  ): { platformId: string; connector: { platformId: string; resourceIdentity(): { open: boolean } } } | undefined;
  setMemoryPressureProvider(provider: (() => boolean) | undefined): void;
}

export function attachFleetBrowserResources(
  db: object,
  root: string,
  now: () => number,
  scheduler: FleetSlotSchedulerPort,
  existing?: FleetBrowserResources | null,
  beforeSnapshot?: () => void,
): FleetBrowserResources {
  if (existing && !existing.isClosed) {
    registerFleetBrowserResources(db, existing);
    scheduler.setMemoryPressureProvider(() => existing.isMemoryUnderPressure());
    existing.start();
    return existing;
  }
  const fleet = new FleetBrowserResources({
    root,
    now,
    beforeSnapshot,
    getSlotSummary: () => scheduler.summary(),
    hasActiveBrowser: () => {
      try { beforeSnapshot?.(); } catch { /* ignore */ }
      return scheduler.registeredIds().some((id) => {
        const slot = scheduler.getSlot(id);
        return (
          slot !== undefined &&
          slot.platformId !== MOCK_PLATFORM_ID &&
          slot.connector.platformId !== MOCK_PLATFORM_ID &&
          slot.connector.resourceIdentity().open
        );
      });
    },
  });
  scheduler.setMemoryPressureProvider(() => fleet.isMemoryUnderPressure());
  registerFleetBrowserResources(db, fleet);
  fleet.start();
  return fleet;
}

export async function detachFleetBrowserResources(
  db: object,
  fleet: FleetBrowserResources | null,
  scheduler?: Pick<FleetSlotSchedulerPort, 'setMemoryPressureProvider'>,
): Promise<void> {
  unregisterFleetBrowserResources(db);
  scheduler?.setMemoryPressureProvider(undefined);
  await fleet?.close();
}
