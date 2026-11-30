import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { chromium, type BrowserContext, type Page, type Route } from 'playwright';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { HEADED_BASE_ARGS, HEADLESS_TRIM_ARGS, buildPersistentLaunchOptions } from '../../src/browser/launch-options.js';
import { IdlePageReclaimer, closeTemporaryPage, hasNoUnsavedHumanInput, inspectEmptyHumanInputDocument } from '../../src/browser/page-reclaimer.js';
import { BrowserProfileOwner } from '../../src/browser/profile-owner.js';
import {
  DEFAULT_HEADLESS_RESOURCE_POLICY, DEFAULT_SECURITY_URL_PATTERN, clearPersistedServiceWorkers,
  decideHeadlessResourceAction, handleHeadlessReadOnlyRoute, installHeadlessResourceFilter,
  isSecurityOrCaptchaUrl, resolveAccountResourcePolicy, type HeadlessResourcePolicy,
} from '../../src/browser/resource-filter.js';
import { XIAOHONGSHU_PLATFORM_ID } from '../../src/contracts/account.js';
import { WorkerCommandSchema } from '../../src/contracts/browser-worker.js';
import type { Channel } from '../../src/contracts/events.js';
import { digest } from '../../src/core/contracts.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';
import { candidate } from '../helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const base = resolve('.local/tests');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  const errors: unknown[] = [];
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Test cleanup failed');
});

describe('launch-options', () => {
  test('builds headless options with msedge, zh-CN, SW block, 9 trim args, timeout, and no UA/anti-detection args', () => {
    expect(HEADLESS_TRIM_ARGS).toHaveLength(9);
    expect(Object.isFrozen(HEADLESS_TRIM_ARGS)).toBe(true);
    const opts = buildPersistentLaunchOptions('headless', { timeout: 10_000 });
    expect(opts).toEqual({
      channel: 'msedge', headless: true, locale: 'zh-CN', serviceWorkers: 'block',
      args: [...HEADLESS_TRIM_ARGS], timeout: 10_000,
    });
    expect('userAgent' in opts).toBe(false);
    expect(opts.args?.some(arg => /user-agent|automation|webdriver|fingerprint/iu.test(arg))).toBe(false);
    expect('timeout' in buildPersistentLaunchOptions('headless')).toBe(false);
    expect(buildPersistentLaunchOptions('headless', { serviceWorkers: 'allow' }).serviceWorkers).toBe('allow');
  });

  test('builds headed options with optional serviceWorkers pass-through and fresh mutable arg arrays', () => {
    expect(Object.isFrozen(HEADED_BASE_ARGS)).toBe(true);
    const headlessOpts = buildPersistentLaunchOptions('headless');
    const headedOpts = buildPersistentLaunchOptions('headed', { timeout: 5_000 });
    expect(headedOpts).toEqual({
      channel: 'msedge', headless: false, locale: 'zh-CN', args: [...HEADED_BASE_ARGS], timeout: 5_000,
    });
    expect('serviceWorkers' in headedOpts).toBe(false);
    expect(buildPersistentLaunchOptions('headed', { serviceWorkers: 'block' }).serviceWorkers).toBe('block');
    for (const trimOnly of HEADLESS_TRIM_ARGS.filter(arg => !HEADED_BASE_ARGS.includes(arg))) {
      expect(headedOpts.args).not.toContain(trimOnly);
    }
    (headlessOpts.args as string[]).push('--mutated-headless');
    (headedOpts.args as string[]).push('--mutated-headed');
    expect(HEADLESS_TRIM_ARGS).not.toContain('--mutated-headless');
    expect(HEADED_BASE_ARGS).not.toContain('--mutated-headed');
    expect(buildPersistentLaunchOptions('headless').args).toEqual([...HEADLESS_TRIM_ARGS]);
    expect(buildPersistentLaunchOptions('headed').args).toEqual([...HEADED_BASE_ARGS]);
  });
});

describe('resource-filter', () => {
  test('resolveAccountResourcePolicy covers all feature and calibration combinations', () => {
    expect(Object.isFrozen(DEFAULT_HEADLESS_RESOURCE_POLICY)).toBe(true);
    expect(DEFAULT_HEADLESS_RESOURCE_POLICY).toEqual({ blockMediaAndFont: true, blockImages: false });
    const cases: Array<[boolean, boolean, boolean, boolean]> = [
      [false, false, false, false], [true, false, false, false],
      [false, true, false, false], [true, true, false, false],
      [false, false, true, true], [true, false, true, false],
      [false, true, true, false], [true, true, true, false],
    ];
    for (const [visionEnabled, syncCustomerAvatars, calibratedImageBlocking, expectedBlockImages] of cases) {
      expect(resolveAccountResourcePolicy({ visionEnabled, syncCustomerAvatars }, calibratedImageBlocking))
        .toEqual({ blockMediaAndFont: true, blockImages: expectedBlockImages });
    }
  });

  test('decideHeadlessResourceAction handles normal, malformed URL, non-http, write methods, recovery, and security patterns', () => {
    const blockAll: HeadlessResourcePolicy = { blockMediaAndFont: true, blockImages: true };
    const mediaOnly: HeadlessResourcePolicy = { blockMediaAndFont: true, blockImages: false };
    const decide = (overrides: Partial<Parameters<typeof decideHeadlessResourceAction>[0]>) =>
      decideHeadlessResourceAction({
        method: 'GET', resourceType: 'image', url: 'https://cdn.example.com/pic.png',
        policy: blockAll, manualRecoveryActive: false, ...overrides,
      });

    for (const method of ['GET', 'HEAD', 'get', 'head']) {
      expect(decide({ method, resourceType: 'media', url: 'https://cdn.example.com/clip.mp4', policy: mediaOnly })).toBe('abort');
      expect(decide({ method, resourceType: 'font', url: 'https://cdn.example.com/font.woff2', policy: mediaOnly })).toBe('abort');
      expect(decide({ method, resourceType: 'image' })).toBe('abort');
    }
    expect(decide({ resourceType: 'image', policy: mediaOnly })).toBe('fallback');
    expect(decide({ resourceType: 'media', policy: { blockMediaAndFont: false, blockImages: false } })).toBe('fallback');
    for (const resourceType of ['document', 'script', 'xhr', 'fetch', 'stylesheet']) {
      expect(decide({ resourceType, url: 'https://www.xiaohongshu.com/app.js' })).toBe('fallback');
    }
    for (const url of ['not-a-url', '', 'data:image/png;base64,AAAA', 'blob:https://example.com/123']) {
      expect(decide({ resourceType: 'image', url })).toBe('fallback');
      expect(decide({ resourceType: 'media', url })).toBe('fallback');
    }
    expect(isSecurityOrCaptchaUrl('not-a-url')).toBe(true);
    expect(isSecurityOrCaptchaUrl('')).toBe(true);

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      for (const resourceType of ['media', 'font', 'image']) {
        expect(decide({ method, resourceType, url: 'https://cdn.example.com/asset' })).toBe('fallback');
      }
    }
    expect(decide({ resourceType: 'image', manualRecoveryActive: true })).toBe('fallback');
    expect(decide({ resourceType: 'media', url: 'https://cdn.example.com/clip.mp4', manualRecoveryActive: true })).toBe('abort');

    for (const keyword of ['captcha', 'verify', 'security', 'geetest', 'bytestatic', 'turnstile', 'arkose']) {
      const url = `https://cdn.example.com/${keyword}/challenge.png`;
      expect(DEFAULT_SECURITY_URL_PATTERN.test(url)).toBe(true);
      expect(decide({ resourceType: 'image', url })).toBe('fallback');
    }
    const statefulPatterns = [/trusted-shield\.example/g, /auth-challenge/gy];
    for (const targetUrl of ['https://trusted-shield.example/challenge.png', 'https://cdn.example.com/auth-challenge/frame.jpg']) {
      expect(isSecurityOrCaptchaUrl(targetUrl, statefulPatterns)).toBe(true);
      expect(isSecurityOrCaptchaUrl(targetUrl, statefulPatterns)).toBe(true);
      expect(decide({ resourceType: 'image', url: targetUrl, securityHostPatterns: statefulPatterns })).toBe('fallback');
      expect(decide({ resourceType: 'image', url: targetUrl, securityHostPatterns: statefulPatterns })).toBe('fallback');
    }
    const brokenPattern = { get flags() { throw new Error('boom'); } } as unknown as RegExp;
    expect(isSecurityOrCaptchaUrl('https://cdn.example.com/pic.png', [brokenPattern])).toBe(true);
    expect(decide({ resourceType: 'image', securityHostPatterns: [brokenPattern] })).toBe('fallback');
  });

  test('handleHeadlessReadOnlyRoute and installHeadlessResourceFilter abort or fall back safely without leaking exceptions', async () => {
    const makeRoute = (opts: { method?: string; resourceType?: string; url?: string; abortRejects?: boolean; fallbackRejects?: boolean }) => {
      const abort = opts.abortRejects ? vi.fn(async () => { throw new Error('route disposed'); }) : vi.fn(async () => {});
      const fallback = opts.fallbackRejects ? vi.fn(async () => { throw new Error('fallback disposed'); }) : vi.fn(async () => {});
      const route = {
        request: () => ({ method: () => opts.method ?? 'GET', resourceType: () => opts.resourceType ?? 'media', url: () => opts.url ?? 'https://cdn.example.com/clip.mp4' }),
        abort, fallback,
      } as unknown as Route;
      return { route, abort, fallback };
    };

    const aborted = makeRoute({ resourceType: 'media', url: 'https://cdn.example.com/clip.mp4' });
    await handleHeadlessReadOnlyRoute(aborted.route, { policy: DEFAULT_HEADLESS_RESOURCE_POLICY, manualRecoveryActive: false });
    expect(aborted.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(aborted.fallback).not.toHaveBeenCalled();

    const allowed = makeRoute({ resourceType: 'xhr', url: 'https://cdn.example.com/api' });
    await handleHeadlessReadOnlyRoute(allowed.route, { policy: DEFAULT_HEADLESS_RESOURCE_POLICY, manualRecoveryActive: false });
    expect(allowed.abort).not.toHaveBeenCalled();
    expect(allowed.fallback).toHaveBeenCalledTimes(1);

    const abortFails = makeRoute({ resourceType: 'font', url: 'https://cdn.example.com/f.woff2', abortRejects: true, fallbackRejects: true });
    await expect(handleHeadlessReadOnlyRoute(abortFails.route, {
      policy: DEFAULT_HEADLESS_RESOURCE_POLICY, manualRecoveryActive: false,
    })).resolves.toBeUndefined();
    expect(abortFails.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(abortFails.fallback).toHaveBeenCalledTimes(1);

    let registeredHandler: ((route: Route) => Promise<void>) | undefined;
    const context = {
      route: vi.fn(async (pattern: string, handler: (route: Route) => Promise<void>) => {
        expect(pattern).toBe('**/*'); registeredHandler = handler;
      }),
    } as unknown as BrowserContext;
    let throwState = true;
    await installHeadlessResourceFilter(context, () => {
      if (throwState) throw new Error('state unavailable');
      return { policy: { blockMediaAndFont: true, blockImages: true }, manualRecoveryActive: false };
    });
    expect(registeredHandler).toBeDefined();
    const onStateError = makeRoute({ resourceType: 'media', url: 'https://cdn.example.com/a.mp4' });
    await expect(registeredHandler!(onStateError.route)).resolves.toBeUndefined();
    expect(onStateError.abort).not.toHaveBeenCalled();
    expect(onStateError.fallback).toHaveBeenCalledTimes(1);

    throwState = false;
    const imgAborted = makeRoute({ resourceType: 'image', url: 'https://cdn.example.com/photo.jpg' });
    await registeredHandler!(imgAborted.route);
    expect(imgAborted.abort).toHaveBeenCalledWith('blockedbyclient');
  });

  test('clearPersistedServiceWorkers waits for delayed CDP enumeration/isDeleted confirmation and throws on timeout', async () => {
    vi.useFakeTimers();
    const makeMockCdp = () => {
      const emitter = new EventEmitter();
      const send = vi.fn(async (_method: string, _params?: unknown) => {});
      const detach = vi.fn(async () => {});
      return Object.assign(emitter, { send, detach });
    };

    const cdp1 = makeMockCdp();
    const ctx1 = { addInitScript: vi.fn(async () => {}), newCDPSession: vi.fn(async () => cdp1) } as unknown as BrowserContext;
    let settled = false;
    const task = clearPersistedServiceWorkers(ctx1, {} as Page, 5_000).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(false);

    cdp1.emit('ServiceWorker.workerRegistrationUpdated', {
      registrations: [{ registrationId: 'r1', scopeURL: 'https://example.com/', isDeleted: false }],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cdp1.send).toHaveBeenCalledWith('ServiceWorker.unregister', { scopeURL: 'https://example.com/' });
    expect(cdp1.send).toHaveBeenCalledWith('ServiceWorker.stopAllWorkers');
    expect(settled).toBe(false);

    cdp1.emit('ServiceWorker.workerRegistrationUpdated', {
      registrations: [{ registrationId: 'r1', scopeURL: 'https://example.com/', isDeleted: true }],
    });
    await task;
    expect(settled).toBe(true);
    expect(cdp1.send).toHaveBeenCalledWith('ServiceWorker.disable');
    expect(cdp1.detach).toHaveBeenCalledTimes(1);
    expect(cdp1.listenerCount('ServiceWorker.workerRegistrationUpdated')).toBe(0);

    const cdp2 = makeMockCdp();
    const ctx2 = { addInitScript: vi.fn(async () => {}), newCDPSession: vi.fn(async () => cdp2) } as unknown as BrowserContext;
    const timeoutCheck = expect(clearPersistedServiceWorkers(ctx2, {} as Page, 500)).rejects.toThrow('SERVICE_WORKER_ENUMERATION_TIMEOUT');
    await vi.advanceTimersByTimeAsync(500);
    await timeoutCheck;
    expect(cdp2.detach).toHaveBeenCalledTimes(1);
    expect(cdp2.listenerCount('ServiceWorker.workerRegistrationUpdated')).toBe(0);
  });

  test('WorkerCommandSchema accepts legacy open, valid resourcePolicy, and rejects malformed or extra-field policies', () => {
    for (const valid of [
      { action: 'open' }, { action: 'open', mode: 'headless' },
      { action: 'open', mode: 'headed', entryUrl: 'https://www.xiaohongshu.com/' },
      { action: 'open', mode: 'headless', resourcePolicy: { blockMediaAndFont: true, blockImages: false } },
      { action: 'open', resourcePolicy: { blockMediaAndFont: false, blockImages: true } },
    ]) expect(WorkerCommandSchema.safeParse(valid).success).toBe(true);
    for (const invalid of [
      { action: 'open', resourcePolicy: { blockMediaAndFont: true } },
      { action: 'open', resourcePolicy: { blockMediaAndFont: 'yes', blockImages: false } },
      { action: 'open', resourcePolicy: { blockMediaAndFont: true, blockImages: false, extra: true } },
      { action: 'open', resourcePolicy: null }, { action: 'open', unexpected: 1 },
    ]) expect(WorkerCommandSchema.safeParse(invalid).success).toBe(false);
  });
});

describe('page-reclaimer', () => {
  type VmChildSpec = { tagName: string; attrs?: Record<string, string> };
  type VmNodeSpec =
    | { kind: 'input'; type?: string; value?: string; files?: unknown[] }
    | { kind: 'textarea'; value?: string }
    | { kind: 'ce'; attrs?: Record<string, string>; textContent?: string | null; children?: VmChildSpec[] };

  function matchClause(tagName: string, attrs: Record<string, string>, clause: string): boolean {
    const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/u.exec(clause);
    if (attrMatch) {
      const key = attrMatch[1]!;
      return attrMatch[2] === undefined ? key in attrs : attrs[key] === attrMatch[2];
    }
    return tagName.toLowerCase() === clause.toLowerCase();
  }

  function runInspectInVm(fnSource: string, specs: VmNodeSpec[]): boolean {
    class MockHTMLInputElement {
      tagName = 'INPUT';
      constructor(public type: string, public value: string, public files?: unknown[]) {}
    }
    class MockHTMLTextAreaElement {
      tagName = 'TEXTAREA';
      constructor(public value: string) {}
    }
    class MockContentEditable {
      tagName = 'DIV';
      constructor(public attrs: Record<string, string>, public textContent: string | null, public children: VmChildSpec[] = []) {}
      matches(sel: string): boolean { return sel.split(',').some(part => matchClause(this.tagName, this.attrs, part.trim())); }
      querySelector(sel: string): VmChildSpec | null {
        const parts = sel.split(',').map(part => part.trim());
        return this.children.find(child => parts.some(part => matchClause(child.tagName, child.attrs ?? {}, part))) ?? null;
      }
    }
    const nodes = specs.map(spec => spec.kind === 'input'
      ? new MockHTMLInputElement(spec.type ?? 'text', spec.value ?? '', spec.files)
      : spec.kind === 'textarea'
        ? new MockHTMLTextAreaElement(spec.value ?? '')
        : new MockContentEditable(spec.attrs ?? {}, spec.textContent ?? null, spec.children ?? []));
    return runInNewContext(`(${fnSource})()`, {
      HTMLInputElement: MockHTMLInputElement,
      HTMLTextAreaElement: MockHTMLTextAreaElement,
      document: {
        querySelectorAll(selector: string) {
          const clauses = selector.split(',').map(part => part.trim());
          return nodes.filter(node => {
            if (node instanceof MockHTMLInputElement) return clauses.includes('input');
            if (node instanceof MockHTMLTextAreaElement) return clauses.includes('textarea');
            return clauses.some(clause => matchClause(node.tagName, node.attrs, clause));
          });
        },
      },
    }) as boolean;
  }

  test('inspectEmptyHumanInputDocument runs via both vitest and stripTypeScriptTypes chains with zero closures, checking rich/void/file nodes', async () => {
    const strippedJs = stripTypeScriptTypes(readFileSync(resolve('src/browser/page-reclaimer.ts'), 'utf8'), { mode: 'strip' });
    const strippedMod = await import('data:text/javascript,' + encodeURIComponent(strippedJs)) as {
      inspectEmptyHumanInputDocument: () => boolean;
    };

    for (const fn of [inspectEmptyHumanInputDocument, strippedMod.inspectEmptyHumanInputDocument]) {
      const fnSource = fn.toString();
      expect(runInspectInVm(fnSource, [
        { kind: 'textarea', value: '' },
        { kind: 'input', type: 'text', value: '' },
        { kind: 'input', type: 'file', value: '', files: [] },
        { kind: 'ce', attrs: { contenteditable: 'true' }, textContent: '' },
        { kind: 'ce', attrs: { contenteditable: '' }, textContent: '' },
        { kind: 'ce', attrs: { contenteditable: 'plaintext-only' }, textContent: '' },
        { kind: 'ce', attrs: { 'data-slate-editor': 'true' }, textContent: '' },
      ])).toBe(true);
      expect(runInspectInVm(fnSource, [{ kind: 'textarea', value: 'draft' }])).toBe(false);
      expect(runInspectInVm(fnSource, [{ kind: 'input', type: 'text', value: 'hello' }])).toBe(false);
      expect(runInspectInVm(fnSource, [{ kind: 'input', type: 'file', value: '', files: [{ name: 'img.png' }] }])).toBe(false);
      expect(runInspectInVm(fnSource, [{ kind: 'input', type: 'file', value: 'C:\\fakepath\\img.png' }])).toBe(false);
      expect(runInspectInVm(fnSource, [{ kind: 'ce', attrs: { contenteditable: 'true' }, textContent: 'reply' }])).toBe(false);
      expect(runInspectInVm(fnSource, [{ kind: 'ce', attrs: { 'data-slate-editor': 'true' }, textContent: 'slate' }])).toBe(false);
      expect(runInspectInVm(fnSource, [{ kind: 'ce', attrs: { contenteditable: 'true' }, textContent: '\u200B\uFEFF\u200B' }])).toBe(true);
      expect(runInspectInVm(fnSource, [{ kind: 'input', type: 'checkbox', value: 'on' }, { kind: 'input', type: 'hidden', value: 'token' }])).toBe(true);
      expect(runInspectInVm(fnSource, [{ kind: 'ce', attrs: { contenteditable: 'true' }, textContent: '', children: [{ tagName: 'IMG' }] }])).toBe(false);
      expect(runInspectInVm(fnSource, [{ kind: 'ce', attrs: { contenteditable: 'true' }, textContent: '', children: [{ tagName: 'DIV', attrs: { 'data-slate-void': 'true' } }] }])).toBe(false);
      expect(runInspectInVm(fnSource, [{ kind: 'ce', attrs: { contenteditable: 'true' }, textContent: '', children: [{ tagName: 'SPAN', attrs: { 'data-attachment': '1' } }] }])).toBe(false);
      expect(runInspectInVm(fnSource, [{ kind: 'ce', attrs: { contenteditable: 'true', 'data-attachment': 'file.png' }, textContent: '' }])).toBe(false);
    }
  });

  test('hasNoUnsavedHumanInput handles closed pages, evaluation failures, and normal evaluations', async () => {
    const closedEval = vi.fn();
    expect(await hasNoUnsavedHumanInput({ isClosed: () => true, evaluate: closedEval } as unknown as Page)).toBe(true);
    expect(closedEval).not.toHaveBeenCalled();
    expect(await hasNoUnsavedHumanInput({ isClosed: () => false, evaluate: vi.fn(async () => true) } as unknown as Page)).toBe(true);
    expect(await hasNoUnsavedHumanInput({ isClosed: () => false, evaluate: vi.fn(async () => false) } as unknown as Page)).toBe(false);
    expect(await hasNoUnsavedHumanInput({
      isClosed: () => false,
      evaluate: vi.fn(async () => { throw new Error('execution context destroyed'); }),
    } as unknown as Page)).toBe(false);
    let closedAfterThrow = false;
    expect(await hasNoUnsavedHumanInput({
      isClosed: () => closedAfterThrow,
      evaluate: vi.fn(async () => { closedAfterThrow = true; throw new Error('target closed'); }),
    } as unknown as Page)).toBe(true);
  });

  test('IdlePageReclaimer handles timers, cancellations, dispose, async busy/isClosing/waitIfClosing races, and closed pages', async () => {
    vi.useFakeTimers();
    const makeMockPage = (initiallyClosed = false) => {
      let closed = initiallyClosed;
      return { isClosed: () => closed, close: vi.fn(async () => { closed = true; }) } as unknown as Page & { close: ReturnType<typeof vi.fn> };
    };

    const reclaimed: Array<[Channel, Page]> = [];
    const page1 = makeMockPage();
    const reclaimer = new IdlePageReclaimer(1_000, () => true, (ch, pg) => reclaimed.push([ch, pg]));
    reclaimer.touch('DIRECT_MESSAGE', page1);
    await vi.advanceTimersByTimeAsync(999); expect(page1.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(page1.close).toHaveBeenCalledTimes(1);
    expect(reclaimed).toEqual([['DIRECT_MESSAGE', page1]]);

    const pageRefresh = makeMockPage();
    reclaimer.touch('COMMENT_NOTIFICATION', pageRefresh); await vi.advanceTimersByTimeAsync(700);
    reclaimer.touch('COMMENT_NOTIFICATION', pageRefresh); await vi.advanceTimersByTimeAsync(700);
    expect(pageRefresh.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(pageRefresh.close).toHaveBeenCalledTimes(1);

    const dmPage = makeMockPage(), commentPage = makeMockPage();
    reclaimer.touch('DIRECT_MESSAGE', dmPage); reclaimer.touch('COMMENT_NOTIFICATION', commentPage);
    reclaimer.cancel('DIRECT_MESSAGE'); await vi.advanceTimersByTimeAsync(1_000);
    expect(dmPage.close).not.toHaveBeenCalled(); expect(commentPage.close).toHaveBeenCalledTimes(1);

    const allCanceledPage = makeMockPage(), disposedPage = makeMockPage();
    reclaimer.touch('DIRECT_MESSAGE', allCanceledPage); reclaimer.cancel();
    await vi.advanceTimersByTimeAsync(2_000); expect(allCanceledPage.close).not.toHaveBeenCalled();

    reclaimer.touch('DIRECT_MESSAGE', disposedPage); reclaimer.dispose(); reclaimer.touch('DIRECT_MESSAGE', disposedPage);
    await vi.advanceTimersByTimeAsync(2_000); expect(disposedPage.close).not.toHaveBeenCalled();

    // canReclaim returning false, throwing, or becoming busy while awaiting async check refuses close.
    let shouldThrow = false, busy = false, asyncGate = Promise.withResolvers<boolean>();
    const guardReclaimed: Channel[] = [];
    const guarded = new IdlePageReclaimer(1_000, async () => {
      if (shouldThrow) throw new Error('canReclaim failed');
      const ok = await asyncGate.promise;
      return ok && !busy;
    }, ch => guardReclaimed.push(ch));
    const blockedPage = makeMockPage();
    guarded.touch('DIRECT_MESSAGE', blockedPage);
    await vi.advanceTimersByTimeAsync(1_000); asyncGate.resolve(false); await vi.advanceTimersByTimeAsync(0);
    shouldThrow = true;
    guarded.touch('DIRECT_MESSAGE', blockedPage);
    await vi.advanceTimersByTimeAsync(1_000);
    shouldThrow = false; asyncGate = Promise.withResolvers<boolean>();
    guarded.touch('DIRECT_MESSAGE', blockedPage);
    await vi.advanceTimersByTimeAsync(1_000); busy = true; asyncGate.resolve(true); await vi.advanceTimersByTimeAsync(0);
    expect(blockedPage.close).not.toHaveBeenCalled();
    expect(guardReclaimed).toEqual([]);
    guarded.dispose();

    // Async canReclaim cancel/touch races and pending close() isClosing/waitIfClosing race.
    let gate = Promise.withResolvers<boolean>();
    const raceReclaimed: Channel[] = [];
    const racy = new IdlePageReclaimer(1_000, () => gate.promise, ch => raceReclaimed.push(ch));

    const cancelRacePage = makeMockPage();
    racy.touch('DIRECT_MESSAGE', cancelRacePage);
    await vi.advanceTimersByTimeAsync(1_000); racy.cancel('DIRECT_MESSAGE'); gate.resolve(true); await vi.advanceTimersByTimeAsync(0);
    expect(cancelRacePage.close).not.toHaveBeenCalled();

    gate = Promise.withResolvers<boolean>();
    const stalePage = makeMockPage(), freshPage = makeMockPage();
    racy.touch('DIRECT_MESSAGE', stalePage);
    await vi.advanceTimersByTimeAsync(1_000); racy.touch('DIRECT_MESSAGE', freshPage); gate.resolve(true); await vi.advanceTimersByTimeAsync(0);
    expect(stalePage.close).not.toHaveBeenCalled();
    expect(freshPage.close).not.toHaveBeenCalled();

    gate = Promise.withResolvers<boolean>();
    await vi.advanceTimersByTimeAsync(1_000); gate.resolve(true); await vi.advanceTimersByTimeAsync(0);
    expect(freshPage.close).toHaveBeenCalledTimes(1);
    expect(raceReclaimed).toEqual(['DIRECT_MESSAGE']);

    const closeGate = Promise.withResolvers<void>();
    let pendingClosed = false;
    const pendingClosePage = {
      isClosed: () => pendingClosed,
      close: vi.fn(() => closeGate.promise.then(() => { pendingClosed = true; })),
    } as unknown as Page & { close: ReturnType<typeof vi.fn> };
    gate = Promise.withResolvers<boolean>();
    racy.touch('COMMENT_NOTIFICATION', pendingClosePage);
    await vi.advanceTimersByTimeAsync(1_000); gate.resolve(true); await vi.advanceTimersByTimeAsync(0);
    expect(racy.isClosing(pendingClosePage)).toBe(true);
    racy.touch('COMMENT_NOTIFICATION', pendingClosePage);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pendingClosePage.close).toHaveBeenCalledTimes(1);

    let waitResolved = false;
    const waiting = racy.waitIfClosing(pendingClosePage).then(() => { waitResolved = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(waitResolved).toBe(false);
    racy.cancel(); closeGate.resolve(); await waiting; await vi.advanceTimersByTimeAsync(0);
    expect(waitResolved).toBe(true);
    expect(racy.isClosing(pendingClosePage)).toBe(false);
    expect(raceReclaimed).toEqual(['DIRECT_MESSAGE']);
    racy.dispose();

    const closedReclaimed: Array<[Channel, Page]> = [];
    const alreadyClosed = makeMockPage(true);
    const closedReclaimer = new IdlePageReclaimer(1_000, () => true, (ch, pg) => closedReclaimed.push([ch, pg]));
    closedReclaimer.touch('COMMENT_NOTIFICATION', alreadyClosed);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(alreadyClosed.close).not.toHaveBeenCalled();
    expect(closedReclaimed).toEqual([['COMMENT_NOTIFICATION', alreadyClosed]]);
    closedReclaimer.dispose();
  });

  test('closeTemporaryPage closes before removing mapping and preserves mapping if close rejects while open', async () => {
    const mk = (closed = false, reject = false) => ({
      isClosed: () => closed,
      close: reject ? vi.fn(async () => { throw new Error('busy closing'); }) : vi.fn(async () => {}),
    }) as unknown as Page & { close: ReturnType<typeof vi.fn> };
    const page = mk();
    const map: Partial<Record<Channel, Page>> = { DIRECT_MESSAGE: page };
    await closeTemporaryPage(map, 'DIRECT_MESSAGE');
    expect(page.close).toHaveBeenCalledTimes(1);
    expect('DIRECT_MESSAGE' in map).toBe(false);

    const rejectOpenPage = mk(false, true);
    const mapKeep: Partial<Record<Channel, Page>> = { DIRECT_MESSAGE: rejectOpenPage };
    await expect(closeTemporaryPage(mapKeep, 'DIRECT_MESSAGE')).resolves.toBeUndefined();
    expect(mapKeep.DIRECT_MESSAGE).toBe(rejectOpenPage);

    const closedPage = mk(true), keptPage = mk(false), otherPage = mk(false);
    const map2: Partial<Record<Channel, Page>> = { COMMENT_NOTIFICATION: closedPage, DIRECT_MESSAGE: keptPage };
    await expect(closeTemporaryPage(map2, 'COMMENT_NOTIFICATION', closedPage)).resolves.toBeUndefined();
    expect(closedPage.close).not.toHaveBeenCalled();
    expect('COMMENT_NOTIFICATION' in map2).toBe(false);

    await closeTemporaryPage(map2, 'DIRECT_MESSAGE', otherPage);
    expect(otherPage.close).toHaveBeenCalledTimes(1);
    expect(map2.DIRECT_MESSAGE).toBe(keptPage);
  });
});

describe('integration regressions', () => {
  test('BrowserProfileOwner.launch installs resource filter and blocks SW only in headless mode', async () => {
    const root = await makeTempDir('profile-owner-launch-');
    const makeMockContext = () => {
      const notif = { isClosed: () => false, close: vi.fn(async () => {}) } as unknown as Page;
      const dm = { isClosed: () => false, close: vi.fn(async () => {}) } as unknown as Page;
      let count = 0;
      return {
        route: vi.fn(async () => {}), setDefaultTimeout: vi.fn(), setDefaultNavigationTimeout: vi.fn(),
        pages: vi.fn(() => (count === 0 ? [notif] : [notif, dm])),
        newPage: vi.fn(async () => { count++; return dm; }),
        on: vi.fn(), once: vi.fn(), close: vi.fn(async () => {}), browser: vi.fn(() => null),
      } as unknown as BrowserContext & { route: ReturnType<typeof vi.fn> };
    };

    const headedCtx = makeMockContext();
    const headlessCtx = makeMockContext();
    const launchSpy = vi.spyOn(chromium, 'launchPersistentContext')
      .mockResolvedValueOnce(headedCtx)
      .mockResolvedValueOnce(headlessCtx);
    const getFilterState = () => ({ policy: DEFAULT_HEADLESS_RESOURCE_POLICY, manualRecoveryActive: false });

    const headedProfile = join(root, 'headed');
    const headedOwner = await BrowserProfileOwner.launch(headedProfile, false, { getFilterState });
    try {
      expect(launchSpy).toHaveBeenNthCalledWith(1, headedProfile, expect.objectContaining({
        channel: 'msedge', headless: false, locale: 'zh-CN', args: [...HEADED_BASE_ARGS],
      }));
      expect('serviceWorkers' in (launchSpy.mock.calls[0]![1] ?? {})).toBe(false);
      expect(headedCtx.route).not.toHaveBeenCalled();
    } finally { await headedOwner.close(); }

    const headlessProfile = join(root, 'headless');
    const headlessOwner = await BrowserProfileOwner.launch(headlessProfile, true, { getFilterState });
    try {
      expect(launchSpy).toHaveBeenNthCalledWith(2, headlessProfile, expect.objectContaining({
        channel: 'msedge', headless: true, locale: 'zh-CN', serviceWorkers: 'block', args: [...HEADLESS_TRIM_ARGS],
      }));
      expect(headlessCtx.route).toHaveBeenCalledWith('**/*', expect.any(Function));
    } finally { await headlessOwner.close(); }
  });

  test('BrowserWorkerHost blocks SW across headed->headless on same profile, trims media/font, reuses/guards observe page, gates POST /api/send, and handles verifyExisting failures/drafts', async () => {
    let mediaHits = 0, fontHits = 0, swHits = 0, postHits = 0, obsClicks = 0;
    let probeReport: { media: string; font: string; sw: string } | null = null;
    let verifySecurityBlocker = false, injectVerifyDraft = false;
    let sentReply: { id: string; text: string; sentAt: string } | null = null;

    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const send = (type: string, body: string) => { res.writeHead(200, { 'content-type': type }); res.end(body); };
      if (req.method === 'GET' && url.pathname === '/fail-verify') { req.socket.destroy(); return; }
      if (req.method === 'GET' && url.pathname === '/sw.js') {
        swHits++;
        send('application/javascript', `
          self.addEventListener('install', e => e.waitUntil(self.skipWaiting()));
          self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
          self.addEventListener('fetch', e => {
            if (new URL(e.request.url).pathname === '/trigger-sw-post') {
              e.respondWith(fetch('/api/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'sw-escape' }) }));
            }
          });
        `);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/trigger-sw-post') { send('application/json', '{"sw":"bypassed"}'); return; }
      if (req.method === 'GET' && url.pathname === '/clip.mp4') { mediaHits++; send('video/mp4', 'fake-video'); return; }
      if (req.method === 'GET' && url.pathname === '/font.woff2') { fontHits++; send('font/woff2', 'fake-font'); return; }
      if (req.method === 'GET' && url.pathname === '/obs-click') { obsClicks = Number(url.searchParams.get('n') ?? '0'); send('application/json', '{"ok":true}'); return; }
      if (req.method === 'GET' && url.pathname === '/probe-report') {
        probeReport = { media: url.searchParams.get('media') ?? '', font: url.searchParams.get('font') ?? '', sw: url.searchParams.get('sw') ?? '' };
        send('application/json', '{"ok":true}'); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/send') {
        postHits++;
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}') as { text?: string };
          sentReply = { id: `out-${postHits}`, text: parsed.text ?? '', sentAt: new Date(Date.now() + 50).toISOString() };
          send('application/json', JSON.stringify(sentReply));
        });
        return;
      }
      send('text/html; charset=utf-8', `<!doctype html><html><body>
        <div id="self-id" data-uid="self-trim">self-trim</div>
        <div id="blocker" class="red-captcha" style="display:${verifySecurityBlocker ? 'block' : 'none'}">验证</div>
        <div id="dm-list"><div class="conv" data-conversation-id="conv-trim" data-peer-id="peer-trim"><button class="open" type="button">打开</button></div></div>
        <div id="dm-pane" data-conversation-id="conv-trim">
          <div class="dm-msg" data-message-id="m-trim" data-sender-id="peer-trim">
            <span class="dm-text">你好</span>
            <span class="dm-time" data-occurred-at="2026-11-28T01:00:00.000Z">2026-11-28T01:00:00.000Z</span>
          </div>
          <div id="outs"></div>
          <textarea id="dm-composer">${injectVerifyDraft ? '人工恢复草稿' : ''}</textarea>
          <button id="dm-send" type="button">发送</button>
        </div>
        <script>
          const outs = document.getElementById('outs');
          function appendOut(d) {
            const row = document.createElement('div');
            row.className = 'dm-msg from-me'; row.setAttribute('data-message-id', d.id);
            row.setAttribute('data-sender-id', 'self-trim'); row.setAttribute('data-delivery-status', 'confirmed');
            row.innerHTML = '<span class="reply-text"></span><span class="reply-time" data-occurred-at="' + d.sentAt + '">' + d.sentAt + '</span>';
            row.querySelector('.reply-text').textContent = d.text; outs.appendChild(row);
          }
          const initialReply = ${JSON.stringify(sentReply)}; if (initialReply) appendOut(initialReply);
          let localObsClicks = 0;
          document.querySelector('.conv .open').addEventListener('click', () => {
            localObsClicks++; void fetch('/obs-click?n=' + localObsClicks);
            if (localObsClicks === 2) document.getElementById('dm-composer').value = '观察页草稿';
          });
          const mediaResult = new Promise(resolve => {
            const video = document.createElement('video'); video.preload = 'auto'; video.muted = true;
            video.addEventListener('error', () => resolve('blocked')); video.addEventListener('loadeddata', () => resolve('loaded'));
            video.src = '/clip.mp4'; document.body.appendChild(video);
          });
          const fontResult = new FontFace('TrimProbeFont', 'url(/font.woff2)').load().then(() => 'loaded', () => 'blocked');
          const swResult = (async () => {
            const existing = await navigator.serviceWorker.getRegistrations().catch(() => []);
            const reg = await navigator.serviceWorker.register('/sw.js').catch(() => undefined);
            const trigger = await fetch('/trigger-sw-post').then(r => r.json()).catch(() => ({}));
            return existing.length === 0 && !reg && trigger.sw === 'bypassed' ? 'blocked' : 'allowed';
          })();
          Promise.all([mediaResult, fontResult, swResult]).then(([media, font, sw]) => { void fetch('/probe-report?media=' + media + '&font=' + font + '&sw=' + sw); });
          document.getElementById('dm-send').addEventListener('click', async () => {
            const text = document.getElementById('dm-composer').value;
            const res = await fetch('/api/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
            const d = await res.json(); document.getElementById('dm-composer').value = ''; appendOut(d);
          });
        </script>
      </body></html>`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing server address');
    const origin = `http://127.0.0.1:${addr.port}`;
    cleanups.push(async () => {
      const closed = new Promise<void>(resolveClose => server.close(() => resolveClose()));
      server.closeAllConnections();
      await closed;
    });

    const root = await makeTempDir('xhs-trim-worker-');
    const profileDir = join(root, 'profile');
    await mkdir(join(root, 'acc', 'mappings'), { recursive: true });
    await mkdir(profileDir, { recursive: true });

    const dmObsSelectors = {
      list: '#dm-list', conversationRows: '.conv', conversationIdAttribute: 'data-conversation-id',
      peerIdAttribute: 'data-peer-id', selectAction: '.open',
      pane: '#dm-pane', activeConversationIdAttribute: 'data-conversation-id',
      messages: '.dm-msg', messageIdAttribute: 'data-message-id', senderIdAttribute: 'data-sender-id',
      messageText: '.dm-text', messageTime: '.dm-time', messageTimeAttribute: 'data-occurred-at', fromMeClass: 'from-me',
    };
    await writeFile(join(root, 'acc', 'mappings', 'xiaohongshu.observation.json'), JSON.stringify({
      version: 1, platform: XIAOHONGSHU_PLATFORM_ID, environment: 'fixture', origin, entryUrl: `${origin}/`, selfId: 'self-trim',
      selectors: { selfId: '#self-id', selfIdAttribute: 'data-uid', dm: dmObsSelectors },
    }));
    const writeReplyMapping = (entryUrl: string) => writeFile(join(root, 'acc', 'mappings', 'xiaohongshu.reply.json'), JSON.stringify({
      version: 1, platform: XIAOHONGSHU_PLATFORM_ID, environment: 'fixture', origin, entryUrl, selfId: 'self-trim',
      selectors: {
        selfId: '#self-id', selfIdAttribute: 'data-uid',
        dm: { ...dmObsSelectors, composer: '#dm-composer', send: '#dm-send', outgoingRows: '#outs .dm-msg.from-me',
          proofText: '.reply-text', proofTime: '.reply-time', proofTimeAttribute: 'data-occurred-at' },
      },
    }));
    await writeReplyMapping(`${origin}/`);

    // Seed active SW with fetch interceptor in headed ('allow'), prove /trigger-sw-post fires POST, then verify headless clears SW before first goto.
    const seedCtx = await chromium.launchPersistentContext(profileDir, buildPersistentLaunchOptions('headed', { serviceWorkers: 'allow' }));
    try {
      const seedPage = seedCtx.pages()[0] ?? await seedCtx.newPage();
      await seedPage.goto(origin, { waitUntil: 'domcontentloaded' });
      const seeded = await seedPage.evaluate(async () => {
        await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) {
          await new Promise<void>(r => navigator.serviceWorker.addEventListener('controllerchange', () => r(), { once: true }));
        }
        const swRes = await fetch('/trigger-sw-post').then(r => r.json()) as { id?: string };
        return { regs: (await navigator.serviceWorker.getRegistrations()).length, swId: swRes.id };
      });
      expect(seeded.regs).toBeGreaterThanOrEqual(1);
      expect(seeded.swId).toBe('out-1');
      expect(postHits).toBe(1);
    } finally { await seedCtx.close(); }

    swHits = 0; postHits = 0; sentReply = null;
    const headedBlockedCtx = await chromium.launchPersistentContext(profileDir, buildPersistentLaunchOptions('headed', { serviceWorkers: 'block' }));
    try {
      const headedPage = headedBlockedCtx.pages()[0] ?? await headedBlockedCtx.newPage();
      await headedPage.goto(origin, { waitUntil: 'domcontentloaded' });
      expect(await headedPage.evaluate(async () => Boolean(await navigator.serviceWorker.register('/sw.js').catch(() => undefined)))).toBe(false);
      expect(swHits).toBe(0);
    } finally { await headedBlockedCtx.close(); }

    mediaHits = 0; fontHits = 0; swHits = 0; postHits = 0; sentReply = null; probeReport = null;
    let permitMode: 'allowAll' | 'denyAll' | 'denyInFlight' = 'allowAll';
    let preClickPassed = false;
    const host = new BrowserWorkerHost({
      profileDir, accountRoot: join(root, 'acc'), platformId: XIAOHONGSHU_PLATFORM_ID, mode: 'browser', allowFixture: true,
      onPermitCheck: () => {
        if (permitMode === 'denyAll') return false;
        if (permitMode === 'denyInFlight') { if (!preClickPassed) { preClickPassed = true; return true; } return false; }
        return true;
      },
    });
    cleanups.push(() => host.close());

    await host.start();
    const openStatus = await host.open({ mode: 'headless' });
    expect(openStatus.browserMode).toBe('headless');
    expect(openStatus.pageCount).toBe(1);

    // Observe reuses one observe page, clears persisted SW before first goto (so /trigger-sw-post causes 0 POSTs), and guards against drafts on reuse.
    const obs1 = await host.observe({ accountId: 'acc_trim', source: 'dm', index: 0 });
    expect(obs1).toMatchObject({ scope: 'conv-trim', ownId: 'self-trim' });
    expect(obs1?.events).toHaveLength(1);
    await expect.poll(() => probeReport).toEqual({ media: 'blocked', font: 'blocked', sw: 'blocked' });
    expect([mediaHits, fontHits, swHits, postHits]).toEqual([0, 0, 0, 0]);
    const afterObsCount = (await host.status()).pageCount ?? -1;
    expect(afterObsCount).toBe(2);

    const obs2 = await host.observe({ accountId: 'acc_trim', source: 'dm', index: 0 });
    expect(obs2).toMatchObject({ scope: 'conv-trim', ownId: 'self-trim' });
    expect((await host.status()).pageCount).toBe(afterObsCount);
    await expect.poll(() => obsClicks).toBe(2);
    await expect(host.observe({ accountId: 'acc_trim', source: 'dm', index: 0 })).rejects.toMatchObject({ code: 'OBSERVATION_EXISTING_HUMAN_INPUT' });
    expect(obsClicks).toBe(2);

    const target = {
      handleId: randomUUID(), ownId: 'self-trim',
      event: candidate({
        accountId: 'acc_trim', platformEventId: 'm-trim', conversationId: 'conv-trim',
        actorId: 'peer-trim', text: '你好', occurredAt: '2026-11-28T01:00:00.000Z',
      }),
    };
    const snap = await host.inspectTarget(target);
    const targetDigest = digest(snap);
    const beforeVerifyCount = (await host.status()).pageCount ?? -1;
    expect(beforeVerifyCount).toBe(3);

    // Newly created verifyExisting page whose initial goto fails is cleaned up immediately with zero pageCount leak.
    await writeReplyMapping(`${origin}/fail-verify`);
    await expect(host.verifyExisting({ target, text: '已收到，请稍等', notBefore: new Date().toISOString() })).rejects.toThrow();
    expect((await host.status()).pageCount).toBe(beforeVerifyCount);
    await writeReplyMapping(`${origin}/`);

    const sendTime = new Date().toISOString();
    await expect(host.verifyExisting({ target, text: '已收到，请稍等', notBefore: sendTime })).resolves.toEqual({ verified: false, proof: null });
    expect((await host.status()).pageCount).toBe(beforeVerifyCount);

    verifySecurityBlocker = true;
    await expect(host.verifyExisting({ target, text: '已收到，请稍等', notBefore: sendTime })).rejects.toMatchObject({ code: 'OBSERVATION_SECURITY_SUSPECT' });
    expect((await host.status()).pageCount).toBe(beforeVerifyCount);
    verifySecurityBlocker = false;

    permitMode = 'denyAll';
    await host.prepareSend(targetDigest, target, '不允许发出');
    await expect(host.executeSend({
      intentId: randomUUID(), notBefore: sendTime, text: '不允许发出', targetDigest, permitExpiresAt: Date.now() + 5_000,
    })).rejects.toMatchObject({ code: 'EMERGENCY_STOPPED' });
    expect(postHits).toBe(0);
    await host.cancelPreparation(target.handleId);

    permitMode = 'allowAll';
    await host.prepareSend(targetDigest, target, '已收到，请稍等');
    await host.executeSend({
      intentId: randomUUID(), notBefore: sendTime, text: '已收到，请稍等', targetDigest, permitExpiresAt: Date.now() + 5_000,
    });
    await expect.poll(() => postHits).toBe(1);
    await expect.poll(() => sentReply).not.toBeNull();

    await expect(host.verifyExisting({ target, text: '已收到，请稍等', notBefore: sendTime }))
      .resolves.toMatchObject({ verified: true, proof: { text: '已收到，请稍等', ownId: 'self-trim' } });
    expect((await host.status()).pageCount).toBe(beforeVerifyCount);

    // verifyExisting encountering a recovered human draft preserves the temporary page without closing it.
    injectVerifyDraft = true;
    await expect(host.verifyExisting({ target, text: '已收到，请稍等', notBefore: sendTime })).rejects.toMatchObject({ code: 'OBSERVATION_EXISTING_HUMAN_INPUT' });
    expect((await host.status()).pageCount).toBe(beforeVerifyCount + 1);
    injectVerifyDraft = false;

    // In-flight guardRequest aborts POST /api/send when onPermitCheck denies after click.
    const nextDigest = digest(await host.inspectTarget(target));
    permitMode = 'denyInFlight';
    preClickPassed = false;
    await host.prepareSend(nextDigest, target, '拦截二次发送');
    await expect(host.executeSend({
      intentId: randomUUID(), notBefore: new Date().toISOString(), text: '拦截二次发送', targetDigest: nextDigest, permitExpiresAt: Date.now() + 5_000,
    })).rejects.toMatchObject({ code: 'EMERGENCY_STOPPED' });
    expect(postHits).toBe(1);
  }, 45_000);
});
