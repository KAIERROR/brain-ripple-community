import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Audit } from './audit-port.ts';
import { asUser } from './db.ts';
import type { DbSession, DbTransaction } from './db.ts';

export interface StoppedDispatch { id: string; status: string }

/** Stops them as each task's asker, the card's origin: the database lets that person end a card, not who pressed stop. */
export async function stopDispatched(tx: DbTransaction, tenantId: string, tasks: readonly { id: string; origin_user_id: string }[]) {
  const stopped: StoppedDispatch[] = [];
  for (const asker of [...new Set(tasks.map((task) => task.origin_user_id))].sort()) {
    const ids = tasks.filter((task) => task.origin_user_id === asker).map((task) => task.id);
    await asUser(tx, asker, async () => {
      const rows = (await sql<StoppedDispatch>`with open as (select id, status from dispatch_cards where tenant_id = ${tenantId}
            and parent_task_id = any(${ids}::text[]) and origin_user_id = ${asker} and status not in ('done', 'stopped') order by id for update)
          update dispatch_cards c set status = 'stopped' from open where c.tenant_id = ${tenantId} and c.id = open.id
          returning c.id, open.status`.execute(tx)).rows;
      for (const row of rows) {
        await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note)
          values (${'dce_' + randomUUID()}, ${tenantId}, ${row.id}, 'stopped', 'user', ${asker}, '派出這張卡的工作已停止。')`.execute(tx);
      }
      stopped.push(...rows);
    });
  }
  return stopped;
}

export async function auditDispatchStopped(audit: Audit, tx: DbTransaction, session: DbSession, stopped: readonly StoppedDispatch[]) {
  for (const card of stopped) {
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dispatch.stopped', objectId: card.id,
      metadata: { status: card.status, upstream: true } });
  }
}
