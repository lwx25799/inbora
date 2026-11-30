import type { chromium } from 'playwright';
import type { BrowserMode } from '../contracts/browser-resources.js';

export type PersistentLaunchOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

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
