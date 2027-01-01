// Read records for knowledge base text: passages (with the claim, or as search results) and full documents.
// One record per document and delivery; a later delivery is recorded again.
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { Audit } from './audit-port.ts';
import type { DbTransaction } from './db.ts';

/** A document in the delivery, with at least one passage or in full. */
export interface DeliveredDoc { id: string; data_level: DataLevel }

/**
 * Give each document once. Ids and level only: never the title, section, passage, search words, count or score. Call
 * it last in the transaction that hands the passages out: its audit lock must not be held across a permission call,
 * and a failure undoes the delivery.
 */
export async function recordPassagesDelivered(audit: Audit, tx: DbTransaction,
  task: { id: string; tenant_id: string; origin_user_id: string; agent_id: string }, via: 'claim' | 'search',
  docs: readonly DeliveredDoc[]) {
  for (const doc of docs) {
    await audit.record(tx, {
      tenantId: task.tenant_id, actorId: task.origin_user_id, action: 'kb.passages_delivered', objectId: doc.id,
      metadata: { data_level: doc.data_level, via, task_id: task.id, agent_id: task.agent_id },
    });
  }
}

/** One `kb.doc_opened` record for each full document of a claim. Call it last, as above. */
export async function recordDocsOpened(audit: Audit, tx: DbTransaction,
  task: { id: string; tenant_id: string; origin_user_id: string; agent_id: string }, docs: readonly DeliveredDoc[]) {
  for (const doc of new Map(docs.map((given) => [given.id, given])).values()) {
    await audit.record(tx, {
      tenantId: task.tenant_id, actorId: task.origin_user_id, action: 'kb.doc_opened', objectId: doc.id,
      metadata: { data_level: doc.data_level, via: 'agent', task_id: task.id, agent_id: task.agent_id },
    });
  }
}

