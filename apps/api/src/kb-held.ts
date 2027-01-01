import { sql } from 'kysely';

import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { Audit } from './audit-port.ts';
import type { DbTransaction } from './db.ts';

type AllowanceEnd = 'level_raised' | 'space_changed' | 'owner_changed' | 'owner_tier_lowered' | 'owner_left';

/** One audit row for each document this transaction has held (above its space's level ceiling): ids and the level, never
 *  a path or a title. And one for each space whose owner this transaction left without what the workspace admin had
 *  confirmed for them: how many documents and why, never which. The database does both; this only writes them down, in the
 *  same transaction. */
export async function auditHeld(tx: DbTransaction, audit: Audit, tenantId: string, actorId: string | null) {
  const held = (await sql<{ doc_id: string; space_id: string; data_level: DataLevel }>`
    select doc_id, space_id, data_level from br_kb_newly_held() order by doc_id`.execute(tx)).rows;
  for (const doc of held) {
    await audit.record(tx, { tenantId, actorId, action: 'kb.doc_held', objectId: doc.doc_id,
      metadata: { space_id: doc.space_id, data_level: doc.data_level } });
  }
  const ended = (await sql<{ space_id: string; reason: AllowanceEnd; doc_count: number }>`
    select space_id, reason, doc_count from br_kb_newly_ended_allowances() order by space_id, reason`.execute(tx)).rows;
  for (const { space_id, reason, doc_count } of ended) {
    await audit.record(tx, { tenantId, actorId, action: 'kb.owner_allowance_ended', objectId: space_id,
      metadata: { space_id, reason, doc_count } });
  }
}

