import type { AccountId } from '../../contracts/account.js';

export const DEFAULT_PLATFORM_STAGGER_MIN_MS = 1_500;
export const DEFAULT_PLATFORM_STAGGER_MAX_MS = 3_000;

export interface PlatformAutoSendStaggerOptions {
  readonly minDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly rng?: (() => number) | undefined;
}

export interface PlatformStaggerEvaluateInput {
  readonly platformId: string;
  readonly accountId: AccountId;
  readonly activePlatformAccountCount: number;
  readonly now?: number | undefined;
}

export type PlatformStaggerDecision =
  | { allowed: true }
  | { allowed: false; deferUntilMs: number };

interface PlatformStaggerState {
  lastAccountId: AccountId;
  lastSentAt: number;
  nextAllowedAt: number;
}

/**
 * 同平台多账号自动外发轻错峰控制器。
 * 仅用于自动外发，绝不阻塞人工发送；单平台活跃账号数 < 2 时直接放行。
 */
export class PlatformAutoSendStagger {
  readonly minDelayMs: number;
  readonly maxDelayMs: number;
  private readonly now: () => number;
  private readonly rng: () => number;
  private readonly states = new Map<string, PlatformStaggerState>();

  constructor(options: PlatformAutoSendStaggerOptions = {}) {
    const minRaw = options.minDelayMs ?? DEFAULT_PLATFORM_STAGGER_MIN_MS;
    const maxRaw = options.maxDelayMs ?? DEFAULT_PLATFORM_STAGGER_MAX_MS;
    this.minDelayMs = Math.max(0, Math.trunc(Number.isFinite(minRaw) ? minRaw : DEFAULT_PLATFORM_STAGGER_MIN_MS));
    this.maxDelayMs = Math.max(this.minDelayMs, Math.trunc(Number.isFinite(maxRaw) ? maxRaw : DEFAULT_PLATFORM_STAGGER_MAX_MS));
    this.now = options.now ?? Date.now;
    this.rng = options.rng ?? Math.random;
  }

  evaluate(input: PlatformStaggerEvaluateInput): PlatformStaggerDecision {
    if (input.activePlatformAccountCount < 2) {
      return { allowed: true };
    }
    const state = this.states.get(input.platformId);
    if (!state) {
      return { allowed: true };
    }
    const current = input.now ?? this.now();
    if (current < state.nextAllowedAt) {
      return { allowed: false, deferUntilMs: state.nextAllowedAt };
    }
    return { allowed: true };
  }

  recordSent(platformId: string, accountId: AccountId, now?: number): void {
    const sentAt = now ?? this.now();
    const delayMs = this.computeDelayMs();
    const candidateNext = sentAt + delayMs;
    const prev = this.states.get(platformId);
    this.states.set(platformId, {
      lastAccountId: accountId,
      lastSentAt: prev ? Math.max(prev.lastSentAt, sentAt) : sentAt,
      nextAllowedAt: prev ? Math.max(prev.nextAllowedAt, candidateNext) : candidateNext,
    });
  }

  private computeDelayMs(): number {
    const span = this.maxDelayMs - this.minDelayMs;
    if (span <= 0) return this.minDelayMs;
    const raw = this.rng();
    const unit = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.9999999999) : 0.5;
    return this.minDelayMs + Math.floor(unit * (span + 1));
  }
}
