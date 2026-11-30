import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { AccountController } from '../../src/app/account-controller.js';
import { handleAiRuntimeCommand } from '../../src/app/ai-runtime-commands.js';
import { BrowserService } from '../../src/app/browser-service.js';
import {
  BrowserSlotScheduler,
  DEFAULT_MAX_ROTATING_SLOTS,
  MEMORY_PRESSURE_SLOT_CAP,
  MIN_RESIDENT_MS,
  MIN_ROTATING_INTERVAL_MS,
} from '../../src/app/browser-slot-scheduler.js';
import { defaultSettings } from '../../src/app/contracts.js';
import { readDiagnostics } from '../../src/app/diagnostics.js';
import { ClientService } from '../../src/app/service.js';
import { initRuntime } from '../../src/config/runtime.js';
import { BILIBILI_PLATFORM_ID, DOUYIN_PLATFORM_ID, XIAOHONGSHU_PLATFORM_ID } from '../../src/contracts/account.js';
import { DEFAULT_ACCOUNT_ID } from '../../src/core/contracts.js';
import { OnnxEmbeddingManager, type EmbeddingRuntime } from '../../src/knowledge/embedding-engine.js';
import { migrateReplyKnowledge } from '../../src/knowledge/migration.js';
import { ReplyKnowledgeService } from '../../src/knowledge/service.js';
import { ReplyKnowledgeStore } from '../../src/knowledge/store.js';
import { diagnosticsSchema } from '../../src/mcp/tool-contracts.js';
import { BrowserProcessSampler, type BrowserProcessRow } from '../../src/observability/browser-metrics.js';
import { getFleetBrowserResources } from '../../src/observability/fleet-browser-resources.js';
import { AccountAiFeaturesStore, hasAnyLocalOnnxRetrievalPolicy } from '../../src/storage/account-ai-features.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { DEFAULT_MAX_IDLE_MS, ResourceTierStore } from '../../src/storage/resource-tier-store.js';
import { EventStore } from '../../src/storage/store.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { candidate, privateTemp } from '../helpers.js';
import { deferred, modelFixture } from '../model-provider-helpers.js';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function procRow(
  pid: number,
  parentPid: number,
  name: string,
  createdAt: number,
  overrides: Partial<BrowserProcessRow> = {},
): BrowserProcessRow {
  return {
    pid,
    parentPid,
    name,
    createdAt,
    statCreatedAt: createdAt,
    workingSetBytes: 100_000,
    privateBytes: 200_000,
    cpuSeconds: 1,
    ...overrides,
  };
}

function twoEdgeTreeRows(workingSetPerTreeBytes: number): BrowserProcessRow[] {
  const half = Math.floor(workingSetPerTreeBytes / 2);
  return [
    procRow(process.pid, 0, 'node.exe', 100),
    // Tree 1: direct msedge.exe child + renderer
    procRow(1001, process.pid, 'msedge.exe', 200, { workingSetBytes: half - 10_000, privateBytes: half, cpuSeconds: 1.5 }),
    procRow(1002, 1001, 'msedge.exe', 210, { workingSetBytes: 10_000, privateBytes: 20_000, cpuSeconds: 0.5 }),
    // Tree 2: helper wrapper + msedge.exe tree
    procRow(2000, process.pid, 'helper.exe', 220),
    procRow(2001, 2000, 'msedge.exe', 230, {
      workingSetBytes: workingSetPerTreeBytes - half - 20_000,
      privateBytes: half,
      cpuSeconds: 2.0,
    }),
    procRow(2002, 2001, 'msedge.exe', 240, { workingSetBytes: 20_000, privateBytes: 40_000, cpuSeconds: 1.0 }),
    // Excluded processes: WebView2 and unrelated desktop Edge
    procRow(3001, process.pid, 'msedgewebview2.exe', 250, { workingSetBytes: 9_999_999, privateBytes: 9_999_999 }),
    procRow(4001, 0, 'msedge.exe', 260, { workingSetBytes: 9_999_999, privateBytes: 9_999_999 }),
  ];
}

async function setupIntegratedController(initialNow = 1_000_000) {
  let clock = initialNow;
  const freememSpy = vi.spyOn(os, 'freemem').mockReturnValue(4 * 1024 * 1024 * 1024);
  const f = await modelFixture();
  await f.service.close();
  const controller = new AccountController(
    f.store,
    f.service.browser,
    () => clock,
    f.service.authority,
    () => ({
      state: {
        settings: { ...defaultSettings },
        keyPresent: false,
        modelAuthorized: false,
        modelBusy: false,
        recovering: false,
      },
      models: null,
      provider: f.service['provider'],
      signal: new AbortController().signal,
      knowledge: f.service['knowledge'].data,
    }),
  );
  controller.configureWebOptions({ workerMode: 'synthetic' });
  controller.initialize();
  cleanups.push(async () => {
    await controller.close();
    await f.close();
  });

  const secondaryIds = ['xhs_r1', 'xhs_r2', 'bili_rot1', 'xhs_rot2', 'bili_rot3'] as const;
  const registerRotatingAccounts = async () => {
    for (const id of secondaryIds) {
      clock += 1_000;
      const platform = id.startsWith('bili') ? BILIBILI_PLATFORM_ID : XIAOHONGSHU_PLATFORM_ID;
      await controller.dispatch({
        command: 'accounts',
        action: 'registerAccount',
        commandId: randomUUID(),
        platform,
        connector: platform,
        accountId: id,
        ownId: `own_${id}`,
      });
    }
    for (const id of ['xhs_r1', 'bili_rot1', 'xhs_rot2', 'bili_rot3']) {
      const store = new EventStore(f.dbPath, false, undefined, id);
      cleanups.push(async () => store.close());
      new AutomationStore(store, () => clock).configureCollection({
        ownId: `own_${id}`,
        comments: false,
        inbox: true,
        commentIntervalMs: MIN_ROTATING_INTERVAL_MS,
        dmIntervalMs: MIN_ROTATING_INTERVAL_MS,
      });
    }
  };

  let seq = 0;
  const installObserveSpy = () => {
    const spy = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockImplementation(async ({ accountId, index }) => {
      const id = accountId ?? DEFAULT_ACCOUNT_ID;
      if ((index ?? 0) > 0) return null;
      seq += 1;
      const ev = candidate({
        accountId: id,
        platformEventId: `int-msg-${id}-${seq}`,
        conversationId: `int-conv-${id}`,
        text: `Msg ${seq}`,
        occurredAt: new Date(clock).toISOString(),
      });
      return { ownId: `own_${id}`, scope: `int-conv-${id}`, evidenceId: `int-ev-${seq}`, events: [ev] };
    });
    cleanups.push(async () => spy.mockRestore());
    return spy;
  };

  return {
    f,
    controller,
    freememSpy,
    getNow: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    registerRotatingAccounts,
    installObserveSpy,
  };
}

function createToyRuntime(modelId = 'policy-zh-embed-v1'): EmbeddingRuntime {
  const embed = (text: string) => {
    const vec = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    if (/物流|快递/u.test(text)) vec[1] = 1;
    return vec;
  };
  return { modelId, dims: 4, embed, embedSync: embed };
}

test('Scenario A: FleetBrowserResources >= 2GiB pressure shrinks scheduler cap=1 & WAITING falls back to os.freemem()', async () => {
  const ctx = await setupIntegratedController(1_000_000);
  await ctx.registerRotatingAccounts();
  ctx.installObserveSpy();

  const fleet = getFleetBrowserResources(ctx.f.store.db);
  expect(fleet).toBeDefined();
  expect(fleet!.snapshot()).toMatchObject({ state: 'WAITING', reason: 'NO_OWNER', latest: null });

  // 1. While FleetBrowserResources has no sample yet (WAITING), low os.freemem() (<1GiB) triggers cap=1 fallback.
  ctx.freememSpy.mockReturnValue(512 * 1024 * 1024);
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.slotScheduler.summary()).toEqual({
    activeResidentCount: 3,
    activeRotatingSlots: MEMORY_PRESSURE_SLOT_CAP,
    hibernatingCount: 0,
  });

  // 2. Recovering os.freemem() >= 1GiB expands back to DEFAULT_MAX_ROTATING_SLOTS (2).
  ctx.freememSpy.mockReturnValue(4 * 1024 * 1024 * 1024);
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.slotScheduler.summary()).toEqual({
    activeResidentCount: 3,
    activeRotatingSlots: DEFAULT_MAX_ROTATING_SLOTS,
    hibernatingCount: 0,
  });

  // 3. Multi-tree sample >= 2GiB pushes FleetBrowserResources.isMemoryUnderPressure()=true and shrinks cap to 1.
  ctx.advance(MIN_RESIDENT_MS + 5_000);
  const samplerSpy = vi.spyOn(BrowserProcessSampler.prototype, 'sampleRows').mockResolvedValue({
    ok: true,
    rows: twoEdgeTreeRows(2_400_000_000),
    sidecarCreatedAt: 100,
  });
  cleanups.push(async () => samplerSpy.mockRestore());

  await fleet!.sampleOnce();
  expect(fleet!.isMemoryUnderPressure()).toBe(true);
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.slotScheduler.summary().activeRotatingSlots).toBeLessThanOrEqual(MEMORY_PRESSURE_SLOT_CAP);
  expect(ctx.controller.slotScheduler.summary().hibernatingCount).toBeGreaterThanOrEqual(1);
});

test('Scenario B: BrowserSlotScheduler.summary() flows live into FleetBrowserResources.snapshot() & readDiagnostics() with zero DB writes and redaction', async () => {
  const ctx = await setupIntegratedController(2_000_000);
  await ctx.registerRotatingAccounts();
  ctx.installObserveSpy();

  const fleet = getFleetBrowserResources(ctx.f.store.db)!;
  expect(existsSync(join(ctx.f.root, 'reports', 'fleet-browser-resources.json'))).toBe(false);

  // Initial WAITING snapshot reflects 3 resident accounts before any disk write or tick.
  expect(readDiagnostics({ db: ctx.f.store.db }).fleetBrowserResources).toMatchObject({
    state: 'WAITING',
    reason: 'NO_OWNER',
    latest: null,
    slots: { activeResidentCount: 3, activeRotatingSlots: 0, hibernatingCount: 0 },
  });
  expect(existsSync(join(ctx.f.root, 'reports', 'fleet-browser-resources.json'))).toBe(false);

  // Tick 1 wakes 2 rotating slots; readDiagnostics reflects live slot summary immediately.
  await ctx.controller.slotScheduler.tick();
  expect(readDiagnostics({ db: ctx.f.store.db }).fleetBrowserResources?.slots).toEqual({
    activeResidentCount: 3,
    activeRotatingSlots: 2,
    hibernatingCount: 0,
  });

  // Advance past MIN_RESIDENT_MS so a rotating account hibernates while 2-tree Edge telemetry is sampled.
  ctx.advance(MIN_RESIDENT_MS + 5_000);
  const samplerSpy = vi.spyOn(BrowserProcessSampler.prototype, 'sampleRows').mockResolvedValue({
    ok: true,
    rows: twoEdgeTreeRows(800_000_000),
    sidecarCreatedAt: 100,
  });
  cleanups.push(async () => samplerSpy.mockRestore());

  await fleet.sampleOnce();
  await ctx.controller.slotScheduler.tick();

  const changesBefore = ctx.f.store.db.pragma('total_changes', { simple: true });
  const diag = readDiagnostics({ db: ctx.f.store.db });
  expect(ctx.f.store.db.pragma('total_changes', { simple: true })).toBe(changesBefore);
  expect(diag.fleetBrowserResources).toMatchObject({
    state: 'AVAILABLE',
    reason: null,
    latest: {
      treeCount: 2,
      processCount: 4,
      workingSetBytes: 800_000_000,
    },
    slots: ctx.controller.slotScheduler.summary(),
  });
  expect(diag.fleetBrowserResources?.slots?.hibernatingCount).toBeGreaterThanOrEqual(1);
  expect(JSON.stringify(diag.fleetBrowserResources)).not.toMatch(/"(?:pid|rootPid|commandLine|url)":|"samples":\[/iu);
});

test('Scenario C: AccountController.close() waits for in-flight sampleOnce(), handles idempotent/concurrent close(), unregisters WeakMap & passes diagnosticsSchema', async () => {
  const ctx = await setupIntegratedController(3_000_000);
  const fleet = getFleetBrowserResources(ctx.f.store.db);
  expect(fleet).toBeDefined();

  // Repeated initialize() keeps the same FleetBrowserResources instance without leaking timers.
  ctx.controller.initialize();
  expect(getFleetBrowserResources(ctx.f.store.db)).toBe(fleet);

  const sampleStarted = deferred();
  const finishSamplerClose = deferred();
  const samplerSpy = vi.spyOn(BrowserProcessSampler.prototype, 'sampleRows').mockImplementation(async (signal) => {
    sampleStarted.resolve();
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { ok: false, reason: 'CANCELLED' };
  });
  const samplerCloseSpy = vi.spyOn(BrowserProcessSampler.prototype, 'close').mockImplementation(async () => {
    await finishSamplerClose.promise;
  });
  cleanups.push(async () => {
    finishSamplerClose.resolve();
    samplerCloseSpy.mockRestore();
    samplerSpy.mockRestore();
  });

  const inflightSample = fleet!.sampleOnce();
  await sampleStarted.promise;

  // Concurrent close() calls both wait for in-flight/sampler cleanup and clear WeakMap + scheduler provider.
  let closeOneSettled = false;
  let closeTwoSettled = false;
  const closeOne = ctx.controller.close().then(() => {
    closeOneSettled = true;
  });
  const closeTwo = ctx.controller.close().then(() => {
    closeTwoSettled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(getFleetBrowserResources(ctx.f.store.db)).toBeUndefined();
  expect(closeOneSettled).toBe(false);
  expect(closeTwoSettled).toBe(false);

  finishSamplerClose.resolve();
  await Promise.all([closeOne, closeTwo, inflightSample]);
  expect(closeOneSettled).toBe(true);
  expect(closeTwoSettled).toBe(true);

  const afterClose = readDiagnostics({ db: ctx.f.store.db });
  expect(afterClose).not.toHaveProperty('fleetBrowserResources');
  expect(diagnosticsSchema.parse(afterClose)).toEqual(afterClose);
  expect(fleet!.snapshot()).toMatchObject({
    state: 'CLOSED',
    reason: 'CLOSED',
    latest: null,
    hour: null,
    run: null,
  });

  // Subsequent close() remains idempotent.
  await expect(ctx.controller.close()).resolves.toBeUndefined();
});

test('Scenario D: multi-tree fleet telemetry coexists with per-account retrievalPolicy ONNX gating and slot rotation', async () => {
  const ctx = await setupIntegratedController(4_000_000);
  await ctx.registerRotatingAccounts();
  ctx.installObserveSpy();
  await migrateReplyKnowledge(ctx.f.store, join(ctx.f.root, 'knowledge-backup.sqlite'));
  const token = ctx.f.service.authority.issueSession(['READ', 'EDIT', 'APPROVE', 'SEND', 'CONTROL']);

  const payload = Buffer.from('SYNTHETIC-INTEGRATION-ONNX-MODEL-0123456789ABCDEF');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const spec = {
    modelId: 'policy-zh-embed-v1',
    fileName: 'embed.onnx',
    dims: 4,
    expectedSha256: sha256,
    minBytes: 16,
    maxBytes: 1024,
    downloadUrl: 'https://models.example.invalid/onnx/embed.onnx',
  };
  const modelDir = join(ctx.f.root, 'models', 'onnx', spec.modelId);
  await mkdir(modelDir, { recursive: true });
  const modelFile = join(modelDir, spec.fileName);
  await writeFile(modelFile, payload);

  const runtimeFactorySpy = vi.fn(() => createToyRuntime(spec.modelId));
  const transportSpy = vi.fn(async () => new Response(payload, { status: 200 }));
  const knowledgeService = new ReplyKnowledgeService(ctx.f.store, ctx.f.service.authority, ctx.f.root, () => ({
    settings: { ...defaultSettings },
    models: null,
    modelUnavailable: null,
    automation: null,
    signal: new AbortController().signal,
    closing: false,
  }));
  cleanups.push(() => knowledgeService.close());

  const gatedManager = new OnnxEmbeddingManager({
    spec,
    configuredModelPath: modelFile,
    cacheRoot: join(ctx.f.root, 'dl-cache'),
    sharedSearchDirs: [],
    runtimeFactory: runtimeFactorySpy,
    transport: transportSpy,
    getRetrievalPolicy: (accId) =>
      new AccountAiFeaturesStore(ctx.f.store.db, accId ?? ctx.f.service.authority.accountId).get().retrievalPolicy,
    hasAnyActiveOnnxAccount: () => hasAnyLocalOnnxRetrievalPolicy(ctx.f.store.db),
  });
  (knowledgeService as unknown as { embeddings: OnnxEmbeddingManager }).embeddings = gatedManager;
  (knowledgeService as unknown as { data: ReplyKnowledgeStore }).data = new ReplyKnowledgeStore(ctx.f.store, {
    embeddingManager: gatedManager,
  });

  const saved = knowledgeService.data.saveKnowledge(DEFAULT_ACCOUNT_ID, {
    title: '顺丰发货说明',
    topic: '物流',
    text: '下单后24小时内顺丰发货',
    aliases: ['快递'],
    channels: ['DIRECT_MESSAGE'],
  });
  knowledgeService.data.setKnowledgeState(DEFAULT_ACCOUNT_ID, saved.id, 'ACTIVE');

  const samplerSpy = vi.spyOn(BrowserProcessSampler.prototype, 'sampleRows').mockResolvedValue({
    ok: true,
    rows: twoEdgeTreeRows(600_000_000),
    sidecarCreatedAt: 100,
  });
  cleanups.push(async () => samplerSpy.mockRestore());

  const fleet = getFleetBrowserResources(ctx.f.store.db)!;
  await fleet.sampleOnce();
  await ctx.controller.slotScheduler.tick();

  // 1. Default FTS5_ONLY blocks ONNX activation & downloads even with multi-tree fleet active.
  expect(await knowledgeService.dispatch(token, { command: 'replyKnowledge', action: 'embeddingStatus' })).toMatchObject({
    state: 'FALLBACK_FTS5',
    engineMode: 'FTS5_ENHANCED',
    reason: 'RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED',
    retrievalPolicy: 'FTS5_ONLY',
  });
  expect(runtimeFactorySpy).not.toHaveBeenCalled();
  expect(transportSpy).not.toHaveBeenCalled();

  // 2. Switching primary account to LOCAL_ONNX via handleAiRuntimeCommand activates HYBRID_ONNX while secondary stays FTS5_ONLY.
  await handleAiRuntimeCommand(
    { store: ctx.f.store, authority: ctx.f.service.authority, root: ctx.f.root },
    token,
    { command: 'accountAiFeatures', action: 'setRetrievalPolicy', policy: 'LOCAL_ONNX' },
  );
  expect(await knowledgeService.dispatch(token, { command: 'replyKnowledge', action: 'embeddingStatus' })).toMatchObject({
    state: 'REUSED_LOCAL',
    engineMode: 'HYBRID_ONNX',
    retrievalPolicy: 'LOCAL_ONNX',
  });
  expect(runtimeFactorySpy).toHaveBeenCalledTimes(1);
  expect(gatedManager.getRuntime(DEFAULT_ACCOUNT_ID)).not.toBeNull();
  expect(gatedManager.inspectStatus('bili_rot1')).toMatchObject({
    state: 'FALLBACK_FTS5',
    engineMode: 'FTS5_ENHANCED',
    reason: 'RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED',
  });

  // 3. Rotating hibernation + fleet telemetry do not clobber retrievalPolicy and coexist in readDiagnostics().
  ctx.advance(MIN_RESIDENT_MS + 5_000);
  await ctx.controller.slotScheduler.tick();
  await fleet.sampleOnce();
  expect(new AccountAiFeaturesStore(ctx.f.store.db, DEFAULT_ACCOUNT_ID).get().retrievalPolicy).toBe('LOCAL_ONNX');
  expect(readDiagnostics({ db: ctx.f.store.db }).fleetBrowserResources).toMatchObject({
    state: 'AVAILABLE',
    latest: { treeCount: 2, processCount: 4 },
    slots: { activeResidentCount: 3, hibernatingCount: 1 },
  });

  // 4. Switching back to FTS5_ONLY triggers releaseRuntime() cleanly.
  await handleAiRuntimeCommand(
    { store: ctx.f.store, authority: ctx.f.service.authority, root: ctx.f.root },
    token,
    { command: 'accountAiFeatures', action: 'setRetrievalPolicy', policy: 'FTS5_ONLY' },
  );
  expect(await knowledgeService.dispatch(token, { command: 'replyKnowledge', action: 'embeddingStatus' })).toMatchObject({
    state: 'FALLBACK_FTS5',
    engineMode: 'FTS5_ENHANCED',
    reason: 'RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED',
    retrievalPolicy: 'FTS5_ONLY',
  });
  expect(gatedManager.getRuntime(DEFAULT_ACCOUNT_ID)).toBeNull();
});

test('Regression P2.3: os.freemem() throwing does not crash FleetBrowserResources.isMemoryUnderPressure() or reject BrowserSlotScheduler.tick()', async () => {
  const ctx = await setupIntegratedController(5_000_000);
  await ctx.registerRotatingAccounts();
  ctx.installObserveSpy();

  ctx.freememSpy.mockImplementation(() => {
    throw new Error('FREEMEM_UNAVAILABLE');
  });

  const fleet = getFleetBrowserResources(ctx.f.store.db)!;
  expect(() => fleet.isMemoryUnderPressure()).not.toThrow();
  expect(fleet.isMemoryUnderPressure()).toBe(false);

  await expect(ctx.controller.slotScheduler.tick()).resolves.toBeUndefined();
  expect(ctx.controller.slotScheduler.summary()).toEqual({
    activeResidentCount: 3,
    activeRotatingSlots: DEFAULT_MAX_ROTATING_SLOTS,
    hibernatingCount: 0,
  });

  const standalone = new BrowserSlotScheduler({ now: () => ctx.getNow() });
  cleanups.push(() => standalone.close());
  await expect(standalone.tick()).resolves.toBeUndefined();
  standalone.setMemoryPressureProvider(() => {
    throw new Error('PROVIDER_UNAVAILABLE');
  });
  await expect(standalone.tick()).resolves.toBeUndefined();

  const samplerSpy = vi.spyOn(BrowserProcessSampler.prototype, 'sampleRows').mockResolvedValue({
    ok: true,
    rows: twoEdgeTreeRows(2_400_000_000),
    sidecarCreatedAt: 100,
  });
  cleanups.push(async () => samplerSpy.mockRestore());
  await fleet.sampleOnce();
  expect(fleet.isMemoryUnderPressure()).toBe(true);
});

test('Regression P1.2b: concurrent AccountController.close() calls both wait until delayed webRuntime.close() finishes', async () => {
  const ctx = await setupIntegratedController(6_000_000);
  await ctx.controller.dispatch({
    command: 'accounts',
    action: 'registerAccount',
    commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    accountId: 'xhs_slow_close',
    ownId: 'own_xhs_slow_close',
  });

  const webRuntime = ctx.controller.getWebRuntime('xhs_slow_close');
  expect(webRuntime).toBeDefined();

  let webCloseFinished = false;
  const originalClose = webRuntime!.close.bind(webRuntime);
  vi.spyOn(webRuntime!, 'close').mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    try {
      await originalClose();
    } finally {
      webCloseFinished = true;
    }
  });

  let closeOneFinishedBeforeWeb = false;
  let closeTwoFinishedBeforeWeb = false;
  const closeOne = ctx.controller.close().then(() => {
    closeOneFinishedBeforeWeb = !webCloseFinished;
  });
  const closeTwo = ctx.controller.close().then(() => {
    closeTwoFinishedBeforeWeb = !webCloseFinished;
  });

  await Promise.all([closeOne, closeTwo]);
  expect(webCloseFinished).toBe(true);
  expect(closeOneFinishedBeforeWeb).toBe(false);
  expect(closeTwoFinishedBeforeWeb).toBe(false);
});

test('Regression P1.1: close() -> initialize() -> close() closes rebuilt fleet, clears WeakMap, and closes reattached runtime', async () => {
  const ctx = await setupIntegratedController(7_000_000);
  await ctx.controller.dispatch({
    command: 'accounts',
    action: 'registerAccount',
    commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    accountId: 'xhs_reinit',
    ownId: 'own_xhs_reinit',
  });
  const fleet1 = getFleetBrowserResources(ctx.f.store.db);
  expect(fleet1).toBeDefined();

  await ctx.controller.close();
  expect(fleet1!.isClosed).toBe(true);
  expect(getFleetBrowserResources(ctx.f.store.db)).toBeUndefined();
  expect(ctx.controller.getWebRuntime('xhs_reinit')).toBeUndefined();

  ctx.controller.initialize();
  const fleet2 = getFleetBrowserResources(ctx.f.store.db);
  expect(fleet2).toBeDefined();
  expect(fleet2).not.toBe(fleet1);
  expect(fleet2!.isClosed).toBe(false);

  const web2 = ctx.controller.getWebRuntime('xhs_reinit');
  expect(web2).toBeDefined();
  const web2CloseSpy = vi.spyOn(web2!, 'close');

  await ctx.controller.close();
  expect(fleet2!.isClosed).toBe(true);
  expect(getFleetBrowserResources(ctx.f.store.db)).toBeUndefined();
  expect(web2CloseSpy).toHaveBeenCalledTimes(1);
  expect(ctx.controller.getWebRuntime('xhs_reinit')).toBeUndefined();
});

test('Regression P1.2b-retry: close() failure retains failed runtime for retry and settles sibling runtimes before rejecting', async () => {
  const ctx = await setupIntegratedController(8_000_000);
  await ctx.controller.dispatch({
    command: 'accounts',
    action: 'registerAccount',
    commandId: randomUUID(),
    platform: XIAOHONGSHU_PLATFORM_ID,
    connector: XIAOHONGSHU_PLATFORM_ID,
    accountId: 'xhs_retry_close',
    ownId: 'own_xhs_retry_close',
  });
  await ctx.controller.dispatch({
    command: 'accounts',
    action: 'registerAccount',
    commandId: randomUUID(),
    platform: BILIBILI_PLATFORM_ID,
    connector: BILIBILI_PLATFORM_ID,
    accountId: 'bili_sibling_close',
    ownId: 'own_bili_sibling_close',
  });

  const failingWeb = ctx.controller.getWebRuntime('xhs_retry_close')!;
  const siblingWeb = ctx.controller.getWebRuntime('bili_sibling_close')!;
  expect(failingWeb).toBeDefined();
  expect(siblingWeb).toBeDefined();

  const originalFailingClose = failingWeb.close.bind(failingWeb);
  const failingCloseSpy = vi.spyOn(failingWeb, 'close')
    .mockRejectedValueOnce(new Error('TRANSIENT_CLOSE_ERROR'))
    .mockImplementationOnce(() => originalFailingClose());

  let siblingFinishedBeforeReject = false;
  const originalSiblingClose = siblingWeb.close.bind(siblingWeb);
  const siblingCloseSpy = vi.spyOn(siblingWeb, 'close').mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    await originalSiblingClose();
    siblingFinishedBeforeReject = true;
  });

  await expect(ctx.controller.close()).rejects.toThrow('TRANSIENT_CLOSE_ERROR');
  expect(siblingFinishedBeforeReject).toBe(true);
  expect(siblingCloseSpy).toHaveBeenCalledTimes(1);
  expect(ctx.controller.getWebRuntime('bili_sibling_close')).toBeUndefined();
  expect(ctx.controller.getWebRuntime('xhs_retry_close')).toBe(failingWeb);
  expect(failingCloseSpy).toHaveBeenCalledTimes(1);

  await expect(ctx.controller.close()).resolves.toBeUndefined();
  expect(failingCloseSpy).toHaveBeenCalledTimes(2);
  expect(siblingCloseSpy).toHaveBeenCalledTimes(1);
  expect(ctx.controller.getWebRuntime('xhs_retry_close')).toBeUndefined();
});

test('Blank workspace skips primary slot & deleteAccount purges resource tier, promotes ROTATING, and blocks turning slot', async () => {
  const blankRoot = privateTemp('slot-blank-');
  await initRuntime(blankRoot);
  const blankStore = new EventStore(join(blankRoot, 'main.sqlite'), true, undefined, DEFAULT_ACCOUNT_ID);
  await migrateClient(blankStore, join(blankRoot, 'backups', 'c.sqlite'));
  await migrateAutomation(blankStore, join(blankRoot, 'backups', 'a.sqlite'));
  const blankService = new ClientService(blankStore, new BrowserService(blankRoot));
  await blankService.loadSettings();
  cleanups.push(async () => { await blankService.close(); blankStore.close(); await rm(blankRoot, { recursive: true, force: true }); });
  expect(blankService.accounts.slotScheduler.registeredIds()).toEqual([]);

  const ctx = await setupIntegratedController(9_000_000);
  await ctx.registerRotatingAccounts();
  const tierStore = new ResourceTierStore(ctx.f.store.db, ctx.getNow);
  tierStore.save(DEFAULT_ACCOUNT_ID, { tier: 'RESIDENT' });
  tierStore.save('xhs_r1', { tier: 'RESIDENT' });
  tierStore.save('bili_rot3', { tier: 'ROTATING' });

  // While a turning slot open() is suspended, deleteAccount sees slotScheduler.isBusy() and throws ACCOUNT_DELETE_BUSY.
  const rotRuntime = ctx.controller.getWebRuntime('bili_rot3')!;
  const openGate = deferred(), openEntered = deferred();
  const origOpen = rotRuntime.connector.open.bind(rotRuntime.connector);
  vi.spyOn(rotRuntime.connector, 'open').mockImplementationOnce(async (mode, signal) => {
    openEntered.resolve(); await openGate.promise; return origOpen(mode, signal);
  });
  vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);
  const busyTick = ctx.controller.slotScheduler.tick();
  await openEntered.promise;
  expect(ctx.controller.slotScheduler.isBusy('bili_rot3')).toBe(true);
  await expect(ctx.controller.dispatch({
    command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: 'bili_rot3', confirmed: true,
  })).rejects.toThrow('ACCOUNT_DELETE_BUSY');
  openGate.resolve();
  await busyTick;

  // Concurrent configureCollection while deleteAccount awaits webRuntime.close() must never re-register the deleting slot.
  const delRuntime = ctx.controller.getWebRuntime('xhs_rot2')!;
  const closeEntered = deferred(), closeRelease = deferred();
  const origDelClose = delRuntime.close.bind(delRuntime);
  vi.spyOn(delRuntime, 'close').mockImplementationOnce(async () => {
    closeEntered.resolve(); await closeRelease.promise; return origDelClose();
  });
  const guiToken = ctx.f.service.authority.issueSession(['READ', 'EDIT', 'APPROVE', 'SEND', 'CONTROL']);
  const deletingXhsRot2 = ctx.controller.dispatch({
    command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: 'xhs_rot2', confirmed: true,
  });
  await closeEntered.promise;
  await ctx.controller.dispatchMock('xhs_r2', guiToken, {
    command: 'configureCollection',
    settings: { ownId: 'own_xhs_r2', comments: false, inbox: true, commentIntervalMs: MIN_ROTATING_INTERVAL_MS, dmIntervalMs: MIN_ROTATING_INTERVAL_MS },
  });
  expect(ctx.controller.slotScheduler.getSlot('xhs_rot2')).toBeUndefined();
  closeRelease.resolve();
  await deletingXhsRot2;
  expect(ctx.controller.slotScheduler.getSlot('xhs_rot2')).toBeUndefined();
  expect(tierStore.get('xhs_rot2')).toBeNull();

  // Deleting RESIDENT accounts purges account_resource_tier rows and promotes ROTATING once active web accounts <= 3.
  for (const delId of ['xhs_r1', DEFAULT_ACCOUNT_ID] as const) {
    await ctx.controller.dispatch({
      command: 'accounts', action: 'deleteAccount', commandId: randomUUID(), accountRef: delId, confirmed: true,
    });
    expect(ctx.controller.slotScheduler.getSlot(delId)).toBeUndefined();
    expect(tierStore.get(delId)).toBeNull();
  }
  expect(ctx.controller.slotScheduler.getSlot('bili_rot3')?.tier).toBe('RESIDENT');
});

test('P1 headed loginRecovery blocks scheduler hibernation & polling on secondary Douyin and XHS until restored headless', async () => {
  const ctx = await setupIntegratedController(10_000_000);
  await ctx.controller.close();
  const fakePage = () => ({ evaluate: vi.fn(async () => ({ empty: true })), isClosed: () => false, url: () => 'https://www.douyin.com/' });
  ctx.controller.configureWebOptions({
    workerMode: 'synthetic', allowFixture: true,
    douyinLaunch: (async () => ({
      context: { pages: () => [fakePage()], once: vi.fn(), close: vi.fn(async () => {}) },
      notification: fakePage(), dm: fakePage(), actor: { idle: true, run: <T>(fn: () => Promise<T>) => fn() },
      open: vi.fn(async () => {}), close: vi.fn(async () => {}), version: () => '130.0.0.0',
    }) as never) as never,
  });
  ctx.controller.initialize();

  const tierStore = new ResourceTierStore(ctx.f.store.db, ctx.getNow);
  for (const [id, platform] of [['xhs_1', XIAOHONGSHU_PLATFORM_ID], ['xhs_2', XIAOHONGSHU_PLATFORM_ID], ['dy_rot', DOUYIN_PLATFORM_ID], ['xhs_rot', XIAOHONGSHU_PLATFORM_ID]] as const) {
    if (id === 'dy_rot' || id === 'xhs_rot') tierStore.save(id, { tier: 'ROTATING' });
    await ctx.controller.dispatch({ command: 'accounts', action: 'registerAccount', commandId: randomUUID(), platform, connector: platform, accountId: id, ownId: `own_${id}` });
    const s = new EventStore(ctx.f.dbPath, false, undefined, id);
    cleanups.push(async () => s.close());
    new AutomationStore(s, ctx.getNow).configureCollection({ ownId: `own_${id}`, comments: false, inbox: true, commentIntervalMs: 300_000, dmIntervalMs: 300_000 });
  }
  const dyObserve = vi.spyOn(ctx.controller.getWebRuntime('dy_rot')!.connector, 'observe').mockResolvedValue({ newEventIds: [], loaded: 0, unsupported: 0 });
  const xhsObserve = vi.spyOn(BrowserWorkerHost.prototype, 'observe').mockResolvedValue(null);
  await ctx.controller.slotScheduler.tick();
  expect(dyObserve).toHaveBeenCalledTimes(1);
  expect(xhsObserve).toHaveBeenCalledTimes(1);

  const guiToken = ctx.f.service.authority.issueSession(['READ', 'EDIT', 'APPROVE', 'SEND', 'CONTROL']);
  for (const id of ['dy_rot', 'xhs_rot'] as const) {
    await ctx.controller.dispatchMock(id, guiToken, { command: 'browser', open: true, mode: 'headed', loginRecovery: true, manualVisible: true });
    expect(ctx.controller.getWebRuntime(id)?.connector.loginRecovery).toBe(true);
  }
  ctx.advance(DEFAULT_MAX_IDLE_MS + MIN_ROTATING_INTERVAL_MS);
  await ctx.controller.slotScheduler.tick();
  expect(dyObserve).toHaveBeenCalledTimes(1);
  expect(xhsObserve).toHaveBeenCalledTimes(1);
  expect(ctx.controller.getWebRuntime('dy_rot')?.connector.resourceIdentity().open).toBe(true);
  expect(ctx.controller.getWebRuntime('xhs_rot')?.connector.resourceIdentity().open).toBe(true);

  for (const id of ['dy_rot', 'xhs_rot'] as const) {
    await ctx.controller.dispatchMock(id, guiToken, { command: 'browser', open: true, mode: 'headless' });
    expect(ctx.controller.getWebRuntime(id)?.connector.loginRecovery).toBe(false);
  }
  await ctx.controller.slotScheduler.tick();
  expect(dyObserve).toHaveBeenCalledTimes(2);
  expect(xhsObserve).toHaveBeenCalledTimes(2);
  ctx.advance(DEFAULT_MAX_IDLE_MS + 1_000);
  await ctx.controller.slotScheduler.tick();
  expect(ctx.controller.getWebRuntime('dy_rot')?.connector.resourceIdentity().open).toBe(false);
  expect(ctx.controller.getWebRuntime('xhs_rot')?.connector.resourceIdentity().open).toBe(false);
});
