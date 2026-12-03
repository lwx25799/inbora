import { mkdir } from 'node:fs/promises';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { AccountActor } from './account-actor.js';
import { OwnerLock } from './owner-lock.js';
import { Blocked, requireSafe } from '../core/contracts.js';
import { buildPersistentLaunchOptions, prepareEdgeProfileForLaunch } from './launch-options.js';
import { installMediaPauseGuard } from './media-pause.js';
import { installHeadlessResourceFilter, type HeadlessResourcePolicy } from './resource-filter.js';

export interface BrowserProfileLaunchOptions {
  getFilterState?: () => { policy: HeadlessResourcePolicy; manualRecoveryActive: boolean };
}

export class BrowserProfileOwner {
  readonly actor = new AccountActor();
  private closing:Promise<void>|undefined;
  private constructor(readonly context: BrowserContext, readonly notification: Page, readonly dm: Page,
    private readonly lock: OwnerLock,private readonly headless:boolean) {}
  static async launch(profile: string, headless: boolean, options?: BrowserProfileLaunchOptions): Promise<BrowserProfileOwner> {
    await mkdir(profile, { recursive: true });
    const lock = await OwnerLock.acquire(profile);
    let context: BrowserContext | undefined;
    try {
      await prepareEdgeProfileForLaunch(profile);
      context = await chromium.launchPersistentContext(profile, buildPersistentLaunchOptions(headless ? 'headless' : 'headed'));
      if (headless && options?.getFilterState) await installHeadlessResourceFilter(context, options.getFilterState);
      context.setDefaultTimeout(5000); context.setDefaultNavigationTimeout(15_000);
      const notification = context.pages()[0] ?? await context.newPage();
      // Do not navigate or reuse the notification page as the DM page.
      const dm = await context.newPage();
      for (const extra of context.pages()) if (extra !== notification && extra !== dm) await extra.close();
      if (headless) {
        context.on('page', page => {
          if (page === notification || page === dm) return;
          void page.opener().then(opener => {
            if (opener && !page.isClosed()) return page.close();
          }).catch(() => {});
        });
      }
      const owner=new BrowserProfileOwner(context, notification, dm, lock,headless);
      context.once('close',()=>{void owner.close().catch(()=>{});});
      return owner;
    } catch (error) {
      if (context) await context.close().catch(() => {});
      await lock.close(); throw error;
    }
  }
  private goto(page: Page, origin: string, signal?: AbortSignal): Promise<unknown> {
    if (!signal) return page.goto(origin, { waitUntil: 'domcontentloaded' });
    if (signal.aborted) return Promise.reject(new Blocked('COLLECTION_CANCELLED'));
    const task = page.goto(origin, { waitUntil: 'domcontentloaded' });
    return new Promise((resolve, reject) => {
      const onAbort = () => { void task.catch(() => {}); reject(new Blocked('COLLECTION_CANCELLED')); };
      signal.addEventListener('abort', onAbort, { once: true });
      task.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }
  async open(origin: string, signal?: AbortSignal): Promise<void> {
    await this.actor.run(async () => {
      requireSafe(!signal?.aborted,'COLLECTION_CANCELLED');
      for(const page of [this.notification,this.dm])await installMediaPauseGuard(page,origin,this.headless);
      requireSafe(!signal?.aborted,'COLLECTION_CANCELLED');
      await this.goto(this.notification, origin, signal);
      requireSafe(!signal?.aborted,'COLLECTION_CANCELLED');
      await this.goto(this.dm, origin, signal);
    });
  }
  version(): string { return this.context.browser()?.version() ?? 'unknown'; }
  async close(): Promise<void> {
    if(!this.closing)this.closing=(async()=>{try {await this.context.close();}finally{await this.lock.close();}})();
    return this.closing;
  }
}
