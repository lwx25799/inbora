import { createServer, type Server } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPrivateRuntimeRoot } from '../config/runtime.js';
import { createAuthRequestHandler } from './handler.js';
import { AuthServerStore } from './store.js';

export interface AuthServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  sessionTtlDays?: number;
  trustProxy?: boolean;
}

export interface RunningAuthServer {
  server: Server;
  store: AuthServerStore;
  url: string;
  port: number;
  close(): Promise<void>;
}

export function defaultAuthServerDataDir(): string {
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    return assertPrivateRuntimeRoot(join(localAppData, 'inbora-auth-server'));
  }
  throw new Error('LOCALAPPDATA_REQUIRED');
}

export async function createAuthServer(options: AuthServerOptions = {}): Promise<RunningAuthServer> {
  const host = options.host ?? process.env.INBORA_AUTH_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.INBORA_AUTH_PORT ?? 18790);
  const dataDir = assertPrivateRuntimeRoot(
    options.dataDir ?? process.env.INBORA_AUTH_DATA_DIR ?? defaultAuthServerDataDir(),
  );
  const ttlDays = options.sessionTtlDays ?? Number(process.env.INBORA_AUTH_SESSION_TTL_DAYS ?? 30);
  const trustProxy = options.trustProxy ?? process.env.INBORA_AUTH_TRUST_PROXY === '1';

  const store = new AuthServerStore(join(dataDir, 'auth-server.sqlite'));
  const handler = createAuthRequestHandler({
    store,
    sessionTtlMs: Math.max(1, ttlDays) * 24 * 60 * 60 * 1000,
    trustProxy,
  });

  const server = createServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'AUTH_SERVER_ERROR' }));
      }
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;

  const pruneTimer = setInterval(() => {
    try {
      store.pruneExpiredSessions();
    } catch {
      // Ignore transient prune failures.
    }
  }, 60 * 60 * 1000);
  pruneTimer.unref();

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  const url = `http://${formattedHost}:${actualPort}`;

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    clearInterval(pruneTimer);
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
    store.close();
  }

  return { server, store, url, port: actualPort, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const running = await createAuthServer();
  process.stdout.write(`inbora-auth-server listening on ${running.url}\n`);
  const shutdown = () => {
    void running.close().finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
