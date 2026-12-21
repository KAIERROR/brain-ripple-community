import { sql } from 'kysely';
import type { Kysely } from 'kysely';

import type { Audit } from './audit-port.ts';
import { withSession } from './db.ts';
import type { Database, DbSession } from './db.ts';
import { retryDeadlockOnce } from './message-removal.ts';

// What a person decides about a document that a rename passed over (193).

/** The version and the time that br_kb_link_details gave for the document: what the person was looking at. */
export interface SeenRepairs { rev: number; seenAt: Date }
/** `closed` repairs are off the list; or the person has to look again; or the document is not one they may repair, which
 *  is the same answer as for one that is not there. */
export type ConfirmedRepairs = { status: 'confirmed'; closed: number } | { status: 'changed' | 'behind' | 'not_found' };

/** The person says that the text is right as it is. The repairs they saw are closed and the record of it is written in one
 *  transaction, so neither is there without the other. Changes no text. */
export function confirmLinkRepairs(db: Kysely<Database>, audit: Audit, session: DbSession, docId: string,
  { rev, seenAt }: SeenRepairs): Promise<ConfirmedRepairs> {
  return retryDeadlockOnce(() => withSession(db, session, async (tx): Promise<ConfirmedRepairs> => {
    const said = (await sql<{ answer: 'confirmed' | 'changed' | 'behind'; closed: number }>`select answer, closed
      from br_kb_link_confirm(${docId}, ${rev}, ${seenAt})`.execute(tx)).rows.at(0);
    if (!said) return { status: 'not_found' };
    if (said.answer !== 'confirmed') return { status: said.answer };
    if (said.closed > 0) await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId,
      action: 'kb.link_repairs_confirmed', objectId: docId, metadata: { closed_repair_count: said.closed } });
    return { status: 'confirmed', closed: said.closed };
  }));
}
