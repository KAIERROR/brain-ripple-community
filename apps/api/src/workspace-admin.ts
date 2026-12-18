import { sql } from 'kysely';
import { soleAdminDuty } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import type { Audit } from './audit-port.ts';
import type { openDb } from './db.ts';
import { coreMemberIds, lockMembership, staffNoticePlain } from './members.ts';
import { tierNames } from './tier-names.ts';

export class WorkspaceAdminRefused extends Error {}

export async function setWorkspaceAdmin(db: ReturnType<typeof openDb>, audit: Audit, tenantId: string, userId: string) {
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', '', true)`.execute(tx);
    await lockMembership(tx, tenantId);
    const member = (await sql<{ tier: Tier; name: string }>`select t.tier, u.name from member_tiers t
      join "member" m on m."organizationId" = t.tenant_id and m."userId" = t.user_id
      join "user" u on u.id = t.user_id
      where t.tenant_id = ${tenantId} and t.user_id = ${userId}`.execute(tx)).rows.at(0);
    if (!member) throw new WorkspaceAdminRefused('Not a member of ' + tenantId + ': ' + userId);
    if (member.tier === 'guest') throw new WorkspaceAdminRefused('A guest never becomes the admin.');
    const from = (await sql<{ admin_user_id: string | null }>`select admin_user_id from tenant_settings
      where tenant_id = ${tenantId} for update`.execute(tx)).rows.at(0)?.admin_user_id ?? null;
    if (from === userId) return { from, to: userId, changed: false };
    if (member.tier !== 'core') {
      await sql`update member_tiers set tier = 'core', updated_by = null, updated_at = clock_timestamp()
        where tenant_id = ${tenantId} and user_id = ${userId}`.execute(tx);
      await audit.record(tx, { tenantId, actorId: null, action: 'member.tier_changed', objectId: userId,
        metadata: { before: member.tier, after: 'core' } });
      await sql`insert into authz_sync (tenant_id, object_type, object_id) values (${tenantId}, 'tenant', ${tenantId})
        on conflict (tenant_id, object_type, object_id) do update set version = authz_sync.version + 1, updated_at = now()`
        .execute(tx);
    }
    await sql`insert into tenant_settings as s (tenant_id, admin_user_id) values (${tenantId}, ${userId})
      on conflict (tenant_id) do update set admin_user_id = excluded.admin_user_id, updated_at = now()`.execute(tx);
    await audit.record(tx, { tenantId, actorId: null, action: 'workspace.admin_transferred', objectId: tenantId,
      metadata: { from_user_id: from, to_user_id: userId, reason: 'bell_tech' } });
    await staffNoticePlain(tx, tenantId, [userId],
      'Bell Tech 依管理指令指定你為主要管理員，立即生效：' + soleAdminDuty((await tierNames(tx, tenantId)).core), '');
    await staffNoticePlain(tx, tenantId, (await coreMemberIds(tx)).filter((id) => id !== userId),
      `Bell Tech 依管理指令指定 ${member.name} 為主要管理員，立即生效。`, '');
    return { from, to: userId, changed: true };
  });
}
