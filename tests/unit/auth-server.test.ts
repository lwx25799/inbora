import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuthServer, type RunningAuthServer } from '../../src/auth-server/index.js';

const tempDirs: string[] = [];
const servers: RunningAuthServer[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'inbora-auth-srv-'));
  tempDirs.push(dir);
  return dir;
}

async function jsonPost(url: string, body: unknown, token?: string) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

async function jsonGet(url: string, token?: string) {
  const res = await fetch(url, {
    method: 'GET',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

afterEach(async () => {
  while (servers.length) {
    await servers.pop()!.close();
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('auth-server HTTP API & security invariants', () => {
  test('supports health, register (email or phone), login by all 3 identifiers, and hides secrets from sqlite', async () => {
    const dataDir = makeTempDir();
    const srv = await createAuthServer({ host: '127.0.0.1', port: 0, dataDir });
    servers.push(srv);

    const health = await jsonGet(`${srv.url}/api/v1/health`);
    expect(health.status).toBe(200);
    expect(health.data.ok).toBe(true);

    // Reject missing both email & phone
    const noContact = await jsonPost(`${srv.url}/api/v1/auth/register`, {
      username: 'alice_01',
      password: 'Password123',
    });
    expect(noContact.status).toBe(400);
    expect(noContact.data.error).toBe('AUTH_CONTACT_REQUIRED');

    // Register with email + phone
    const reg1 = await jsonPost(`${srv.url}/api/v1/auth/register`, {
      username: 'Alice_01',
      email: 'Alice@Example.COM',
      phone: '+86 138-0013-8000',
      password: 'Password123!',
    });
    expect(reg1.status).toBe(201);
    expect(reg1.data.ok).toBe(true);
    const token1 = reg1.data.accessToken as string;
    expect(typeof token1).toBe('string');
    expect(token1.length).toBeGreaterThanOrEqual(20);
    const user1 = reg1.data.user as { id: string; username: string; email: string; phone: string };
    expect(user1.username).toBe('Alice_01');
    expect(user1.email).toBe('Alice@Example.COM');

    // Register phone-only user
    const reg2 = await jsonPost(`${srv.url}/api/v1/auth/register`, {
      username: 'bob_ops',
      phone: '13900139000',
      password: 'BobPassword9!',
    });
    expect(reg2.status).toBe(201);

    // Conflict checks (case/format normalized)
    expect(
      (await jsonPost(`${srv.url}/api/v1/auth/register`, {
        username: 'alice_01',
        email: 'other@example.com',
        password: 'Password123!',
      })).data.error,
    ).toBe('AUTH_USERNAME_TAKEN');

    expect(
      (await jsonPost(`${srv.url}/api/v1/auth/register`, {
        username: 'alice_02',
        email: 'alice@example.com',
        password: 'Password123!',
      })).data.error,
    ).toBe('AUTH_EMAIL_TAKEN');

    expect(
      (await jsonPost(`${srv.url}/api/v1/auth/register`, {
        username: 'alice_03',
        phone: '13800138000',
        password: 'Password123!',
      })).data.error,
    ).toBe('AUTH_PHONE_TAKEN');

    // Login via username, email, and normalized phone
    for (const identifier of ['alice_01', 'alice@example.com', '13800138000']) {
      const login = await jsonPost(`${srv.url}/api/v1/auth/login`, {
        identifier,
        password: 'Password123!',
      });
      expect(login.status).toBe(200);
      expect((login.data.user as { id: string }).id).toBe(user1.id);
    }

    // Raw sqlite file must never contain plaintext password or plaintext token
    const rawDb = readFileSync(join(dataDir, 'auth-server.sqlite'));
    expect(rawDb.includes(Buffer.from('Password123!'))).toBe(false);
    expect(rawDb.includes(Buffer.from(token1))).toBe(false);
  });

  test('enforces weak password rejection, session revocation, password rotation, rate limit and payload cap', async () => {
    const dataDir = makeTempDir();
    const srv = await createAuthServer({ host: '127.0.0.1', port: 0, dataDir });
    servers.push(srv);

    const weak = await jsonPost(`${srv.url}/api/v1/auth/register`, {
      username: 'charlie',
      email: 'charlie@example.com',
      password: 'onlyletters',
    });
    expect(weak.status).toBe(400);
    expect(weak.data.error).toBe('AUTH_PASSWORD_WEAK');

    const numericUsername = await jsonPost(`${srv.url}/api/v1/auth/register`, {
      username: '13800138000',
      email: 'num@example.com',
      password: 'ValidPass123',
    });
    expect(numericUsername.status).toBe(400);
    expect(numericUsername.data.error).toBe('INVALID_USERNAME');

    const reg = await jsonPost(`${srv.url}/api/v1/auth/register`, {
      username: 'charlie',
      email: 'charlie@example.com',
      password: 'ValidPass123',
    });
    const tokenA = reg.data.accessToken as string;

    const loginB = await jsonPost(`${srv.url}/api/v1/auth/login`, {
      identifier: 'charlie',
      password: 'ValidPass123',
    });
    const tokenB = loginB.data.accessToken as string;

    expect((await jsonGet(`${srv.url}/api/v1/auth/me`, tokenA)).status).toBe(200);

    // Change password with tokenA -> rotates to tokenC and revokes tokenA & tokenB
    const changed = await jsonPost(
      `${srv.url}/api/v1/auth/change-password`,
      { currentPassword: 'ValidPass123', newPassword: 'NewValidPass456' },
      tokenA,
    );
    expect(changed.status).toBe(200);
    const tokenC = changed.data.accessToken as string;

    expect((await jsonGet(`${srv.url}/api/v1/auth/me`, tokenA)).status).toBe(401);
    expect((await jsonGet(`${srv.url}/api/v1/auth/me`, tokenB)).status).toBe(401);
    expect((await jsonGet(`${srv.url}/api/v1/auth/me`, tokenC)).status).toBe(200);

    // Logout revokes tokenC
    expect((await jsonPost(`${srv.url}/api/v1/auth/logout`, {}, tokenC)).status).toBe(200);
    expect((await jsonGet(`${srv.url}/api/v1/auth/me`, tokenC)).status).toBe(401);

    // Oversized body > 16 KiB rejected with 413
    const oversized = await jsonPost(`${srv.url}/api/v1/auth/login`, {
      identifier: 'charlie',
      password: 'x'.repeat(20_000),
    });
    expect(oversized.status).toBe(413);
    expect(oversized.data.error).toBe('AUTH_PAYLOAD_TOO_LARGE');

    // 10 consecutive failed logins trigger rate limiting
    for (let i = 0; i < 10; i++) {
      const fail = await jsonPost(`${srv.url}/api/v1/auth/login`, {
        identifier: 'charlie',
        password: 'WrongPassword1',
      });
      expect(fail.status).toBe(401);
    }
    const blocked = await jsonPost(`${srv.url}/api/v1/auth/login`, {
      identifier: 'charlie',
      password: 'NewValidPass456',
    });
    expect(blocked.status).toBe(429);
    expect(blocked.data.error).toBe('AUTH_RATE_LIMITED');
  });
});
