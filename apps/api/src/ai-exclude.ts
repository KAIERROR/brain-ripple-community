import { sql } from 'kysely';

import { aiExcludeDefaults, isAiExcluded } from '@brain-ripple/contracts/kb';
import type { KbChange } from '@brain-ripple/contracts/kb';

import type { DbTransaction } from './db.ts';

/** The admin's additions (tenant_settings.ai_exclude); [] when the workspace has no settings row yet. */
export async function customExcludes(tx: DbTransaction, tenantId: string) {
  return (await sql<{ ai_exclude: string[] }>`select ai_exclude from tenant_settings where tenant_id = ${tenantId}`
    .execute(tx)).rows.at(0)?.ai_exclude ?? [];
}

/** Every pattern in force: the defaults, then the admin's additions. Read in the caller's transaction (app role). */
export async function excludePatterns(tx: DbTransaction, tenantId: string): Promise<string[]> {
  return [...aiExcludeDefaults, ...await customExcludes(tx, tenantId)];
}

/**
 * Keeps ids whose rows are visible in the caller's transaction and whose paths are not excluded (order kept).
 * `tx` reads kb_docs as the app or knowledge role. `patterns` defaults to the tenant's list in that transaction.
 */
export async function withoutExcludedDocs(tx: DbTransaction, tenantId: string, ids: readonly string[],
  patterns?: readonly string[]) {
  if (ids.length === 0) return [];
  const list = patterns ?? await excludePatterns(tx, tenantId);
  const rows = (await sql<{ id: string; path: string }>`select id, path from kb_docs
    where tenant_id = ${tenantId} and id = any(${[...ids]}::text[])`.execute(tx)).rows;
  const visible = new Set(rows.filter((row) => !isAiExcluded(row.path, list)).map((row) => row.id));
  return ids.filter((id) => visible.has(id));
}

/**
 * The service side of the sync: whatever an older or modified Bridge sends, a matching file is never stored.
 * An upsert to an excluded path becomes a delete (it may have been indexed before the pattern was added); a rename
 * to an excluded path deletes the old one; a rename from an excluded path is a plain upsert.
 */
export function filterSyncChanges(changes: readonly KbChange[], patterns: readonly string[]): KbChange[] {
  return changes.map((change): KbChange => {
    if (change.op === 'delete') return change;
    if (isAiExcluded(change.path, patterns)) {
      return { op: 'delete', path: change.op === 'rename' ? change.from : change.path };
    }
    if (change.op === 'rename' && isAiExcluded(change.from, patterns)) {
      return { op: 'upsert', path: change.path, content: change.content };
    }
    return change;
  });
}
