import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  ModelConcurrencyGate,
  type ModelGateSnapshot,
} from '../../src/ai/model-concurrency-gate.js';
import { callBusinessModel } from '../../src/ai/business-model-call.js';
import {
  DEFAULT_PLATFORM_STAGGER_MAX_MS,
  DEFAULT_PLATFORM_STAGGER_MIN_MS,
  PlatformAutoSendStagger,
} from '../../src/app/reply-pipeline/platform-stagger.js';
import {
  DEFAULT_ACCOUNT_ID,
  MOCK_PLATFORM_ID,
  accountsCommandSchema,
  accountSummarySchema,
} from '../../src/contracts/account.js';
import { commandSchema } from '../../src/contracts/client.js';
import type {
  AccountPulseSnapshot,
  DiagnosticsSnapshot,
  ModelGateDiagnosticsSnapshot,
  SchedulerRuntimeSnapshot,
} from '../../src/contracts/diagnostics.js';
import { isMutatingClientCommand, requiredScopeForCommand } from '../../src/contracts/protocol-v2.js';
import { Blocked, targetKey } from '../../src/core/contracts.js';
import { AssistantFacade, MAX_CONCURRENT_OPERATIONS } from '../../src/mcp/assistant-facade.js';
import { assistantTools, operationSchema, statusSchema } from '../../src/mcp/tool-contracts.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { LocalAssistantStore } from '../../src/storage/local-assistant-store.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { EventStore } from '../../src/storage/store.js';
import { candidate, database, privateTemp } from '../helpers.js';
import { setupAssistant } from '../mcp-helpers.js';
import { installFixtureKey, modelFixture } from '../model-provider-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function okModelResponse(text = 'Synthetic reply') {
  return new Response(
    JSON.stringify({
      model: 'deepseek-flash',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('ModelConcurrencyGate', () => {
  test('enforces per-connection concurrency cap and isolates separate connections', async () => {
    const gate = new ModelConcurrencyGate();
    expect(gate.snapshot()).toEqual({
      inFlightTotal: 0,
      queuedByPriority: { HUMAN: 0, AUTO: 0, UTILITY: 0 },
      coolingConnections: 0,
      perConnectionCap: 2,
    });

    const releaseA1 = await gate.acquire({ connectionId: 'conn-a', accountId: 'account_001', priority: 'AUTO' });
    const releaseA2 = await gate.acquire({ connectionId: 'conn-a', accountId: 'account_002', priority: 'AUTO' });
    const releaseB1 = await gate.acquire({ connectionId: 'conn-b', accountId: 'account_003', priority: 'AUTO' });

    let a3Acquired = false;
    const a3Promise = gate.acquire({ connectionId: 'conn-a', accountId: 'account_003', priority: 'AUTO' }).then((release) => {
      a3Acquired = true;
      return release;
    });

    await Promise.resolve();
    expect(a3Acquired).toBe(false);
    expect(gate.snapshot()).toEqual({
      inFlightTotal: 3,
      queuedByPriority: { HUMAN: 0, AUTO: 1, UTILITY: 0 },
      coolingConnections: 0,
      perConnectionCap: 2,
    });

    releaseA1();
    const releaseA3 = await a3Promise;
    expect(a3Acquired).toBe(true);
    expect(gate.snapshot().inFlightTotal).toBe(3);

    releaseA2();
    releaseA3();
    releaseB1();
    // Idempotent release guard
    releaseB1();
    expect(gate.snapshot()).toEqual({
      inFlightTotal: 0,
      queuedByPriority: { HUMAN: 0, AUTO: 0, UTILITY: 0 },
      coolingConnections: 0,
      perConnectionCap: 2,
    });
  });

  test('dequeues strictly by HUMAN > AUTO > UTILITY and round-robins by accountId within the same priority', async () => {
    const gate = new ModelConcurrencyGate({ perConnectionCap: 1 });
    const holderRelease = await gate.acquire({ connectionId: 'conn-1', accountId: 'holder', priority: 'HUMAN' });

    const order: string[] = [];
    const enqueue = (label: string, accountId: string, priority: 'HUMAN' | 'AUTO' | 'UTILITY') =>
      gate.acquire({ connectionId: 'conn-1', accountId, priority }).then((release) => {
        order.push(label);
        release();
      });

    const tasks = [
      enqueue('utility-1', 'acc-a', 'UTILITY'),
      enqueue('auto-a1', 'acc-a', 'AUTO'),
      enqueue('auto-a2', 'acc-a', 'AUTO'),
      enqueue('auto-a3', 'acc-a', 'AUTO'),
      enqueue('auto-b1', 'acc-b', 'AUTO'),
      enqueue('auto-b2', 'acc-b', 'AUTO'),
      enqueue('auto-c1', 'acc-c', 'AUTO'),
      enqueue('human-b1', 'acc-b', 'HUMAN'),
      enqueue('human-a1', 'acc-a', 'HUMAN'),
    ];

    expect(gate.snapshot().queuedByPriority).toEqual({ HUMAN: 2, AUTO: 6, UTILITY: 1 });
    holderRelease();
    await Promise.all(tasks);

    expect(order).toEqual([
      'human-b1',
      'human-a1',
      'auto-a1',
      'auto-b1',
      'auto-c1',
      'auto-a2',
      'auto-b2',
      'auto-a3',
      'utility-1',
    ]);
  });

  test('prevents same-account starvation when an account repeatedly re-enqueues ahead of peers', async () => {
    const gate = new ModelConcurrencyGate({ perConnectionCap: 1 });
    const first = await gate.acquire({ connectionId: 'conn-rr', accountId: 'acc-a', priority: 'AUTO' });

    const order: string[] = [];
    const a2 = gate.acquire({ connectionId: 'conn-rr', accountId: 'acc-a', priority: 'AUTO' }).then((rel) => {
      order.push('a2');
      rel();
    });
    const b1 = gate.acquire({ connectionId: 'conn-rr', accountId: 'acc-b', priority: 'AUTO' }).then((rel) => {
      order.push('b1');
      rel();
    });

    first();
    await Promise.all([a2, b1]);
    expect(order).toEqual(['b1', 'a2']);
  });

  test('cancels queued waiters immediately on AbortSignal without consuming capacity', async () => {
    const gate = new ModelConcurrencyGate({ perConnectionCap: 1 });
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      gate.acquire({ connectionId: 'conn-abort', accountId: 'acc-1', signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: 'MODEL_CANCELLED' });
    expect(gate.snapshot().inFlightTotal).toBe(0);

    const holder = await gate.acquire({ connectionId: 'conn-abort', accountId: 'acc-1', priority: 'HUMAN' });
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = gate.acquire({ connectionId: 'conn-abort', accountId: 'acc-2', priority: 'AUTO', signal: ac1.signal });
    const p2 = gate.acquire({ connectionId: 'conn-abort', accountId: 'acc-3', priority: 'AUTO', signal: ac2.signal });
    const p3 = gate.acquire({ connectionId: 'conn-abort', accountId: 'acc-4', priority: 'UTILITY' });

    expect(gate.snapshot().queuedByPriority).toEqual({ HUMAN: 0, AUTO: 2, UTILITY: 1 });

    ac1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'MODEL_CANCELLED' });

    ac2.abort(new Blocked('EMERGENCY_STOPPED'));
    await expect(p2).rejects.toMatchObject({ code: 'EMERGENCY_STOPPED' });

    expect(gate.snapshot().queuedByPriority).toEqual({ HUMAN: 0, AUTO: 0, UTILITY: 1 });
    holder();
    const release3 = await p3;
    release3();
    expect(gate.snapshot().inFlightTotal).toBe(0);
  });

  test('enforces shared 4_000ms cooldown on noteRateLimited and releases on abortAll', async () => {
    vi.useFakeTimers();
    const gate = new ModelConcurrencyGate({ perConnectionCap: 2, now: () => Date.now() });

    const release1 = await gate.acquire({ connectionId: 'conn-cool', accountId: 'acc-1' });
    const release2 = await gate.acquire({ connectionId: 'conn-cool', accountId: 'acc-2' });

    let thirdStarted = false;
    const thirdPromise = gate.acquire({ connectionId: 'conn-cool', accountId: 'acc-3' }).then((rel) => {
      thirdStarted = true;
      return rel;
    });

    gate.noteRateLimited('conn-cool');
    release1();
    release2();

    // Even after all in-flight slots release, new caller hits active cooldown window
    let cooledAcquired = false;
    const cooledPromise = gate.acquire({ connectionId: 'conn-cool', accountId: 'acc-4' }).then((rel) => {
      cooledAcquired = true;
      return rel;
    });

    // Separate connection must not be blocked by conn-cool's rate-limit cooldown
    const independentRelease = await gate.acquire({ connectionId: 'conn-healthy', accountId: 'acc-4' });
    independentRelease();

    expect(thirdStarted).toBe(false);
    expect(cooledAcquired).toBe(false);
    expect(gate.snapshot().coolingConnections).toBe(1);

    await vi.advanceTimersByTimeAsync(3_999);
    expect(thirdStarted).toBe(false);
    expect(cooledAcquired).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(thirdStarted).toBe(true);
    expect(cooledAcquired).toBe(true);
    (await thirdPromise)();
    (await cooledPromise)();
    expect(gate.snapshot().coolingConnections).toBe(0);

    // abortAll immediately rejects all queued callers across connections without touching in-flight slots
    const busy = await gate.acquire({ connectionId: 'conn-stop', accountId: 'acc-1' });
    const busy2 = await gate.acquire({ connectionId: 'conn-stop', accountId: 'acc-1' });
    const waiting1 = gate.acquire({ connectionId: 'conn-stop', accountId: 'acc-2', priority: 'HUMAN' });
    const waiting2 = gate.acquire({ connectionId: 'conn-stop', accountId: 'acc-3', priority: 'UTILITY' });

    gate.abortAll('EMERGENCY_STOPPED');
    await expect(waiting1).rejects.toMatchObject({ code: 'EMERGENCY_STOPPED' });
    await expect(waiting2).rejects.toMatchObject({ code: 'EMERGENCY_STOPPED' });
    expect(gate.snapshot()).toEqual<ModelGateSnapshot>({
      inFlightTotal: 2,
      queuedByPriority: { HUMAN: 0, AUTO: 0, UTILITY: 0 },
      coolingConnections: 0,
      perConnectionCap: 2,
    });
    busy();
    busy2();
  });
});

describe('callBusinessModel gate wiring', () => {
  async function createModelStore() {
    const root = privateTemp('business-gate-');
    const store = database();
    cleanups.push(() => {
      try { store.close(); } catch { /* already closed */ }
      rmSync(root, { recursive: true, force: true });
    });
    await migrateClient(store, join(root, 'client.sqlite'));
    await migrateAutomation(store, join(root, 'automation.sqlite'));
    store.bindAccount('own-1');
    return { root, store };
  }

  test('preserves legacy behavior when gate is omitted and never consumes budget when aborted in gate queue', async () => {
    const { store } = await createModelStore();
    const transport = vi.fn<typeof fetch>(async () => okModelResponse('Legacy OK'));

    const legacy = await callBusinessModel({
      store,
      purpose: 'REPLY_GENERATION',
      model: 'deepseek-flash',
      key: 'synthetic-only',
      transport,
      messages: [{ role: 'user', content: 'hi' }],
      check: () => {},
      reserve: () => {},
      validate: (result) => result.text,
    });
    expect(legacy.text).toBe('Legacy OK');
    expect(store.budget('MODEL').used).toBe(1);

    // Saturate a 1-slot gate on a fixed connectionId (note legacy calls generate a random connectionId unless binding is provided;
    // test with explicit gate & abortAll / signal via a shared gate and binding-free check)
    const gate = new ModelConcurrencyGate({ perConnectionCap: 1 });
    const abortCtrl = new AbortController();
    const gateSpy = vi.spyOn(gate, 'acquire').mockImplementationOnce(async ({ signal }) => {
      const d = deferred<void>();
      signal?.addEventListener('abort', () => d.reject(new Blocked('MODEL_CANCELLED')), { once: true });
      await d.promise;
      return () => {};
    });

    const reserveSpy = vi.fn();
    const callPromise = callBusinessModel({
      store,
      purpose: 'REPLY_GENERATION',
      model: 'deepseek-flash',
      key: 'synthetic-only',
      transport,
      signal: abortCtrl.signal,
      priority: 'AUTO',
      gate,
      messages: [{ role: 'user', content: 'hello' }],
      check: () => {},
      reserve: reserveSpy,
      validate: (result) => result.text,
    });

    await Promise.resolve();
    expect(gateSpy).toHaveBeenCalledOnce();
    abortCtrl.abort();
    await expect(callPromise).rejects.toMatchObject({ code: 'MODEL_CANCELLED' });
    expect(reserveSpy).not.toHaveBeenCalled();
    expect(store.budget('MODEL').used).toBe(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  async function runBoundCall(opts: {
    store: EventStore;
    binding: import('../../src/ai/business-model-call.js').BoundModelCall;
    gate: ModelConcurrencyGate;
    priority: 'HUMAN' | 'AUTO' | 'UTILITY';
    text: string;
    signal?: AbortSignal;
    reserve?: () => void;
  }) {
    return callBusinessModel({
      store: opts.store,
      purpose: 'REPLY_GENERATION',
      model: opts.binding.snapshot.modelId,
      key: '',
      transport: opts.binding.controller.transport,
      binding: opts.binding,
      priority: opts.priority,
      gate: opts.gate,
      ...(opts.signal ? { signal: opts.signal } : {}),
      messages: [{ role: 'user', content: opts.text }],
      check: () => {},
      reserve: opts.reserve ?? (() => {}),
      validate: (result) => result.text,
    });
  }

  test('real gate queue abort / abortAll never consumes model budget on BoundModelCall', async () => {
    const firstEntered = deferred<void>();
    const firstRelease = deferred<void>();
    let requests = 0;
    const f = await modelFixture(async () => {
      requests++;
      if (requests === 1) {
        firstEntered.resolve();
        await firstRelease.promise;
      }
      return okModelResponse('Bound OK');
    });
    cleanups.push(() => f.close());

    await installFixtureKey(f.service, f.token, { grant: true });
    const controller = (f.service as unknown as { models: NonNullable<import('../../src/app/model-provider-controller.js').ModelProviderController> }).models;
    const grant = controller.guard.automation.active('MODEL')!;
    const binding = { controller, kind: grant.kind, snapshot: controller.guard.snapshot(grant, 'REPLY_GENERATION') };
    const gate = new ModelConcurrencyGate({ perConnectionCap: 1 });
    const beforeUsed = f.store.budget('MODEL').used;

    const p1 = runBoundCall({ store: f.store, binding, gate, priority: 'HUMAN', text: 'first' });
    await firstEntered.promise;

    const ac = new AbortController();
    const reserveQueued = vi.fn();
    const p2 = runBoundCall({ store: f.store, binding, gate, priority: 'AUTO', text: 'second', signal: ac.signal, reserve: reserveQueued });
    const p3 = runBoundCall({ store: f.store, binding, gate, priority: 'UTILITY', text: 'third', reserve: reserveQueued });

    await expect.poll(() => gate.snapshot().queuedByPriority).toEqual({ HUMAN: 0, AUTO: 1, UTILITY: 1 });
    expect(f.store.budget('MODEL').used).toBe(beforeUsed + 1);

    ac.abort();
    await expect(p2).rejects.toMatchObject({ code: 'MODEL_CANCELLED' });

    gate.abortAll('EMERGENCY_STOPPED');
    await expect(p3).rejects.toMatchObject({ code: 'EMERGENCY_STOPPED' });
    expect(reserveQueued).not.toHaveBeenCalled();
    expect(f.store.budget('MODEL').used).toBe(beforeUsed + 1);

    firstRelease.resolve();
    expect((await p1).text).toBe('Bound OK');
    expect(gate.snapshot().inFlightTotal).toBe(0);
    expect(requests).toBe(1);
  });

  test('notes rate limit on MODEL_RATE_LIMITED without retry and releases gate permit in finally', async () => {
    const { store } = await createModelStore();
    const gate = new ModelConcurrencyGate({ perConnectionCap: 1, defaultCooldownMs: 4_000 });
    const noteSpy = vi.spyOn(gate, 'noteRateLimited');
    const transport = vi.fn<typeof fetch>(async () => new Response(null, { status: 429 }));

    await expect(
      callBusinessModel({
        store,
        purpose: 'REPLY_GENERATION',
        model: 'deepseek-flash',
        key: 'synthetic-only',
        transport,
        priority: 'HUMAN',
        gate,
        messages: [{ role: 'user', content: 'hello' }],
        check: () => {},
        reserve: () => {},
        validate: (result) => result.text,
      }),
    ).rejects.toMatchObject({ code: 'MODEL_RATE_LIMITED' });

    expect(transport).toHaveBeenCalledTimes(1);
    expect(noteSpy).toHaveBeenCalledOnce();
    expect(gate.snapshot()).toEqual({
      inFlightTotal: 0,
      queuedByPriority: { HUMAN: 0, AUTO: 0, UTILITY: 0 },
      coolingConnections: 1,
      perConnectionCap: 1,
    });
  });
});

describe('PlatformAutoSendStagger', () => {
  test('allows single-account platforms immediately and staggers >=2 accounts with deterministic rng in [1500, 3000]ms', () => {
    let clock = 10_000;
    const minStagger = new PlatformAutoSendStagger({ now: () => clock, rng: () => 0 });

    expect(minStagger.evaluate({ platformId: 'douyin', accountId: 'account_001', activePlatformAccountCount: 1 })).toEqual({ allowed: true });
    minStagger.recordSent('douyin', 'account_001', 10_000);

    // Single-account platform never gets staggered
    expect(minStagger.evaluate({ platformId: 'douyin', accountId: 'account_001', activePlatformAccountCount: 1, now: 10_100 })).toEqual({ allowed: true });

    // Multi-account platform enforces min 1500ms
    expect(minStagger.evaluate({ platformId: 'douyin', accountId: 'account_002', activePlatformAccountCount: 2, now: 10_100 })).toEqual({
      allowed: false,
      deferUntilMs: 10_000 + DEFAULT_PLATFORM_STAGGER_MIN_MS,
    });
    expect(minStagger.evaluate({ platformId: 'douyin', accountId: 'account_002', activePlatformAccountCount: 2, now: 11_499 })).toEqual({
      allowed: false,
      deferUntilMs: 11_500,
    });
    expect(minStagger.evaluate({ platformId: 'douyin', accountId: 'account_002', activePlatformAccountCount: 2, now: 11_500 })).toEqual({
      allowed: true,
    });

    // Independent platform is unaffected
    expect(minStagger.evaluate({ platformId: 'xiaohongshu', accountId: 'account_xhs', activePlatformAccountCount: 3, now: 10_100 })).toEqual({
      allowed: true,
    });

    // Upper bound 3000ms
    const maxStagger = new PlatformAutoSendStagger({ now: () => clock, rng: () => 0.9999999 });
    maxStagger.recordSent('douyin', 'account_001', 20_000);
    expect(maxStagger.evaluate({ platformId: 'douyin', accountId: 'account_002', activePlatformAccountCount: 2, now: 22_999 })).toEqual({
      allowed: false,
      deferUntilMs: 20_000 + DEFAULT_PLATFORM_STAGGER_MAX_MS,
    });
    expect(maxStagger.evaluate({ platformId: 'douyin', accountId: 'account_002', activePlatformAccountCount: 2, now: 23_000 })).toEqual({
      allowed: true,
    });
  });
});

describe('Protocol v2 & Diagnostics contracts', () => {
  test('validates accounts.setResourceTier command, scope, mutating flag, and preserves accountSummarySchema', () => {
    const commandId = randomUUID();
    const validMin = {
      command: 'accounts',
      action: 'setResourceTier',
      commandId,
      accountRef: 'account_002',
      tier: 'ROTATING',
    };
    const validFull = {
      ...validMin,
      tier: 'RESIDENT',
      maxIdleMs: 180_000,
    };
    expect(accountsCommandSchema.parse(validMin)).toEqual(validMin);
    expect(commandSchema.parse(validFull)).toEqual(validFull);
    expect(requiredScopeForCommand(validMin)).toBe('ACCOUNT');
    expect(isMutatingClientCommand(validMin)).toBe(true);

    for (const invalid of [
      { ...validMin, maxIdleMs: 89_999 },
      { ...validMin, maxIdleMs: 3_600_001 },
      { ...validMin, maxIdleMs: 90_000.5 },
      { ...validMin, tier: 'PAUSED' },
      { ...validMin, extra: true },
      { ...validMin, accountRef: 'bad/ref' },
    ]) {
      expect(accountsCommandSchema.safeParse(invalid).success).toBe(false);
    }

    const summary = {
      id: DEFAULT_ACCOUNT_ID,
      accountRef: DEFAULT_ACCOUNT_ID,
      platform: MOCK_PLATFORM_ID,
      connector: 'mock',
      ownId: null,
      displayLabel: 'Primary',
      status: 'ACTIVE',
      profileRef: 'profile-1',
      capabilities: {
        channels: ['DIRECT_MESSAGE'],
        loginRecovery: false,
        manualSecurityRecovery: false,
        preview: false,
        readback: true,
      },
      autoReplyEnabled: false,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    };
    expect(accountSummarySchema.parse(summary)).toEqual(summary);
    expect(accountSummarySchema.safeParse({ ...summary, tier: 'RESIDENT' }).success).toBe(false);
  });

  test('supports sanitized SchedulerRuntimeSnapshot on DiagnosticsSnapshot', () => {
    const pulse: AccountPulseSnapshot = {
      accountId: DEFAULT_ACCOUNT_ID,
      platformId: 'douyin',
      transport: 'browser',
      effectiveTier: 'RESIDENT',
      configuredTier: 'RESIDENT',
      hibernating: false,
      activeWork: 'collect',
      lastSuccessAt: 1_000,
      nextPollAt: 61_000,
      lastError: null,
      autoReplyReady: true,
    };
    const modelGate: ModelGateDiagnosticsSnapshot = {
      inFlightTotal: 1,
      queuedByPriority: { HUMAN: 0, AUTO: 2, UTILITY: 1 },
      coolingConnections: 0,
      perConnectionCap: 2,
    };
    const scheduler: SchedulerRuntimeSnapshot = {
      sampledAt: 2_000,
      pausedByEmergency: false,
      activeCount: 1,
      accounts: [pulse],
      modelGate,
    };
    const snapshot: DiagnosticsSnapshot = {
      version: 1,
      timeRangeSupported: false,
      model: {
        total: {
          requests: 0,
          knownUsageRequests: 0,
          unknownUsageRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          elapsedSamples: 0,
          averageElapsedMs: null,
          p95ElapsedMs: null,
        },
        groups: [],
      },
      blockers: [],
      collection: {
        channels: [],
        works: { included: 0, historical: 0, review: 0 },
        conversations: { total: 0, neverRead: 0 },
      },
      scheduler,
    };
    expect(snapshot.scheduler).toEqual(scheduler);
  });
});

describe('MCP multi-account routing & backpressure', () => {
  test('accepts optional accountRef on 14 account-scoped tools while preserving legacy inputs', () => {
    const id = randomUUID();
    const hash = 'a'.repeat(64);
    const edit = { operationId: id, eventId: id, selectionId: id, generation: 1, contextVersion: hash, expectedVersion: 0 };

    // Backward compatible empty/legacy inputs
    expect(assistantTools.inbora_get_status.inputSchema.parse({})).toEqual({});
    expect(assistantTools.inbora_get_diagnostics.inputSchema.parse({})).toEqual({});
    expect(assistantTools.inbora_list_inbox.inputSchema.parse({})).toEqual({
      channel: 'ALL',
      status: 'ALL',
      page: 0,
    });

    // Optional accountRef accepted on all 14 account-scoped tools
    for (const [tool, sample] of [
      ['inbora_get_status', { accountRef: 'account_002' }],
      ['inbora_list_inbox', { accountRef: 'account_002', channel: 'DIRECT_MESSAGE', status: 'UNREAD', page: 1 }],
      ['inbora_get_thread', { accountRef: 'account_002', eventId: id }],
      ['inbora_get_diagnostics', { accountRef: 'account_002' }],
      ['inbora_inspect_preview', { accountRef: 'account_002', eventId: id }],
      ['inbora_sync_inbox', { operationId: id, accountRef: 'account_002' }],
      ['inbora_mark_all_read', { operationId: id, accountRef: 'account_002' }],
      ['inbora_set_automatic_reply', { operationId: id, accountRef: 'account_002', enabled: true }],
      ['inbora_refresh_preview', { operationId: id, accountRef: 'account_002', eventId: id }],
      ['inbora_open_reply', { operationId: id, accountRef: 'account_002', eventId: id }],
      ['inbora_save_draft', { ...edit, accountRef: 'account_002', text: 'hello' }],
      ['inbora_generate_suggestion', { ...edit, accountRef: 'account_002' }],
      ['inbora_send_reply', { ...edit, accountRef: 'account_002', text: 'hello' }],
      ['inbora_close_reply', { operationId: id, accountRef: 'account_002', eventId: id, generation: 1 }],
    ] as const) {
      expect(assistantTools[tool].inputSchema.parse(sample)).toMatchObject({ accountRef: 'account_002' });
    }

    // Global tools reject accountRef
    expect(assistantTools.inbora_emergency_stop.inputSchema.safeParse({ operationId: id, accountRef: 'account_002' }).success).toBe(false);
    expect(assistantTools.inbora_get_operation.inputSchema.safeParse({ operationId: id, accountRef: 'account_002' }).success).toBe(false);
  });

  test('routes accountRef through service.dispatch, scopes event lookups, and enforces MAX_CONCURRENT_OPERATIONS = 16', async () => {
    expect(MAX_CONCURRENT_OPERATIONS).toBe(16);
    const f = await setupAssistant();
    const facade = new AssistantFacade(f.service);
    cleanups.push(async () => {
      await facade.close();
      await f.close();
    });

    const session = randomUUID();
    f.service.authority.release(f.token, f.eventId, f.input.generation);

    // Register a secondary mock account in schema4 database
    const secondaryId = 'account_mock';
    await f.service.dispatch(f.gui, {
      command: 'accounts',
      action: 'registerAccount',
      commandId: randomUUID(),
      platform: MOCK_PLATFORM_ID,
      connector: MOCK_PLATFORM_ID,
      accountId: secondaryId,
      ownId: 'own-2',
    });

    // Real secondary inbora_get_status routes to secondary account!
    const primaryStatus = statusSchema.parse(await facade.dispatch(session, 'inbora_get_status', {}));
    const secondaryStatus = statusSchema.parse(await facade.dispatch(session, 'inbora_get_status', { accountRef: secondaryId }));
    expect(primaryStatus.connected).toBe(true);
    expect(secondaryStatus.connected).toBe(true);
    expect(secondaryStatus.assistant.enabled).toBe(false);

    // Seed secondary event & secondary assistant grant in schema4
    const scopedSecondary = new EventStore(f.store.db.name, false, undefined, secondaryId);
    cleanups.push(() => {
      try { scopedSecondary.close(); } catch { /* closed */ }
    });
    const secOccurredAt = new Date(Date.now() - 5_000).toISOString();
    const secPayload = candidate({
      accountId: secondaryId, platformEventId: 'sec-msg-1', conversationId: 'sec-conv-1',
      text: 'Secondary inbound message', occurredAt: secOccurredAt,
    });
    scopedSecondary.observe('DIRECT_MESSAGE', secPayload.conversationId!, [], 'own-2', 'fixture', new Date(Date.parse(secOccurredAt) - 1_000).toISOString());
    const secEventId = scopedSecondary.observe('DIRECT_MESSAGE', secPayload.conversationId!, [secPayload], 'own-2', 'fixture')[0]!;
    new AutomationStore(scopedSecondary).configureCollection({ ownId: 'own-2', comments: false, inbox: true, commentIntervalMs: 30_000, dmIntervalMs: 30_000 });
    scopedSecondary.db.prepare('INSERT INTO collection_targets VALUES(?,?,?,?,?,?,?)').run(
      targetKey(secPayload), 'own-2', secPayload.actorId, 'sec-peer', 'Peer 2', secPayload.conversationId, Date.now());
    scopedSecondary.db.prepare('INSERT INTO discovered_conversations VALUES(?,?,?,?,?,?,?,0)').run(
      secPayload.conversationId, 'own-2', secPayload.actorId, 'sec-peer', 'Peer 2', Date.now(), Date.now());
    new LocalAssistantStore(scopedSecondary).grant({
      ownId: 'own-2', channels: ['DIRECT_MESSAGE'], permissions: { read: true, editControl: true, send: true },
      expiresAt: Date.now() + 86_400_000, modelLimit: 2, sendLimit: 2,
    });

    // Cross-account event isolation: primary eventId rejected when querying secondary accountRef, and vice-versa
    await expect(
      facade.dispatch(session, 'inbora_get_thread', { accountRef: secondaryId, eventId: f.eventId }),
    ).rejects.toThrow('EVENT_NOT_FOUND');
    await expect(
      facade.dispatch(session, 'inbora_get_thread', { eventId: secEventId }),
    ).rejects.toThrow('EVENT_NOT_FOUND');
    await expect(
      facade.dispatch(session, 'inbora_open_reply', { operationId: randomUUID(), accountRef: secondaryId, eventId: f.eventId }),
    ).rejects.toThrow('EVENT_NOT_FOUND');

    // Spy dispatch to verify accountRef forwarding on default primary and secondary account
    const origDispatch = f.service.dispatch.bind(f.service);
    const holdGate = deferred<void>();
    let holdSync = false;
    const dispatched: { command: string; accountRef: string | undefined }[] = [];
    vi.spyOn(f.service, 'dispatch').mockImplementation(async (token, raw, accountRef) => {
      const cmd = raw as { command: string };
      dispatched.push({ command: cmd.command, accountRef });
      if (holdSync && cmd.command === 'syncInbox') {
        await holdGate.promise;
        return { sync: { runId: null, running: false, cancelled: false, source: null, results: [] } };
      }
      if (accountRef === secondaryId && cmd.command === 'syncInbox') {
        return { sync: { runId: null, running: false, cancelled: false, source: null, results: [] } };
      }
      if (accountRef === secondaryId && (cmd.command === 'getInbox' || cmd.command === 'getThread')) {
        return origDispatch(f.gui, raw, accountRef);
      }
      return origDispatch(token, raw, accountRef);
    });

    const secInbox = await facade.dispatch(session, 'inbora_list_inbox', { accountRef: secondaryId }) as {
      items: { eventId: string; text: string }[];
    };
    expect(secInbox.items.map((item) => item.eventId)).toEqual([secEventId]);
    expect(dispatched.at(-1)).toEqual({ command: 'getInbox', accountRef: secondaryId });

    const secThread = await facade.dispatch(session, 'inbora_get_thread', {
      accountRef: secondaryId,
      eventId: secEventId,
    }) as { event: { id: string; text: string } };
    expect(secThread.event.id).toBe(secEventId);
    expect(secThread.event.text).toBe('Secondary inbound message');
    expect(dispatched.at(-1)).toEqual({ command: 'getThread', accountRef: secondaryId });

    const secSyncOp = randomUUID();
    await facade.dispatch(session, 'inbora_sync_inbox', { operationId: secSyncOp, accountRef: secondaryId });
    await facade.drain();
    expect(dispatched.at(-1)).toEqual({ command: 'syncInbox', accountRef: secondaryId });
    expect(operationSchema.parse(await facade.dispatch(session, 'inbora_get_operation', { operationId: secSyncOp })).state).toBe('SUCCEEDED');

    const primSyncOp = randomUUID();
    await facade.dispatch(session, 'inbora_sync_inbox', { operationId: primSyncOp });
    await facade.drain();
    expect(dispatched.at(-1)).toEqual({ command: 'syncInbox', accountRef: DEFAULT_ACCOUNT_ID });

    // Backpressure: fill all 16 concurrent operations, 17th throws ASSISTANT_BUSY without persisting an operation
    holdSync = true;
    const acceptedOps: string[] = [];
    for (let i = 0; i < MAX_CONCURRENT_OPERATIONS; i++) {
      const opId = randomUUID();
      acceptedOps.push(opId);
      const op = operationSchema.parse(await facade.dispatch(session, 'inbora_sync_inbox', { operationId: opId }));
      expect(op.operationId).toBe(opId);
    }

    const rejectedOp = randomUUID();
    await expect(
      facade.dispatch(session, 'inbora_sync_inbox', { operationId: rejectedOp }),
    ).rejects.toThrow('ASSISTANT_BUSY');
    expect(
      f.store.db.prepare('SELECT 1 FROM assistant_operations WHERE operation_id=?').get(rejectedOp),
    ).toBeUndefined();

    // Idempotent replay of an already-accepted operation still returns cleanly while full
    const replayed = operationSchema.parse(await facade.dispatch(session, 'inbora_sync_inbox', { operationId: acceptedOps[0]! }));
    expect(replayed.operationId).toBe(acceptedOps[0]);

    holdGate.resolve();
    await facade.drain();

    // Once drained, new operations succeed again
    const afterDrainOp = randomUUID();
    await facade.dispatch(session, 'inbora_sync_inbox', { operationId: afterDrainOp });
    await facade.drain();
    expect(operationSchema.parse(await facade.dispatch(session, 'inbora_get_operation', { operationId: afterDrainOp })).state).toBe('SUCCEEDED');
  });
});
