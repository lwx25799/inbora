import { randomUUID } from 'node:crypto';
import type { DeepSeekProvider } from '../ai/deepseek.js';
import { requireSafe } from '../core/contracts.js';
import { SendCoordinator } from '../core/send-coordinator.js';
import type { ReplyKnowledgeContext } from '../knowledge/contracts.js';
import { runtimePerformance } from '../observability/runtime-performance.js';
import type { PlatformConnector } from '../platform/platform-connector.js';
import type { AutomationStore } from '../storage/automation-store.js';
import { isEmergencyStopped } from '../storage/emergency-stop.js';
import type { EventStore } from '../storage/store.js';
import type { InboundEvent } from '../core/contracts.js';
import { prepareSendMediaAttachment } from './ai-runtime-commands.js';
import type { WorkbenchAuthority } from './authority.js';
import type { ServiceAutomaticReplyHost } from './automatic-reply.js';
import { defaultSettings, type AiSettings, type SendParams } from './contracts.js';
import type { HumanReplyWorkflow } from './human-reply-workflow.js';
import type { ModelProviderController } from './model-provider-controller.js';
import { assertPolicyCommandOutboundSafe } from './reply-pipeline-commands.js';
import type { ReplyPipelineConfig } from './reply-pipeline/types.js';
import { clientError } from './service-guards.js';
import type { VerificationScheduler } from './verification-scheduler.js';

export const DEFAULT_DIALOG_LEASE_RENEW_INTERVAL_MS = 30_000;

export interface DialogLeaseAuthority {
  renew(token: string, eventId: string, generation: number): unknown;
  release(token: string, eventId: string, generation: number): void;
}

/** 统一管理已打开会话的编辑租约与 30s 周期续期（兼容独立定时器与 AccountWorkScheduler）。 */
export class AccountDialogLeaseTracker {
  private readonly dialogs = new Map<string, { token: string; generation: number }>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly authority: DialogLeaseAuthority,
    private readonly renewIntervalMs = DEFAULT_DIALOG_LEASE_RENEW_INTERVAL_MS,
  ) {}

  get size(): number {
    return this.dialogs.size;
  }

  hasAny(): boolean {
    return this.dialogs.size > 0;
  }

  has(eventId: string): boolean {
    return this.dialogs.has(eventId);
  }

  get(eventId: string): { token: string; generation: number } | undefined {
    return this.dialogs.get(eventId);
  }

  track(eventId: string, token: string, generation: number): void {
    this.dialogs.set(eventId, { token, generation });
  }

  untrack(eventId: string): void {
    this.dialogs.delete(eventId);
  }

  release(token: string, eventId: string, generation: number): void {
    this.authority.release(token, eventId, generation);
    this.dialogs.delete(eventId);
  }

  closeOthers(token: string, currentEventId: string | null): void {
    for (const [id, dialog] of [...this.dialogs]) {
      if (id !== currentEventId && dialog.token === token) {
        try {
          this.authority.release(token, id, dialog.generation);
        } catch {
          /* 暂停或抢占可能已经提前使租约失效。 */
        }
        this.dialogs.delete(id);
      }
    }
  }

  renewAll(): number {
    let renewed = 0;
    for (const [id, dialog] of [...this.dialogs]) {
      try {
        this.authority.renew(dialog.token, id, dialog.generation);
        renewed += 1;
      } catch {
        this.dialogs.delete(id);
      }
    }
    return renewed;
  }

  startAutoRenew(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.renewAll();
    }, Math.max(1_000, this.renewIntervalMs));
    this.timer.unref?.();
  }

  stopAutoRenew(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  clear(): void {
    this.dialogs.clear();
  }

  close(): void {
    this.stopAutoRenew();
    this.dialogs.clear();
  }
}

export interface DeliverAccountCommandContext {
  readonly store: EventStore;
  readonly authority: WorkbenchAuthority;
  readonly browser: PlatformConnector;
  readonly mediaRoot?: string | undefined;
  readonly isClosing: () => boolean;
  readonly emit: (event: string) => void;
  readonly errorCode?: ((error: unknown) => string) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly verification?: Pick<VerificationScheduler, 'enqueue'> | null | undefined;
  readonly checkOperator?: (() => void) | undefined;
  readonly checkEmergencyStop?: boolean | undefined;
  readonly refreshIdentity?: boolean | undefined;
  readonly completeTrialOnConfirm?: boolean | undefined;
  readonly commentOnlyBeforeSubmitGuard?: boolean | undefined;
  readonly onPerformance?: boolean | undefined;
}

/** 统一主/副/官方三端出站投递原语：完整走 SendCoordinator、回执落库与可选补证入队，绝不绕过既有红线。 */
export async function deliverAccountCommand(
  ctx: DeliverAccountCommandContext,
  token: string,
  commandId: string,
  params: SendParams,
): Promise<void> {
  const e = ctx.store.event(params.eventId);
  const resolveErrorCode = ctx.errorCode ?? clientError;
  const end = ctx.onPerformance !== false ? runtimePerformance.start('DELIVERY', e.payload.channel) : undefined;
  let dispose: (() => void | Promise<void>) | undefined;
  try {
    const media = prepareSendMediaAttachment(ctx.store, ctx.mediaRoot ?? ctx.browser.root, params);
    const epoch = ctx.browser.ownerEpoch;
    const handle = await ctx.browser.adapter(e.payload, ctx.store, ctx.signal, {
      manualMedia: !!ctx.store.draft(params.draftId).approval?.snapshot.manualObservation,
    });
    dispose = handle.dispose;
    if (ctx.refreshIdentity !== false) {
      await ctx.browser.refreshIdentity(e.payload.channel);
    }
    requireSafe(ctx.browser.ownerEpoch === epoch, 'BROWSER_CLOSED');
    const guard = ctx.authority.dispatchGuard(token, commandId, () => ctx.browser.identity(e.payload.channel));
    const active = () => {
      ctx.checkOperator?.();
      requireSafe(!ctx.isClosing(), 'CLIENT_CLOSING');
      if (ctx.checkEmergencyStop !== false) requireSafe(!isEmergencyStopped(ctx.store), 'EMERGENCY_STOPPED');
      requireSafe(!ctx.signal?.aborted, 'COLLECTION_CANCELLED');
      requireSafe(ctx.browser.ownerEpoch === epoch, 'BROWSER_CLOSED');
    };
    const outcome = await new SendCoordinator(ctx.store, ctx.browser.actor, ctx.browser.accountId).send(
      params.draftId,
      handle.adapter,
      true,
      {
        ...guard,
        check: () => {
          active();
          assertPolicyCommandOutboundSafe(ctx.store, commandId, ctx.store.event(params.eventId), params.text, ctx.authority.now);
          guard.check();
        },
        beforeSubmit: intentId => {
          active();
          if (!ctx.commentOnlyBeforeSubmitGuard || e.payload.channel === 'COMMENT_NOTIFICATION') {
            guard.beforeSubmit(intentId);
          }
        },
      },
      media,
    );
    const receipt = ctx.store.receiptForEvent(e.id) as { proof_ref: string } | undefined;
    ctx.authority.finish(commandId, outcome, outcome === 'UNCERTAIN' ? (receipt?.proof_ref ?? null) : null);
    if (outcome === 'UNCERTAIN') {
      ctx.verification?.enqueue(e.id);
    }
    if (outcome === 'CONFIRMED' && ctx.completeTrialOnConfirm !== false) {
      const committedIntentId = ctx.authority.command(commandId).intent_id;
      if (committedIntentId) {
        ctx.authority.completeTrial(params.eventId, committedIntentId, ctx.browser.identity(e.payload.channel));
      }
    }
    end?.(outcome === 'CONFIRMED' ? 'SUCCEEDED' : 'UNCERTAIN');
  } catch (error) {
    const intent = ctx.store.db
      .prepare('SELECT id,status FROM send_intents WHERE event_id=?')
      .get(params.eventId) as { id: string; status: string } | undefined;
    end?.(intent ? (intent.status === 'CONFIRMED' ? 'SUCCEEDED' : 'UNCERTAIN') : 'FAILED');
    if (intent && ctx.authority.command(commandId).intent_id === intent.id) {
      ctx.authority.finish(commandId, intent.status === 'CONFIRMED' ? 'CONFIRMED' : 'UNCERTAIN', resolveErrorCode(error));
    } else {
      ctx.authority.finish(commandId, 'FAILED_BEFORE_CLICK', resolveErrorCode(error));
      const draft = ctx.store.draft(params.draftId);
      if (draft.status === 'APPROVED') ctx.store.invalidateApproval(draft.id);
    }
  } finally {
    await dispose?.();
    ctx.emit('send_status_updated');
  }
}

export interface BuildAccountAutoReplyHostOptions {
  readonly store: EventStore;
  readonly authority: WorkbenchAuthority;
  readonly automation: AutomationStore | null;
  readonly browser: PlatformConnector;
  readonly models: ModelProviderController | null;
  readonly provider: DeepSeekProvider;
  readonly humanReplies: HumanReplyWorkflow;
  readonly modelPending: Set<string>;
  readonly automaticSignal: AbortSignal;
  readonly modelSignal: AbortSignal;
  readonly isClosing: () => boolean;
  readonly keyPresent?: boolean | undefined;
  readonly settings?: (() => AiSettings) | undefined;
  readonly knowledgeContext?: ((event: InboundEvent, queryText?: string) => ReplyKnowledgeContext | null) | undefined;
  readonly pipelineConfig?: ReplyPipelineConfig | undefined;
  readonly updated: () => void;
  readonly stop: (code: string) => void;
  readonly beforeWork?: (() => void) | undefined;
  readonly statusUpdated?: (() => void) | undefined;
  readonly errorCode?: ((error: unknown) => string) | undefined;
}

function resolveModelsKeyPresent(models: ModelProviderController | null): boolean {
  if (!models) return false;
  try {
    const state = models.state();
    const applied = state.connections.find(c => c.id === state.selection.connectionId)?.applied;
    return Boolean(applied?.keyPresent);
  } catch {
    return false;
  }
}

/** 统一构建 ServiceAutomaticReplyHost，供主号 / 网页副号 / 官方渠道三端复用自动回复管线。 */
export function buildAccountAutoReplyHost(options: BuildAccountAutoReplyHostOptions): ServiceAutomaticReplyHost {
  const keyPresent = options.keyPresent ?? resolveModelsKeyPresent(options.models);
  return {
    store: options.store,
    authority: options.authority,
    automation: options.automation,
    browser: options.browser,
    models: options.models,
    provider: options.provider,
    humanReplies: options.humanReplies,
    modelPending: options.modelPending,
    automaticSignal: options.automaticSignal,
    modelSignal: options.modelSignal,
    isClosing: options.isClosing,
    keyPresent,
    settings: options.settings ?? (() => ({
      ...defaultSettings,
      model: options.models?.models.getSelection().modelId ?? defaultSettings.model,
    })),
    knowledgeContext: options.knowledgeContext ?? (() => null),
    ...(options.pipelineConfig ? { pipelineConfig: options.pipelineConfig } : {}),
    updated: options.updated,
    stop: options.stop,
    beforeWork: options.beforeWork ?? (() => {}),
    statusUpdated: options.statusUpdated ?? (() => {}),
    errorCode: options.errorCode ?? clientError,
  };
}

export const ASSISTANT_ALLOWED_ACCOUNT_COMMANDS: ReadonlySet<string> = new Set([
  'getStatus',
  'getDiagnostics',
  'getInbox',
  'getThread',
  'getMessagePreview',
  'syncInbox',
  'markInboxRead',
  'setAutomaticReply',
  'openHumanDialog',
  'closeHumanDialog',
  'saveDraft',
  'generateSuggestion',
  'sendHumanReply',
]);

export interface RuntimeSessionState {
  parentId: string;
  token: string;
  expiresAt: number;
  assistantGrantVersion: number | null;
}

export function ensureRuntimeSession(
  authority: WorkbenchAuthority,
  sessions: Map<string, RuntimeSessionState>,
  parent: { id: string; permissions: ('READ' | 'EDIT' | 'APPROVE' | 'SEND' | 'CONTROL')[]; expires_at: number },
  assistantGrantVersion: number | null | undefined,
  isReadOnly: boolean,
): RuntimeSessionState {
  const requestedAssistantVersion = assistantGrantVersion ?? null;
  if (requestedAssistantVersion !== null) {
    const activeAssistant = authority.assistant.active();
    requireSafe(activeAssistant?.version === requestedAssistantVersion, 'ASSISTANT_PERMISSION_REQUIRED');
  }
  const now = authority.now();
  const key = `${parent.id}:${requestedAssistantVersion ?? 'op'}`;
  for (const [entryKey, item] of sessions) {
    if (entryKey !== key && item.expiresAt <= now) {
      authority.revoke(item.token);
      sessions.delete(entryKey);
    }
  }
  const current = sessions.get(key);
  if (current && current.expiresAt > now) {
    if (!isReadOnly && parent.expires_at > current.expiresAt) {
      authority.renewTrustedSession(current.token);
      current.expiresAt = authority.operator(current.token).expires_at;
    }
    return current;
  }
  if (current) {
    authority.revoke(current.token);
    sessions.delete(key);
  }
  if (sessions.size >= 32) {
    const oldestKey = sessions.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = sessions.get(oldestKey);
      if (oldest) authority.revoke(oldest.token);
      sessions.delete(oldestKey);
    }
  }
  const token = requestedAssistantVersion !== null
    ? authority.issueAssistantSession(requestedAssistantVersion)
    : authority.issueSession(parent.permissions);
  const next: RuntimeSessionState = {
    parentId: parent.id,
    token,
    expiresAt: authority.operator(token).expires_at,
    assistantGrantVersion: requestedAssistantVersion,
  };
  sessions.set(key, next);
  return next;
}

export function createEmergencyCorrelationId(): string {
  return randomUUID();
}
