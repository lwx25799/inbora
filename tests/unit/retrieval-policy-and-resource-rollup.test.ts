import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { handleAiRuntimeCommand } from '../../src/app/ai-runtime-commands.js';
import { WorkbenchAuthority } from '../../src/app/authority.js';
import { readDiagnostics } from '../../src/app/diagnostics.js';
import { isReadOnlySidecarCommand } from '../../src/app/service-guards.js';
import {
  accountAiFeaturesCommandSchema,
  accountAiFeaturesSchema,
  DEFAULT_ACCOUNT_AI_FEATURES,
} from '../../src/contracts/ai-runtime.js';
import { isMutatingClientCommand } from '../../src/contracts/protocol-v2.js';
import { OnnxEmbeddingManager, type EmbeddingRuntime } from '../../src/knowledge/embedding-engine.js';
import { migrateReplyKnowledge } from '../../src/knowledge/migration.js';
import { ReplyKnowledgeService } from '../../src/knowledge/service.js';
import { ReplyKnowledgeStore } from '../../src/knowledge/store.js';
import { diagnosticsSchema } from '../../src/mcp/tool-contracts.js';
import { attributeBrowserProcesses, type BrowserProcessRow } from '../../src/observability/browser-metrics.js';
import {
  attributeFleetBrowserProcesses,
  FleetBrowserResources,
  getFleetBrowserResources,
  registerFleetBrowserResources,
  unregisterFleetBrowserResources,
  type FleetBrowserProcessResult,
  type FleetSlotSummary,
} from '../../src/observability/fleet-browser-resources.js';
import {
  AccountAiFeaturesStore,
  hasAnyLocalOnnxRetrievalPolicy,
} from '../../src/storage/account-ai-features.js';
import { migrateAutomation } from '../../src/storage/automation-migration.js';
import { AutomationStore } from '../../src/storage/automation-store.js';
import { migrateClient } from '../../src/storage/client-migration.js';
import { migrateLocalAssistant } from '../../src/storage/local-assistant-migration.js';
import { migrateToSchema4 } from '../../src/storage/schema4-migration.js';
import { EventStore } from '../../src/storage/store.js';
import { privateTemp } from '../helpers.js';

const cleanupDirs: string[] = [];
const stores: EventStore[] = [];
const fleets: FleetBrowserResources[] = [];

afterEach(async () => {
  await Promise.all(fleets.splice(0).map((fleet) => fleet.close()));
  for (const store of stores.splice(0)) store.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createRoot(prefix: string): string {
  const dir = privateTemp(prefix);
  cleanupDirs.push(dir);
  return dir;
}

function createToyRuntime(modelId = 'policy-zh-embed-v1'): EmbeddingRuntime {
  const embed = (text: string) => {
    const vec = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    if (/物流|快递/u.test(text)) vec[1] = 1;
    return vec;
  };
  return { modelId, dims: 4, embed, embedSync: embed };
}

function row(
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
    workingSetBytes: 100,
    privateBytes: 200,
    cpuSeconds: 1,
    ...overrides,
  };
}

function createFleet(
  options: Omit<ConstructorParameters<typeof FleetBrowserResources>[0], 'root'> & { root?: string } = {},
): FleetBrowserResources {
  const fleet = new FleetBrowserResources({ root: options.root ?? createRoot('fleet-res-'), ...options });
  fleets.push(fleet);
  return fleet;
}

test('accountAiFeatures 保持向后兼容：缺表纯只读、旧5字段回填 FTS5_ONLY、省略字段保存兼容', async () => {
  const root = createRoot('r31-compat-');
  const store = new EventStore(join(root, 'main.sqlite'), true);
  stores.push(store);
  await migrateClient(store, join(root, 'client.sqlite'));
  store.bindAccount('account_001', 'own-1');

  const featureStore = new AccountAiFeaturesStore(store.db, 'account_001', () => 10_000);
  expect(featureStore.get()).toEqual({
    ...DEFAULT_ACCOUNT_AI_FEATURES,
    retrievalPolicy: 'FTS5_ONLY',
  });
  const tableBefore = store.db
    .prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='account_ai_features'")
    .get();
  expect(tableBefore).toBeUndefined();
  expect(hasAnyLocalOnnxRetrievalPolicy(store.db)).toBe(false);

  // 直接验证 zod schema 对旧 5 字段向后兼容自动补齐
  const parsedLegacy = accountAiFeaturesSchema.safeParse({
    visionEnabled: true,
    mediaReplyEnabled: false,
    enabledBusinessTools: ['query_order_status'],
    toolEndpoints: {},
    syncCustomerAvatars: true,
  });
  expect(parsedLegacy.success).toBe(true);
  if (parsedLegacy.success) {
    expect(parsedLegacy.data.retrievalPolicy).toBe('FTS5_ONLY');
  }

  // save() 接受省略 retrievalPolicy 的 AccountAiFeaturesInput
  const saved = featureStore.save({
    visionEnabled: true,
    mediaReplyEnabled: true,
    enabledBusinessTools: ['query_order_status'],
    toolEndpoints: { query_order_status: 'https://erp.example.com/orders' },
    syncCustomerAvatars: false,
  });
  expect(saved.retrievalPolicy).toBe('FTS5_ONLY');

  // 直接写入不含 retrievalPolicy 的旧 JSON 行，get() 兼容回填
  store.db
    .prepare('UPDATE account_ai_features SET features_json=? WHERE account_id=?')
    .run(
      JSON.stringify({
        visionEnabled: false,
        mediaReplyEnabled: true,
        enabledBusinessTools: [],
        toolEndpoints: {},
        syncCustomerAvatars: true,
      }),
      'account_001',
    );
  expect(featureStore.get()).toEqual({
    visionEnabled: false,
    mediaReplyEnabled: true,
    enabledBusinessTools: [],
    toolEndpoints: {},
    syncCustomerAvatars: true,
    retrievalPolicy: 'FTS5_ONLY',
  });
});

test('setRetrievalPolicy 原子更新、权限门禁、协议分类与非法策略拦截', async () => {
  const root = createRoot('r31-cmd-');
  const store = new EventStore(join(root, 'main.sqlite'), true);
  stores.push(store);
  await migrateClient(store, join(root, 'client.sqlite'));
  store.bindAccount('account_001', 'own-1');
  await migrateAutomation(store, join(root, 'auto.sqlite'));
  await migrateLocalAssistant(store, join(root, 'assistant-backup.sqlite'));
  const automation = new AutomationStore(store);
  automation.initialize(1000);
  automation.configureCollection({
    ownId: 'own-1',
    comments: false,
    inbox: true,
    commentIntervalMs: 30_000,
    dmIntervalMs: 30_000,
  });

  const authority = new WorkbenchAuthority(store);
  const controlToken = authority.issueSession(['READ', 'EDIT', 'APPROVE', 'SEND', 'CONTROL']);
  const readToken = authority.issueSession(['READ']);
  const grant = authority.assistant.grant(authority.assistant.connectedScope());
  const assistantToken = authority.issueAssistantSession(grant.version);

  const featureStore = new AccountAiFeaturesStore(store.db, store.accountId, () => 20_000);
  featureStore.save({
    visionEnabled: true,
    mediaReplyEnabled: true,
    enabledBusinessTools: ['query_order_status'],
    toolEndpoints: { query_order_status: 'https://erp.example.com/orders' },
    syncCustomerAvatars: true,
  });

  // 协议与守卫分类
  const setCmd = { command: 'accountAiFeatures', action: 'setRetrievalPolicy', policy: 'LOCAL_ONNX' } as const;
  expect(accountAiFeaturesCommandSchema.safeParse(setCmd).success).toBe(true);
  expect(isMutatingClientCommand(setCmd)).toBe(true);
  expect(isReadOnlySidecarCommand(setCmd)).toBe(false);

  // 非法策略拦截
  expect(() => featureStore.setRetrievalPolicy('INVALID_POLICY' as never)).toThrow('INVALID_ACCOUNT_AI_FEATURES');
  await expect(handleAiRuntimeCommand({ store, authority, root }, readToken, setCmd)).rejects.toThrow(
    'OPERATOR_PERMISSION_DENIED',
  );
  await expect(handleAiRuntimeCommand({ store, authority, root }, assistantToken, setCmd)).rejects.toThrow(
    'ASSISTANT_PERMISSION_REQUIRED',
  );

  // GUI CONTROL 成功更新且不覆盖已有配置
  const updatedCloud = await handleAiRuntimeCommand({ store, authority, root }, controlToken, {
    command: 'accountAiFeatures',
    action: 'setRetrievalPolicy',
    policy: 'CLOUD_EMBEDDING',
  });
  expect(updatedCloud).toEqual({
    visionEnabled: true,
    mediaReplyEnabled: true,
    enabledBusinessTools: ['query_order_status'],
    toolEndpoints: { query_order_status: 'https://erp.example.com/orders' },
    syncCustomerAvatars: true,
    retrievalPolicy: 'CLOUD_EMBEDDING',
  });
  expect(hasAnyLocalOnnxRetrievalPolicy(store.db)).toBe(false);

  await handleAiRuntimeCommand({ store, authority, root }, controlToken, setCmd);
  expect(featureStore.get().retrievalPolicy).toBe('LOCAL_ONNX');
  expect(hasAnyLocalOnnxRetrievalPolicy(store.db)).toBe(true);

  const auditRow = store.db
    .prepare("SELECT detail_redacted FROM audit_events WHERE event_type='ACCOUNT_AI_FEATURES_SAVED' ORDER BY rowid DESC LIMIT 1")
    .get() as { detail_redacted: string };
  expect(JSON.parse(auditRow.detail_redacted)).toMatchObject({ retrievalPolicy: 'LOCAL_ONNX' });
});

test('ONNX 门禁：非 LOCAL_ONNX 禁止激活与下载、切回立即释放、多账号隔离且不破坏独立测试', async () => {
  const root = createRoot('r31-onnx-gate-');
  const store = new EventStore(join(root, 'main.sqlite'), true);
  stores.push(store);
  await migrateClient(store, join(root, 'client.sqlite'));
  await migrateToSchema4(store, join(root, 'schema4-backup.sqlite'));
  store.bindAccount('account_001', 'own-1');
  store.db
    .prepare('INSERT OR IGNORE INTO accounts(id,own_id) VALUES(?,?)')
    .run('account_002', 'own-2');
  await migrateReplyKnowledge(store, join(root, 'knowledge-backup.sqlite'));

  const payload = Buffer.from('SYNTHETIC-ONNX-POLICY-TEST-MODEL-0123456789ABCDEF');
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
  const modelDir = join(root, 'models', 'onnx', spec.modelId);
  await mkdir(modelDir, { recursive: true });
  const modelFile = join(modelDir, spec.fileName);
  await writeFile(modelFile, payload);

  const runtimeFactorySpy = vi.fn(() => createToyRuntime(spec.modelId));
  const transportSpy = vi.fn(async () => new Response(payload, { status: 200 }));

  const authority = new WorkbenchAuthority(store);
  const token = authority.issueSession(['READ', 'EDIT', 'APPROVE', 'SEND', 'CONTROL']);
  const service = new ReplyKnowledgeService(store, authority, root, () => ({
    settings: {
      model: 'deepseek-chat',
      persona: 'friendly',
      business: 'shop',
      rules: '',
    },
    models: null,
    modelUnavailable: null,
    automation: null,
    signal: new AbortController().signal,
    closing: false,
  }));

  // 用带有真实校验通过模型路径与 spy 的 OnnxEmbeddingManager 替换默认实例（验证真实策略回调逻辑）
  const gatedManager = new OnnxEmbeddingManager({
    spec,
    configuredModelPath: modelFile,
    cacheRoot: join(root, 'dl-cache'),
    sharedSearchDirs: [],
    runtimeFactory: runtimeFactorySpy,
    transport: transportSpy,
    getRetrievalPolicy: (accId) =>
      new AccountAiFeaturesStore(store.db, accId ?? authority.accountId).get().retrievalPolicy,
    hasAnyActiveOnnxAccount: () => hasAnyLocalOnnxRetrievalPolicy(store.db),
  });
  (service as unknown as { embeddings: OnnxEmbeddingManager }).embeddings = gatedManager;
  (service as unknown as { data: ReplyKnowledgeStore }).data = new ReplyKnowledgeStore(store, {
    embeddingManager: gatedManager,
  });

  const savedKnowledge = service.data.saveKnowledge('account_001', {
    title: '发货物流说明',
    topic: '物流',
    text: '下单后24小时内顺丰发货',
    aliases: ['快递'],
    channels: ['DIRECT_MESSAGE'],
  });
  service.data.setKnowledgeState('account_001', savedKnowledge.id, 'ACTIVE');

  // 1. 默认 FTS5_ONLY：有本地合法模型，仍不激活 runtimeFactory，也不允许下载穿透
  expect(await service.dispatch(token, { command: 'replyKnowledge', action: 'embeddingStatus' })).toMatchObject({
    state: 'FALLBACK_FTS5',
    engineMode: 'FTS5_ENHANCED',
    reason: 'RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED',
    retrievalPolicy: 'FTS5_ONLY',
  });
  expect(
    await service.dispatch(token, {
      command: 'replyKnowledge',
      action: 'debugRetrieval',
      channel: 'DIRECT_MESSAGE',
      query: '顺丰发货',
    }),
  ).toMatchObject({
    engineMode: 'FTS5_ENHANCED',
    retrievalPolicy: 'FTS5_ONLY',
    onnxStatus: { state: 'FALLBACK_FTS5', reason: 'RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED' },
  });
  expect(service.data.context('account_001', 'DIRECT_MESSAGE', '顺丰发货').engineMode).toBe('FTS5_ENHANCED');
  expect(gatedManager.getRuntime('account_001')).toBeNull();
  expect(gatedManager.embedQuerySync('顺丰', 'account_001')).toBeNull();
  expect(await gatedManager.embedText('顺丰', 'account_001')).toBeNull();
  expect(runtimeFactorySpy).not.toHaveBeenCalled();

  const blockedDownload = await gatedManager.ensureReady({ allowDownload: true, accountId: 'account_001' });
  expect(blockedDownload.reason).toBe('RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED');
  expect(transportSpy).not.toHaveBeenCalled();

  // 2. CLOUD_EMBEDDING：同样禁止本地 ONNX 与下载
  new AccountAiFeaturesStore(store.db, 'account_001').setRetrievalPolicy('CLOUD_EMBEDDING');
  expect(await service.dispatch(token, { command: 'replyKnowledge', action: 'embeddingStatus' })).toMatchObject({
    state: 'FALLBACK_FTS5',
    engineMode: 'FTS5_ENHANCED',
    reason: 'RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED',
    retrievalPolicy: 'CLOUD_EMBEDDING',
  });
  await gatedManager.ensureReady({ allowDownload: true, accountId: 'account_001' });
  expect(transportSpy).not.toHaveBeenCalled();
  expect(runtimeFactorySpy).not.toHaveBeenCalled();

  // 3. 切至 LOCAL_ONNX：立即激活 HYBRID_ONNX；多账号隔离：account_002 仍为 FTS5_ONLY 且不破坏 account_001
  new AccountAiFeaturesStore(store.db, 'account_001').setRetrievalPolicy('LOCAL_ONNX');
  expect(await service.dispatch(token, { command: 'replyKnowledge', action: 'embeddingStatus' })).toMatchObject({
    state: 'REUSED_LOCAL',
    engineMode: 'HYBRID_ONNX',
    retrievalPolicy: 'LOCAL_ONNX',
  });
  expect(runtimeFactorySpy).toHaveBeenCalledTimes(1);
  expect(gatedManager.getRuntime('account_001')).not.toBeNull();
  expect(gatedManager.inspectStatus('account_002')).toMatchObject({
    state: 'FALLBACK_FTS5',
    engineMode: 'FTS5_ENHANCED',
    reason: 'RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED',
  });
  expect(gatedManager.getRuntime('account_002')).toBeNull();
  expect(gatedManager.getRuntime('account_001')).not.toBeNull();

  // 4. 全部切回 FTS5_ONLY：触发 releaseRuntime()，清理内部缓存与 runtime
  new AccountAiFeaturesStore(store.db, 'account_001').setRetrievalPolicy('FTS5_ONLY');
  expect(await service.dispatch(token, { command: 'replyKnowledge', action: 'embeddingStatus' })).toMatchObject({
    state: 'FALLBACK_FTS5',
    engineMode: 'FTS5_ENHANCED',
    reason: 'RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED',
    retrievalPolicy: 'FTS5_ONLY',
  });
  expect(gatedManager.getRuntime('account_001')).toBeNull();
  expect(runtimeFactorySpy).toHaveBeenCalledTimes(1);

  // 5. 未传 getRetrievalPolicy 的独立 OnnxEmbeddingManager 兼容既有单测行为
  const standaloneFactory = vi.fn(() => createToyRuntime(spec.modelId));
  const standalone = new OnnxEmbeddingManager({
    spec,
    configuredModelPath: modelFile,
    sharedSearchDirs: [],
    runtimeFactory: standaloneFactory,
  });
  expect(standalone.inspectStatus().engineMode).toBe('HYBRID_ONNX');
  expect(standaloneFactory).toHaveBeenCalledTimes(1);
  await service.close();
});

test('attributeFleetBrowserProcesses 聚合多棵 Edge 树且不破坏原有单树 PROCESS_AMBIGUOUS', () => {
  const rows: BrowserProcessRow[] = [
    row(1, 0, 'node.exe', 100),
    // 树 1：直接挂在 Sidecar 下（含嵌套子进程）
    row(10, 1, 'msedge.exe', 200, { workingSetBytes: 100, privateBytes: 200, cpuSeconds: 1.5 }),
    row(11, 10, 'msedge.exe', 210, { workingSetBytes: 150, privateBytes: 250, cpuSeconds: 2.0 }),
    // 树 2：经过中间非 Edge 辅助进程挂在 Sidecar 下
    row(20, 1, 'helper.exe', 220),
    row(21, 20, 'msedge.exe', 230, { workingSetBytes: 300, privateBytes: 400, cpuSeconds: 3.0 }),
    row(22, 21, 'msedge.exe', 240, { workingSetBytes: 50, privateBytes: 100, cpuSeconds: 0.5 }),
    // 排除项：WebView2、桌面普通 Edge、另一 Sidecar 的 Edge
    row(30, 1, 'msedgewebview2.exe', 250, { workingSetBytes: 999, privateBytes: 999, cpuSeconds: 9 }),
    row(40, 0, 'msedge.exe', 260, { workingSetBytes: 999, privateBytes: 999, cpuSeconds: 9 }),
    row(50, 0, 'node.exe', 270),
    row(51, 50, 'msedge.exe', 280, { workingSetBytes: 999, privateBytes: 999, cpuSeconds: 9 }),
  ];

  // 原有单树归因保持 PROCESS_AMBIGUOUS
  expect(attributeBrowserProcesses(rows, 1, 100)).toEqual({ ok: false, reason: 'PROCESS_AMBIGUOUS' });

  // 旁路多树归因成功聚合并过滤无关进程
  expect(attributeFleetBrowserProcesses(rows, 1, 100)).toEqual({
    ok: true,
    value: {
      treeCount: 2,
      processCount: 4,
      workingSetBytes: 600,
      privateBytes: 950,
      cpuSeconds: 7,
    },
  });

  // 单树兼容
  expect(attributeFleetBrowserProcesses([row(1, 0, 'node.exe', 100), row(2, 1, 'msedge.exe', 200)], 1, 100)).toEqual({
    ok: true,
    value: { treeCount: 1, processCount: 1, workingSetBytes: 100, privateBytes: 200, cpuSeconds: 1 },
  });

  // 0 棵树与异常边界
  expect(attributeFleetBrowserProcesses([row(1, 0, 'node.exe', 100)], 1, 100)).toEqual({
    ok: false,
    reason: 'PROCESS_UNAVAILABLE',
  });
  expect(attributeFleetBrowserProcesses([row(1, 0, 'node.exe', 100), row(1, 0, 'node.exe', 100)], 1, 100)).toEqual({
    ok: false,
    reason: 'INVALID_SAMPLE',
  });
  expect(attributeFleetBrowserProcesses([row(1, 0, 'node.exe', 200), row(2, 1, 'msedge.exe', 300)], 1, 100)).toEqual({
    ok: false,
    reason: 'PROCESS_UNAVAILABLE',
  });
  expect(
    attributeFleetBrowserProcesses(
      [row(1, 0, 'node.exe', 100), row(2, 1, 'node.exe', 400), row(3, 2, 'msedge.exe', 300)],
      1,
      100,
    ),
  ).toEqual({ ok: false, reason: 'PROCESS_UNAVAILABLE' });
  expect(
    attributeFleetBrowserProcesses([row(1, 0, 'node.exe', 100), row(2, 1, 'msedge.exe', 200, { statCreatedAt: 201 })], 1, 100),
  ).toEqual({ ok: false, reason: 'PROCESS_UNAVAILABLE' });
  expect(
    attributeFleetBrowserProcesses([row(1, 0, 'node.exe', 100), row(2, 1, 'msedge.exe', 200, { privateBytes: null })], 1, 100),
  ).toEqual({ ok: false, reason: 'PROCESS_UNAVAILABLE' });
  expect(
    attributeFleetBrowserProcesses([row(1, 0, 'node.exe', 100), row(2, 1, 'msedge.exe', 200, { workingSetBytes: 0 })], 1, 100),
  ).toEqual({ ok: false, reason: 'INVALID_SAMPLE' });
});

test('FleetBrowserResources 单飞采集、缓存、slotSummary、压力判定、脱敏与 close()', async () => {
  vi.useFakeTimers();
  let now = 10_000;
  const dir = createRoot('fleet-unit-');
  const slotSummary: FleetSlotSummary = { activeResidentCount: 3, activeRotatingSlots: 2, hibernatingCount: 1 };
  let active = false;
  let signalCaptured: AbortSignal | undefined;
  const sample = vi.fn(async (signal: AbortSignal): Promise<FleetBrowserProcessResult> => {
    signalCaptured = signal;
    return {
      ok: true,
      value: {
        treeCount: 2,
        processCount: 5,
        workingSetBytes: 2_500_000_000,
        privateBytes: 3_000_000_000,
        cpuSeconds: 12.5,
      },
    };
  });

  const fleet = createFleet({
    root: dir,
    now: () => now,
    sample,
    hasActiveBrowser: () => active,
    getSlotSummary: () => slotSummary,
    freeMemoryBytes: () => 2_000_000_000,
  });

  // 初始 WAITING/NO_OWNER；start() 在 hasActiveBrowser=false 时不盲采；snapshot() 幂等只读
  fleet.start();
  const initialSnap = fleet.snapshot();
  expect(initialSnap).toMatchObject({ state: 'WAITING', reason: 'NO_OWNER', latest: null, slots: slotSummary });
  expect(fleet.snapshot()).toEqual(initialSnap);
  expect(sample).not.toHaveBeenCalled();

  // ownerReady 激活后触发采样并原子写盘；snapshot 不包含 samples 且深拷贝隔离
  active = true;
  await fleet.sampleOnce();
  expect(sample).toHaveBeenCalledTimes(1);
  expect(signalCaptured?.aborted).toBe(false);

  const snap1 = fleet.snapshot();
  expect(snap1).toMatchObject({
    state: 'AVAILABLE',
    reason: null,
    sampledAt: 10_000,
    latest: {
      treeCount: 2,
      processCount: 5,
      workingSetBytes: 2_500_000_000,
      privateBytes: 3_000_000_000,
      cpuSeconds: 12.5,
    },
    slots: slotSummary,
  });
  expect(Object.keys(snap1)).not.toContain('samples');
  snap1.latest!.workingSetBytes = 123;
  expect(fleet.snapshot().latest?.workingSetBytes).toBe(2_500_000_000);

  const reportBody = await readFile(join(dir, 'reports', 'fleet-browser-resources.json'), 'utf8');
  expect(reportBody).not.toMatch(/pid|command|url|profile|body|cookie|token|epoch/iu);

  // 双维度内存压力判定：1) 系统内存足够但工作集 >= 2GiB; 2) 样本过期后不再误报; 3) 系统内存低于 1GiB
  expect(fleet.isMemoryUnderPressure()).toBe(true);
  now += 150_001;
  expect(fleet.snapshot()).toMatchObject({ state: 'STALE', reason: 'SAMPLE_STALE' });
  expect(fleet.isMemoryUnderPressure()).toBe(false);

  const lowMemFleet = createFleet({
    freeMemoryBytes: () => 512 * 1024 * 1024,
    getSlotSummary: () => {
      throw new Error('slot error');
    },
    onUpdated: () => {
      throw new Error('ui error');
    },
  });
  expect(lowMemFleet.isMemoryUnderPressure()).toBe(true);
  expect(lowMemFleet.snapshot().slots).toBeNull();

  // 单飞去重 + 超时中止 + close() 幂等
  let pendingResolve: (() => void) | undefined;
  const slowSample = vi.fn(
    (signal: AbortSignal) =>
      new Promise<FleetBrowserProcessResult>((resolvePromise) => {
        signal.addEventListener('abort', () => resolvePromise({ ok: false, reason: 'TIMEOUT' }), { once: true });
        pendingResolve = () =>
          resolvePromise({
            ok: true,
            value: { treeCount: 1, processCount: 1, workingSetBytes: 100, privateBytes: 200, cpuSeconds: 1 },
          });
      }),
  );
  const timeoutFleet = createFleet({ sample: slowSample, now: () => now });
  const p1 = timeoutFleet.sampleOnce();
  expect(timeoutFleet.sampleOnce()).toBe(p1);
  expect(slowSample).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  await p1;
  expect(timeoutFleet.snapshot()).toMatchObject({ state: 'UNAVAILABLE', reason: 'TIMEOUT' });
  pendingResolve?.();

  await fleet.close();
  await fleet.close();
  expect(fleet.snapshot()).toMatchObject({ state: 'CLOSED', reason: 'CLOSED', latest: null });
});

test('WeakMap 注册表与 diagnostics.ts 只读注入、严格模式兼容及多库隔离', async () => {
  const root = createRoot('r32-diag-');
  const storeA = new EventStore(join(root, 'a.sqlite'), true);
  const storeB = new EventStore(join(root, 'b.sqlite'), true);
  stores.push(storeA, storeB);
  await migrateClient(storeA, join(root, 'client-a.sqlite'));
  await migrateClient(storeB, join(root, 'client-b.sqlite'));

  // 未注册 db 时不输出 fleetBrowserResources 且直接通过 strict() 校验
  const plain = readDiagnostics({ db: storeA.db });
  expect(plain).not.toHaveProperty('fleetBrowserResources');
  expect(diagnosticsSchema.parse(plain)).toEqual(plain);

  const fleetA = createFleet({
    root: join(root, 'fleet-a'),
    now: () => 5_000,
    sample: async () => ({
      ok: true,
      value: { treeCount: 3, processCount: 7, workingSetBytes: 900_000, privateBytes: 1_200_000, cpuSeconds: 4 },
    }),
    getSlotSummary: () => ({ activeResidentCount: 3, activeRotatingSlots: 1, hibernatingCount: 2 }),
  });
  await fleetA.sampleOnce();

  const changesBefore = storeA.db.pragma('total_changes', { simple: true });
  registerFleetBrowserResources(storeA.db, fleetA);
  expect(getFleetBrowserResources(storeA.db)).toBe(fleetA);
  expect(getFleetBrowserResources(storeB.db)).toBeUndefined();

  const diagA = readDiagnostics({ db: storeA.db });
  expect(diagA.fleetBrowserResources).toMatchObject({
    state: 'AVAILABLE',
    latest: { treeCount: 3, processCount: 7, workingSetBytes: 900_000 },
    slots: { activeResidentCount: 3, activeRotatingSlots: 1, hibernatingCount: 2 },
  });
  expect(storeA.db.pragma('total_changes', { simple: true })).toBe(changesBefore);
  expect(readDiagnostics({ db: storeB.db })).not.toHaveProperty('fleetBrowserResources');

  unregisterFleetBrowserResources(storeA.db);
  expect(readDiagnostics({ db: storeA.db })).not.toHaveProperty('fleetBrowserResources');
});
