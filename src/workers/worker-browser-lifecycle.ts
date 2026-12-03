import { setImmediate } from 'node:timers/promises';
import type { BrowserContext, Page, Route } from 'playwright';
import { buildPersistentLaunchOptions, prepareEdgeProfileForLaunch } from '../browser/launch-options.js';
import { installMediaPauseGuard } from '../browser/media-pause.js';
import { hasNoUnsavedHumanInput, IdlePageReclaimer, inspectEmptyHumanInputDocument, closeTemporaryPage } from '../browser/page-reclaimer.js';
import { clearPersistedServiceWorkers, DEFAULT_HEADLESS_RESOURCE_POLICY, handleHeadlessReadOnlyRoute, type HeadlessResourcePolicy } from '../browser/resource-filter.js';
import { DOUYIN_WORKER_LOGIN_URL, isAllowedWorkerLoginUrl, WEB_PLATFORM_LOGIN_URLS } from '../config/web-platform-mapping.js';
import { isWebBrowserPlatform } from '../contracts/account.js';
import type { WorkerPlatformId, WorkerSendBinding } from '../contracts/browser-worker.js';
import type { Channel } from '../contracts/events.js';
import { Blocked, requireSafe } from '../core/contracts.js';
import type { WorkerPermitError } from './worker-protocol.js';

export const permitCheckTimeoutMs = 1_000;
const readOnlyMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface SendWindow {
  context: BrowserContext;
  page: Page;
  binding: WorkerSendBinding;
  settled: PromiseWithResolvers<void>;
  routes: Set<Promise<void>>;
  closed: boolean;
  failure?: WorkerPermitError;
}

export interface ClickPermitAdapter {
  page: Page;
  clickOnce(notBefore?: string, check?: () => void, permitExpiresAt?: number): Promise<void>;
}

/** Owns the Worker's Playwright persistent context, page pools, and fail-closed HTTP write gate. */
export class WorkerBrowserLifecycle {
  private context: BrowserContext | undefined;
  private pages: Partial<Record<Channel, Page>> | undefined;
  readonly observePages: Partial<Record<Channel, Page>> = {};
  readonly verifyPages: Partial<Record<Channel, Page>> = {};
  private readonly knownPages = new WeakSet<Page>();
  private readonly revokedPages = new WeakSet<Page>();
  syntheticOpen: boolean;
  browserMode: 'headless' | 'headed' = 'headless';
  private resourcePolicy: HeadlessResourcePolicy = DEFAULT_HEADLESS_RESOURCE_POLICY;
  closing = false;
  sendEpoch = 0;
  sendWindow: SendWindow | undefined;
  readonly observeReclaimer: IdlePageReclaimer;

  constructor(
    private readonly profileDir: string,
    private readonly platformId: WorkerPlatformId,
    private readonly syntheticMode: boolean,
    private readonly checkCorePermit: (binding: WorkerSendBinding) => Promise<WorkerPermitError | null>,
    private readonly hooks: {
      hasPrepared: () => boolean;
      consumePrepared: () => unknown;
      restorePrepared: (saved: unknown) => void;
      onContextClosed: () => void;
      disposeActiveTarget: () => Promise<void>;
    },
  ) {
    this.syntheticOpen = syntheticMode;
    this.observeReclaimer = new IdlePageReclaimer(
      60_000,
      async (_ch, page) => !this.hooks.hasPrepared() && !this.sendWindow && !this.closing
        && await hasNoUnsavedHumanInput(page)
        && !this.hooks.hasPrepared() && !this.sendWindow && !this.closing,
      (ch, page) => { if (this.observePages[ch] === page) delete this.observePages[ch]; },
    );
  }

  get state(): 'OPEN' | 'CLOSED' {
    return this.syntheticOpen || this.context ? 'OPEN' : 'CLOSED';
  }

  get hasContext(): boolean {
    return this.context !== undefined;
  }

  get pageCount(): number | undefined {
    return this.context?.pages().length;
  }

  browserVersion(): string {
    return this.context?.browser()?.version() ?? 'unknown';
  }

  requireHeadlessOpen(): void {
    requireSafe(this.syntheticOpen || this.context, 'WORKER_BROWSER_CLOSED');
    requireSafe(this.browserMode === 'headless', 'LOGIN_RECOVERY_IN_PROGRESS');
  }

  async assertNoUnsavedInput(): Promise<void> {
    if (this.syntheticMode || !this.context) return;
    for (const page of this.context.pages()) {
      if (page.isClosed()) continue;
      requireSafe(await hasNoUnsavedHumanInput(page), 'BROWSER_HAS_HUMAN_INPUT');
    }
  }

  async open(mode: 'headless' | 'headed' = 'headless', entryUrl?: string, resourcePolicy?: HeadlessResourcePolicy): Promise<void> {
    if (entryUrl !== undefined) requireSafe(isAllowedWorkerLoginUrl(this.platformId, entryUrl), 'INVALID_ORIGIN');
    requireSafe(!this.hooks.hasPrepared() && !this.sendWindow, 'WORKER_PREPARATION_IN_PROGRESS');
    if ((this.syntheticOpen || this.context) && this.browserMode !== mode) {
      await this.assertNoUnsavedInput();
      await this.closeBrowser();
    }
    if (this.syntheticMode) {
      if (!this.syntheticOpen || resourcePolicy !== undefined) {
        this.resourcePolicy = resourcePolicy ?? DEFAULT_HEADLESS_RESOURCE_POLICY;
      }
      this.syntheticOpen = true;
      this.browserMode = mode;
      return;
    }
    if (this.context) {
      if (resourcePolicy !== undefined) this.resourcePolicy = resourcePolicy;
      return;
    }
    this.resourcePolicy = resourcePolicy ?? DEFAULT_HEADLESS_RESOURCE_POLICY;
    let context: BrowserContext | undefined;
    try {
      await prepareEdgeProfileForLaunch(this.profileDir);
      const { chromium } = await import('playwright');
      context = await chromium.launchPersistentContext(
        this.profileDir,
        buildPersistentLaunchOptions(mode, { timeout: 10_000, serviceWorkers: 'block' }),
      );
      const openedContext = context;
      if (mode === 'headless') await context.route('**/*', route => this.guardRequest(openedContext, route));
      context.setDefaultTimeout(5_000);
      context.setDefaultNavigationTimeout(15_000);
      const notifications = context.pages()[0] ?? await context.newPage();
      this.knownPages.add(notifications);
      let dm: Page | undefined;
      if (mode === 'headless') {
        await clearPersistedServiceWorkers(context, notifications);
        if (!isWebBrowserPlatform(this.platformId)) {
          dm = await context.newPage();
          this.knownPages.add(dm);
        }
        for (const extra of context.pages()) if (extra !== notifications && extra !== dm) await extra.close();
        context.on('page', page => {
          if (this.knownPages.has(page)) return;
          void page.opener().then(opener => {
            if (opener && !page.isClosed()) return page.close();
          }).catch(() => {});
        });
      }
      this.context = context;
      this.browserMode = mode;
      this.pages = mode === 'headless'
        ? (dm ? { COMMENT_NOTIFICATION: notifications, DIRECT_MESSAGE: dm } : { COMMENT_NOTIFICATION: notifications })
        : undefined;
      this.clearTempPools();
      context.once('close', () => {
        if (this.context === context) {
          this.observeReclaimer.cancel();
          this.sendWindow?.settled.resolve();
          this.sendWindow = undefined;
          this.context = undefined;
          this.browserMode = 'headless';
          this.resourcePolicy = DEFAULT_HEADLESS_RESOURCE_POLICY;
          this.pages = undefined;
          this.clearTempPools();
          this.hooks.onContextClosed();
        }
      });
      if (mode === 'headed') {
        const targetUrl = entryUrl ?? (isWebBrowserPlatform(this.platformId) ? WEB_PLATFORM_LOGIN_URLS[this.platformId] : DOUYIN_WORKER_LOGIN_URL);
        if (targetUrl) await notifications.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 8_000 }).catch(() => {});
      }
    } catch {
      this.browserMode = 'headless';
      this.resourcePolicy = DEFAULT_HEADLESS_RESOURCE_POLICY;
      await context?.close().catch(() => {});
      throw new Blocked('WORKER_BROWSER_OPEN_FAILED');
    }
  }

  async closeBrowser(onSyntheticReset?: () => void): Promise<void> {
    this.closing = true;
    this.observeReclaimer.cancel();
    this.syntheticOpen = false;
    try {
      await this.hooks.disposeActiveTarget();
    } finally {
      this.hooks.onContextClosed();
      onSyntheticReset?.();
      this.browserMode = 'headless';
      this.resourcePolicy = DEFAULT_HEADLESS_RESOURCE_POLICY;
      try { await this.context?.close(); } finally { this.closing = false; }
    }
  }

  private clearTempPools(): void {
    for (const channel of Object.keys(this.observePages) as Channel[]) delete this.observePages[channel];
    for (const channel of Object.keys(this.verifyPages) as Channel[]) delete this.verifyPages[channel];
  }

  private abortError(signal: AbortSignal): Blocked {
    return signal.reason instanceof Blocked ? signal.reason : new Blocked('OBSERVATION_CANCELLED');
  }

  private gotoWithAbort(page: Page, entry: string, signal?: AbortSignal): Promise<unknown> {
    if (!signal) return page.goto(entry, { waitUntil: 'domcontentloaded' });
    if (signal.aborted) return Promise.reject(this.abortError(signal));
    const task = page.goto(entry, { waitUntil: 'domcontentloaded' });
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        void task.catch(() => {});
        reject(this.abortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      task.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }

  async pageFor(
    channel: Channel,
    entry: string,
    purpose: 'observe' | 'reply' | 'verify' = 'reply',
    signal?: AbortSignal,
  ): Promise<Page> {
    if (signal?.aborted) throw this.abortError(signal);
    if (!isWebBrowserPlatform(this.platformId) && purpose !== 'verify') {
      const page = this.pages?.[channel];
      requireSafe(page && !page.isClosed(), 'WORKER_BROWSER_CLOSED');
      if (page.url() === 'about:blank') {
        await installMediaPauseGuard(page, entry, true);
        if (signal?.aborted) throw this.abortError(signal);
        await this.gotoWithAbort(page, entry, signal);
      }
      return page;
    }
    const context = this.context;
    requireSafe(context, 'WORKER_BROWSER_CLOSED');
    const pageMap = purpose === 'observe' ? this.observePages : purpose === 'verify' ? this.verifyPages : this.pages;
    let page = pageMap?.[channel];
    if (purpose === 'observe' && page && this.observeReclaimer.isClosing(page)) {
      await this.observeReclaimer.waitIfClosing(page);
      if (signal?.aborted) throw this.abortError(signal);
      requireSafe(this.context === context, 'WORKER_BROWSER_CLOSED');
      page = pageMap?.[channel];
    }
    let created = false;
    if (pageMap && (!page || page.isClosed())) {
      if (signal?.aborted) throw this.abortError(signal);
      page = await context.newPage();
      this.knownPages.add(page);
      pageMap[channel] = page;
      created = true;
    }
    requireSafe(page && !page.isClosed(), 'WORKER_BROWSER_CLOSED');
    const current = page.url();
    const targetUrl = new URL(entry);
    const sameTarget = purpose !== 'verify'
      && current !== 'about:blank'
      && new URL(current).origin === targetUrl.origin
      && current.split('#')[0] === entry.split('#')[0];
    if (!sameTarget) {
      try {
        if (signal?.aborted) throw this.abortError(signal);
        if (current !== 'about:blank') {
          const empty = await page.evaluate(inspectEmptyHumanInputDocument);
          requireSafe(empty, 'OBSERVATION_EXISTING_HUMAN_INPUT');
        }
        if (signal?.aborted) throw this.abortError(signal);
        await installMediaPauseGuard(page, entry, true);
        if (signal?.aborted) throw this.abortError(signal);
        await this.gotoWithAbort(page, entry, signal);
      } catch (error) {
        if (created && purpose === 'verify' && pageMap) await closeTemporaryPage(pageMap, channel, page);
        throw error;
      }
    }
    return page;
  }

  abortSend(): void {
    this.sendEpoch++;
    this.sendWindow?.settled.resolve();
  }

  checkSend(binding: WorkerSendBinding): void {
    requireSafe((binding.sendEpoch ?? 0) === this.sendEpoch, 'EMERGENCY_STOPPED');
    requireSafe(this.context || this.syntheticOpen, 'EMERGENCY_STOPPED');
    requireSafe(
      binding.permitExpiresAt === undefined ? this.syntheticOpen : Date.now() < binding.permitExpiresAt,
      'WORKER_SEND_PERMIT_EXPIRED',
    );
  }

  private checkWindow(window: SendWindow): void {
    requireSafe(this.sendWindow === window && this.context === window.context && !window.closed, 'EMERGENCY_STOPPED');
    this.checkSend(window.binding);
    if (window.failure) throw new Blocked(window.failure);
  }

  private async guardRequest(context: BrowserContext, route: Route): Promise<void> {
    const request = route.request();
    if (readOnlyMethods.has(request.method())) {
      await handleHeadlessReadOnlyRoute(route, { policy: this.resourcePolicy, manualRecoveryActive: false });
      return;
    }
    const window = this.sendWindow;
    if (!window || window.context !== context || window.closed) {
      await route.abort('aborted');
      return;
    }
    let page: Page | undefined;
    try { page = request.frame().page(); }
    catch { /* Some requests have no associated frame. */ }
    if (!page || this.revokedPages.has(page) || page !== window.page) {
      await route.abort('aborted');
      return;
    }
    const pending = this.authorizeRequest(window, route);
    window.routes.add(pending);
    try { await pending; }
    finally { window.routes.delete(pending); }
  }

  private async authorizeRequest(window: SendWindow, route: Route): Promise<void> {
    try {
      this.checkWindow(window);
      const denial = await this.checkCorePermit(window.binding);
      // Apply any abort already queued on stdin before using the Core decision.
      await setImmediate();
      this.checkWindow(window);
      if (denial) throw new Blocked(denial);
      await route.continue();
    } catch (error) {
      window.failure ??= error instanceof Blocked && error.code === 'WORKER_SEND_PERMIT_EXPIRED'
        ? 'WORKER_SEND_PERMIT_EXPIRED' : 'EMERGENCY_STOPPED';
      await route.abort('aborted').catch(() => {});
    } finally {
      window.settled.resolve();
    }
  }

  async clickWithPermit(adapter: ClickPermitAdapter, binding: WorkerSendBinding): Promise<void> {
    const context = this.context;
    requireSafe(context, 'WORKER_NOT_PREPARED');
    const deadline = binding.permitExpiresAt;
    requireSafe(deadline !== undefined, 'WORKER_SEND_PERMIT_EXPIRED');
    requireSafe(!this.revokedPages.has(adapter.page), 'EMERGENCY_STOPPED');
    const window: SendWindow = {
      context,
      page: adapter.page,
      binding,
      settled: Promise.withResolvers<void>(),
      routes: new Set(),
      closed: false,
    };
    let mayHaveClicked = false;
    const savedPrepared = this.hooks.consumePrepared();
    let preparedTaken = false;
    try {
      if (isWebBrowserPlatform(this.platformId)) {
        const preClickDenial = await this.checkCorePermit(binding);
        await setImmediate();
        this.checkSend(binding);
        if (preClickDenial) throw new Blocked(preClickDenial);
      }
      await adapter.clickOnce(binding.notBefore, () => {
        this.checkSend(binding);
        mayHaveClicked = true;
        this.sendWindow = window;
        preparedTaken = true;
      }, deadline).catch(error => {
        if ((error as { preClick?: boolean }).preClick === true) {
          mayHaveClicked = false;
          if (this.sendWindow === window) this.sendWindow = undefined;
          if (preparedTaken && savedPrepared) this.hooks.restorePrepared(savedPrepared);
          this.checkSend(binding);
          throw error;
        }
        this.checkSend(binding);
        if (this.sendWindow === window) this.checkWindow(window);
        throw error;
      });
      this.checkWindow(window);
      // Playwright can finish evaluate before reporting the first network request from the click.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Blocked('WORKER_SEND_PERMIT_EXPIRED')),
          Math.min(deadline - Date.now(), 2_147_483_647),
        );
      });
      try {
        await Promise.race([window.settled.promise, expired]);
        this.checkWindow(window);
        await Promise.race([Promise.all(window.routes), expired]);
        this.checkWindow(window);
      } finally { clearTimeout(timer); }
    } catch (error) {
      if (mayHaveClicked) this.revokedPages.add(window.page);
      throw error;
    } finally {
      if (!preparedTaken && savedPrepared) this.hooks.restorePrepared(savedPrepared);
      window.closed = true;
      if (this.sendWindow === window) this.sendWindow = undefined;
    }
  }
}
