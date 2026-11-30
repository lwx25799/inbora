import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  normalizeEmail,
  normalizePhone,
  normalizeUsername,
  type AuthUser,
} from '../contracts/auth.js';

export class AuthStoreError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export interface StoredUserRecord {
  user: AuthUser;
  passwordHash: string;
  status: string;
}

export interface StoredSessionRecord {
  sessionId: string;
  user: AuthUser;
  expiresAt: number;
}

interface RawUserRow {
  id: string;
  username: string;
  email: string | null;
  phone: string | null;
  password_hash: string;
  status: string;
  created_at: number;
  last_login_at: number | null;
}

function toAuthUser(row: RawUserRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    phone: row.phone,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

export class AuthServerStore {
  readonly db: Database.Database;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = resolve(dbPath);
    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        username_norm TEXT NOT NULL UNIQUE,
        email TEXT,
        email_norm TEXT UNIQUE,
        phone TEXT,
        phone_norm TEXT UNIQUE,
        password_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_login_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER,
        user_agent TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

      CREATE TABLE IF NOT EXISTS auth_audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        event TEXT NOT NULL,
        identifier_masked TEXT,
        ip TEXT,
        ok INTEGER NOT NULL,
        reason TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_auth_audit_created_at ON auth_audit_logs(created_at);
    `);
  }

  createUser(input: {
    username: string;
    email?: string;
    phone?: string;
    passwordHash: string;
    now?: number;
  }): AuthUser {
    const now = input.now ?? Date.now();
    const u = normalizeUsername(input.username);
    const e = input.email ? normalizeEmail(input.email) : null;
    const p = input.phone ? normalizePhone(input.phone) : null;

    const tx = this.db.transaction((): AuthUser => {
      if (this.db.prepare('SELECT 1 FROM users WHERE username_norm = ?').get(u.norm)) {
        throw new AuthStoreError('AUTH_USERNAME_TAKEN');
      }
      if (e && this.db.prepare('SELECT 1 FROM users WHERE email_norm = ?').get(e.norm)) {
        throw new AuthStoreError('AUTH_EMAIL_TAKEN');
      }
      if (p && this.db.prepare('SELECT 1 FROM users WHERE phone_norm = ?').get(p.norm)) {
        throw new AuthStoreError('AUTH_PHONE_TAKEN');
      }

      const id = randomUUID();
      try {
        this.db
          .prepare(
            `INSERT INTO users (
              id, username, username_norm, email, email_norm, phone, phone_norm,
              password_hash, status, created_at, updated_at, last_login_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
          )
          .run(id, u.value, u.norm, e?.value ?? null, e?.norm ?? null, p?.value ?? null, p?.norm ?? null, input.passwordHash, now, now, now);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('username_norm')) throw new AuthStoreError('AUTH_USERNAME_TAKEN');
        if (msg.includes('email_norm')) throw new AuthStoreError('AUTH_EMAIL_TAKEN');
        if (msg.includes('phone_norm')) throw new AuthStoreError('AUTH_PHONE_TAKEN');
        throw err;
      }

      return {
        id,
        username: u.value,
        email: e?.value ?? null,
        phone: p?.value ?? null,
        createdAt: now,
        lastLoginAt: now,
      };
    });

    return tx.immediate();
  }

  findUserByIdentifier(rawIdentifier: string): StoredUserRecord | null {
    const trimmed = rawIdentifier.trim();
    if (!trimmed) return null;

    let row: RawUserRow | undefined;
    if (trimmed.includes('@')) {
      const { norm } = normalizeEmail(trimmed);
      row = this.db.prepare('SELECT * FROM users WHERE email_norm = ?').get(norm) as RawUserRow | undefined;
    } else {
      const phoneCandidate = normalizePhone(trimmed).norm;
      const usernameCandidate = normalizeUsername(trimmed).norm;
      row = this.db
        .prepare('SELECT * FROM users WHERE phone_norm = ? OR username_norm = ? LIMIT 1')
        .get(phoneCandidate, usernameCandidate) as RawUserRow | undefined;
    }

    if (!row) return null;
    return {
      user: toAuthUser(row),
      passwordHash: row.password_hash,
      status: row.status,
    };
  }

  findUserById(userId: string): StoredUserRecord | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as RawUserRow | undefined;
    if (!row) return null;
    return {
      user: toAuthUser(row),
      passwordHash: row.password_hash,
      status: row.status,
    };
  }

  markUserLoggedIn(userId: string, now = Date.now()): AuthUser | null {
    this.db.prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?').run(now, now, userId);
    return this.findUserById(userId)?.user ?? null;
  }

  createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: number;
    userAgent?: string | null;
    expectedPasswordHash?: string;
    now?: number;
  }): string | null {
    const now = input.now ?? Date.now();
    const sessionId = randomUUID();
    const tx = this.db.transaction((): string | null => {
      if (input.expectedPasswordHash !== undefined) {
        const row = this.db
          .prepare('SELECT password_hash, status FROM users WHERE id = ?')
          .get(input.userId) as { password_hash: string; status: string } | undefined;
        if (!row || row.status !== 'ACTIVE' || row.password_hash !== input.expectedPasswordHash) {
          return null;
        }
      }
      this.db
        .prepare(
          `INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at, revoked_at, user_agent)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(sessionId, input.userId, input.tokenHash, now, input.expiresAt, now, input.userAgent?.slice(0, 200) ?? null);
      return sessionId;
    });
    return tx.immediate();
  }

  findActiveSessionByTokenHash(tokenHash: string, now = Date.now()): StoredSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT s.id AS session_id, s.expires_at, s.revoked_at,
                u.id, u.username, u.email, u.phone, u.password_hash, u.status, u.created_at, u.last_login_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as (RawUserRow & { session_id: string; expires_at: number; revoked_at: number | null }) | undefined;

    if (!row || row.revoked_at !== null || row.expires_at <= now || row.status !== 'ACTIVE') {
      return null;
    }
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now, row.session_id);
    return {
      sessionId: row.session_id,
      user: toAuthUser(row),
      expiresAt: row.expires_at,
    };
  }

  revokeSessionByTokenHash(tokenHash: string, now = Date.now()): boolean {
    const res = this.db
      .prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
      .run(now, tokenHash);
    return res.changes > 0;
  }

  rotatePasswordAndReplaceSessions(input: {
    userId: string;
    sessionId: string;
    expectedPasswordHash: string;
    newPasswordHash: string;
    newTokenHash: string;
    expiresAt: number;
    userAgent?: string | null;
    now?: number;
  }): string | null {
    const now = input.now ?? Date.now();
    const newSessionId = randomUUID();
    const tx = this.db.transaction((): string | null => {
      const userRow = this.db
        .prepare('SELECT password_hash, status FROM users WHERE id = ?')
        .get(input.userId) as { password_hash: string; status: string } | undefined;
      const sessRow = this.db
        .prepare('SELECT revoked_at, expires_at FROM sessions WHERE id = ? AND user_id = ?')
        .get(input.sessionId, input.userId) as { revoked_at: number | null; expires_at: number } | undefined;
      if (
        !userRow ||
        userRow.status !== 'ACTIVE' ||
        userRow.password_hash !== input.expectedPasswordHash ||
        !sessRow ||
        sessRow.revoked_at !== null ||
        sessRow.expires_at <= now
      ) {
        return null;
      }
      this.db
        .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .run(input.newPasswordHash, now, input.userId);
      this.db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(now, input.userId);
      this.db
        .prepare(
          `INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at, revoked_at, user_agent)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(newSessionId, input.userId, input.newTokenHash, now, input.expiresAt, now, input.userAgent?.slice(0, 200) ?? null);
      return newSessionId;
    });
    return tx.immediate();
  }

  pruneExpiredSessions(now = Date.now()): number {
    const cutoff = now - 7 * 24 * 60 * 60 * 1000;
    const res = this.db
      .prepare('DELETE FROM sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)')
      .run(now, cutoff);
    return res.changes;
  }

  recordAudit(entry: {
    userId?: string | null;
    event: string;
    identifierMasked?: string | null;
    ip?: string | null;
    ok: boolean;
    reason?: string | null;
    now?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO auth_audit_logs (user_id, event, identifier_masked, ip, ok, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.userId ?? null,
        entry.event,
        entry.identifierMasked ?? null,
        entry.ip ?? null,
        entry.ok ? 1 : 0,
        entry.reason ?? null,
        entry.now ?? Date.now(),
      );
  }

  close(): void {
    this.db.close();
  }
}
