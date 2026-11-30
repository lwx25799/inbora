import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { afterAll, expect, test } from 'vitest';
import { createAuthServer, type RunningAuthServer } from '../../src/auth-server/index.js';
import { initRuntime } from '../../src/config/runtime.js';
import { EventStore } from '../../src/storage/store.js';
import { privateTemp } from '../helpers.js';

const tempRoots: string[] = [];
const activeServers: RunningAuthServer[] = [];
const activeChildren: ChildProcess[] = [];

function startSidecar(env: Record<string, string>) {
  const secret = randomBytes(32).toString('hex');
  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, resolve('src/app/sidecar.ts')],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env, INBORA_PIPE_NONCE: secret },
    },
  );
  activeChildren.push(child);

  const lines = createInterface({ input: child.stdout! });
  let stderr = '';
  child.stderr!.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const pending = new Map<string, (response: { ok: boolean; result?: unknown; error?: string }) => void>();
  let markReady!: () => void;
  const ready = new Promise<void>((res) => {
    markReady = res;
  });
  child.once('exit', (code) => {
    if (stderr) console.error('SIDECAR_STDERR:', stderr);
    for (const [id, fn] of pending) {
      fn({ ok: false, error: `SIDECAR_EXITED_${code}` });
      pending.delete(id);
    }
  });

  lines.on('line', (line) => {
    const frame = JSON.parse(line) as {
      ready?: boolean;
      requestId?: string;
      ok?: boolean;
      result?: unknown;
      error?: string;
    };
    if (frame.ready) {
      markReady();
      return;
    }
    if (frame.requestId) {
      pending.get(frame.requestId)?.({
        ok: Boolean(frame.ok),
        result: frame.result,
        ...(frame.error !== undefined ? { error: frame.error } : {}),
      });
      pending.delete(frame.requestId);
    }
  });

  async function call<T = unknown>(body: Record<string, unknown>): Promise<T> {
    await ready;
    const requestId = randomUUID();
    const res = await new Promise<{ ok: boolean; result?: unknown; error?: string }>((resolveCall) => {
      pending.set(requestId, resolveCall);
      child.stdin!.write(`${JSON.stringify({ protocol: 1, requestId, secret, body })}\n`);
    });
    if (!res.ok) throw new Error(res.error ?? 'SIDECAR_ERROR');
    return res.result as T;
  }

  async function stop(): Promise<void> {
    if (child.exitCode !== null) return;
    child.stdin!.end();
    await new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit());
      setTimeout(() => {
        if (child.exitCode === null) child.kill();
        resolveExit();
      }, 4000);
    });
  }

  return { ready, call, stop };
}

afterAll(async () => {
  for (const child of activeChildren) {
    if (child.exitCode === null) child.kill();
  }
  while (activeServers.length) {
    await activeServers.pop()!.close();
  }
  while (tempRoots.length) {
    await rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

test(
  'enforced auth gates sidecar, auto-provisions isolated user workspaces, restores session, and preserves legacy dirs',
  async () => {
    const root = privateTemp('auth-sidecar-flow');
    tempRoots.push(root);

    const authDataDir = join(root, 'auth-server-data');
    const clientRoot = join(root, 'client-root');
    const workspacesRoot = join(root, 'workspaces');
    const untouchedLegacyDir = join(root, 'untouched-legacy');
    const bindableLegacyDir = join(root, 'bindable-legacy');

    mkdirSync(untouchedLegacyDir, { recursive: true });
    writeFileSync(join(untouchedLegacyDir, 'marker.txt'), 'keep-me-intact');

    await initRuntime(bindableLegacyDir);
    const bindStore = new EventStore(join(bindableLegacyDir, 'poc.sqlite'), true);
    bindStore.close();

    const server = await createAuthServer({ host: '127.0.0.1', port: 0, dataDir: authDataDir });
    activeServers.push(server);

    const sidecarEnv = {
      INBORA_DESKTOP_AUTH_ENFORCED: '1',
      INBORA_AUTH_SERVER_URL: server.url,
      INBORA_AUTH_CLIENT_ROOT: clientRoot,
      INBORA_WORKSPACES_ROOT: workspacesRoot,
    };

    const s1 = startSidecar(sidecarEnv);
    try {
      await s1.ready;

      // 1. Unauthenticated calls are rejected
      await expect(s1.call({ command: 'getStatus' })).rejects.toThrow('AUTH_REQUIRED');
      await expect(
        s1.call({ command: 'connect', runtime: untouchedLegacyDir, initialize: false, consent: true }),
      ).rejects.toThrow('AUTH_REQUIRED');

      // 2. Register user A -> auto-provisions workspace A without exposing accessToken
      const regA = await s1.call<{
        auth: { authenticated: boolean; user: { id: string; username: string }; workspaceDir: string };
        status: { runtime: string; schema: number };
      }>({
        command: 'auth',
        action: 'register',
        username: 'user_alpha',
        email: 'alpha@example.com',
        password: 'AlphaPassword123',
        remember: true,
      });

      expect(regA.auth.authenticated).toBe(true);
      expect(regA.auth.user.username).toBe('user_alpha');
      expect(regA.status.runtime).toBe(regA.auth.workspaceDir);
      expect(regA.auth.workspaceDir).toBe(join(workspacesRoot, regA.auth.user.id));
      expect(existsSync(join(regA.auth.workspaceDir, 'runtime.json'))).toBe(true);
      expect(existsSync(join(regA.auth.workspaceDir, 'poc.sqlite'))).toBe(true);
      expect(JSON.stringify(regA)).not.toContain('accessToken');

      // Authenticated status succeeds and allows explicit reconnect to active workspace
      const statusA = await s1.call<{ runtime: string }>({ command: 'getStatus' });
      expect(statusA.runtime).toBe(regA.auth.workspaceDir);

      const reconnectA = await s1.call<{ runtime: string }>({
        command: 'connect',
        runtime: regA.auth.workspaceDir,
        initialize: false,
        consent: true,
      });
      expect(reconnectA.runtime).toBe(regA.auth.workspaceDir);

      // Mismatched connect path is rejected even when authenticated
      await expect(
        s1.call({ command: 'connect', runtime: untouchedLegacyDir, initialize: false, consent: true }),
      ).rejects.toThrow('AUTH_WORKSPACE_MISMATCH');

      // 3. Logout cleanly disconnects and re-enables auth gate
      const loggedOut = await s1.call<{ auth: { authenticated: boolean } }>({
        command: 'auth',
        action: 'logout',
      });
      expect(loggedOut.auth.authenticated).toBe(false);
      await expect(s1.call({ command: 'getStatus' })).rejects.toThrow('AUTH_REQUIRED');

      // 4. Register user B -> separate isolated workspace
      const regB = await s1.call<{
        auth: { authenticated: boolean; user: { id: string; username: string }; workspaceDir: string };
      }>({
        command: 'auth',
        action: 'register',
        username: 'user_beta',
        phone: '13911112222',
        password: 'BetaPassword123',
        remember: true,
      });
      expect(regB.auth.user.id).not.toBe(regA.auth.user.id);
      expect(regB.auth.workspaceDir).toBe(join(workspacesRoot, regB.auth.user.id));
      expect(regB.auth.workspaceDir).not.toBe(regA.auth.workspaceDir);

      // 5. Switch back to user A via login (email) -> reuses workspace A
      await s1.call({ command: 'auth', action: 'logout' });
      const loginA = await s1.call<{
        auth: { authenticated: boolean; user: { id: string }; workspaceDir: string; rememberSession: boolean };
      }>({
        command: 'auth',
        action: 'login',
        identifier: 'alpha@example.com',
        password: 'AlphaPassword123',
        remember: true,
      });
      expect(loginA.auth.user.id).toBe(regA.auth.user.id);
      expect(loginA.auth.workspaceDir).toBe(regA.auth.workspaceDir);

      // 6. Bind existing legacy directory, then restore auto-generated directory
      const bound = await s1.call<{
        auth: { workspaceDir: string; customWorkspaceBound: boolean };
        status: { runtime: string };
      }>({
        command: 'auth',
        action: 'bindWorkspace',
        runtime: bindableLegacyDir,
      });
      expect(bound.auth.customWorkspaceBound).toBe(true);
      expect(bound.auth.workspaceDir).toBe(bindableLegacyDir);
      expect(bound.status.runtime).toBe(bindableLegacyDir);

      const unbound = await s1.call<{
        auth: { workspaceDir: string; customWorkspaceBound: boolean };
      }>({
        command: 'auth',
        action: 'bindWorkspace',
        runtime: null,
      });
      expect(unbound.auth.customWorkspaceBound).toBe(false);
      expect(unbound.auth.workspaceDir).toBe(regA.auth.workspaceDir);

      // 7. Change password on user A
      await s1.call({
        command: 'auth',
        action: 'changePassword',
        currentPassword: 'AlphaPassword123',
        newPassword: 'AlphaPassword456',
      });
    } finally {
      await s1.stop();
    }

    // 8. Restart fresh sidecar -> restore persisted DPAPI session automatically
    const s2 = startSidecar(sidecarEnv);
    try {
      await s2.ready;
      const restored = await s2.call<{
        auth: { authenticated: boolean; user: { username: string } | null; workspaceDir: string | null };
        status: { runtime: string } | null;
      }>({
        command: 'auth',
        action: 'restore',
      });

      if (process.platform === 'win32') {
        expect(restored.auth.authenticated).toBe(true);
        expect(restored.auth.user?.username).toBe('user_alpha');
        expect(restored.status?.runtime).toBe(restored.auth.workspaceDir);
      }

      // Logout and verify new password works while old password fails
      await s2.call({ command: 'auth', action: 'logout' });
      await expect(
        s2.call({
          command: 'auth',
          action: 'login',
          identifier: 'user_alpha',
          password: 'AlphaPassword123',
        }),
      ).rejects.toThrow('AUTH_INVALID_CREDENTIALS');

      const loginNew = await s2.call<{ auth: { authenticated: boolean } }>({
        command: 'auth',
        action: 'login',
        identifier: 'user_alpha',
        password: 'AlphaPassword456',
      });
      expect(loginNew.auth.authenticated).toBe(true);
    } finally {
      await s2.stop();
    }

    // Untouched legacy dir must remain completely intact
    expect(existsSync(join(untouchedLegacyDir, 'marker.txt'))).toBe(true);
    expect(existsSync(join(untouchedLegacyDir, 'runtime.json'))).toBe(false);
  },
  45_000,
);
