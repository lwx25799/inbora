import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { Page } from 'playwright';
import { isSecurityFailure } from '../adapters/security-signal.js';
import { WebPlatformReplyAdapter } from '../adapters/web-platform-adapter.js';
import { WebPlatformReader } from '../adapters/web-platform-reader.js';
import { OwnerLock } from '../browser/owner-lock.js';
import { closeTemporaryPage, hasNoUnsavedHumanInput } from '../browser/page-reclaimer.js';
import type { HeadlessResourcePolicy } from '../browser/resource-filter.js';
import { loadCommentReplyMapping, loadDmReplyMapping, loadMapping, loadObservationMapping } from '../config/runtime.js';
import { loadWebPlatformObservationMapping, loadWebPlatformReplyMapping, requireCalibratedWebReplyMapping } from '../config/web-platform-mapping.js';
import { isWebBrowserPlatform } from '../contracts/account.js';
import {
  WorkerRequestEnvelopeSchema, workerPlatformIdSchema, type WorkerCommand, type WorkerPlatformId,
  type WorkerRequestEnvelope, type WorkerResponseEnvelope, type WorkerSendBinding, type WorkerTarget,
} from '../contracts/browser-worker.js';
import type { Channel, SendProof, TargetSnapshot } from '../contracts/events.js';
import { Blocked, DEFAULT_ACCOUNT_ID, digest, eventBinding, isEligible, requireSafe, targetKey } from '../core/contracts.js';
import { permitCheckTimeoutMs, WorkerBrowserLifecycle } from './worker-browser-lifecycle.js';
import { WorkerDouyinOps, type DouyinReplyAdapter } from './worker-douyin-ops.js';
import {
  encodeWorkerPermitCheck, encodeWorkerResponse, readWorkerInput, workerTextDigest,
  type WorkerHello, type WorkerIdentity, type WorkerMode, type WorkerObservation, type WorkerPermitError,
  type WorkerReadback, type WorkerSendEvidence, type WorkerStatus,
} from './worker-protocol.js';

const consumedNonces = new Set<string>();
const dispatchedIntents = new Set<string>();
type NativeAdapter = DouyinReplyAdapter | WebPlatformReplyAdapter;
type TargetHandle = { target: WorkerTarget; adapter?: NativeAdapter; mappingDigest?: string };
type PreparedSend = { targetDigest: string; handle?: TargetHandle; text?: string };
type DispatchedSend = { evidence: WorkerSendEvidence; textDigest: string; notBefore: string; handle?: TargetHandle };

function configuration(): {
  profileDir: string;
  accountRoot?: string;
  platformId: WorkerPlatformId;
  allowFixture: boolean;
  mode: WorkerMode;
  sessionId: string;
  ownerEpoch: number;
} {
  const profileDir = process.env.INBORA_WORKER_PROFILE_DIR;
  const accountRoot = process.env.INBORA_WORKER_ACCOUNT_ROOT;
  const mode = process.env.INBORA_WORKER_MODE ?? 'browser';
  const epoch = process.env.INBORA_WORKER_EPOCH;
  const allowFixture = process.env.INBORA_WORKER_ALLOW_FIXTURE === '1';
  requireSafe(profileDir && isAbsolute(profileDir), 'WORKER_PROFILE_DIR_INVALID');
  if (accountRoot !== undefined) requireSafe(accountRoot.length > 0 && isAbsolute(accountRoot), 'WORKER_PROFILE_DIR_INVALID');
  const parsedPlatform = workerPlatformIdSchema.safeParse(process.env.INBORA_WORKER_PLATFORM ?? 'douyin');
  requireSafe(parsedPlatform.success, 'WORKER_PLATFORM_INVALID');
  requireSafe(mode === 'synthetic' || mode === 'browser', 'WORKER_MODE_INVALID');
  requireSafe(epoch && /^\d+$/u.test(epoch), 'WORKER_EPOCH_INVALID');
  const session = WorkerRequestEnvelopeSchema.shape.sessionId.safeParse(process.env.INBORA_WORKER_SESSION_ID);
  requireSafe(session.success, 'WORKER_SESSION_INVALID');
  const ownerEpoch = Number(epoch);
  requireSafe(Number.isSafeInteger(ownerEpoch), 'WORKER_EPOCH_INVALID');
  return {
    profileDir,
    ...(accountRoot ? { accountRoot } : {}),
    platformId: parsedPlatform.data,
    allowFixture,
    mode,
    sessionId: session.data,
    ownerEpoch,
  };
}

class WorkerRuntime {
  private readonly lifecycle: WorkerBrowserLifecycle;
  private readonly douyin: WorkerDouyinOps;
  private prepared: PreparedSend | undefined;
  private handle: TargetHandle | undefined;
  private lastDispatch: DispatchedSend | undefined;
  private readonly observations = new Map<string, DispatchedSend>();
  private executedCount = 0;
  private readAbort = new AbortController();
  private readonly shutdownAbort = new AbortController();
  private captureAbort = new AbortController();
  readonly hello: WorkerHello;

  constructor(
    private readonly profileDir: string,
    mode: WorkerMode,
    sessionId: string,
    ownerEpoch: number,
    checkCorePermit: (binding: WorkerSendBinding) => Promise<WorkerPermitError | null>,
    private readonly platformId: WorkerPlatformId = 'douyin',
    private readonly accountRoot?: string,
    private readonly allowFixture = false,
  ) {
    this.hello = {
      pid: process.pid,
      sessionId,
      ownerEpoch,
      profileLocked: true,
      mode,
      ...(platformId === 'douyin' ? {} : { platformId }),
    };
    this.lifecycle = new WorkerBrowserLifecycle(profileDir, platformId, mode === 'synthetic', checkCorePermit, {
      hasPrepared: () => this.prepared !== undefined,
      consumePrepared: () => {
        const current = this.prepared;
        this.prepared = undefined;
        return current;
      },
      restorePrepared: saved => {
        if (!this.prepared && saved) this.prepared = saved as PreparedSend;
      },
      onContextClosed: () => {
        this.prepared = undefined;
        this.handle = undefined;
        this.lastDispatch = undefined;
      },
      disposeActiveTarget: () => this.disposeTarget(this.handle?.target.handleId),
    });
    // Keep runtime loader imports bound to this entry file so isolation test hooks can resolve them.
    this.douyin = new WorkerDouyinOps({ loadMapping, loadObservationMapping, loadDmReplyMapping, loadCommentReplyMapping });
  }

  private status(): WorkerStatus {
    const state = this.lifecycle.state;
    const version = this.lifecycle.hasContext ? this.lifecycle.browserVersion() : undefined;
    const pageCount = this.lifecycle.pageCount;
    return {
      ...this.hello,
      state,
      executedCount: this.executedCount,
      ...(state === 'OPEN' ? { browserMode: this.lifecycle.browserMode } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(pageCount !== undefined ? { pageCount } : {}),
    };
  }

  private get root(): string { return this.accountRoot ?? dirname(this.profileDir); }

  private async open(mode: 'headless' | 'headed' = 'headless', entryUrl?: string, resourcePolicy?: HeadlessResourcePolicy): Promise<void> {
    await this.lifecycle.open(mode, entryUrl, resourcePolicy);
  }

  async closeBrowser(): Promise<void> {
    await this.lifecycle.closeBrowser(() => {
      this.prepared = undefined;
      this.lastDispatch = undefined;
    });
  }

  private async observe(
    command: Extract<WorkerCommand, { action: 'observe' }>,
    readSignal = this.readAbort.signal,
  ): Promise<WorkerObservation | { events: [] } | null> {
    this.lifecycle.requireHeadlessOpen();
    if (this.lifecycle.syntheticOpen) return command.source ? null : { events: [] };
    requireSafe(!this.prepared, 'WORKER_PREPARATION_IN_PROGRESS');
    if (isWebBrowserPlatform(this.platformId)) {
      const { source, accountId = DEFAULT_ACCOUNT_ID, index = 0 } = command;
      requireSafe(source, 'WORKER_OBSERVATION_SOURCE_REQUIRED');
      const mapping = await loadWebPlatformObservationMapping(this.root, this.platformId, { allowFixture: this.allowFixture });
      requireSafe(mapping, 'OBSERVATION_MAPPING_REQUIRED');
      const channel: Channel = source === 'dm' ? 'DIRECT_MESSAGE' : 'COMMENT_NOTIFICATION';
      this.lifecycle.observeReclaimer.cancel(channel);
      let page: Page | undefined;
      try {
        page = await this.lifecycle.pageFor(channel, mapping.entryUrl, 'observe', readSignal);
        requireSafe(await hasNoUnsavedHumanInput(page), 'OBSERVATION_EXISTING_HUMAN_INPUT');
        return await new WebPlatformReader(page, mapping, accountId).observe(source, index);
      } finally {
        const active = page ?? this.lifecycle.observePages[channel];
        if (active && !active.isClosed() && !this.lifecycle.closing
          && !this.lifecycle.observeReclaimer.isClosing(active)
          && this.lifecycle.observePages[channel] === active) {
          this.lifecycle.observeReclaimer.touch(channel, active);
        }
      }
    }
    return this.douyin.observe(this.lifecycle, readSignal, this.root, command);
  }

  private async identity(
    channel: Channel,
    ownId?: string,
    readSignal = this.shutdownAbort.signal,
  ): Promise<WorkerIdentity | null> {
    this.lifecycle.requireHeadlessOpen();
    if (this.lifecycle.syntheticOpen) {
      const seed = this.platformId === 'douyin' ? 'synthetic' : ['synthetic', this.platformId];
      return ownId ? { ownId, mappingDigest: digest(seed), browserVersion: 'mock' } : null;
    }
    if (isWebBrowserPlatform(this.platformId)) {
      const mapping = await loadWebPlatformReplyMapping(this.root, this.platformId, { allowFixture: this.allowFixture }).catch(() => null);
      if (!mapping) return null;
      requireSafe(!ownId || ownId === mapping.selfId, 'ACCOUNT_CHANGED');
      const channelConfig = channel === 'DIRECT_MESSAGE' ? mapping.selectors.dm : mapping.selectors.comment;
      if (!channelConfig) return null;
      const page = await this.lifecycle.pageFor(channel, mapping.entryUrl, 'reply', readSignal);
      await new WebPlatformReplyAdapter(page, mapping, DEFAULT_ACCOUNT_ID).guard();
      return { ownId: mapping.selfId, mappingDigest: digest(mapping), browserVersion: this.lifecycle.browserVersion() };
    }
    return this.douyin.identity(this.lifecycle, readSignal, this.root, channel, ownId);
  }

  private async inspect(target?: WorkerTarget): Promise<TargetSnapshot | { targetAvailable: true }> {
    this.lifecycle.requireHeadlessOpen();
    requireSafe(!this.prepared, 'WORKER_PREPARATION_IN_PROGRESS');
    if (!target && this.lifecycle.syntheticOpen) return { targetAvailable: true };
    requireSafe(target, 'WORKER_TARGET_REQUIRED');
    const { event, ownId } = target;
    requireSafe(isEligible(event, ownId), 'WORKER_TARGET_INVALID');
    if (!this.handle) {
      const handle: TargetHandle = { target };
      if (!this.lifecycle.syntheticOpen) {
        if (isWebBrowserPlatform(this.platformId)) {
          const mapping = await requireCalibratedWebReplyMapping(this.root, this.platformId, { allowFixture: this.allowFixture });
          requireSafe(mapping.selfId === ownId, 'ACCOUNT_CHANGED');
          const channelConfig = event.channel === 'DIRECT_MESSAGE' ? mapping.selectors.dm : mapping.selectors.comment;
          requireSafe(channelConfig, 'PLATFORM_MAPPING_UNCALIBRATED');
          const page = await this.lifecycle.pageFor(event.channel, mapping.entryUrl, 'reply');
          handle.adapter = new WebPlatformReplyAdapter(page, mapping, event.accountId);
          handle.mappingDigest = digest(mapping);
        } else {
          handle.adapter = await this.douyin.createReplyAdapter(this.lifecycle, this.root, target);
        }
      }
      this.handle = handle;
    }
    return this.snapshot(this.requireTarget(target));
  }

  private requireTarget(target: WorkerTarget): TargetHandle {
    const handle = this.handle;
    requireSafe(handle && digest(handle.target) === digest(target), 'WORKER_TARGET_DIGEST_MISMATCH');
    return handle;
  }

  private async snapshot({ target: { event, ownId }, adapter }: TargetHandle): Promise<TargetSnapshot> {
    if (adapter) return adapter.inspect(event);
    const key = targetKey(event), binding = eventBinding(event);
    const seed = this.platformId === 'douyin' ? 'synthetic' : ['synthetic', this.platformId];
    return {
      accountId: event.accountId,
      ownId,
      targetKey: key,
      eventBinding: binding,
      contextDigest: digest([event.accountId, ownId, key, binding]),
      composerKey: key,
      mappingDigest: digest(seed),
    };
  }

  private async prepare(targetDigest?: string, target?: WorkerTarget, text?: string): Promise<{ prepared: true }> {
    this.lifecycle.requireHeadlessOpen();
    requireSafe(targetDigest, 'WORKER_TARGET_DIGEST_REQUIRED');
    requireSafe(!this.prepared, 'WORKER_PREPARATION_IN_PROGRESS');
    if (!this.lifecycle.syntheticOpen && isWebBrowserPlatform(this.platformId)) {
      const latest = await requireCalibratedWebReplyMapping(this.root, this.platformId, { allowFixture: this.allowFixture });
      if (target && this.handle?.mappingDigest) requireSafe(digest(latest) === this.handle.mappingDigest, 'TARGET_CHANGED_REAPPROVE');
    }
    if (target) {
      const handle = this.requireTarget(target);
      requireSafe(text !== undefined, 'WORKER_TEXT_DIGEST_MISMATCH');
      requireSafe(digest(await this.snapshot(handle)) === targetDigest, 'WORKER_TARGET_DIGEST_MISMATCH');
      try { await handle.adapter?.prepare(target.event, text); }
      catch (error) {
        await handle.adapter?.cancelPreparation?.(target.event, text).catch(() => {});
        throw error;
      }
      this.prepared = { targetDigest, handle, text };
    } else {
      requireSafe(this.lifecycle.syntheticOpen, 'WORKER_TARGET_REQUIRED');
      this.prepared = { targetDigest };
    }
    return { prepared: true };
  }

  private async verifyPrepared(target: WorkerTarget, text: string): Promise<TargetSnapshot> {
    this.lifecycle.requireHeadlessOpen();
    const handle = this.requireTarget(target);
    const record = this.prepared;
    requireSafe(record?.handle === handle && record.text === text, 'WORKER_NOT_PREPARED');
    const snapshot = handle.adapter ? await handle.adapter.verifyPrepared(target.event, text) : await this.snapshot(handle);
    requireSafe(digest(snapshot) === record.targetDigest, 'WORKER_TARGET_DIGEST_MISMATCH');
    return snapshot;
  }

  private async cancelPreparation(handleId?: string): Promise<{ prepared: false }> {
    const record = this.prepared;
    if (!handleId || record?.handle?.target.handleId === handleId) {
      this.prepared = undefined;
      if (record?.handle && record.text !== undefined) {
        await record.handle.adapter?.cancelPreparation?.(record.handle.target.event, record.text);
      }
    }
    return { prepared: false };
  }

  private async disposeTarget(handleId?: string): Promise<void> {
    const handle = this.handle;
    if (!handle || handle.target.handleId !== handleId) return;
    try {
      try { await this.cancelPreparation(handleId); }
      finally { await handle.adapter?.dispose(); }
    } finally {
      this.handle = undefined;
      if (this.lastDispatch?.handle === handle) this.lastDispatch = undefined;
    }
  }

  private async execute({ binding, text }: Extract<WorkerCommand, { action: 'executeSend' }>): Promise<WorkerSendEvidence> {
    this.assertBinding(binding.sessionId, binding.ownerEpoch);
    this.lifecycle.requireHeadlessOpen();
    requireSafe(!consumedNonces.has(binding.nonce), 'WORKER_NONCE_REPLAYED');
    requireSafe(!dispatchedIntents.has(binding.intentId), 'WORKER_INTENT_REPLAYED');
    requireSafe(workerTextDigest(text) === binding.textDigest, 'WORKER_TEXT_DIGEST_MISMATCH');
    const prepared = this.prepared;
    requireSafe(prepared, 'WORKER_NOT_PREPARED');
    requireSafe(prepared.targetDigest === binding.targetDigest, 'WORKER_TARGET_DIGEST_MISMATCH');
    this.lifecycle.checkSend(binding);
    const boundary = Date.parse(binding.notBefore);
    if (isWebBrowserPlatform(this.platformId) && Number.isFinite(boundary) && boundary > Date.now() && boundary - Date.now() <= 50) {
      await new Promise(resolve => setTimeout(resolve, boundary - Date.now() + 1));
    }
    requireSafe(Number.isFinite(boundary) && boundary <= Date.now(), 'WORKER_SEND_BOUNDARY_INVALID');
    if (prepared.handle) await this.verifyPrepared(prepared.handle.target, text);
    await setImmediate();
    this.lifecycle.checkSend(binding);
    if (!this.lifecycle.syntheticOpen && isWebBrowserPlatform(this.platformId)) {
      const latest = await requireCalibratedWebReplyMapping(this.root, this.platformId, { allowFixture: this.allowFixture });
      if (prepared.handle?.mappingDigest) requireSafe(digest(latest) === prepared.handle.mappingDigest, 'TARGET_CHANGED_REAPPROVE');
    }
    consumedNonces.add(binding.nonce);
    dispatchedIntents.add(binding.intentId);
    if (!this.lifecycle.syntheticOpen) {
      const adapter = prepared.handle?.adapter;
      requireSafe(adapter && this.lifecycle.hasContext, 'WORKER_NOT_PREPARED');
      await this.lifecycle.clickWithPermit(adapter, binding);
    }
    this.prepared = undefined;
    this.executedCount++;
    const executedAt = new Date().toISOString();
    const evidence = { intentId: binding.intentId, nonce: binding.nonce, executedAt, evidenceDigest: digest([binding, executedAt]) };
    const dispatch: DispatchedSend = {
      evidence,
      textDigest: binding.textDigest,
      notBefore: binding.notBefore,
      ...(prepared.handle ? { handle: prepared.handle } : {}),
    };
    if (this.lifecycle.syntheticOpen) this.observations.set(binding.intentId, dispatch);
    else this.lastDispatch = dispatch;
    return evidence;
  }

  private async readback({ intentId, baseline, notBefore, text, target }: Extract<WorkerCommand, { action: 'readback' }>): Promise<WorkerReadback> {
    const record = this.hello.mode === 'synthetic' ? this.observations.get(intentId) : this.lastDispatch;
    if (record?.evidence.intentId === intentId && record.notBefore === notBefore
      && record.textDigest === workerTextDigest(text) && !baseline.includes(intentId)) {
      if (this.hello.mode === 'synthetic') {
        const sentAt = record.evidence.executedAt;
        const proof: SendProof | null = record.handle ? {
          id: intentId,
          ownId: record.handle.target.ownId,
          targetKey: targetKey(record.handle.target.event),
          text,
          pending: false,
          sentAt,
          submission: {
            boundary: notBefore,
            requestAt: sentAt,
            responseAt: sentAt,
            requestDigest: record.evidence.evidenceDigest,
            responseDigest: digest([intentId, sentAt]),
          },
        } : null;
        return { verified: true, evidence: record.evidence, ...(proof ? { proof } : {}) };
      }
      const handle = target && this.requireTarget(target);
      if (handle && handle === record.handle && handle.adapter) {
        const proof = await handle.adapter.readback(handle.target.event, text, baseline, notBefore);
        if (proof) return { verified: true, evidence: record.evidence, proof };
      }
    }
    return { verified: false, evidence: null };
  }

  private async verifyExisting(
    command: Extract<WorkerCommand, { action: 'verifyExisting' }>,
    readSignal = this.readAbort.signal,
  ): Promise<{ verified: boolean; proof: SendProof | null }> {
    this.lifecycle.requireHeadlessOpen();
    requireSafe(!this.prepared, 'WORKER_PREPARATION_IN_PROGRESS');
    if (this.lifecycle.syntheticOpen) return { verified: false, proof: null };
    if (!isWebBrowserPlatform(this.platformId)) {
      return this.douyin.verifyExisting(this.lifecycle, readSignal, this.root, command);
    }
    const { target, text, notBefore } = command;
    const mapping = await requireCalibratedWebReplyMapping(this.root, this.platformId, { allowFixture: this.allowFixture });
    requireSafe(mapping.selfId === target.ownId, 'ACCOUNT_CHANGED');
    const channelConfig = target.event.channel === 'DIRECT_MESSAGE' ? mapping.selectors.dm : mapping.selectors.comment;
    requireSafe(channelConfig, 'PLATFORM_MAPPING_UNCALIBRATED');
    let page: Page | undefined;
    try {
      page = await this.lifecycle.pageFor(target.event.channel, mapping.entryUrl, 'verify', readSignal);
      requireSafe(await hasNoUnsavedHumanInput(page), 'OBSERVATION_EXISTING_HUMAN_INPUT');
      const adapter = new WebPlatformReplyAdapter(page, mapping, target.event.accountId, 500);
      const proof = await adapter.verifyExisting(target.event, text, notBefore);
      return { verified: Boolean(proof), proof };
    } finally {
      if (page && await hasNoUnsavedHumanInput(page)) await closeTemporaryPage(this.lifecycle.verifyPages, target.event.channel, page);
    }
  }

  private async capturePreview(
    command: Extract<WorkerCommand, { action: 'capturePreview' }>,
    signal = this.captureAbort.signal,
    readSignal = this.readAbort.signal,
  ): Promise<{ captured: boolean; changed: boolean }> {
    signal.throwIfAborted();
    this.lifecycle.requireHeadlessOpen();
    requireSafe(!this.prepared, 'WORKER_PREPARATION_IN_PROGRESS');
    if (this.lifecycle.syntheticOpen || isWebBrowserPlatform(this.platformId)) return { captured: false, changed: false };
    const combined = AbortSignal.any([readSignal, signal]);
    return this.douyin.capturePreview(this.lifecycle, combined, this.root, command);
  }

  private assertBinding(sessionId: string, ownerEpoch: number): void {
    requireSafe(sessionId === this.hello.sessionId, 'WORKER_SESSION_MISMATCH');
    requireSafe(ownerEpoch === this.hello.ownerEpoch, 'WORKER_EPOCH_STALE');
  }

  abortSend(): void {
    this.lifecycle.abortSend();
    if (!this.captureAbort.signal.aborted) {
      this.captureAbort.abort(new Blocked('EMERGENCY_STOPPED'));
    }
    this.captureAbort = new AbortController();
  }
  abortReads(permanent = false): void {
    if (!this.readAbort.signal.aborted) this.readAbort.abort();
    if (permanent) {
      if (!this.shutdownAbort.signal.aborted) this.shutdownAbort.abort();
    } else {
      this.readAbort = new AbortController();
    }
  }

  accept(request: WorkerRequestEnvelope): () => Promise<unknown> {
    const { sessionId, ownerEpoch, command } = request;
    this.assertBinding(sessionId, ownerEpoch);
    if (command.action === 'abortSend') {
      this.abortSend();
      return async () => null;
    }
    if (command.action === 'abortReads') {
      this.abortReads();
      return async () => null;
    }
    if (command.action === 'observe') {
      const readSignal = this.readAbort.signal;
      return () => this.observe(command, readSignal);
    }
    if (command.action === 'identity') {
      const shutdownSignal = this.shutdownAbort.signal;
      return () => this.identity(command.channel, command.ownId, shutdownSignal);
    }
    if (command.action === 'verifyExisting') {
      const readSignal = this.readAbort.signal;
      return () => this.verifyExisting(command, readSignal);
    }
    if (command.action === 'capturePreview') {
      const captureSignal = this.captureAbort.signal;
      const readSignal = this.readAbort.signal;
      return () => this.capturePreview(command, captureSignal, readSignal);
    }
    if (command.action === 'shutdown') { this.abortSend(); this.abortReads(true); }
    return () => this.dispatch(command);
  }

  private async dispatch(command: Exclude<WorkerCommand, { action: 'abortSend' | 'abortReads' }>): Promise<unknown> {
    switch (command.action) {
      case 'hello': return this.hello;
      case 'status': return this.status();
      case 'open': await this.open(command.mode, command.entryUrl, command.resourcePolicy); return this.status();
      case 'close': await this.closeBrowser(); return this.status();
      case 'observe': return this.observe(command);
      case 'identity': return this.identity(command.channel, command.ownId);
      case 'inspectTarget': return this.inspect(command.target);
      case 'prepareSend': return this.prepare(command.targetDigest, command.target, command.text);
      case 'verifyPrepared': return this.verifyPrepared(command.target, command.text);
      case 'baseline': this.lifecycle.requireHeadlessOpen(); return this.requireTarget(command.target).adapter?.baseline(command.target.event) ?? [];
      case 'cancelPreparation': return this.cancelPreparation(command.handleId);
      case 'disposeTarget': await this.disposeTarget(command.handleId); return null;
      case 'executeSend': return this.execute(command);
      case 'readback': return this.readback(command);
      case 'verifyExisting': return this.verifyExisting(command);
      case 'capturePreview': return this.capturePreview(command);
      case 'assertNoUnsavedInput': await this.lifecycle.assertNoUnsavedInput(); return { clean: true };
      case 'shutdown': return { shuttingDown: true };
    }
  }
}

function send(frame: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(frame, error => error ? reject(error) : resolve());
  });
}

async function main(): Promise<void> {
  const parentPid = process.ppid;
  const config = configuration();
  const lock = await OwnerLock.acquire(config.profileDir);
  let closing = false;
  const permitChecks = new Map<string, PromiseWithResolvers<WorkerPermitError | null>>();
  const runtime = new WorkerRuntime(config.profileDir, config.mode, config.sessionId, config.ownerEpoch, async binding => {
    if (closing) return 'EMERGENCY_STOPPED';
    const id = randomUUID();
    const result = Promise.withResolvers<WorkerPermitError | null>();
    permitChecks.set(id, result);
    const timer = setTimeout(() => result.resolve('EMERGENCY_STOPPED'), permitCheckTimeoutMs);
    try {
      void send(encodeWorkerPermitCheck({
        kind: 'permitCheck', id, sessionId: config.sessionId, ownerEpoch: config.ownerEpoch, nonce: binding.nonce,
      })).catch(() => result.resolve('EMERGENCY_STOPPED'));
      return await result.promise;
    } finally {
      clearTimeout(timer);
      permitChecks.delete(id);
    }
  }, config.platformId, config.accountRoot, config.allowFixture);
  let queued = 0;
  let operations = Promise.resolve();
  const shutdown = async (exitCode: number) => {
    if (closing) return;
    closing = true;
    runtime.abortSend();
    runtime.abortReads(true);
    for (const pending of permitChecks.values()) pending.resolve('EMERGENCY_STOPPED');
    clearInterval(heartbeat);
    const watchdog = setTimeout(() => process.exit(1), 15_000);
    watchdog.unref();
    try {
      await operations.catch(() => {});
      await runtime.closeBrowser();
    } catch {
      exitCode = 1;
    } finally {
      await lock.close();
    }
    process.exit(exitCode);
  };
  const stop = () => { void shutdown(0).catch(fatal); };
  const heartbeat = setInterval(() => {
    try {
      if (parentPid <= 1 || process.ppid !== parentPid) stop();
      else process.kill(parentPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') stop();
    }
  }, 2_000);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.stdin.once('end', stop);
  process.stdout.on('error', stop);

  const respond = async (request: WorkerRequestEnvelope, operation: () => Promise<unknown>) => {
    const response = { id: request.id, sessionId: config.sessionId, ownerEpoch: config.ownerEpoch };
    let body: WorkerResponseEnvelope;
    try {
      body = { ...response, ok: true, result: await operation() };
    } catch (error) {
      body = {
        ...response,
        ok: false,
        error: isSecurityFailure(error) ? 'OBSERVATION_SECURITY_SUSPECT'
          : error instanceof Blocked ? error.code : 'WORKER_OPERATION_FAILED',
      };
    }
    if (!closing) await send(encodeWorkerResponse(body));
  };
  try {
    for await (const request of readWorkerInput(process.stdin)) {
      if (closing) break;
      if ('kind' in request) {
        requireSafe(request.sessionId === config.sessionId, 'WORKER_SESSION_MISMATCH');
        requireSafe(request.ownerEpoch === config.ownerEpoch, 'WORKER_EPOCH_STALE');
        permitChecks.get(request.id)?.resolve(request.error);
        continue;
      }
      let operation: () => Promise<unknown>;
      try {
        operation = runtime.accept(request);
      } catch (error) {
        operation = async () => { throw error; };
      }
      if (request.command.action === 'abortSend' || request.command.action === 'abortReads') {
        await respond(request, operation);
        continue;
      }
      requireSafe(++queued <= 128, 'WORKER_QUEUE_FULL');
      operations = operations.then(async () => {
        if (!closing) await respond(request, operation);
        queued--;
      }).catch(() => { void shutdown(1).catch(fatal); });
      if (request.command.action === 'shutdown' && request.sessionId === config.sessionId
          && request.ownerEpoch === config.ownerEpoch) {
        await operations;
        break;
      }
    }
    await shutdown(0);
  } catch (error) {
    if (!closing) process.stderr.write(`${error instanceof Blocked ? error.code : 'WORKER_PROTOCOL_FAILED'}\n`);
    await shutdown(1);
  }
}

function fatal(error: unknown): void {
  const code = error instanceof Blocked ? error.code : 'WORKER_START_FAILED';
  process.stderr.write(`${code}\n`, () => process.exit(1));
}

await main().catch(fatal);
