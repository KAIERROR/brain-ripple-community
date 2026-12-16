import { sql } from 'kysely';
import type { Audit } from './audit-port.ts';
import type { DbTransaction, openDb } from './db.ts';

export const externalServiceNames = ['web_search'] as const;
export type ExternalServiceName = (typeof externalServiceNames)[number];
export interface ExternalServices { web_search: boolean }

/** The workspace's switches (no row: everything off). Any transaction with app.tenant_id set. */
export async function externalServices(tx: DbTransaction, tenantId: string): Promise<ExternalServices> {
  const row = (await sql<{ web_search: boolean }>`select web_search from tenant_external_services
    where tenant_id = ${tenantId}`.execute(tx)).rows.at(0);
  return { web_search: row?.web_search ?? false };
}

export async function setExternalService(db: ReturnType<typeof openDb>, audit: Audit, tenantId: string,
  service: ExternalServiceName, enabled: boolean) {
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', '', true)`.execute(tx);
    // Lock the workspace row, not the switch row: before the first change there is no switch row to lock, and two
    // commands at once would both read "off" and both audit. "no key update" leaves other inserts that point at the
    // workspace unblocked.
    const tenant = (await sql<{ id: string }>`select id from tenants where id = ${tenantId} for no key update`
      .execute(tx)).rows.at(0);
    if (!tenant) throw new ExternalServiceRefused('No such workspace: ' + tenantId);
    const before = (await sql<{ web_search: boolean }>`select web_search from tenant_external_services
      where tenant_id = ${tenantId}`.execute(tx)).rows.at(0)?.web_search ?? false;
    if (before === enabled) return { changed: false, enabled };
    await sql`insert into tenant_external_services (tenant_id, web_search, updated_at) values (${tenantId}, ${enabled}, now())
      on conflict (tenant_id) do update set web_search = excluded.web_search, updated_at = now()`.execute(tx);
    await audit.record(tx, { tenantId, actorId: null, action: 'tenant.external_service_changed', objectId: tenantId,
      metadata: { service, enabled, by: 'bell_tech' } });
    return { changed: true, enabled };
  });
}

export class ExternalServiceRefused extends Error {}

export async function mayHoldWebSearch(tx: DbTransaction, task: {
  tenant_id: string; created_at: Date; data_level: string; claimed_local?: boolean; ceiling: string;
}): Promise<boolean> {
  if (task.data_level === 'secret' || task.claimed_local || task.ceiling === 'A0') return false;
  const row = (await sql<{ web_search: boolean; changed: boolean }>`select web_search, updated_at >= ${task.created_at} as changed
    from tenant_external_services where tenant_id = ${task.tenant_id}`.execute(tx)).rows.at(0);
  return !!row && (row.web_search || row.changed);
}
