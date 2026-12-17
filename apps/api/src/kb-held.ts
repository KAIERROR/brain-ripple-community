import { sql } from 'kysely';

import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { Audit } from './audit-port.ts';
import type { DbTransaction } from './db.ts';

/** One audit row for each document this transaction has held (above its space's level ceiling): ids and the level, never
 *  a path or a title. The database sets the mark; this only writes down what it did, in the same transaction. */
export async function auditHeld(tx: DbTransaction, audit: Audit, tenantId: string, actorId: string | null) {
  const held = (await sql<{ doc_id: string; space_id: string; data_level: DataLevel }>`
    select doc_id, space_id, data_level from br_kb_newly_held() order by doc_id`.execute(tx)).rows;
  for (const doc of held) {
    await audit.record(tx, { tenantId, actorId, action: 'kb.doc_held', objectId: doc.doc_id,
      metadata: { space_id: doc.space_id, data_level: doc.data_level } });
  }
}
