import type Database from 'better-sqlite3';
import {
  accountIdSchema, DEFAULT_ACCOUNT_ID, DOUYIN_PLATFORM_ID, isWebBrowserPlatform,
  type AccountId, type AccountSummary,
} from '../contracts/account.js';
import { collectionSchema } from '../contracts/automation.js';
import { Blocked, requireSafe } from '../core/contracts.js';

export type ResourceTier = 'RESIDENT' | 'ROTATING';
export const DEFAULT_MAX_IDLE_MS = 180_000;
export const MIN_RESOURCE_IDLE_MS = 90_000;
export const MAX_RESOURCE_IDLE_MS = 3_600_000;
export const RESIDENT_AUTO_THRESHOLD = 3;

export interface AccountResourceTierRecord {
  accountId: AccountId;
  tier: ResourceTier;
  maxIdleMs: number;
  updatedAt: number | null;
}

const TABLE = 'account_resource_tier';
const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS account_resource_tier (
  account_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK(tier IN ('RESIDENT', 'ROTATING')),
  max_idle_ms INTEGER NOT NULL DEFAULT 180000 CHECK(max_idle_ms >= 90000 AND max_idle_ms <= 3600000),
  updated_at INTEGER NOT NULL
) STRICT;`;

const isValidTier = (value: unknown): value is ResourceTier => value === 'RESIDENT' || value === 'ROTATING';
const hasTable = (db: Database.Database, name: string) =>
  Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name));

export function isWebBrowserAccount(account: Pick<AccountSummary, 'platform' | 'connector'>): boolean {
  return (account.platform === DOUYIN_PLATFORM_ID && account.connector === DOUYIN_PLATFORM_ID)
    || (isWebBrowserPlatform(account.platform) && account.connector === account.platform);
}

/** 判定指定账号在 SQLite 中是否存在未收口外发意图或人工未保存草稿。 */
export function hasAccountPendingSendOrDraft(db: Database.Database, accountId: AccountId, kind: 'intent' | 'draft'): boolean {
  if (kind === 'intent') {
    if (db.prepare("SELECT 1 FROM send_intents i JOIN inbound_events e ON e.id=i.event_id WHERE e.account_id=? AND i.status='INTENT_RECORDED' LIMIT 1").get(accountId)) return true;
    return hasTable(db, 'human_reply_turns') && Boolean(
      db.prepare("SELECT 1 FROM human_reply_turns t JOIN inbound_events e ON e.id=t.event_id WHERE e.account_id=? AND t.status='INTENT_RECORDED' LIMIT 1").get(accountId));
  }
  return hasTable(db, 'human_reply_drafts') && Boolean(
    db.prepare('SELECT 1 FROM human_reply_drafts d JOIN inbound_events e ON e.id=d.event_id WHERE e.account_id=? AND length(trim(d.text))>0 LIMIT 1').get(accountId));
}

/** 从 schema4 账号采集配置表安全读取采集设定（缺行返回 null）。 */
export function readAccountCollectionConfig(db: Database.Database, accountId: AccountId) {
  if (!hasTable(db, 'account_collection_config')) return null;
  const row = db.prepare('SELECT collection_json FROM account_collection_config WHERE account_id=?').pluck().get(accountId) as string | undefined;
  if (!row) return null;
  const raw: unknown = JSON.parse(row);
  return raw === null ? null : collectionSchema.parse(raw);
}

/** 根据活跃网页账号数量、显式覆盖配置与高频采集名单计算最终资源等级（<=3 全常驻，>3 优先主号、显式覆盖与高频账号，默认常驻不超 3 个）。 */
export function resolveEffectiveResourceTiers(
  accounts: readonly AccountSummary[], overrides: ReadonlyMap<AccountId, ResourceTier>,
  highFrequencyIds?: ReadonlySet<AccountId>,
): Map<AccountId, ResourceTier> {
  const activeWeb = accounts.filter(account => account.status === 'ACTIVE' && isWebBrowserAccount(account));
  const resolved = new Map<AccountId, ResourceTier>();
  if (activeWeb.length <= RESIDENT_AUTO_THRESHOLD) {
    for (const account of activeWeb) resolved.set(account.id, 'RESIDENT');
    return resolved;
  }
  let residentCount = 0;
  for (const account of activeWeb) {
    if (account.id !== DEFAULT_ACCOUNT_ID) continue;
    resolved.set(account.id, 'RESIDENT');
    residentCount++;
  }
  for (const account of activeWeb) {
    if (resolved.has(account.id)) continue;
    const override = overrides.get(account.id);
    if (!override) continue;
    resolved.set(account.id, override);
    if (override === 'RESIDENT') residentCount++;
  }
  if (highFrequencyIds?.size) {
    for (const account of activeWeb) {
      if (resolved.has(account.id) || !highFrequencyIds.has(account.id) || residentCount >= RESIDENT_AUTO_THRESHOLD) continue;
      resolved.set(account.id, 'RESIDENT');
      residentCount++;
    }
  }
  for (const account of activeWeb) {
    if (resolved.has(account.id)) continue;
    resolved.set(account.id, residentCount < RESIDENT_AUTO_THRESHOLD ? (residentCount++, 'RESIDENT') : 'ROTATING');
  }
  return resolved;
}

interface TierRow { account_id: string; tier: string; max_idle_ms: number; updated_at: number }

/** 账号资源等级惰性持久化存储；只读查询缺表不建表，写入事务内建表并校验参数。 */
export class ResourceTierStore {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  private toRecord(row: TierRow): AccountResourceTierRecord {
    return {
      accountId: row.account_id, tier: isValidTier(row.tier) ? row.tier : 'ROTATING',
      maxIdleMs: row.max_idle_ms, updatedAt: row.updated_at,
    };
  }

  get(accountId: AccountId): AccountResourceTierRecord | null {
    requireSafe(accountIdSchema.safeParse(accountId).success, 'INVALID_ACCOUNT_ID');
    if (!hasTable(this.db, TABLE)) return null;
    const row = this.db.prepare('SELECT account_id, tier, max_idle_ms, updated_at FROM account_resource_tier WHERE account_id=?')
      .get(accountId) as TierRow | undefined;
    return row ? this.toRecord(row) : null;
  }

  list(): AccountResourceTierRecord[] {
    if (!hasTable(this.db, TABLE)) return [];
    const rows = this.db.prepare('SELECT account_id, tier, max_idle_ms, updated_at FROM account_resource_tier ORDER BY account_id').all() as TierRow[];
    return rows.map(row => this.toRecord(row));
  }

  save(accountId: AccountId, input: { tier: ResourceTier; maxIdleMs?: number | undefined }): AccountResourceTierRecord {
    requireSafe(accountIdSchema.safeParse(accountId).success, 'INVALID_ACCOUNT_ID');
    requireSafe(isValidTier(input.tier), 'INVALID_RESOURCE_TIER');
    const maxIdleMs = input.maxIdleMs ?? DEFAULT_MAX_IDLE_MS;
    if (!Number.isSafeInteger(maxIdleMs) || maxIdleMs < MIN_RESOURCE_IDLE_MS || maxIdleMs > MAX_RESOURCE_IDLE_MS) {
      throw new Blocked('INVALID_RESOURCE_MAX_IDLE_MS');
    }
    const updatedAt = this.now();
    this.db.transaction(() => {
      this.db.exec(CREATE_TABLE_SQL);
      this.db.prepare(
        `INSERT INTO account_resource_tier (account_id, tier, max_idle_ms, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           tier=excluded.tier, max_idle_ms=excluded.max_idle_ms, updated_at=excluded.updated_at`,
      ).run(accountId, input.tier, maxIdleMs, updatedAt);
    }).immediate();
    return { accountId, tier: input.tier, maxIdleMs, updatedAt };
  }
}
