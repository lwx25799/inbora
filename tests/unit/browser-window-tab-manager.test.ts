import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterEach, describe, expect, test, vi } from 'vitest';

const fsHooks = vi.hoisted(() => ({
  rename: null as null | ((from: Parameters<typeof import('node:fs/promises').rename>[0], to: Parameters<typeof import('node:fs/promises').rename>[1], real: typeof import('node:fs/promises').rename) => Promise<void>),
  readFile: null as null | ((path: Parameters<typeof import('node:fs/promises').readFile>[0], options: unknown, real: typeof import('node:fs/promises').readFile) => Promise<unknown>),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) =>
      fsHooks.rename ? fsHooks.rename(from, to, actual.rename) : actual.rename(from, to),
    readFile: ((path: Parameters<typeof actual.readFile>[0], options?: unknown) =>
      fsHooks.readFile ? fsHooks.readFile(path, options, actual.readFile) : actual.readFile(path, options as never)) as typeof actual.readFile,
  };
});

import {
  EDGE_DISABLE_WINDOW_TAB_MANAGER_FLAG,
  buildPersistentLaunchOptions,
  prepareEdgeProfileForLaunch,
} from '../../src/browser/launch-options.js';
import { BrowserProfileOwner } from '../../src/browser/profile-owner.js';
import { BrowserWorkerHost } from '../../src/workers/browser-worker-host.js';

const execFileAsync = promisify(execFile);
const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const base = resolve('.local/tests');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function hasSystemEdge(): boolean {
  if (process.platform !== 'win32') return false;
  return [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].some(candidate => existsSync(candidate));
}

async function readGpuDisabledFeatures(profileDir: string): Promise<Set<string>> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'msedge.exe' -and $_.CommandLine -match '--type=gpu-process' -and $_.CommandLine -match [regex]::Escape('${profileDir.replace(/'/g, "''")}') } | Select-Object -First 1 -ExpandProperty CommandLine`,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 5_000 },
  );
  const value = stdout.match(/--disable-features=([^\s]+)/)?.[1] ?? '';
  return new Set(value.split(',').filter(Boolean));
}

afterEach(async () => {
  fsHooks.rename = null;
  fsHooks.readFile = null;
  vi.restoreAllMocks();
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

describe('prepareEdgeProfileForLaunch', () => {
  test('creates Local State with edge-window-tab-manager@2 when absent', async () => {
    const dir = await makeTempDir('edge-wtm-create-');
    const profileDir = join(dir, 'profile');
    await prepareEdgeProfileForLaunch(profileDir);
    const saved = JSON.parse(await readFile(join(profileDir, 'Local State'), 'utf8')) as {
      browser?: { enabled_labs_experiments?: string[] };
    };
    expect(saved.browser?.enabled_labs_experiments).toEqual([EDGE_DISABLE_WINDOW_TAB_MANAGER_FLAG]);
  });

  test('preserves unrelated keys/flags, replaces conflicting states, and skips rewrite when already configured', async () => {
    const profileDir = await makeTempDir('edge-wtm-merge-');
    const localStatePath = join(profileDir, 'Local State');
    await writeFile(localStatePath, JSON.stringify({
      startup_boost: { enabled: false },
      browser: {
        window_placement: { left: 0 },
        enabled_labs_experiments: ['some-other-flag@1', 'edge-window-tab-manager@1', 'edge-window-tab-manager@0'],
      },
    }));

    await prepareEdgeProfileForLaunch(profileDir);
    const saved = JSON.parse(await readFile(localStatePath, 'utf8')) as {
      startup_boost?: { enabled: boolean };
      browser?: { window_placement?: { left: number }; enabled_labs_experiments?: string[] };
    };
    expect(saved.startup_boost).toEqual({ enabled: false });
    expect(saved.browser?.window_placement).toEqual({ left: 0 });
    expect(saved.browser?.enabled_labs_experiments).toEqual([
      'some-other-flag@1',
      EDGE_DISABLE_WINDOW_TAB_MANAGER_FLAG,
    ]);

    const firstStat = await stat(localStatePath);
    await new Promise(resolveDelay => setTimeout(resolveDelay, 25));
    await prepareEdgeProfileForLaunch(profileDir);
    const secondStat = await stat(localStatePath);
    expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);
  });

  test('ignores malformed Local State or non-object browser shapes without throwing or clobbering', async () => {
    const dir = await makeTempDir('edge-wtm-invalid-');
    const badJsonDir = join(dir, 'bad-json');
    await mkdir(badJsonDir, { recursive: true });
    await writeFile(join(badJsonDir, 'Local State'), '{not-valid-json');
    await expect(prepareEdgeProfileForLaunch(badJsonDir)).resolves.toBeUndefined();
    expect(await readFile(join(badJsonDir, 'Local State'), 'utf8')).toBe('{not-valid-json');

    const badBrowserDir = join(dir, 'bad-browser');
    await mkdir(badBrowserDir, { recursive: true });
    const rawBadBrowser = JSON.stringify({ browser: 'unexpected' });
    await writeFile(join(badBrowserDir, 'Local State'), rawBadBrowser);
    await expect(prepareEdgeProfileForLaunch(badBrowserDir)).resolves.toBeUndefined();
    expect(await readFile(join(badBrowserDir, 'Local State'), 'utf8')).toBe(rawBadBrowser);
  });

  test('retries transient Windows EBUSY/EPERM lock errors on Local State read and atomic rename', async () => {
    const profileDir = await makeTempDir('edge-wtm-retry-');
    const localStatePath = join(profileDir, 'Local State');
    await writeFile(localStatePath, JSON.stringify({ startup_boost: { enabled: false }, browser: {} }));

    let readAttempts = 0;
    fsHooks.readFile = async (path, options, real) => {
      if (String(path) === localStatePath && readAttempts++ === 0) {
        const err = new Error('busy') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      return real(path, options as never);
    };

    let renameAttempts = 0;
    fsHooks.rename = async (from, to, real) => {
      if (String(to) === localStatePath && renameAttempts < 2) {
        renameAttempts++;
        const err = new Error('locked') as NodeJS.ErrnoException;
        err.code = renameAttempts === 1 ? 'EBUSY' : 'EPERM';
        throw err;
      }
      return real(from, to);
    };

    await prepareEdgeProfileForLaunch(profileDir);
    expect(readAttempts).toBe(4);
    expect(renameAttempts).toBe(2);

    fsHooks.readFile = null;
    fsHooks.rename = null;
    const saved = JSON.parse(await readFile(localStatePath, 'utf8')) as {
      startup_boost?: { enabled: boolean };
      browser?: { enabled_labs_experiments?: string[] };
    };
    expect(saved.startup_boost).toEqual({ enabled: false });
    expect(saved.browser?.enabled_labs_experiments).toEqual([EDGE_DISABLE_WINDOW_TAB_MANAGER_FLAG]);
    expect((await readdir(profileDir)).filter(name => name.startsWith('.Local State.'))).toEqual([]);
  });

  test('cleans up temporary file without throwing when persistent EPERM exhausts rename retries', async () => {
    const profileDir = await makeTempDir('edge-wtm-eperm-');
    const localStatePath = join(profileDir, 'Local State');
    await writeFile(localStatePath, JSON.stringify({ browser: {} }));

    let renameCalls = 0;
    fsHooks.rename = async (_from, to) => {
      if (String(to) === localStatePath) {
        renameCalls++;
        const err = new Error('still locked') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }
    };

    await expect(prepareEdgeProfileForLaunch(profileDir)).resolves.toBeUndefined();
    expect(renameCalls).toBe(4);
    expect((await readdir(profileDir)).filter(name => name.startsWith('.Local State.'))).toEqual([]);
  });

  test('re-reads Local State on rename retry so newer Edge settings written during backoff are preserved', async () => {
    const profileDir = await makeTempDir('edge-wtm-fresh-retry-');
    const localStatePath = join(profileDir, 'Local State');
    await writeFile(localStatePath, JSON.stringify({ startup_boost: { seq: 1 }, browser: {} }));

    let failedOnce = false;
    fsHooks.rename = async (from, to, real) => {
      if (String(to) === localStatePath && !failedOnce) {
        failedOnce = true;
        // Simulate Edge flushing a fresher Local State right as our first rename gets EBUSY.
        await writeFile(localStatePath, JSON.stringify({
          startup_boost: { seq: 2 },
          os_crypt: { encrypted_key: 'fresh-key' },
          browser: { enabled_labs_experiments: ['other-flag@1'] },
        }));
        const err = new Error('busy') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      return real(from, to);
    };

    await prepareEdgeProfileForLaunch(profileDir);
    fsHooks.rename = null;

    const saved = JSON.parse(await readFile(localStatePath, 'utf8')) as {
      startup_boost?: { seq: number };
      os_crypt?: { encrypted_key: string };
      browser?: { enabled_labs_experiments?: string[] };
    };
    expect(saved.startup_boost).toEqual({ seq: 2 });
    expect(saved.os_crypt).toEqual({ encrypted_key: 'fresh-key' });
    expect(saved.browser?.enabled_labs_experiments).toEqual(['other-flag@1', EDGE_DISABLE_WINDOW_TAB_MANAGER_FLAG]);
    expect((await readdir(profileDir)).filter(name => name.startsWith('.Local State.'))).toEqual([]);
  });

  test('BrowserProfileOwner.open aborts an in-flight page.goto promptly on AbortSignal', async () => {
    const profileDir = join(await makeTempDir('edge-wtm-open-abort-'), 'profile');
    let rejectGoto!: (err: Error) => void;
    const notif = {
      isClosed: () => false,
      close: vi.fn(async () => {}),
      addInitScript: vi.fn(async () => {}),
      goto: vi.fn(() => new Promise<null>((_resolve, reject) => { rejectGoto = reject; })),
    } as unknown as Page;
    const dm = {
      isClosed: () => false,
      close: vi.fn(async () => {}),
      addInitScript: vi.fn(async () => {}),
      goto: vi.fn(async () => null),
    } as unknown as Page;
    let pageCount = 0;
    const mockCtx = {
      route: vi.fn(async () => {}),
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      pages: vi.fn(() => (pageCount === 0 ? [notif] : [notif, dm])),
      newPage: vi.fn(async () => { pageCount++; return dm; }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(async () => {}),
      browser: vi.fn(() => null),
    } as unknown as BrowserContext;
    vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(mockCtx);

    const owner = await BrowserProfileOwner.launch(profileDir, true);
    try {
      const controller = new AbortController();
      const pending = owner.open('http://127.0.0.1:1', controller.signal);
      await vi.waitFor(() => expect(notif.goto).toHaveBeenCalledTimes(1));
      controller.abort();
      const outcome = await Promise.race([
        pending.then(() => 'RESOLVED', err => (err instanceof Error ? err.message : String(err))),
        new Promise<string>(resolveDelay => setTimeout(() => resolveDelay('TIMED_OUT'), 100)),
      ]);
      expect(outcome).toBe('COLLECTION_CANCELLED');
      expect(dm.goto).not.toHaveBeenCalled();
      rejectGoto(new Error('Target closed'));
      await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
    } finally {
      await owner.close();
    }
  });

  test('BrowserProfileOwner.launch writes edge-window-tab-manager@2 into Local State before launching Edge', async () => {
    const profileDir = join(await makeTempDir('edge-wtm-owner-'), 'profile');
    let observedLabsBeforeLaunch: string[] | undefined;
    const notif = { isClosed: () => false, close: vi.fn(async () => {}) } as unknown as Page;
    const dm = { isClosed: () => false, close: vi.fn(async () => {}) } as unknown as Page;
    let pageCount = 0;
    const mockCtx = {
      route: vi.fn(async () => {}),
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      pages: vi.fn(() => (pageCount === 0 ? [notif] : [notif, dm])),
      newPage: vi.fn(async () => { pageCount++; return dm; }),
      on: vi.fn(),
      once: vi.fn(),
      close: vi.fn(async () => {}),
      browser: vi.fn(() => null),
    } as unknown as BrowserContext;
    vi.spyOn(chromium, 'launchPersistentContext').mockImplementation(async (dir) => {
      const saved = JSON.parse(await readFile(join(String(dir), 'Local State'), 'utf8')) as {
        browser?: { enabled_labs_experiments?: string[] };
      };
      observedLabsBeforeLaunch = saved.browser?.enabled_labs_experiments;
      return mockCtx;
    });

    const owner = await BrowserProfileOwner.launch(profileDir, true);
    try {
      expect(observedLabsBeforeLaunch).toEqual([EDGE_DISABLE_WINDOW_TAB_MANAGER_FLAG]);
    } finally {
      await owner.close();
    }
  });

  test.runIf(hasSystemEdge())(
    'BrowserProfileOwner.launch and BrowserWorkerHost disable Edge WTM while preserving full baseline disabled features',
    async () => {
      const profileDir = await makeTempDir('edge-wtm-live-');
      const base = buildPersistentLaunchOptions('headless');

      // 1. Paired baseline (raw unpatched launch): captures full baseline --disable-features and WTM activity.
      const baselineLog = join(profileDir, 'baseline.log');
      let baselineFeatures = new Set<string>();
      const baselineCtx = await chromium.launchPersistentContext(profileDir, {
        ...base,
        args: [...(base.args ?? []), '--enable-logging', `--log-file=${baselineLog}`, '--v=3'],
      });
      try {
        const page = baselineCtx.pages()[0] ?? await baselineCtx.newPage();
        await page.setContent('<title>WTM_BASELINE</title>');
        await new Promise(resolveDelay => setTimeout(resolveDelay, 600));
        baselineFeatures = await readGpuDisabledFeatures(profileDir);
      } finally {
        await baselineCtx.close();
      }
      const baselineWtmActive = /WTMInterfaceImpl ctr start/.test(await readFile(baselineLog, 'utf8'));
      expect(baselineFeatures.size).toBeGreaterThan(5);

      // 2. Production BrowserProfileOwner.launch path (wrapping launchPersistentContext only to attach --v=3 log):
      const fixedLog = join(profileDir, 'fixed.log');
      const realLaunch = chromium.launchPersistentContext.bind(chromium);
      vi.spyOn(chromium, 'launchPersistentContext').mockImplementation((dir, options) =>
        realLaunch(dir, {
          ...options,
          args: [...(options?.args ?? []), '--enable-logging', `--log-file=${fixedLog}`, '--v=3'],
        }));
      let fixedFeatures = new Set<string>();
      const owner = await BrowserProfileOwner.launch(profileDir, true);
      try {
        await owner.notification.setContent('<title>WTM_FIXED</title>');
        await new Promise(resolveDelay => setTimeout(resolveDelay, 600));
        fixedFeatures = await readGpuDisabledFeatures(profileDir);
      } finally {
        await owner.close();
      }
      vi.restoreAllMocks();

      if (baselineWtmActive) {
        expect(await readFile(fixedLog, 'utf8')).not.toMatch(/WTMInterfaceImpl ctr start/);
      }
      expect(fixedFeatures.has('msWindowTabManagerPublic')).toBe(true);
      for (const feature of baselineFeatures) {
        expect(fixedFeatures.has(feature)).toBe(true);
      }

      // 3. Production BrowserWorkerHost path also preconfigures Local State before launching Edge.
      const workerProfile = join(await makeTempDir('edge-wtm-worker-'), 'profile');
      const host = new BrowserWorkerHost({ profileDir: workerProfile, mode: 'browser' });
      try {
        await host.start();
        await host.open({ mode: 'headless' });
        const workerFeatures = await readGpuDisabledFeatures(workerProfile);
        expect(workerFeatures.has('msWindowTabManagerPublic')).toBe(true);
        for (const feature of baselineFeatures) {
          expect(workerFeatures.has(feature)).toBe(true);
        }
      } finally {
        await host.close();
      }
    },
    45_000,
  );
});
