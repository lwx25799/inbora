import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_AUTH_HOST = '127.0.0.1';
const DEFAULT_AUTH_PORT = '18790';
const HEALTH_PATH = '/api/v1/health';
const PROBE_TIMEOUT_MS = 1500;
const STARTUP_TIMEOUT_MS = 8000;
const POLL_INTERVAL_MS = 100;
const MAX_HEALTH_BYTES = 4096;
const MAX_STDERR_BYTES = 4096;

function isPrivateOrLoopbackIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/u.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isLinkLocalOrUnspecified(host) {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1).toLowerCase() : host.toLowerCase();
  return bare === '0.0.0.0' || bare === '::' || bare.startsWith('169.254.') || bare.startsWith('fe80:');
}

function parseValidatedAuthServerUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || isLinkLocalOrUnspecified(host)) return null;
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:') {
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    const isAllowed = bare === 'localhost' || bare === '::1' || isPrivateOrLoopbackIpv4(bare);
    return isAllowed ? parsed : null;
  }
  return null;
}

function resolveAuthClientConfigPath(env) {
  const explicitRoot = env.INBORA_AUTH_CLIENT_ROOT?.trim();
  if (explicitRoot) return join(resolve(explicitRoot), 'auth-client.json');
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) return join(resolve(localAppData), 'inbora', 'auth-client.json');
  return null;
}

function readSavedAuthServerUrl(env) {
  const filePath = resolveAuthClientConfigPath(env);
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const keys = Object.keys(parsed);
    if (keys.length !== 2 || parsed.version !== 1 || typeof parsed.serverUrl !== 'string' || !parsed.serverUrl.length) {
      return null;
    }
    return parseValidatedAuthServerUrl(parsed.serverUrl);
  } catch {
    return null;
  }
}

/** Resolve loopback HTTP origin/host/port when local dev auth server management applies. */
export function resolveLocalDevAuthTarget(env = process.env) {
  let parsed = readSavedAuthServerUrl(env);
  if (!parsed) {
    const rawUrl = env.INBORA_AUTH_SERVER_URL?.trim();
    try {
      if (rawUrl) {
        parsed = new URL(rawUrl);
      } else {
        const rawHost = env.INBORA_AUTH_HOST?.trim() || DEFAULT_AUTH_HOST;
        const rawPort = env.INBORA_AUTH_PORT?.trim() || DEFAULT_AUTH_PORT;
        if (!/^\d+$/u.test(rawPort)) return null;
        const portNum = Number(rawPort);
        if (portNum < 1 || portNum > 65535) return null;
        const bracketed = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
        parsed = new URL(`http://${bracketed}:${rawPort}`);
      }
    } catch {
      return null;
    }
  }

  if (parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;

  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') return null;

  return {
    origin: parsed.origin,
    host: hostname === '[::1]' ? '::1' : hostname,
    port: parsed.port || '80',
  };
}

function isConnectionRefused(error) {
  const seen = new Set();
  const stack = [error];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (current.code === 'ECONNREFUSED') return true;
    if (current.cause) stack.push(current.cause);
    if (Array.isArray(current.errors)) stack.push(...current.errors);
  }
  return false;
}

async function readBoundedJson(response) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.length;
      if (length > MAX_HEALTH_BYTES) return null;
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

async function probeAuthHealth(origin, transport, timeoutMs) {
  let response;
  try {
    response = await transport(`${origin}${HEALTH_PATH}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return isConnectionRefused(error) ? 'refused' : 'occupied';
  }

  if (response.status !== 200 || !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    await response.body?.cancel().catch(() => {});
    return 'occupied';
  }

  const payload = await readBoundedJson(response);
  if (
    payload &&
    typeof payload === 'object' &&
    payload.ok === true &&
    (payload.service === 'inbora-auth' || payload.service === 'inbora-auth-server')
  ) {
    return 'healthy';
  }
  return 'occupied';
}

function appendBounded(current, chunk) {
  const next = current + String(chunk);
  return next.length > MAX_STDERR_BYTES ? next.slice(-MAX_STDERR_BYTES) : next;
}

async function waitWithTimeout(promise, ms) {
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((resolveWait) => {
        timer = setTimeout(resolveWait, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function createSpawnedHandle(child, origin) {
  let closePromise = null;
  const syncKill = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // Process already exited.
      }
    }
  };
  process.on('exit', syncKill);

  const close = () => {
    closePromise ??= (async () => {
      process.off('exit', syncKill);
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolveExit) => {
          child.once('exit', resolveExit);
        });
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited.
        }
        await waitWithTimeout(exited, 2000);
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
          await waitWithTimeout(exited, 1000);
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    })();
    return closePromise;
  };

  return { started: true, reused: false, skipped: false, url: origin, close };
}

/** Reuse an existing local auth server or spawn and await a local dev instance until healthy. */
export async function ensureDevelopmentAuthServer(root, env = process.env, options = {}) {
  if (env.INBORA_DEV_BYPASS_AUTH === '1') {
    return { started: false, reused: false, skipped: true, url: null, close: async () => {} };
  }

  const target = resolveLocalDevAuthTarget(env);
  if (!target) {
    return { started: false, reused: false, skipped: true, url: null, close: async () => {} };
  }

  const transport = options.transport ?? fetch;
  const spawnImpl = options.spawnImpl ?? spawn;
  const entry = resolve(options.entry ?? join(root, 'src/auth-server/index.ts'));
  const loader = resolve(options.loader ?? join(root, 'node_modules/tsx/dist/loader.mjs'));
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;

  const initial = await probeAuthHealth(target.origin, transport, probeTimeoutMs);
  if (initial === 'healthy') {
    return { started: false, reused: true, skipped: false, url: target.origin, close: async () => {} };
  }
  if (initial === 'occupied') {
    throw new Error(`DEV_AUTH_PORT_OCCUPIED: ${target.origin}`);
  }

  const child = spawnImpl(process.execPath, ['--import', pathToFileURL(loader).href, entry], {
    cwd: root,
    env: { ...env, INBORA_AUTH_HOST: target.host, INBORA_AUTH_PORT: target.port },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderrTail = '';
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', (chunk) => {
    stderrTail = appendBounded(stderrTail, chunk);
  });

  let earlyFailure = null;
  const exitEvent = new Promise((resolveExit) => {
    child.once('error', (error) => {
      earlyFailure ??= new Error(`DEV_AUTH_SERVER_SPAWN_FAILED: ${error.message}`);
      resolveExit(earlyFailure);
    });
    child.once('exit', (code, signal) => {
      const detail = stderrTail.trim();
      const suffix = detail ? `: ${detail}` : '';
      earlyFailure ??= new Error(
        `DEV_AUTH_SERVER_EXITED (code=${code ?? 'null'}, signal=${signal ?? 'null'})${suffix}`,
      );
      resolveExit(earlyFailure);
    });
  });

  const handle = createSpawnedHandle(child, target.origin);
  const deadline = Date.now() + startupTimeoutMs;

  try {
    for (;;) {
      if (earlyFailure) throw earlyFailure;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const detail = stderrTail.trim();
        throw new Error(`DEV_AUTH_SERVER_TIMEOUT: ${target.origin}${detail ? `: ${detail}` : ''}`);
      }

      const probeResult = await Promise.race([
        probeAuthHealth(target.origin, transport, Math.min(probeTimeoutMs, Math.max(100, remaining))),
        exitEvent,
      ]);
      if (probeResult instanceof Error) throw probeResult;
      if (probeResult === 'healthy') return handle;
      if (probeResult === 'occupied') {
        throw new Error(`DEV_AUTH_PORT_OCCUPIED: ${target.origin}`);
      }

      const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
      if (waitMs > 0) {
        let timer;
        const sleepOutcome = await Promise.race([
          new Promise((resolveSleep) => {
            timer = setTimeout(() => resolveSleep(null), waitMs);
          }),
          exitEvent,
        ]);
        clearTimeout(timer);
        if (sleepOutcome instanceof Error) throw sleepOutcome;
      }
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
}
