import type Database from 'better-sqlite3';
import { accountIdSchema, DEFAULT_ACCOUNT_ID, type AccountId } from '../contracts/account.js';
import { Blocked, requireSafe } from '../core/contracts.js';

export const ACCOUNT_COLLECTION_SOURCES = ['dm', 'works', 'official_sync'] as const;
export type AccountCollectionSource = typeof ACCOUNT_COLLECTION_SOURCES[number];
export const MAX_COLLECTION_FAILURE_BACKOFF_MS = 600_000;

export interface AccountCollectionProgressRecord {
  accountId: AccountId;
  source: AccountCollectionSource;
  nextAt: number;
  lastSuccess: number | null;
  lastError: string | null;
  failures: number;
  elapsedMs: number | null;
  cursorJson: string;
  updatedAt: number | null;
}

export interface RecordCollectionSuccessInput {
  readonly intervalMs: number;
  readonly elapsedMs?: number | null | undefined;
  readonly cursorJson?: string | null | undefined;
  readonly now?: number | undefined;
}

export interface RecordCollectionFailureInput {
  readonly error: string;
  readonly intervalMs: number;
  readonly elapsedMs?: number | null | undefined;
  readonly cursorJson?: string | null | undefined;
  readonly deferred?: boolean | undefined;
  readonly noBackoff?: boolean | undefined;
  readonly maxBackoffMs?: number | undefined;
  readonly now?: number | undefined;
}

export interface RecordCollectionCancelledInput {
  readonly intervalMs: number;
  readonly elapsedMs?: number | null | undefined;
  readonly cursorJson?: string | null | undefined;
  readonly now?: number | undefined;
}

const TABLE = 'account_collection_progress';
const LEGACY_TABLE = 'collection_progress';
const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS account_collection_progress (
  account_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('dm', 'works', 'official_sync')),
  next_at INTEGER NOT NULL DEFAULT 0,
  last_success INTEGER,
  last_error TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER,
  cursor_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, source)
) STRICT;`;

const hasTable = (db: Database.Database, name: string): boolean =>
  Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name));

const isValidSource = (value: unknown): value is AccountCollectionSource =>
  value === 'dm' || value === 'works' || value === 'official_sync';

function assertAccountAndSource(accountId: AccountId, source: AccountCollectionSource): void {
  requireSafe(accountIdSchema.safeParse(accountId).success, 'INVALID_ACCOUNT_ID');
  requireSafe(isValidSource(source), 'INVALID_COLLECTION_SOURCE');
}

function toSafeInt(value: number): number {
  if (!Number.isFinite(value)) throw new Blocked('INVALID_COLLECTION_TIMESTAMP');
  return Math.trunc(value);
}

function toOptionalDuration(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.trunc(value));
}

interface ProgressRow {
  account_id: string;
  source: string;
  next_at: number;
  last_success: number | null;
  last_error: string | null;
  failures: number;
  elapsed_ms: number | null;
  cursor_json: string;
  updated_at: number;
}

interface LegacyProgressRow {
  source: string;
  next_at: number;
  last_success: number | null;
  last_error: string | null;
  failures: number;
  elapsed_ms: number | null;
  cursor_json: string;
}

/** 多账号惰性采集进度存储：只读不建表，写入事务内建表，主号无新行时只读回退旧 collection_progress。 */
export class AccountCollectionProgressStore {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  private mapRow(row: ProgressRow): AccountCollectionProgressRecord {
    return {
      accountId: row.account_id,
      source: row.source as AccountCollectionSource,
      nextAt: row.next_at,
      lastSuccess: row.last_success,
      lastError: row.last_error,
      failures: row.failures,
      elapsedMs: row.elapsed_ms,
      cursorJson: row.cursor_json,
      updatedAt: row.updated_at,
    };
  }

  private mapLegacyRow(row: LegacyProgressRow): AccountCollectionProgressRecord | null {
    if (!isValidSource(row.source)) return null;
    return {
      accountId: DEFAULT_ACCOUNT_ID,
      source: row.source,
      nextAt: row.next_at,
      lastSuccess: row.last_success,
      lastError: row.last_error,
      failures: row.failures,
      elapsedMs: row.elapsed_ms,
      cursorJson: row.cursor_json,
      updatedAt: null,
    };
  }

  private readLegacyBySource(source: AccountCollectionSource): AccountCollectionProgressRecord | null {
    if ((source !== 'dm' && source !== 'works') || !hasTable(this.db, LEGACY_TABLE)) return null;
    const row = this.db.prepare(
      'SELECT source, next_at, last_success, last_error, failures, elapsed_ms, cursor_json FROM collection_progress WHERE source=?',
    ).get(source) as LegacyProgressRow | undefined;
    return row ? this.mapLegacyRow(row) : null;
  }

  private readLegacyAll(): AccountCollectionProgressRecord[] {
    if (!hasTable(this.db, LEGACY_TABLE)) return [];
    const rows = this.db.prepare(
      'SELECT source, next_at, last_success, last_error, failures, elapsed_ms, cursor_json FROM collection_progress ORDER BY source',
    ).all() as LegacyProgressRow[];
    return rows.map(row => this.mapLegacyRow(row)).filter((item): item is AccountCollectionProgressRecord => item !== null);
  }

  private readExistingForWrite(accountId: AccountId, source: AccountCollectionSource): AccountCollectionProgressRecord | null {
    const row = this.db.prepare(
      `SELECT account_id, source, next_at, last_success, last_error, failures, elapsed_ms, cursor_json, updated_at
       FROM account_collection_progress WHERE account_id=? AND source=?`,
    ).get(accountId, source) as ProgressRow | undefined;
    if (row) return this.mapRow(row);
    return accountId === DEFAULT_ACCOUNT_ID ? this.readLegacyBySource(source) : null;
  }

  private upsertRecord(record: AccountCollectionProgressRecord): AccountCollectionProgressRecord {
    this.db.prepare(
      `INSERT INTO account_collection_progress
       (account_id, source, next_at, last_success, last_error, failures, elapsed_ms, cursor_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, source) DO UPDATE SET
         next_at=excluded.next_at,
         last_success=excluded.last_success,
         last_error=excluded.last_error,
         failures=excluded.failures,
         elapsed_ms=excluded.elapsed_ms,
         cursor_json=excluded.cursor_json,
         updated_at=excluded.updated_at`,
    ).run(
      record.accountId,
      record.source,
      record.nextAt,
      record.lastSuccess,
      record.lastError,
      record.failures,
      record.elapsedMs,
      record.cursorJson,
      record.updatedAt,
    );
    return record;
  }

  get(accountId: AccountId, source: AccountCollectionSource): AccountCollectionProgressRecord | null {
    assertAccountAndSource(accountId, source);
    if (hasTable(this.db, TABLE)) {
      const row = this.db.prepare(
        `SELECT account_id, source, next_at, last_success, last_error, failures, elapsed_ms, cursor_json, updated_at
         FROM account_collection_progress WHERE account_id=? AND source=?`,
      ).get(accountId, source) as ProgressRow | undefined;
      if (row) return this.mapRow(row);
    }
    return accountId === DEFAULT_ACCOUNT_ID ? this.readLegacyBySource(source) : null;
  }

  listByAccount(accountId: AccountId): AccountCollectionProgressRecord[] {
    requireSafe(accountIdSchema.safeParse(accountId).success, 'INVALID_ACCOUNT_ID');
    const result = hasTable(this.db, TABLE)
      ? (this.db.prepare(
          `SELECT account_id, source, next_at, last_success, last_error, failures, elapsed_ms, cursor_json, updated_at
           FROM account_collection_progress WHERE account_id=? ORDER BY source`,
        ).all(accountId) as ProgressRow[]).map(row => this.mapRow(row))
      : [];
    if (accountId === DEFAULT_ACCOUNT_ID) {
      const present = new Set(result.map(item => item.source));
      for (const legacy of this.readLegacyAll()) {
        if (!present.has(legacy.source)) result.push(legacy);
      }
      result.sort((a, b) => a.source.localeCompare(b.source));
    }
    return result;
  }

  listAll(): AccountCollectionProgressRecord[] {
    const result = hasTable(this.db, TABLE)
      ? (this.db.prepare(
          `SELECT account_id, source, next_at, last_success, last_error, failures, elapsed_ms, cursor_json, updated_at
           FROM account_collection_progress ORDER BY account_id, source`,
        ).all() as ProgressRow[]).map(row => this.mapRow(row))
      : [];
    const defaultSources = new Set(result.filter(item => item.accountId === DEFAULT_ACCOUNT_ID).map(item => item.source));
    for (const legacy of this.readLegacyAll()) {
      if (!defaultSources.has(legacy.source)) result.push(legacy);
    }
    result.sort((a, b) => a.accountId.localeCompare(b.accountId) || a.source.localeCompare(b.source));
    return result;
  }

  recordSuccess(
    accountId: AccountId,
    source: AccountCollectionSource,
    input: RecordCollectionSuccessInput,
  ): AccountCollectionProgressRecord {
    assertAccountAndSource(accountId, source);
    const nowMs = toSafeInt(input.now ?? this.now());
    const intervalMs = Math.max(0, toSafeInt(input.intervalMs));
    const elapsedMs = toOptionalDuration(input.elapsedMs);
    return this.db.transaction(() => {
      this.db.exec(CREATE_TABLE_SQL);
      const prior = this.readExistingForWrite(accountId, source);
      return this.upsertRecord({
        accountId,
        source,
        nextAt: nowMs + intervalMs,
        lastSuccess: nowMs,
        lastError: null,
        failures: 0,
        elapsedMs,
        cursorJson: input.cursorJson ?? prior?.cursorJson ?? '{}',
        updatedAt: nowMs,
      });
    }).immediate();
  }

  recordFailure(
    accountId: AccountId,
    source: AccountCollectionSource,
    input: RecordCollectionFailureInput,
  ): AccountCollectionProgressRecord {
    assertAccountAndSource(accountId, source);
    const nowMs = toSafeInt(input.now ?? this.now());
    const intervalMs = Math.max(0, toSafeInt(input.intervalMs));
    const elapsedMs = toOptionalDuration(input.elapsedMs);
    const errorCode = input.error.trim() || 'OPERATION_FAILED_PRIVATE_DIAGNOSTICS';
    const maxBackoffMs = Math.max(0, toSafeInt(input.maxBackoffMs ?? MAX_COLLECTION_FAILURE_BACKOFF_MS));
    return this.db.transaction(() => {
      this.db.exec(CREATE_TABLE_SQL);
      const prior = this.readExistingForWrite(accountId, source);
      const prevFailures = prior?.failures ?? 0;
      const nextFailures = input.deferred ? prevFailures : prevFailures + 1;
      const baseInterval = intervalMs > 0 ? intervalMs : 1_000;
      const effectiveCap = Math.max(intervalMs, maxBackoffMs);
      const delay = input.deferred || input.noBackoff
        ? intervalMs
        : Math.min(effectiveCap, baseInterval * (2 ** Math.min(nextFailures, 10)));
      return this.upsertRecord({
        accountId,
        source,
        nextAt: nowMs + Math.trunc(delay),
        lastSuccess: prior?.lastSuccess ?? null,
        lastError: errorCode,
        failures: nextFailures,
        elapsedMs,
        cursorJson: input.cursorJson ?? prior?.cursorJson ?? '{}',
        updatedAt: nowMs,
      });
    }).immediate();
  }

  recordCancelled(
    accountId: AccountId,
    source: AccountCollectionSource,
    input: RecordCollectionCancelledInput,
  ): AccountCollectionProgressRecord {
    assertAccountAndSource(accountId, source);
    const nowMs = toSafeInt(input.now ?? this.now());
    const intervalMs = Math.max(0, toSafeInt(input.intervalMs));
    const elapsedMs = toOptionalDuration(input.elapsedMs);
    return this.db.transaction(() => {
      this.db.exec(CREATE_TABLE_SQL);
      const prior = this.readExistingForWrite(accountId, source);
      return this.upsertRecord({
        accountId,
        source,
        nextAt: nowMs + intervalMs,
        lastSuccess: prior?.lastSuccess ?? null,
        lastError: prior?.lastError ?? null,
        failures: prior?.failures ?? 0,
        elapsedMs,
        cursorJson: input.cursorJson ?? prior?.cursorJson ?? '{}',
        updatedAt: nowMs,
      });
    }).immediate();
  }

  updateCursor(
    accountId: AccountId,
    source: AccountCollectionSource,
    cursorJson: string,
    now?: number,
  ): AccountCollectionProgressRecord {
    assertAccountAndSource(accountId, source);
    const nowMs = toSafeInt(now ?? this.now());
    return this.db.transaction(() => {
      this.db.exec(CREATE_TABLE_SQL);
      const prior = this.readExistingForWrite(accountId, source);
      return this.upsertRecord({
        accountId,
        source,
        nextAt: prior?.nextAt ?? 0,
        lastSuccess: prior?.lastSuccess ?? null,
        lastError: prior?.lastError ?? null,
        failures: prior?.failures ?? 0,
        elapsedMs: prior?.elapsedMs ?? null,
        cursorJson,
        updatedAt: nowMs,
      });
    }).immediate();
  }
}
