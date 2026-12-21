import { sql } from 'kysely';
import type { DbSession, DbTransaction } from './db.ts';

/** Whether the channel is archived, for its members; for anyone else false, as if it were not there. */
export async function channelArchivedFor(tx: DbTransaction, session: DbSession, channelId: string) {
  return (await sql<{ archived: boolean }>`select archived from channels where tenant_id = ${session.tenantId}
    and id = ${channelId} and br_channel_role(tenant_id, id) is not null`.execute(tx)).rows.at(0)?.archived === true;
}
