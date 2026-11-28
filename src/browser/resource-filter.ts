import type { BrowserContext, Page, Route } from 'playwright';
import type { AccountAiFeatures } from '../contracts/ai-runtime.js';

export interface HeadlessResourcePolicy { readonly blockMediaAndFont: boolean; readonly blockImages: boolean; }
export type ResourceFilterDecision = 'abort' | 'fallback';

export const DEFAULT_HEADLESS_RESOURCE_POLICY: HeadlessResourcePolicy = Object.freeze({ blockMediaAndFont: true, blockImages: false });

export const DEFAULT_SECURITY_URL_PATTERN = /(?:captcha|verify|security|geetest|bytestatic|turnstile|arkose)/iu;

/** Derive per-account headless resource blocking policy from AI feature flags. */
export function resolveAccountResourcePolicy(
  features: Pick<AccountAiFeatures, 'visionEnabled' | 'syncCustomerAvatars'>, calibratedImageBlocking: boolean,
): HeadlessResourcePolicy {
  return { blockMediaAndFont: true, blockImages: Boolean(calibratedImageBlocking && !features.visionEnabled && !features.syncCustomerAvatars) };
}

/** Conservatively check whether a URL matches security or captcha patterns without stateful RegExp drift. */
export function isSecurityOrCaptchaUrl(url: string, extraPatterns?: readonly RegExp[]): boolean {
  let parsedHref: string;
  try { parsedHref = new URL(url).href; } catch { return true; }
  try {
    if (DEFAULT_SECURITY_URL_PATTERN.test(parsedHref)) return true;
    for (const pattern of extraPatterns ?? []) {
      const flags = pattern.flags.replace(/[gy]/gu, '');
      const stateless = flags === pattern.flags ? pattern : new RegExp(pattern.source, flags);
      if (stateless.test(parsedHref)) return true;
    }
    return false;
  } catch { return true; }
}

/** Decide whether a headless browser request should be aborted or passed to fallback. */
export function decideHeadlessResourceAction(input: {
  method: string; resourceType: string; url: string; policy: HeadlessResourcePolicy;
  manualRecoveryActive: boolean; securityHostPatterns?: readonly RegExp[];
}): ResourceFilterDecision {
  try {
    const method = input.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return 'fallback';
    const parsed = new URL(input.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'fallback';
    if (input.resourceType === 'media' || input.resourceType === 'font') {
      return input.policy.blockMediaAndFont ? 'abort' : 'fallback';
    }
    if (input.resourceType === 'image') {
      return input.policy.blockImages && !input.manualRecoveryActive
        && !isSecurityOrCaptchaUrl(parsed.href, input.securityHostPatterns) ? 'abort' : 'fallback';
    }
    return 'fallback';
  } catch { return 'fallback'; }
}

/** Apply read-only headless resource trimming to a single Playwright route, always falling back on error. */
export async function handleHeadlessReadOnlyRoute(
  route: Route,
  state: { policy: HeadlessResourcePolicy; manualRecoveryActive: boolean; securityHostPatterns?: readonly RegExp[] },
): Promise<void> {
  try {
    const request = route.request();
    const decision = decideHeadlessResourceAction({
      method: request.method(), resourceType: request.resourceType(), url: request.url(),
      policy: state.policy, manualRecoveryActive: state.manualRecoveryActive,
      ...(state.securityHostPatterns !== undefined ? { securityHostPatterns: state.securityHostPatterns } : {}),
    });
    if (decision === 'abort') {
      await route.abort('blockedbyclient').catch(() => route.fallback().catch(() => {}));
      return;
    }
  } catch { /* Fall back safely so resource filtering never breaks navigation or collection. */ }
  await route.fallback().catch(() => {});
}

/** Register headless resource filtering on a Playwright BrowserContext. */
export async function installHeadlessResourceFilter(
  context: BrowserContext,
  getState: () => { policy: HeadlessResourcePolicy; manualRecoveryActive: boolean },
): Promise<void> {
  await context.route('**/*', async route => {
    let state: { policy: HeadlessResourcePolicy; manualRecoveryActive: boolean };
    try { state = getState(); } catch { await route.fallback().catch(() => {}); return; }
    await handleHeadlessReadOnlyRoute(route, state);
  });
}

async function waitWithTimeout(promise: Promise<void>, timeoutMs: number, errorCode: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(errorCode)), timeoutMs); }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

/** Block future SW registration and wait for CDP confirmation that persisted Service Workers are unregistered. */
export async function clearPersistedServiceWorkers(context: BrowserContext, page: Page, timeoutMs = 5_000): Promise<void> {
  await context.addInitScript('if(self.ServiceWorkerContainer)ServiceWorkerContainer.prototype.register=async()=>{};if(self.navigator&&navigator.serviceWorker&&navigator.serviceWorker.getRegistrations)navigator.serviceWorker.getRegistrations().then(r=>r.forEach(x=>x.unregister())).catch(()=>{});');
  if (typeof context.newCDPSession !== 'function') return;
  const cdp = await context.newCDPSession(page);
  const active = new Map<string, string>();
  let sawSnapshot = false;
  let resolveSnapshot: (() => void) | undefined;
  let resolveUnregister: (() => void) | undefined;
  const snapshotDone = new Promise<void>(resolve => { resolveSnapshot = resolve; });
  const onReg = (event: { registrations: ReadonlyArray<{ registrationId: string; scopeURL: string; isDeleted: boolean }> }): void => {
    sawSnapshot = true;
    for (const reg of event.registrations) {
      if (reg.isDeleted) active.delete(reg.registrationId);
      else if (reg.scopeURL) active.set(reg.registrationId, reg.scopeURL);
    }
    resolveSnapshot?.();
    if (active.size === 0) resolveUnregister?.();
  };
  cdp.on('ServiceWorker.workerRegistrationUpdated', onReg);
  try {
    await cdp.send('ServiceWorker.enable');
    if (!sawSnapshot) await waitWithTimeout(snapshotDone, timeoutMs, 'SERVICE_WORKER_ENUMERATION_TIMEOUT');
    if (active.size > 0) {
      for (const scopeURL of new Set(active.values())) await cdp.send('ServiceWorker.unregister', { scopeURL });
      await cdp.send('ServiceWorker.stopAllWorkers').catch(() => {});
      if (active.size > 0) {
        const unregisterDone = new Promise<void>(resolve => { resolveUnregister = resolve; });
        await waitWithTimeout(unregisterDone, timeoutMs, 'SERVICE_WORKER_UNREGISTER_TIMEOUT');
      }
    }
    await cdp.send('ServiceWorker.disable').catch(() => {});
  } finally {
    if (typeof cdp.removeListener === 'function') cdp.removeListener('ServiceWorker.workerRegistrationUpdated', onReg);
    await cdp.detach().catch(() => {});
  }
}
