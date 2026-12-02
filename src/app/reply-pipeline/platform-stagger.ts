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

export type PlatformStaggerReservation =
  | { allowed: true; commit: (sentAt?: number) => void; release: () => void }
  | { allowed: false; deferUntilMs: number };

interface PlatformInFlight {
  readonly id: number;
  readonly accountId: AccountId;
  readonly deferUntilMs: number;
}

interface PlatformStaggerState {
  lastAccountId: AccountId;
  lastSentAt: number;
  nextAllowedAt: number;
  inFlight: PlatformInFlight | null;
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
  private reservationSeq = 0;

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
    if (state.inFlight) {
      return {
        allowed: false,
        deferUntilMs: Math.max(state.nextAllowedAt, state.inFlight.deferUntilMs, current + Math.max(10, this.minDelayMs)),
      };
    }
    if (current < state.nextAllowedAt) {
      return { allowed: false, deferUntilMs: state.nextAllowedAt };
    }
    return { allowed: true };
  }

  /** 原子占位：检查冷却/在途占位后立即锁定同平台自动外发，防止多账号并发绕过错峰。 */
  reserve(input: PlatformStaggerEvaluateInput): PlatformStaggerReservation {
    const decision = this.evaluate(input);
    if (!decision.allowed) return decision;
    if (input.activePlatformAccountCount < 2) {
      let done = false;
      return {
        allowed: true,
        commit: sentAt => {
          if (done) return;
          done = true;
          this.recordSent(input.platformId, input.accountId, sentAt);
        },
        release: () => { done = true; },
      };
    }
    const current = input.now ?? this.now();
    const delayMs = this.computeDelayMs();
    const id = ++this.reservationSeq;
    const prev = this.states.get(input.platformId);
    const inFlight: PlatformInFlight = {
      id,
      accountId: input.accountId,
      deferUntilMs: current + Math.max(10, delayMs),
    };
    this.states.set(input.platformId, {
      lastAccountId: prev?.lastAccountId ?? input.accountId,
      lastSentAt: prev?.lastSentAt ?? 0,
      nextAllowedAt: prev?.nextAllowedAt ?? 0,
      inFlight,
    });
    let settled = false;
    return {
      allowed: true,
      commit: sentAt => {
        if (settled) return;
        settled = true;
        const st = this.states.get(input.platformId);
        if (st?.inFlight?.id === id) st.inFlight = null;
        this.recordSent(input.platformId, input.accountId, sentAt);
      },
      release: () => {
        if (settled) return;
        settled = true;
        const st = this.states.get(input.platformId);
        if (st?.inFlight?.id === id) st.inFlight = null;
      },
    };
  }

  recordSent(platformId: string, accountId: AccountId, now?: number): void {
    const sentAt = now ?? this.now();
    const delayMs = this.computeDelayMs();
    const candidateNext = sentAt + delayMs;
    const prev = this.states.get(platformId);
    const nextInFlight = prev?.inFlight?.accountId === accountId ? null : (prev?.inFlight ?? null);
    this.states.set(platformId, {
      lastAccountId: accountId,
      lastSentAt: prev ? Math.max(prev.lastSentAt, sentAt) : sentAt,
      nextAllowedAt: prev ? Math.max(prev.nextAllowedAt, candidateNext) : candidateNext,
      inFlight: nextInFlight,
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
