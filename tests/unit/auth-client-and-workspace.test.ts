import { afterEach, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateAuthServerUrl } from '../../src/auth/server-url.js';
import { AuthSessionStore, type SessionProtector } from '../../src/auth/session-store.js';
import { WorkspaceResolver } from '../../src/auth/workspace-resolver.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'inbora-auth-unit-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('validateAuthServerUrl', () => {
  test('accepts loopback/private HTTP and public HTTPS while blocking insecure or metadata URLs', () => {
    expect(validateAuthServerUrl('http://127.0.0.1:18790/')).toBe('http://127.0.0.1:18790');
    expect(validateAuthServerUrl('http://localhost:18790')).toBe('http://localhost:18790');
    expect(validateAuthServerUrl('http://192.168.1.55:18790')).toBe('http://192.168.1.55:18790');
    expect(validateAuthServerUrl('http://10.0.0.12:18790')).toBe('http://10.0.0.12:18790');
    expect(validateAuthServerUrl('https://auth.inbora.example/')).toBe('https://auth.inbora.example');

    for (const invalid of [
      'http://auth.inbora.example',
      'http://8.8.8.8:18790',
      'http://169.254.169.254',
      'https://169.254.169.254',
      'https://user:pass@auth.inbora.example',
      'https://auth.inbora.example/subpath',
      'ftp://127.0.0.1:18790',
      'not-a-url',
    ]) {
      expect(() => validateAuthServerUrl(invalid)).toThrow('AUTH_SERVER_URL_INVALID');
    }
  });
});

describe('WorkspaceResolver', () => {
  test('auto-provisions isolated per-user directories and supports explicit legacy binding', () => {
    const clientRoot = makeTempDir();
    const resolver = new WorkspaceResolver(clientRoot);
    const userA = randomUUID();
    const userB = randomUUID();

    const wsA1 = resolver.resolveForUser(userA);
    const wsA2 = resolver.resolveForUser(userA);
    const wsB = resolver.resolveForUser(userB);

    expect(wsA1.runtimeDir).toBe(wsA2.runtimeDir);
    expect(wsA1.runtimeDir).not.toBe(wsB.runtimeDir);
    expect(wsA1.customBound).toBe(false);
    expect(wsA1.needsInitialize).toBe(true);

    // Reject path traversal or non-UUID user IDs
    expect(() => resolver.resolveForUser('../escape')).toThrow();

    // Binding non-existent/uninitialized directory fails
    const emptyDir = join(clientRoot, 'empty-legacy');
    mkdirSync(emptyDir, { recursive: true });
    expect(() => resolver.bindCustomWorkspace(userA, emptyDir)).toThrow('AUTH_WORKSPACE_BIND_NOT_FOUND');

    // Binding initialized directory owned by userA cannot be bound by userB
    const legacyDir = join(clientRoot, 'legacy-ready');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'runtime.json'), '{}');
    writeFileSync(join(legacyDir, 'poc.sqlite'), '');

    const bound = resolver.bindCustomWorkspace(userA, legacyDir);
    expect(bound.customBound).toBe(true);
    expect(bound.needsInitialize).toBe(false);
    expect(bound.runtimeDir).toBe(legacyDir);
    resolver.claimOwner(legacyDir, userA);

    expect(() => resolver.bindCustomWorkspace(userB, legacyDir)).toThrow('AUTH_WORKSPACE_MISMATCH');
    mkdirSync(wsA1.runtimeDir, { recursive: true });
    writeFileSync(join(wsA1.runtimeDir, 'runtime.json'), '{}');
    writeFileSync(join(wsA1.runtimeDir, 'poc.sqlite'), '');
    expect(() => resolver.bindCustomWorkspace(userB, wsA1.runtimeDir)).toThrow('AUTH_WORKSPACE_MISMATCH');

    const resolver2 = new WorkspaceResolver(clientRoot);
    expect(resolver2.resolveForUser(userA).runtimeDir).toBe(legacyDir);
    expect(resolver2.resolveForUser(userB).runtimeDir).toBe(wsB.runtimeDir);

    // Unbind restores auto-generated workspace
    const restored = resolver2.bindCustomWorkspace(userA, null);
    expect(restored.customBound).toBe(false);
    expect(restored.runtimeDir).toBe(wsA1.runtimeDir);
  });
});

describe('AuthSessionStore', () => {
  test('encrypts persisted session payloads and clears them cleanly', async () => {
    const clientRoot = makeTempDir();
    const xorProtector: SessionProtector = {
      protect: async (plain) => Buffer.from(plain.map((b) => b ^ 0x5a)),
      unprotect: async (encrypted) => Buffer.from(encrypted.map((b) => b ^ 0x5a)),
    };
    const store = new AuthSessionStore(clientRoot, xorProtector);
    const userId = randomUUID();
    const token = 'secret-session-token-value-123456';

    await store.save({
      serverUrl: 'http://127.0.0.1:18790',
      accessToken: token,
      userId,
      expiresAt: Date.now() + 60_000,
    });

    const cipherFile = join(clientRoot, 'auth-session.dpapi');
    expect(existsSync(cipherFile)).toBe(true);
    expect(readFileSync(cipherFile).includes(Buffer.from(token))).toBe(false);

    const loaded = await store.load();
    expect(loaded?.accessToken).toBe(token);
    expect(loaded?.userId).toBe(userId);

    await store.clear();
    expect(existsSync(cipherFile)).toBe(false);
    expect(await store.load()).toBeNull();
  });
});
