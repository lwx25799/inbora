import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { DEFAULT_ACCOUNT_ID, type AccountId, type AccountSummary } from '../contracts/account.js';
import { requireSafe } from '../core/contracts.js';

function hasTable(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(table));
}

function deleteFromIfExists(db: Database.Database, table: string, whereSql: string, ...params: unknown[]): void {
  if (!hasTable(db, table)) return;
  db.prepare(`DELETE FROM ${table} WHERE ${whereSql}`).run(...params);
}

/** Returns true when an account still holds an unconfirmed or unknown outbound send intent. */
export function hasUnresolvedAccountSends(db: Database.Database, accountId: AccountId): boolean {
  if (db.prepare(`SELECT 1 FROM send_intents i JOIN inbound_events e ON e.id=i.event_id
    WHERE e.account_id=? AND i.status IN ('INTENT_RECORDED','UNCERTAIN') LIMIT 1`).get(accountId)) {
    return true;
  }
  if (hasTable(db, 'human_reply_turns') && db.prepare(`SELECT 1 FROM human_reply_turns t
    JOIN inbound_events e ON e.id=t.event_id
    WHERE e.account_id=? AND t.status IN ('INTENT_RECORDED','UNCERTAIN') LIMIT 1`).get(accountId)) {
    return true;
  }
  if (db.prepare(`SELECT 1 FROM audit_events i JOIN inbound_events e ON e.id=json_extract(i.detail_redacted,'$.eventId')
    WHERE e.account_id=? AND i.event_type='MANUAL_RETRY_INTENT'
      AND NOT EXISTS (SELECT 1 FROM audit_events r WHERE r.event_type='MANUAL_RETRY_RECEIPT' AND r.entity_id=i.id)
    LIMIT 1`).get(accountId)) {
    return true;
  }
  return false;
}

function purgeOrphanedGrants(db: Database.Database, grantVersions: number[]): void {
  if (!grantVersions.length || !hasTable(db, 'automation_grants')) return;
  const stillBound = (version: number): boolean => {
    if (hasTable(db, 'account_grant_bindings')
      && db.prepare('SELECT 1 FROM account_grant_bindings WHERE grant_version=? LIMIT 1').get(version)) return true;
    if (hasTable(db, 'policy_commands')
      && db.prepare('SELECT 1 FROM policy_commands WHERE grant_version=? LIMIT 1').get(version)) return true;
    if (hasTable(db, 'assistant_sessions')
      && db.prepare('SELECT 1 FROM assistant_sessions WHERE grant_version=? LIMIT 1').get(version)) return true;
    if (hasTable(db, 'assistant_commands')
      && db.prepare('SELECT 1 FROM assistant_commands WHERE grant_version=? LIMIT 1').get(version)) return true;
    if (hasTable(db, 'assistant_operations')
      && db.prepare('SELECT 1 FROM assistant_operations WHERE grant_version=? LIMIT 1').get(version)) return true;
    return false;
  };
  for (const version of grantVersions) {
    if (stillBound(version)) continue;
    deleteFromIfExists(db, 'grant_reservations', 'grant_version=?', version);
    db.prepare('DELETE FROM automation_grants WHERE version=?').run(version);
  }
}

const DESKTOP_PARENT_PERMISSIONS = ['READ', 'EDIT', 'APPROVE', 'SEND', 'CONTROL'] as const;

function isLiveDesktopParentSession(
  db: Database.Database,
  operatorId: string,
  nowMs: number,
): boolean {
  if (hasTable(db, 'assistant_sessions')
    && db.prepare('SELECT 1 FROM assistant_sessions WHERE operator_id=? LIMIT 1').get(operatorId)) {
    return false;
  }
  if (!hasTable(db, 'operator_sessions')) return false;
  const row = db.prepare('SELECT permissions, expires_at FROM operator_sessions WHERE id=?')
    .get(operatorId) as { permissions: string; expires_at: number } | undefined;
  if (!row || row.expires_at <= nowMs) return false;
  try {
    const perms = JSON.parse(row.permissions) as unknown;
    return Array.isArray(perms) && DESKTOP_PARENT_PERMISSIONS.every(p => perms.includes(p));
  } catch {
    return false;
  }
}

function purgeOrphanedOperatorSessions(db: Database.Database, accountId: AccountId, nowMs: number): void {
  if (!hasTable(db, 'account_operator_sessions')) return;
  const operatorIds = db.prepare('SELECT operator_id FROM account_operator_sessions WHERE account_id=?')
    .pluck().all(accountId) as string[];
  for (const operatorId of operatorIds) {
    if (accountId === DEFAULT_ACCOUNT_ID && isLiveDesktopParentSession(db, operatorId, nowMs)) {
      continue;
    }
    db.prepare('DELETE FROM account_operator_sessions WHERE operator_id=? AND account_id=?').run(operatorId, accountId);
    if (db.prepare('SELECT 1 FROM account_operator_sessions WHERE operator_id=? LIMIT 1').get(operatorId)) continue;
    deleteFromIfExists(db, 'assistant_sessions', 'operator_id=?', operatorId);
    deleteFromIfExists(db, 'operator_sessions', 'id=?', operatorId);
  }
}

function purgeKnowledgeRows(db: Database.Database, accountId: AccountId): void {
  if (hasTable(db, 'k_knowledge') && hasTable(db, 'k_chunks')) {
    const chunkSubquery = 'SELECT c.id FROM k_chunks c JOIN k_knowledge k ON k.id=c.entry_id WHERE k.account_id=?';
    deleteFromIfExists(db, 'k_chunk_vectors', `chunk_id IN (${chunkSubquery})`, accountId);
    deleteFromIfExists(db, 'k_search', `chunk_id IN (${chunkSubquery})`, accountId);
    deleteFromIfExists(db, 'k_terms', `chunk_id IN (${chunkSubquery})`, accountId);
    db.prepare('DELETE FROM k_chunks WHERE entry_id IN (SELECT id FROM k_knowledge WHERE account_id=?)').run(accountId);
    deleteFromIfExists(db, 'k_generation_contexts',
      "kind='KNOWLEDGE' AND entity_id IN (SELECT id FROM k_knowledge WHERE account_id=?)", accountId);
    db.prepare('DELETE FROM k_knowledge WHERE account_id=?').run(accountId);
  }
  if (hasTable(db, 'k_personas')) {
    deleteFromIfExists(db, 'k_generation_contexts',
      "kind='PERSONA' AND entity_id IN (SELECT id FROM k_personas WHERE account_id=?)", accountId);
    db.prepare('DELETE FROM k_personas WHERE account_id=?').run(accountId);
  }
  if (hasTable(db, 'k_sample_sources') && hasTable(db, 'k_samples') && hasTable(db, 'k_sources')) {
    db.prepare(`DELETE FROM k_sample_sources WHERE sample_id IN (SELECT id FROM k_samples WHERE account_id=?)
      OR source_id IN (SELECT id FROM k_sources WHERE account_id=?)`).run(accountId, accountId);
  }
  deleteFromIfExists(db, 'k_samples', 'account_id=?', accountId);
  deleteFromIfExists(db, 'k_sources', 'account_id=?', accountId);
  if (hasTable(db, 'k_learning_tasks')) {
    deleteFromIfExists(db, 'k_learning_batches',
      'task_id IN (SELECT id FROM k_learning_tasks WHERE account_id=?)', accountId);
    db.prepare('DELETE FROM k_learning_tasks WHERE account_id=?').run(accountId);
  }
  deleteFromIfExists(db, 'k_candidate_progress', 'account_id=?', accountId);
}

/** Physically removes all database rows belonging to one account inside an active immediate transaction. */
export function purgeAccountDatabaseRows(
  db: Database.Database,
  account: AccountSummary,
  nowIso: string,
  nowMs = Date.now(),
): { mediaFileNames: string[] } {
  const accountId = account.id;
  const mediaFileNames = hasTable(db, 'local_media_assets')
    ? (db.prepare('SELECT file_name FROM local_media_assets WHERE account_id=?').pluck().all(accountId) as string[])
    : [];

  const eventSubquery = 'SELECT id FROM inbound_events WHERE account_id=?';
  const commandSubquery = `SELECT command_id FROM manual_send_commands WHERE event_id IN (${eventSubquery})`;
  const draftSubquery = `SELECT id FROM reply_drafts WHERE event_id IN (${eventSubquery})`;
  const intentSubquery = `SELECT id FROM send_intents WHERE event_id IN (${eventSubquery})`;

  deleteFromIfExists(db, 'manual_send_inputs', `command_id IN (${commandSubquery})`, accountId);
  deleteFromIfExists(db, 'policy_commands', `command_id IN (${commandSubquery})`, accountId);
  deleteFromIfExists(db, 'assistant_commands', `command_id IN (${commandSubquery})`, accountId);
  deleteFromIfExists(db, 'client_approvals',
    `command_id IN (${commandSubquery}) OR draft_id IN (${draftSubquery})`, accountId, accountId);
  deleteFromIfExists(db, 'manual_send_commands', `event_id IN (${eventSubquery})`, accountId);

  deleteFromIfExists(db, 'verification_results', `intent_id IN (${intentSubquery})`, accountId);
  deleteFromIfExists(db, 'verification_jobs',
    `intent_id IN (${intentSubquery}) OR event_id IN (${eventSubquery})`, accountId, accountId);
  deleteFromIfExists(db, 'chat_delivery_links', `intent_id IN (${intentSubquery})`, accountId);
  deleteFromIfExists(db, 'delivery_receipts', `send_intent_id IN (${intentSubquery})`, accountId);
  deleteFromIfExists(db, 'send_intents', `event_id IN (${eventSubquery})`, accountId);

  deleteFromIfExists(db, 'draft_revisions', `draft_id IN (${draftSubquery})`, accountId);
  deleteFromIfExists(db, 'controlled_trials', `event_id IN (${eventSubquery})`, accountId);
  deleteFromIfExists(db, 'reply_drafts', `event_id IN (${eventSubquery})`, accountId);
  deleteFromIfExists(db, 'source_collisions', `event_id IN (${eventSubquery})`, accountId);
  deleteFromIfExists(db, 'ai_suggestions', `event_id IN (${eventSubquery})`, accountId);
  deleteFromIfExists(db, 'automation_jobs', `event_id IN (${eventSubquery})`, accountId);
  deleteFromIfExists(db, 'human_reply_turns', `event_id IN (${eventSubquery})`, accountId);
  deleteFromIfExists(db, 'human_reply_drafts', `event_id IN (${eventSubquery})`, accountId);
  deleteFromIfExists(db, 'assistant_operations', `event_id IN (${eventSubquery})`, accountId);
  db.prepare('DELETE FROM inbound_events WHERE account_id=?').run(accountId);

  for (const table of [
    'chat_messages', 'thread_ownership', 'legacy_target_aliases', 'account_pauses', 'account_cursors',
    'account_observations', 'account_channel_capabilities', 'account_client_state', 'account_collection_config',
    'account_audit_links', 'account_budget_ledger', 'account_model_routes', 'account_ai_features',
    'account_resource_tier', 'account_collection_progress', 'local_media_assets', 'reply_pipeline_settings', 'rhythm_account_state',
    'handoff_attributions', 'faq_suggestion_candidates',
  ] as const) {
    deleteFromIfExists(db, table, 'account_id=?', accountId);
  }
  deleteFromIfExists(db, 'account_knowledge_scopes', 'owner_account_id=?', accountId);

  purgeOrphanedOperatorSessions(db, accountId, nowMs);

  const grantVersions = hasTable(db, 'account_grant_bindings')
    ? (db.prepare('SELECT grant_version FROM account_grant_bindings WHERE account_id=?').pluck().all(accountId) as number[])
    : [];
  deleteFromIfExists(db, 'account_grant_bindings', 'account_id=?', accountId);
  purgeOrphanedGrants(db, grantVersions);

  purgeKnowledgeRows(db, accountId);

  if (accountId === DEFAULT_ACCOUNT_ID) {
    for (const table of [
      'observations', 'cursors', 'pauses', 'channel_capabilities',
      'automation_human_pauses', 'collection_progress', 'work_collection_progress',
      'discovered_works', 'discovered_conversations', 'collection_targets',
    ] as const) {
      if (hasTable(db, table)) db.prepare(`DELETE FROM ${table}`).run();
    }
    if (hasTable(db, 'client_state')) {
      db.prepare("UPDATE client_state SET paused=0, mode='DRAFT_ONLY' WHERE id=1").run();
    }
    if (hasTable(db, 'automation_state')) {
      db.prepare("UPDATE automation_state SET collection_json='null' WHERE id=1").run();
    }
  }

  requireSafe(db.prepare('DELETE FROM accounts WHERE id=?').run(accountId).changes === 1, 'ACCOUNT_NOT_FOUND');
  db.prepare('INSERT INTO audit_events VALUES (?,?,?,?,?)')
    .run(randomUUID(), nowIso, 'ACCOUNT_DELETED', accountId, JSON.stringify({ platform: account.platform }));
  requireSafe((db.pragma('foreign_key_check') as unknown[]).length === 0, 'ACCOUNT_DELETE_INTEGRITY_FAILED');
  return { mediaFileNames };
}
