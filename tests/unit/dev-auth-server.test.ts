import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';

interface DevAuthTarget {
  origin: string;
  host: string;
  port: string;
}

interface DevAuthHandle {
  started: boolean;
  reused: boolean;
  skipped: boolean;
  url: string | null;
  close(): Promise<void>;
}

interface DevAuthModule {
  resolveLocalDevAuthTarget(env?: Record<string, string | undefined>): DevAuthTarget | null;
  ensureDevelopmentAuthServer(
    root: string,
    env?: Record<string, string | undefined>,
    options?: {
      transport?: typeof fetch;
      entry?: string;
      loader?: string;
      startupTimeoutMs?: number;
      probeTimeoutMs?: number;
      pollIntervalMs?: number;
    },
  ): Promise<DevAuthHandle>;
}

const moduleUrl = pathToFileURL(resolve('scripts/dev-auth-server.mjs')).href;
const { resolveLocalDevAuthTarget, ensureDevelopmentAuthServer } = (await import(moduleUrl)) as DevAuthModule;

const tempDirs: string[] = [];
const handles: DevAuthHandle[] = [];
const servers: Array<HttpServer | NetServer> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'inbora-dev-auth-'));
  tempDirs.push(dir);
  return dir;
}

async function allocateFreePort(host = '127.0.0.1'): Promise<number> {
  return await new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.once('error', rejectPort);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => rejectPort(new Error('NO_PORT')));
        return;
      }
      server.close((err) => (err ? rejectPort(err) : resolvePort(address.port)));
    });
  });
}

async function listenHttp(
  handler: RequestListener,
  host = '127.0.0.1',
): Promise<{ server: HttpServer; port: number; origin: string }> {
  const server = createHttpServer(handler);
  servers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('NO_HTTP_PORT');
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return { server, port: address.port, origin: `http://${formattedHost}:${address.port}` };
}

afterEach(async () => {
  while (handles.length) {
    await handles.pop()!.close();
  }
  while (servers.length) {
    const server = servers.pop()!;
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('dev-auth-server', () => {
  test('resolves loopback targets from URL or host/port and ignores remote or invalid values', () => {
    expect(resolveLocalDevAuthTarget({})).toEqual({
      origin: 'http://127.0.0.1:18790',
      host: '127.0.0.1',
      port: '18790',
    });
    expect(
      resolveLocalDevAuthTarget({
        INBORA_AUTH_SERVER_URL: ' http://localhost:19100/ ',
        INBORA_AUTH_HOST: '192.168.1.9',
        INBORA_AUTH_PORT: '19999',
      }),
    ).toEqual({
      origin: 'http://localhost:19100',
      host: 'localhost',
      port: '19100',
    });
    expect(resolveLocalDevAuthTarget({ INBORA_AUTH_SERVER_URL: 'http://[::1]:19101' })).toEqual({
      origin: 'http://[::1]:19101',
      host: '::1',
      port: '19101',
    });
    expect(resolveLocalDevAuthTarget({ INBORA_AUTH_HOST: '::1', INBORA_AUTH_PORT: '19102' })).toEqual({
      origin: 'http://[::1]:19102',
      host: '::1',
      port: '19102',
    });
    expect(resolveLocalDevAuthTarget({ INBORA_AUTH_SERVER_URL: 'http://192.168.1.50:18790' })).toBeNull();
    expect(resolveLocalDevAuthTarget({ INBORA_AUTH_SERVER_URL: 'https://auth.example.com' })).toBeNull();
    expect(resolveLocalDevAuthTarget({ INBORA_AUTH_SERVER_URL: 'not-a-valid-url' })).toBeNull();
    expect(resolveLocalDevAuthTarget({ INBORA_AUTH_HOST: '10.0.0.12', INBORA_AUTH_PORT: '18790' })).toBeNull();
    expect(resolveLocalDevAuthTarget({ INBORA_AUTH_HOST: '127.0.0.1', INBORA_AUTH_PORT: 'abc' })).toBeNull();
  });

  test('prefers valid auth-client.json over env vars, respects INBORA_AUTH_CLIENT_ROOT/LOCALAPPDATA, and skips remote HTTPS', async () => {
    const clientRoot = makeTempDir();
    const localAppData = makeTempDir();
    const localAppDataConfigDir = join(localAppData, 'inbora');
    mkdirSync(localAppDataConfigDir, { recursive: true });

    // LOCALAPPDATA/inbora/auth-client.json overrides INBORA_AUTH_SERVER_URL.
    writeFileSync(
      join(localAppDataConfigDir, 'auth-client.json'),
      JSON.stringify({ version: 1, serverUrl: 'http://127.0.0.1:19201' }),
      'utf8',
    );
    expect(
      resolveLocalDevAuthTarget({
        LOCALAPPDATA: localAppData,
        INBORA_AUTH_SERVER_URL: 'http://127.0.0.1:18790',
      }),
    ).toEqual({
      origin: 'http://127.0.0.1:19201',
      host: '127.0.0.1',
      port: '19201',
    });

    // INBORA_AUTH_CLIENT_ROOT takes precedence over LOCALAPPDATA.
    writeFileSync(
      join(clientRoot, 'auth-client.json'),
      JSON.stringify({ version: 1, serverUrl: 'http://localhost:19202' }),
      'utf8',
    );
    expect(
      resolveLocalDevAuthTarget({
        INBORA_AUTH_CLIENT_ROOT: clientRoot,
        LOCALAPPDATA: localAppData,
        INBORA_AUTH_SERVER_URL: 'http://127.0.0.1:18790',
      }),
    ).toEqual({
      origin: 'http://localhost:19202',
      host: 'localhost',
      port: '19202',
    });

    // Remote HTTPS in auth-client.json skips local auth server startup even if env has localhost.
    writeFileSync(
      join(clientRoot, 'auth-client.json'),
      JSON.stringify({ version: 1, serverUrl: 'https://auth.example.com' }),
      'utf8',
    );
    expect(
      resolveLocalDevAuthTarget({
        INBORA_AUTH_CLIENT_ROOT: clientRoot,
        INBORA_AUTH_SERVER_URL: 'http://127.0.0.1:18790',
      }),
    ).toBeNull();
    let probed = false;
    const skippedHandle = await ensureDevelopmentAuthServer(
      resolve('.'),
      { INBORA_AUTH_CLIENT_ROOT: clientRoot, INBORA_AUTH_SERVER_URL: 'http://127.0.0.1:18790' },
      {
        transport: (async () => {
          probed = true;
          throw new Error('SHOULD_NOT_PROBE');
        }) as typeof fetch,
      },
    );
    handles.push(skippedHandle);
    expect(probed).toBe(false);
    expect(skippedHandle).toMatchObject({ started: false, reused: false, skipped: true, url: null });

    // Corrupted, schema-invalid, or URL-invalid auth-client.json falls back to env / default.
    for (const payload of [
      '{not-json',
      JSON.stringify({ version: 2, serverUrl: 'http://127.0.0.1:19203' }),
      JSON.stringify({ version: 1, serverUrl: 'http://127.0.0.1:19203', extra: true }),
      JSON.stringify({ version: 1, serverUrl: 'http://public.example.com' }),
    ]) {
      writeFileSync(join(clientRoot, 'auth-client.json'), payload, 'utf8');
      expect(
        resolveLocalDevAuthTarget({
          INBORA_AUTH_CLIENT_ROOT: clientRoot,
          INBORA_AUTH_HOST: '127.0.0.1',
          INBORA_AUTH_PORT: '19204',
        }),
      ).toEqual({
        origin: 'http://127.0.0.1:19204',
        host: '127.0.0.1',
        port: '19204',
      });
    }

    // Custom local loopback port in auth-client.json spawns dev auth server on that port.
    const customPort = await allocateFreePort('127.0.0.1');
    const dataDir = makeTempDir();
    writeFileSync(
      join(clientRoot, 'auth-client.json'),
      JSON.stringify({ version: 1, serverUrl: `http://127.0.0.1:${customPort}` }),
      'utf8',
    );
    const customHandle = await ensureDevelopmentAuthServer(resolve('.'), {
      ...process.env,
      INBORA_AUTH_CLIENT_ROOT: clientRoot,
      INBORA_AUTH_DATA_DIR: dataDir,
    });
    handles.push(customHandle);
    expect(customHandle).toMatchObject({
      started: true,
      reused: false,
      skipped: false,
      url: `http://127.0.0.1:${customPort}`,
    });
    const customHealth = await fetch(`http://127.0.0.1:${customPort}/api/v1/health`);
    expect(customHealth.status).toBe(200);
    await customHandle.close();
  });

  test('skips when INBORA_DEV_BYPASS_AUTH=1', async () => {
    let called = false;
    const handle = await ensureDevelopmentAuthServer(
      resolve('.'),
      { INBORA_DEV_BYPASS_AUTH: '1', INBORA_AUTH_SERVER_URL: 'http://127.0.0.1:18790' },
      {
        transport: (async () => {
          called = true;
          throw new Error('SHOULD_NOT_PROBE');
        }) as typeof fetch,
      },
    );
    handles.push(handle);

    expect(called).toBe(false);
    expect(handle).toMatchObject({ started: false, reused: false, skipped: true, url: null });
    await handle.close();
  });

  test('skips non-loopback and invalid URLs without blocking startup', async () => {
    for (const url of ['http://192.168.1.55:18790', 'https://auth.example.com', 'invalid-url']) {
      let called = false;
      const handle = await ensureDevelopmentAuthServer(
        resolve('.'),
        { INBORA_AUTH_SERVER_URL: url },
        {
          transport: (async () => {
            called = true;
            throw new Error('SHOULD_NOT_PROBE');
          }) as typeof fetch,
        },
      );
      handles.push(handle);
      expect(called).toBe(false);
      expect(handle).toMatchObject({ started: false, reused: false, skipped: true, url: null });
      await handle.close();
    }
  });

  test('reuses an existing healthy auth server and leaves it running after close()', async () => {
    const { origin } = await listenHttp((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, service: 'inbora-auth', version: 1 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const handle = await ensureDevelopmentAuthServer(resolve('.'), {
      INBORA_AUTH_SERVER_URL: origin,
    });
    handles.push(handle);

    expect(handle).toMatchObject({ started: false, reused: true, skipped: false, url: origin });
    await handle.close();

    const afterClose = await fetch(`${origin}/api/v1/health`);
    expect(afterClose.status).toBe(200);
    expect(await afterClose.json()).toEqual({ ok: true, service: 'inbora-auth', version: 1 });
  });

  test('throws DEV_AUTH_PORT_OCCUPIED when port belongs to another service', async () => {
    const htmlServer = await listenHttp((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html>foreign</html>');
    });
    await expect(
      ensureDevelopmentAuthServer(resolve('.'), { INBORA_AUTH_SERVER_URL: htmlServer.origin }),
    ).rejects.toThrow('DEV_AUTH_PORT_OCCUPIED');

    const foreignJsonServer = await listenHttp((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'other-service' }));
    });
    await expect(
      ensureDevelopmentAuthServer(resolve('.'), { INBORA_AUTH_SERVER_URL: foreignJsonServer.origin }),
    ).rejects.toThrow('DEV_AUTH_PORT_OCCUPIED');

    const tcpServer = createNetServer((socket) => socket.destroy());
    servers.push(tcpServer);
    await new Promise<void>((res) => tcpServer.listen(0, '127.0.0.1', () => res()));
    const tcpAddr = tcpServer.address();
    if (!tcpAddr || typeof tcpAddr === 'string') throw new Error('NO_TCP_PORT');
    await expect(
      ensureDevelopmentAuthServer(resolve('.'), {
        INBORA_AUTH_HOST: '127.0.0.1',
        INBORA_AUTH_PORT: String(tcpAddr.port),
      }),
    ).rejects.toThrow('DEV_AUTH_PORT_OCCUPIED');
  });

  test('spawns real auth-server on a free port, waits until healthy, and releases port on close()', async () => {
    const port = await allocateFreePort('127.0.0.1');
    const dataDir = makeTempDir();
    const handle = await ensureDevelopmentAuthServer(resolve('.'), {
      ...process.env,
      INBORA_AUTH_CLIENT_ROOT: makeTempDir(),
      INBORA_AUTH_HOST: '127.0.0.1',
      INBORA_AUTH_PORT: String(port),
      INBORA_AUTH_DATA_DIR: dataDir,
    });
    handles.push(handle);

    expect(handle).toMatchObject({
      started: true,
      reused: false,
      skipped: false,
      url: `http://127.0.0.1:${port}`,
    });

    const health = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: 'inbora-auth', version: 1 });

    await handle.close();
    await handle.close();

    await expect(fetch(`http://127.0.0.1:${port}/api/v1/health`)).rejects.toThrow();

    const rebound = createNetServer();
    servers.push(rebound);
    await new Promise<void>((resolveListen, rejectListen) => {
      rebound.once('error', rejectListen);
      rebound.listen(port, '127.0.0.1', () => {
        rebound.off('error', rejectListen);
        resolveListen();
      });
    });
  });

  test('fails immediately without waiting full timeout when spawned process exits early', async () => {
    const port = await allocateFreePort('127.0.0.1');
    const dir = makeTempDir();
    const failingEntry = join(dir, 'exit-early.ts');
    writeFileSync(failingEntry, 'process.stderr.write("early-boom"); process.exit(2);\n', 'utf8');

    const startedAt = Date.now();
    await expect(
      ensureDevelopmentAuthServer(
        resolve('.'),
        { ...process.env, INBORA_AUTH_CLIENT_ROOT: dir, INBORA_AUTH_SERVER_URL: `http://127.0.0.1:${port}` },
        { entry: failingEntry, startupTimeoutMs: 8000 },
      ),
    ).rejects.toThrow(/DEV_AUTH_SERVER_EXITED.*early-boom/u);
    expect(Date.now() - startedAt).toBeLessThan(4000);
  });
});
