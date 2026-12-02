import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterEach, describe, expect, test, vi } from 'vitest';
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
