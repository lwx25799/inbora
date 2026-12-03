import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { DomAdapter } from '../adapters/dom-adapter.js';
import { saveMessagePreviews } from '../adapters/message-preview.js';
import { ObservedCommentReply } from '../adapters/observed-comment-reply.js';
import { ObservedDmReply } from '../adapters/observed-dm-reply.js';
import { ObservedReader, type DiscoveredPeer } from '../adapters/observed-reader.js';
import { closeTemporaryPage, hasNoUnsavedHumanInput } from '../browser/page-reclaimer.js';
import type { CommentReplyMapping, DmReplyMapping, ObservationMapping, SiteMapping } from '../config/site-mapping.js';
import type { WorkerCommand, WorkerTarget } from '../contracts/browser-worker.js';
import type { Channel, InboundEvent, SendProof } from '../contracts/events.js';
import { Blocked, DEFAULT_ACCOUNT_ID, digest, eventBinding, requireSafe } from '../core/contracts.js';
import type { PlatformReplyAdapter } from '../platform/platform-connector.js';
import { readExistingReply } from '../platform/read-existing-reply.js';
import type { WorkerBrowserLifecycle } from './worker-browser-lifecycle.js';
import type { WorkerIdentity, WorkerObservation } from './worker-protocol.js';

export interface DouyinMappingLoaders {
  loadMapping(root: string): Promise<SiteMapping>;
  loadObservationMapping(root: string): Promise<ObservationMapping | null>;
  loadDmReplyMapping(root: string): Promise<DmReplyMapping | null>;
  loadCommentReplyMapping(root: string): Promise<CommentReplyMapping | null>;
}

export type DouyinReplyAdapter = ObservedDmReply | ObservedCommentReply | DomAdapter;

interface PreviewManifestSnapshot {
  attachments?: { state?: unknown }[];
  displayText?: unknown;
}

async function readManifestJson(file: string): Promise<unknown | null> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readPreviewEvidenceState(root: string, event: InboundEvent, ownId: string): Promise<{
  stateDigest: string;
  captured: boolean;
}> {
  const base = resolve(root, 'evidence');
  const previewKey = digest([ownId, event.channel, event.platformEventId, event.conversationId, event.actorId, event.direction, eventBinding(event)]);
  const shareKey = digest([ownId, event.accountId, event.channel, event.platformEventId, event.conversationId, event.actorId, event.direction, event.occurredAt]);
  const [previewRaw, shareRaw] = await Promise.all([
    readManifestJson(join(base, 'message-previews', `${previewKey}.json`)),
    readManifestJson(join(base, 'message-shares', `${shareKey}.json`)),
  ]);
  const preview = previewRaw as PreviewManifestSnapshot | null;
  const hasReadyImage = Array.isArray(preview?.attachments)
    && preview.attachments.some(item => item && typeof item === 'object' && item.state === 'READY');
  const hasDisplayText = typeof preview?.displayText === 'string' && preview.displayText.trim().length > 0;
  return {
    stateDigest: digest([previewRaw, shareRaw]),
    captured: hasReadyImage || hasDisplayText || shareRaw !== null,
  };
}

/** Douyin Worker operations running inside the isolated browser child process with zero SQLite access. */
export class WorkerDouyinOps {
  constructor(private readonly loaders: DouyinMappingLoaders) {}

  private async ignoreMissingSiteMapping(root: string): Promise<SiteMapping | null> {
    try { return await this.loaders.loadMapping(root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async observe(
    lifecycle: WorkerBrowserLifecycle,
    readSignal: AbortSignal,
    root: string,
    { source, accountId = DEFAULT_ACCOUNT_ID, index = 0 }: Extract<WorkerCommand, { action: 'observe' }>,
  ): Promise<WorkerObservation | null> {
    if (source === 'notifications') {
      if (index > 0) return null;
      const mapping = await this.loaders.loadMapping(root);
      const page = await lifecycle.pageFor('COMMENT_NOTIFICATION', mapping.origin, 'reply', readSignal);
      const adapter = new DomAdapter(page, 'COMMENT_NOTIFICATION', mapping, undefined, accountId);
      try { return { ...await adapter.observeNotifications(), scope: source, ownId: mapping.ownId }; }
      finally { adapter.dispose(); }
    }
    requireSafe(source, 'WORKER_OBSERVATION_SOURCE_REQUIRED');
    const mapping = await this.loaders.loadObservationMapping(root);
    requireSafe(mapping, 'OBSERVATION_MAPPING_REQUIRED');
    const item = source === 'dm' ? mapping.peers[index] : mapping.works[index];
    if (!item) return null;
    const page = await lifecycle.pageFor(source === 'dm' ? 'DIRECT_MESSAGE' : 'COMMENT_NOTIFICATION', mapping.entryUrl, 'reply', readSignal);
    const reader = new ObservedReader(page, mapping, undefined, readSignal, accountId);
    const batch = source === 'dm' ? await reader.dm(index) : await reader.comments(index);
    const scope = 'conversationId' in item ? item.conversationId : `work:${item.id}`;
    return { scope, ownId: mapping.self.uid, evidenceId: batch.evidenceId, events: batch.events };
  }

  async identity(
    lifecycle: WorkerBrowserLifecycle,
    readSignal: AbortSignal,
    root: string,
    channel: Channel,
    ownId?: string,
  ): Promise<WorkerIdentity | null> {
    const replyMapping = channel === 'DIRECT_MESSAGE'
      ? await this.loaders.loadDmReplyMapping(root)
      : await this.loaders.loadCommentReplyMapping(root);
    if (replyMapping) {
      requireSafe(!ownId || ownId === replyMapping.observation.self.uid, 'ACCOUNT_CHANGED');
      const page = await lifecycle.pageFor(channel, replyMapping.observation.entryUrl, 'reply', readSignal);
      await new ObservedReader(page, replyMapping.observation, undefined, readSignal).guard();
      return { ownId: replyMapping.observation.self.uid, mappingDigest: digest(replyMapping), browserVersion: lifecycle.browserVersion() };
    }
    const observation = await this.loaders.loadObservationMapping(root);
    if (observation) {
      requireSafe(!ownId || ownId === observation.self.uid, 'ACCOUNT_CHANGED');
      const page = await lifecycle.pageFor(channel, observation.entryUrl, 'reply', readSignal);
      await new ObservedReader(page, observation, undefined, readSignal).guard();
      return { ownId: observation.self.uid, mappingDigest: digest(observation), browserVersion: lifecycle.browserVersion() };
    }
    const siteMapping = await this.ignoreMissingSiteMapping(root);
    if (!siteMapping) return null;
    requireSafe(!ownId || ownId === siteMapping.ownId, 'ACCOUNT_CHANGED');
    const page = await lifecycle.pageFor(channel, siteMapping.origin, 'reply', readSignal);
    const adapter = new DomAdapter(page, channel, siteMapping);
    try {
      await adapter.guard();
      return { ownId: siteMapping.ownId, mappingDigest: digest(siteMapping), browserVersion: lifecycle.browserVersion() };
    } finally {
      adapter.dispose();
    }
  }

  async createReplyAdapter(
    lifecycle: WorkerBrowserLifecycle,
    root: string,
    { event, ownId }: WorkerTarget,
  ): Promise<ObservedDmReply | ObservedCommentReply> {
    if (event.channel === 'DIRECT_MESSAGE') {
      const mapping = await this.loaders.loadDmReplyMapping(root);
      requireSafe(mapping?.observation.self.uid === ownId, 'NATIVE_REPLY_MAPPING_REQUIRED');
      const page = await lifecycle.pageFor(event.channel, mapping.observation.entryUrl);
      return new ObservedDmReply(page, mapping, undefined, { accountId: event.accountId });
    }
    const mapping = await this.loaders.loadCommentReplyMapping(root);
    requireSafe(mapping?.observation.self.uid === ownId, 'NATIVE_COMMENT_REPLY_MAPPING_REQUIRED');
    const page = await lifecycle.pageFor(event.channel, mapping.observation.entryUrl);
    return new ObservedCommentReply(page, mapping, undefined, { accountId: event.accountId });
  }

  async verifyExisting(
    lifecycle: WorkerBrowserLifecycle,
    readSignal: AbortSignal,
    root: string,
    { target, text, notBefore, contextDigest }: Extract<WorkerCommand, { action: 'verifyExisting' }>,
  ): Promise<{ verified: boolean; proof: SendProof | null }> {
    const { event, ownId } = target;
    let entryUrl: string;
    let buildAdapter: (page: Page) => PlatformReplyAdapter & { dispose?: () => void | Promise<void> };
    if (event.channel === 'DIRECT_MESSAGE') {
      const mapping = await this.loaders.loadDmReplyMapping(root);
      if (mapping) {
        requireSafe(mapping.observation.self.uid === ownId, 'ACCOUNT_CHANGED');
        entryUrl = mapping.observation.entryUrl;
        const manualMedia = event.observationIssue === 'DM_CONTENT_UNVERIFIED' && ['IMAGE', 'MIXED'].includes(event.contentType ?? '');
        buildAdapter = page => new ObservedDmReply(page, mapping, 500, {
          accountId: event.accountId,
          manualMedia,
          readonlySignal: readSignal,
        });
      } else {
        const site = await this.ignoreMissingSiteMapping(root);
        requireSafe(site, 'NATIVE_REPLY_MAPPING_REQUIRED');
        requireSafe(site.ownId === ownId, 'ACCOUNT_CHANGED');
        entryUrl = site.origin;
        buildAdapter = page => new DomAdapter(page, 'DIRECT_MESSAGE', site, 500, event.accountId);
      }
    } else {
      const mapping = await this.loaders.loadCommentReplyMapping(root);
      if (mapping) {
        requireSafe(mapping.observation.self.uid === ownId, 'ACCOUNT_CHANGED');
        const work = mapping.observation.works.find(item => item.id === event.videoId);
        entryUrl = work?.url ?? mapping.observation.entryUrl;
        buildAdapter = page => new ObservedCommentReply(page, mapping, 500, {
          accountId: event.accountId,
          readonlySignal: readSignal,
        });
      } else {
        const site = await this.ignoreMissingSiteMapping(root);
        requireSafe(site, 'NATIVE_COMMENT_REPLY_MAPPING_REQUIRED');
        requireSafe(site.ownId === ownId, 'ACCOUNT_CHANGED');
        entryUrl = site.origin;
        buildAdapter = page => new DomAdapter(page, 'COMMENT_NOTIFICATION', site, 500, event.accountId);
      }
    }
    let page: Page | undefined;
    let adapter: (PlatformReplyAdapter & { dispose?: () => void | Promise<void> }) | undefined;
    try {
      page = await lifecycle.pageFor(event.channel, entryUrl, 'verify', readSignal);
      requireSafe(await hasNoUnsavedHumanInput(page), 'OBSERVATION_EXISTING_HUMAN_INPUT');
      adapter = buildAdapter(page);
      const proof = await readExistingReply(adapter, event, text, notBefore, contextDigest);
      return { verified: Boolean(proof), proof };
    } finally {
      if (adapter?.dispose) {
        try { await adapter.dispose(); } catch { /* Cleanup of read-only observers is best effort. */ }
      }
      if (page && await hasNoUnsavedHumanInput(page)) {
        await closeTemporaryPage(lifecycle.verifyPages, event.channel, page);
      }
    }
  }

  async capturePreview(
    lifecycle: WorkerBrowserLifecycle,
    readSignal: AbortSignal,
    root: string,
    { event, ownId }: Extract<WorkerCommand, { action: 'capturePreview' }>,
  ): Promise<{ captured: boolean; changed: boolean }> {
    requireSafe(
      event.channel === 'DIRECT_MESSAGE'
      && event.observationIssue === 'DM_CONTENT_UNVERIFIED'
      && ['IMAGE', 'MIXED'].includes(event.contentType ?? '')
      && Boolean(event.platformEventId && event.conversationId && event.actorId && event.occurredAt),
      'MESSAGE_PREVIEW_UNAVAILABLE',
    );
    const mapping = await this.loaders.loadObservationMapping(root);
    requireSafe(mapping, 'OBSERVATION_MAPPING_REQUIRED');
    requireSafe(mapping.self.uid === ownId, 'ACCOUNT_CHANGED');
    const page = await lifecycle.pageFor('DIRECT_MESSAGE', mapping.entryUrl, 'reply', readSignal);
    requireSafe(await hasNoUnsavedHumanInput(page), 'OBSERVATION_EXISTING_HUMAN_INPUT');
    const reader = new ObservedReader(page, mapping, undefined, readSignal, event.accountId);
    const matchesPeer = (peer: DiscoveredPeer) => peer.conversationId === event.conversationId
      && (event.direction === 'OUTGOING' ? event.actorId === ownId : peer.uid === event.actorId || peer.uid === null);
    let peer: DiscoveredPeer | undefined = mapping.peers.find(matchesPeer);
    if (!peer) {
      const list = await reader.conversations();
      peer = list.peers?.find(matchesPeer);
    }
    if (!peer) throw new Blocked('OBSERVATION_CONVERSATION_NOT_FOUND');

    const before = await readPreviewEvidenceState(root, event, ownId);
    let batch = await reader.dmWindow(peer, undefined, true);
    if (!batch.events.some(row => row.platformEventId === event.platformEventId) && batch.dmViewport) {
      const candidates = [...new Set([batch.dmViewport.minimum, batch.dmViewport.maximum])]
        .filter(top => top !== batch.dmViewport!.top);
      for (const top of candidates) {
        const probe = await reader.dmWindow(peer, top, true);
        batch = probe;
        if (probe.events.some(row => row.platformEventId === event.platformEventId)) break;
      }
    }
    const targetBatch = batch.events.some(row => row.platformEventId === event.platformEventId)
      ? { ...batch, events: batch.events.filter(row => row.platformEventId === event.platformEventId) }
      : { ...batch, events: [event] };
    readSignal.throwIfAborted();
    await saveMessagePreviews(page, mapping, targetBatch, root, readSignal, peer);
    readSignal.throwIfAborted();
    const after = await readPreviewEvidenceState(root, event, ownId);
    return { captured: after.captured, changed: before.stateDigest !== after.stateDigest };
  }
}
