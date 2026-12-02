import { Blocked, requireSafe } from '../core/contracts.js';

export type ModelCallPriority = 'HUMAN' | 'AUTO' | 'UTILITY';

export interface ModelGateSnapshot {
  inFlightTotal: number;
  queuedByPriority: Record<ModelCallPriority, number>;
  coolingConnections: number;
  perConnectionCap: number;
}

export interface ModelConcurrencyGateOptions {
  readonly perConnectionCap?: number | undefined;
  readonly defaultCooldownMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface ModelGateAcquireInput {
  readonly connectionId: string;
  readonly accountId?: string | undefined;
  readonly priority?: ModelCallPriority | undefined;
  readonly signal?: AbortSignal | undefined;
}

const PRIORITIES: readonly ModelCallPriority[] = ['HUMAN', 'AUTO', 'UTILITY'];
const DEFAULT_ACCOUNT_BUCKET = '__default__';
const DEFAULT_PER_CONNECTION_CAP = 2;
const DEFAULT_COOLDOWN_MS = 4_000;

interface Waiter {
  readonly connectionId: string;
  readonly accountId: string;
  readonly priority: ModelCallPriority;
  readonly resolve: (release: () => void) => void;
  readonly reject: (reason: unknown) => void;
  cleanup?: () => void;
  settled: boolean;
}

interface PriorityLane {
  readonly order: string[];
  readonly byAccount: Map<string, Waiter[]>;
  lastServedAccount: string | null;
}

interface ConnectionBucket {
  inFlight: number;
  cooldownUntil: number;
  cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  readonly queues: Record<ModelCallPriority, PriorityLane>;
}

function createLane(): PriorityLane {
  return { order: [], byAccount: new Map(), lastServedAccount: null };
}

function createBucket(): ConnectionBucket {
  return {
    inFlight: 0,
    cooldownUntil: 0,
    cooldownTimer: undefined,
    queues: {
      HUMAN: createLane(),
      AUTO: createLane(),
      UTILITY: createLane(),
    },
  };
}

function laneSize(lane: PriorityLane): number {
  let count = 0;
  for (const list of lane.byAccount.values()) count += list.length;
  return count;
}

function bucketQueueSize(bucket: ConnectionBucket): number {
  return laneSize(bucket.queues.HUMAN) + laneSize(bucket.queues.AUTO) + laneSize(bucket.queues.UTILITY);
}

function resolveAbortSignalReason(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason;
  if (reason instanceof Blocked) return reason;
  if (reason === undefined || (reason instanceof Error && reason.name === 'AbortError')) {
    return new Blocked('MODEL_CANCELLED');
  }
  return reason;
}

function resolveAbortAllReason(reason: unknown): unknown {
  if (reason === undefined) return new Blocked('MODEL_CANCELLED');
  if (typeof reason === 'string' && reason.length > 0) return new Blocked(reason);
  return reason;
}

/**
 * 全局按模型连接控制的并发闸门与三档优先级调度器。
 * 严格按 HUMAN > AUTO > UTILITY 出队，同优先级按 accountId 公平轮转；
 * 支持排队期 AbortSignal 即时取消、急停全清队列与 429 共享短冷却窗口（不自动重试）。
 */
export class ModelConcurrencyGate {
  readonly perConnectionCap: number;
  readonly defaultCooldownMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, ConnectionBucket>();

  constructor(options: ModelConcurrencyGateOptions = {}) {
    const cap = options.perConnectionCap ?? DEFAULT_PER_CONNECTION_CAP;
    const cooldown = options.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.perConnectionCap = Math.max(1, Math.trunc(Number.isFinite(cap) ? cap : DEFAULT_PER_CONNECTION_CAP));
    this.defaultCooldownMs = Math.max(0, Math.trunc(Number.isFinite(cooldown) ? cooldown : DEFAULT_COOLDOWN_MS));
    this.now = options.now ?? Date.now;
  }

  acquire(input: ModelGateAcquireInput): Promise<() => void> {
    requireSafe(typeof input.connectionId === 'string' && input.connectionId.length > 0, 'INVALID_MODEL_CONNECTION');
    if (input.signal?.aborted) {
      return Promise.reject(resolveAbortSignalReason(input.signal));
    }

    const connectionId = input.connectionId;
    const accountId = input.accountId && input.accountId.length > 0 ? input.accountId : DEFAULT_ACCOUNT_BUCKET;
    const priority: ModelCallPriority = input.priority ?? 'AUTO';
    const bucket = this.ensureBucket(connectionId);
    const now = this.now();
    this.pruneCooldown(bucket, now);

    if (bucket.cooldownUntil === 0 && bucket.inFlight < this.perConnectionCap && bucketQueueSize(bucket) === 0) {
      bucket.inFlight += 1;
      bucket.queues[priority].lastServedAccount = accountId;
      return Promise.resolve(this.createRelease(connectionId, bucket));
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        connectionId,
        accountId,
        priority,
        resolve,
        reject,
        settled: false,
      };

      const lane = bucket.queues[priority];
      let accountWaiters = lane.byAccount.get(accountId);
      if (!accountWaiters) {
        accountWaiters = [];
        lane.byAccount.set(accountId, accountWaiters);
        lane.order.push(accountId);
      }
      accountWaiters.push(waiter);

      if (input.signal) {
        const signal = input.signal;
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.removeWaiter(bucket, waiter);
          waiter.cleanup?.();
          this.maybeCleanupBucket(connectionId, bucket, this.now());
          reject(resolveAbortSignalReason(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }

      this.drainConnection(connectionId);
    });
  }

  noteRateLimited(connectionId: string, retryAfterMs?: number): void {
    if (!connectionId) return;
    const raw = retryAfterMs ?? this.defaultCooldownMs;
    const durationMs = Math.max(0, Math.trunc(Number.isFinite(raw) ? raw : this.defaultCooldownMs));
    if (durationMs <= 0) return;
    const now = this.now();
    const bucket = this.ensureBucket(connectionId);
    const until = now + durationMs;
    if (until > bucket.cooldownUntil) {
      bucket.cooldownUntil = until;
      this.clearCooldownTimer(bucket);
    }
    if (bucketQueueSize(bucket) > 0) {
      this.ensureCooldownTimer(connectionId, bucket, now);
    }
  }

  abortAll(reason?: unknown): void {
    const error = resolveAbortAllReason(reason);
    const now = this.now();
    for (const [connectionId, bucket] of this.buckets) {
      this.clearCooldownTimer(bucket);
      for (const priority of PRIORITIES) {
        const lane = bucket.queues[priority];
        const lists = [...lane.byAccount.values()];
        lane.order.length = 0;
        lane.byAccount.clear();
        for (const list of lists) {
          for (const waiter of list) {
            if (waiter.settled) continue;
            waiter.settled = true;
            waiter.cleanup?.();
            waiter.reject(error);
          }
        }
      }
      this.maybeCleanupBucket(connectionId, bucket, now);
    }
  }

  snapshot(): ModelGateSnapshot {
    const now = this.now();
    let inFlightTotal = 0;
    const queuedByPriority: Record<ModelCallPriority, number> = { HUMAN: 0, AUTO: 0, UTILITY: 0 };
    let coolingConnections = 0;

    for (const [connectionId, bucket] of this.buckets) {
      this.pruneCooldown(bucket, now);
      inFlightTotal += bucket.inFlight;
      queuedByPriority.HUMAN += laneSize(bucket.queues.HUMAN);
      queuedByPriority.AUTO += laneSize(bucket.queues.AUTO);
      queuedByPriority.UTILITY += laneSize(bucket.queues.UTILITY);
      if (bucket.cooldownUntil > now) coolingConnections += 1;
      this.maybeCleanupBucket(connectionId, bucket, now);
    }

    return {
      inFlightTotal,
      queuedByPriority,
      coolingConnections,
      perConnectionCap: this.perConnectionCap,
    };
  }

  private ensureBucket(connectionId: string): ConnectionBucket {
    let bucket = this.buckets.get(connectionId);
    if (!bucket) {
      bucket = createBucket();
      this.buckets.set(connectionId, bucket);
    }
    return bucket;
  }

  private clearCooldownTimer(bucket: ConnectionBucket): void {
    if (bucket.cooldownTimer !== undefined) {
      clearTimeout(bucket.cooldownTimer);
      bucket.cooldownTimer = undefined;
    }
  }

  private pruneCooldown(bucket: ConnectionBucket, now: number): void {
    if (bucket.cooldownUntil > 0 && bucket.cooldownUntil <= now) {
      bucket.cooldownUntil = 0;
      this.clearCooldownTimer(bucket);
    }
  }

  private maybeCleanupBucket(connectionId: string, bucket: ConnectionBucket, now: number): void {
    if (bucket.inFlight === 0 && bucket.cooldownUntil <= now && bucketQueueSize(bucket) === 0) {
      this.clearCooldownTimer(bucket);
      this.buckets.delete(connectionId);
    }
  }

  private ensureCooldownTimer(connectionId: string, bucket: ConnectionBucket, now: number): void {
    if (bucket.cooldownTimer !== undefined || bucket.cooldownUntil <= now) return;
    const delayMs = Math.max(1, bucket.cooldownUntil - now);
    const timer = setTimeout(() => {
      if (bucket.cooldownTimer === timer) {
        bucket.cooldownTimer = undefined;
      }
      this.drainConnection(connectionId);
    }, delayMs);
    timer.unref?.();
    bucket.cooldownTimer = timer;
  }

  private createRelease(connectionId: string, bucket: ConnectionBucket): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      bucket.inFlight = Math.max(0, bucket.inFlight - 1);
      this.drainConnection(connectionId);
    };
  }

  private removeWaiter(bucket: ConnectionBucket, waiter: Waiter): void {
    const lane = bucket.queues[waiter.priority];
    const list = lane.byAccount.get(waiter.accountId);
    if (!list) return;
    const index = list.indexOf(waiter);
    if (index !== -1) list.splice(index, 1);
    if (list.length === 0) {
      lane.byAccount.delete(waiter.accountId);
      const orderIndex = lane.order.indexOf(waiter.accountId);
      if (orderIndex !== -1) lane.order.splice(orderIndex, 1);
    }
  }

  private popNextWaiter(bucket: ConnectionBucket): Waiter | undefined {
    for (const priority of PRIORITIES) {
      const lane = bucket.queues[priority];
      if (lane.order.length === 0) continue;
      if (lane.order.length > 1 && lane.order[0] === lane.lastServedAccount) {
        lane.order.push(lane.order.shift()!);
      }
      const accountId = lane.order.shift()!;
      const list = lane.byAccount.get(accountId)!;
      const waiter = list.shift()!;
      if (list.length > 0) {
        lane.order.push(accountId);
      } else {
        lane.byAccount.delete(accountId);
      }
      lane.lastServedAccount = accountId;
      return waiter;
    }
    return undefined;
  }

  private drainConnection(connectionId: string): void {
    const bucket = this.buckets.get(connectionId);
    if (!bucket) return;
    const now = this.now();
    this.pruneCooldown(bucket, now);

    if (bucket.cooldownUntil > now) {
      if (bucketQueueSize(bucket) > 0) {
        this.ensureCooldownTimer(connectionId, bucket, now);
      }
      return;
    }

    while (bucket.inFlight < this.perConnectionCap) {
      const waiter = this.popNextWaiter(bucket);
      if (!waiter) break;
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.cleanup?.();
      bucket.inFlight += 1;
      waiter.resolve(this.createRelease(connectionId, bucket));
    }

    this.maybeCleanupBucket(connectionId, bucket, now);
  }
}
