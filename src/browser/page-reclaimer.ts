import type { Page } from 'playwright';
import type { Channel } from '../contracts/events.js';

/** Self-contained page DOM check confirming no unsaved human draft exists. */
export function inspectEmptyHumanInputDocument(): boolean {
  const selector = '[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],[data-slate-editor="true"],textarea,input';
  const textTypes = new Set(['text', 'search', 'email', 'url', 'tel', 'password']);
  for (const editor of Array.from(document.querySelectorAll(selector))) {
    const tag = typeof editor.tagName === 'string' ? editor.tagName.toUpperCase() : '';
    if ((typeof HTMLInputElement !== 'undefined' && editor instanceof HTMLInputElement) || tag === 'INPUT') {
      const input = editor as HTMLInputElement;
      const type = typeof input.type === 'string' ? input.type.toLowerCase() : 'text';
      if (type === 'file' && (((input.files?.length ?? 0) > 0) || (input.value ?? '').length > 0)) return false;
      if (textTypes.has(type) && (input.value ?? '').length > 0) return false;
      continue;
    }
    if ((typeof HTMLTextAreaElement !== 'undefined' && editor instanceof HTMLTextAreaElement) || tag === 'TEXTAREA') {
      if (((editor as HTMLTextAreaElement).value ?? '').length > 0) return false;
      continue;
    }
    if ((typeof editor.querySelector === 'function'
        && editor.querySelector('img,video,audio,iframe,object,input,[data-slate-void="true"],[data-attachment]'))
      || (typeof editor.matches === 'function' && editor.matches('[data-slate-void="true"],[data-attachment]'))) {
      return false;
    }
    if ((editor.textContent ?? '').replace(/[\u200B\uFEFF]/gu, '').length > 0) return false;
  }
  return true;
}

/** Conservatively check whether a page has no unsaved human input (false if still open and evaluation fails). */
export async function hasNoUnsavedHumanInput(page: Page): Promise<boolean> {
  if (page.isClosed()) return true;
  try { return await page.evaluate(inspectEmptyHumanInputDocument); } catch { return page.isClosed(); }
}

/** Close a temporary page first and remove it from the channel map only after closure succeeds. */
export async function closeTemporaryPage(
  pages: Partial<Record<Channel, Page>>, channel: Channel, page?: Page,
): Promise<void> {
  const target = page ?? pages[channel];
  if (!target) return;
  if (!target.isClosed()) try { await target.close(); } catch { if (!target.isClosed()) return; }
  if (pages[channel] === target) delete pages[channel];
}

/** Reclaim idle observation pages after a quiet period while guarding against async cancellation races. */
export class IdlePageReclaimer {
  private disposed = false;
  private epoch = 0;
  private readonly idleMs: number;
  private readonly canReclaim: (channel: Channel, page: Page) => Promise<boolean> | boolean;
  private readonly onReclaimed: ((channel: Channel, page: Page) => void) | undefined;
  private readonly generations = new Map<Channel, number>();
  private readonly timers = new Map<Channel, ReturnType<typeof setTimeout>>();
  private readonly closing = new Map<Page, Promise<void>>();

  constructor(
    idleMs = 60_000,
    canReclaim: (channel: Channel, page: Page) => Promise<boolean> | boolean,
    onReclaimed?: (channel: Channel, page: Page) => void,
  ) { this.idleMs = idleMs; this.canReclaim = canReclaim; this.onReclaimed = onReclaimed; }

  isClosing(page: Page): boolean { return this.closing.has(page); }
  async waitIfClosing(page?: Page): Promise<void> {
    if (page) { await this.closing.get(page)?.catch(() => {}); return; }
    if (this.closing.size > 0) await Promise.allSettled(this.closing.values());
  }
  touch(channel: Channel, page: Page): void {
    if (this.disposed) return;
    const epoch = this.epoch, generation = this.bumpGeneration(channel);
    const timer = setTimeout(() => { void this.reclaim(channel, page, epoch, generation); }, this.idleMs);
    timer.unref?.();
    this.timers.set(channel, timer);
  }
  cancel(channel?: Channel): void {
    if (channel !== undefined) { this.bumpGeneration(channel); return; }
    this.epoch += 1;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
  }
  private bumpGeneration(channel: Channel): number {
    const existing = this.timers.get(channel);
    if (existing) { clearTimeout(existing); this.timers.delete(channel); }
    const next = (this.generations.get(channel) ?? 0) + 1;
    this.generations.set(channel, next);
    return next;
  }
  private isCurrent(channel: Channel, epoch: number, generation: number): boolean {
    return !this.disposed && this.epoch === epoch && this.generations.get(channel) === generation;
  }
  private async reclaim(channel: Channel, page: Page, epoch: number, generation: number): Promise<void> {
    if (!this.isCurrent(channel, epoch, generation) || this.closing.has(page)) return;
    this.timers.delete(channel);
    if (page.isClosed()) { this.onReclaimed?.(channel, page); return; }
    let allowed = false;
    try { allowed = Boolean(await this.canReclaim(channel, page)); } catch { return; }
    if (!allowed || !this.isCurrent(channel, epoch, generation) || this.closing.has(page)) return;
    if (page.isClosed()) { this.onReclaimed?.(channel, page); return; }
    const closeTask = (async () => { await page.close(); })();
    this.closing.set(page, closeTask);
    try { await closeTask; } catch { if (!page.isClosed()) return; } finally { this.closing.delete(page); }
    if (this.isCurrent(channel, epoch, generation)) this.onReclaimed?.(channel, page);
  }
}
