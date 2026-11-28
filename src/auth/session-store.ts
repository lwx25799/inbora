import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { clearDeletedDpapiCache, clearDpapiCache, dpapiSecretCacheKey, dpapiWithEntropy, type DpapiCache } from '../app/credentials.js';
import { authUserIdSchema } from '../contracts/auth.js';
import { requireSafe } from '../core/contracts.js';

const AUTH_SESSION_ENTROPY = 'inbora:auth-session:v1';

const persistedSessionSchema = z
  .object({
    version: z.literal(1),
    serverUrl: z.string().min(1),
    accessToken: z.string().min(20).max(512),
    userId: authUserIdSchema,
    expiresAt: z.number().int().positive(),
  })
  .strict();

export type PersistedAuthSession = z.infer<typeof persistedSessionSchema>;

export interface SessionProtector {
  protect(plain: Buffer): Promise<Buffer>;
  unprotect(encrypted: Buffer, cache?: DpapiCache): Promise<Buffer>;
}

const windowsSessionProtector: SessionProtector = {
  protect: (plain) => dpapiWithEntropy(plain, 'Protect', AUTH_SESSION_ENTROPY),
  unprotect: (encrypted, cache) => dpapiWithEntropy(encrypted, 'Unprotect', AUTH_SESSION_ENTROPY, cache),
};

export class AuthSessionStore {
  private readonly filePath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    clientRoot: string,
    private readonly protector: SessionProtector = windowsSessionProtector,
  ) {
    this.filePath = join(resolve(clientRoot), 'auth-session.dpapi');
  }

  private sequence<T>(op: () => Promise<T>): Promise<T> {
    const task = this.queue.catch(() => {}).then(op);
    this.queue = task;
    return task;
  }

  load(): Promise<PersistedAuthSession | null> {
    return this.sequence(async () => {
      if (!existsSync(this.filePath)) return null;
      const stats = lstatSync(this.filePath);
      if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1 || stats.size === 0 || stats.size > 16_000) {
        return null;
      }
      const handle = openSync(this.filePath, 'r');
      let encrypted: Buffer | undefined;
      let plain: Buffer | undefined;
      try {
        const opened = fstatSync(handle);
        requireSafe(opened.dev === stats.dev && opened.ino === stats.ino && opened.size <= 16_000, 'AUTH_SESSION_READ_FAILED');
        encrypted = readFileSync(handle);
        plain = await this.protector.unprotect(encrypted, {
          cacheKey: dpapiSecretCacheKey(this.filePath),
          mtimeMs: opened.mtimeMs,
        });
        const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plain);
        return persistedSessionSchema.parse(JSON.parse(decoded));
      } catch {
        return null;
      } finally {
        plain?.fill(0);
        encrypted?.fill(0);
        closeSync(handle);
      }
    });
  }

  save(session: Omit<PersistedAuthSession, 'version'>): Promise<void> {
    return this.sequence(async () => {
      const validated = persistedSessionSchema.parse({ version: 1, ...session });
      const plain = Buffer.from(JSON.stringify(validated), 'utf8');
      let encrypted: Buffer | undefined;
      try {
        encrypted = await this.protector.protect(plain);
        mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
        await clearDpapiCache(this.filePath).catch(() => {});
        const tmp = `${this.filePath}.${randomUUID()}.tmp`;
        const handle = openSync(tmp, 'wx', 0o600);
        try {
          try {
            writeFileSync(handle, encrypted);
          } finally {
            closeSync(handle);
          }
          renameSync(tmp, this.filePath);
        } catch (err) {
          if (existsSync(tmp)) unlinkSync(tmp);
          throw err;
        }
      } finally {
        plain.fill(0);
        encrypted?.fill(0);
      }
    });
  }

  clear(): Promise<void> {
    return this.sequence(async () => {
      if (existsSync(this.filePath)) {
        const stats = lstatSync(this.filePath);
        requireSafe(stats.isFile() && !stats.isSymbolicLink() && stats.nlink === 1, 'AUTH_SESSION_CLEAR_FAILED');
        unlinkSync(this.filePath);
      }
      await clearDeletedDpapiCache(this.filePath).catch(() => {});
    });
  }
}
