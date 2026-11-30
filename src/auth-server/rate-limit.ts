export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSec: number;
}

interface Bucket {
  timestamps: number[];
}

export class SlidingWindowLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly windowMs: number,
    private readonly maxAttempts: number,
    private readonly maxBuckets = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  private pruneBucket(key: string, current: number): Bucket {
    const existing = this.buckets.get(key);
    if (!existing) return { timestamps: [] };
    const cutoff = current - this.windowMs;
    const kept = existing.timestamps.filter((ts) => ts > cutoff);
    if (kept.length === 0) {
      this.buckets.delete(key);
      return { timestamps: [] };
    }
    existing.timestamps = kept;
    return existing;
  }

  private evictIfFull(): void {
    if (this.buckets.size < this.maxBuckets) return;
    const current = this.now();
    for (const [key] of this.buckets) {
      this.pruneBucket(key, current);
      if (this.buckets.size < this.maxBuckets) return;
    }
    const oldestKey = this.buckets.keys().next().value;
    if (oldestKey !== undefined) this.buckets.delete(oldestKey);
  }

  check(key: string): RateLimitDecision {
    const current = this.now();
    const bucket = this.pruneBucket(key, current);
    if (bucket.timestamps.length < this.maxAttempts) {
      return { allowed: true, retryAfterSec: 0 };
    }
    const oldest = bucket.timestamps[0]!;
    const retryAfterMs = Math.max(1000, oldest + this.windowMs - current);
    return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
  }

  record(key: string): RateLimitDecision {
    const current = this.now();
    const bucket = this.pruneBucket(key, current);
    if (bucket.timestamps.length === 0) {
      this.evictIfFull();
      this.buckets.set(key, bucket);
    }
    bucket.timestamps.push(current);
    if (bucket.timestamps.length <= this.maxAttempts) {
      return { allowed: true, retryAfterSec: 0 };
    }
    const oldest = bucket.timestamps[0]!;
    const retryAfterMs = Math.max(1000, oldest + this.windowMs - current);
    return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }
}
