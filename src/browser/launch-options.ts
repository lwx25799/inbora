import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { chromium } from 'playwright';
import type { BrowserMode } from '../contracts/browser-resources.js';

export type PersistentLaunchOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

/**
 * Edge about:flags entry that disables `msWindowTabManagerPublic` (Windows 10/11 Alt+Tab tab
 * integration). Written into `<profileDir>/Local State` instead of passing a duplicate
 * `--disable-features=` CLI switch so Edge merges it with Playwright's own `--disable-features`.
 */
export const EDGE_DISABLE_WINDOW_TAB_MANAGER_FLAG = 'edge-window-tab-manager@2';
const EDGE_WINDOW_TAB_MANAGER_PREFIX = 'edge-window-tab-manager@';
const TRANSIENT_FS_RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const DEFAULT_FS_RETRY_DELAYS_MS = [40, 80, 160] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Preconfigure `<profileDir>/Local State` (while the caller holds OwnerLock) so Microsoft Edge
 * does not register background/headless tabs into Windows Alt+Tab via WindowTabManager.
 * Best-effort: never blocks browser launch if the file is malformed or inaccessible.
 */
export async function prepareEdgeProfileForLaunch(profileDir: string): Promise<void> {
  try {
    let dirStat;
    try {
      dirStat = await lstat(profileDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
      await mkdir(profileDir, { recursive: true });
      dirStat = await lstat(profileDir);
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return;

    const localStatePath = join(profileDir, 'Local State');
    for (let attempt = 0; ; attempt++) {
      let temporary: string | undefined;
      try {
        let state: Record<string, unknown> = {};
        try {
          const fileStat = await lstat(localStatePath);
          if (!fileStat.isFile() || fileStat.isSymbolicLink()) return;
          const parsed: unknown = JSON.parse(await readFile(localStatePath, 'utf8'));
          if (!isPlainObject(parsed)) return;
          state = parsed;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code && TRANSIENT_FS_RETRY_CODES.has(code)) throw error;
          if (code !== 'ENOENT') return;
        }

        let browser: Record<string, unknown>;
        if (state.browser === undefined) {
          browser = {};
          state.browser = browser;
        } else if (isPlainObject(state.browser)) {
          browser = state.browser;
        } else {
          return;
        }

        let experiments: unknown[];
        if (browser.enabled_labs_experiments === undefined) {
          experiments = [];
        } else if (Array.isArray(browser.enabled_labs_experiments)) {
          experiments = browser.enabled_labs_experiments;
        } else {
          return;
        }

        const matching = experiments.filter(
          (item): item is string => typeof item === 'string' && item.startsWith(EDGE_WINDOW_TAB_MANAGER_PREFIX),
        );
        if (matching.length === 1 && matching[0] === EDGE_DISABLE_WINDOW_TAB_MANAGER_FLAG) return;

        browser.enabled_labs_experiments = [
          ...experiments.filter(item => !(typeof item === 'string' && item.startsWith(EDGE_WINDOW_TAB_MANAGER_PREFIX))),
          EDGE_DISABLE_WINDOW_TAB_MANAGER_FLAG,
        ];

        temporary = join(profileDir, `.Local State.${randomUUID()}.tmp`);
        await writeFile(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
        await rename(temporary, localStatePath);
        temporary = undefined;
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (!code || !TRANSIENT_FS_RETRY_CODES.has(code) || attempt >= DEFAULT_FS_RETRY_DELAYS_MS.length) {
          return;
        }
        await new Promise(resolve => setTimeout(resolve, DEFAULT_FS_RETRY_DELAYS_MS[attempt]!));
      } finally {
        if (temporary) await unlink(temporary).catch(() => {});
      }
    }
  } catch {
    /* Best-effort: never block browser launch if Local State cannot be preconfigured. */
  }
}

export const HEADLESS_TRIM_ARGS: readonly string[] = Object.freeze([
  '--mute-audio',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-component-update',
  '--disable-default-apps',
  '--no-first-run',
  '--metrics-recording-only',
]);

export const HEADED_BASE_ARGS: readonly string[] = Object.freeze([
  '--mute-audio',
  '--no-first-run',
]);

/** Build Playwright persistent launch options for headless or headed browser mode. */
export function buildPersistentLaunchOptions(
  mode: BrowserMode,
  extra?: { timeout?: number; serviceWorkers?: 'allow' | 'block' },
): PersistentLaunchOptions {
  const timeout = extra?.timeout !== undefined ? { timeout: extra.timeout } : {};
  if (mode === 'headless') {
    return {
      channel: 'msedge',
      headless: true,
      locale: 'zh-CN',
      serviceWorkers: extra?.serviceWorkers ?? 'block',
      args: [...HEADLESS_TRIM_ARGS],
      ...timeout,
    };
  }
  const serviceWorkers = extra?.serviceWorkers !== undefined ? { serviceWorkers: extra.serviceWorkers } : {};
  return {
    channel: 'msedge',
    headless: false,
    locale: 'zh-CN',
    ...serviceWorkers,
    args: [...HEADED_BASE_ARGS],
    ...timeout,
  };
}
