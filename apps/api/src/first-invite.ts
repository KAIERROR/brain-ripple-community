import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Audit } from './audit-port.ts';
import type { DbTransaction, openDb } from './db.ts';
import { lockMembership } from './members.ts';

export class FirstInviteRefused extends Error {}

/** This invitation gives the whole company away, so it lasts 3 days (others: up to 30). Past that, run it again. */
const lastsDays = 3;
/** invitation.inviterId needs a "user" row. This one is nobody: no Google account can have a .invalid address, and it
 *  is never a member. The seed's default space is already created_by this id. */
const inviter = { id: 'usr_system', name: 'Bell Tech', email: 'system@brain-ripple.invalid' };

async function ensureInviter(tx: DbTransaction) {
  await sql`insert into "user" (id, name, email, "emailVerified")
    values (${inviter.id}, ${inviter.name}, ${inviter.email}, false) on conflict do nothing`.execute(tx);
  // A row someone else left under this id is never taken over: it could belong to a person who can sign in. Every
  // member of any company has a member_tiers row; "member" itself is only read one company at a time (security E-3).
  const { rows } = await sql`select 1 from "user" u where u.id = ${inviter.id} and u.email = ${inviter.email}
    and not u."emailVerified"
    and not exists (select from "account" a where a."userId" = u.id)
    and not exists (select from "session" s where s."userId" = u.id)
    and not exists (select from member_tiers t where t.user_id = u.id)`.execute(tx);
  if (!rows.length) {
    throw new FirstInviteRefused(`資料庫裡的 ${inviter.id} 不是這個指令建的系統使用者（email、驗證狀態、登入紀錄或成員資格不符）。沒有寫入任何東西，請先查清楚。`);
  }
}

export async function createFirstInvite(db: ReturnType<typeof openDb>, audit: Audit, tenantId: string,
  input: { email: string; replace: boolean }) {
  const email = input.email.toLowerCase();
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', '', true)`.execute(tx);
    await lockMembership(tx, tenantId);
    const company = (await sql<{ members: number; admin: string | null }>`select
        (select count(*)::int from "member" m where m."organizationId" = o.id) as members,
        (select s.admin_user_id from tenant_settings s where s.tenant_id = o.id) as admin
      from "organization" o where o.id = ${tenantId}`.execute(tx)).rows.at(0);
    if (!company) throw new FirstInviteRefused('資料庫裡沒有這個工作區：' + tenantId + '。先完成一次部署（migration 和 seed）。');
    if (company.members > 0 || company.admin) {
      throw new FirstInviteRefused('工作區已經有成員或管理員，第一張邀請不能再用。請由管理員從 App 裡邀請。');
    }
    const last = (await sql<{ id: string; email: string; status: string; expires_at: Date; open: boolean; used: boolean }>`
      select i.id, i.email, i.status, i."expiresAt" as expires_at, f.used_at is not null as used,
        i.status = 'pending' and i."expiresAt" > now() as open
      from first_core_invitations f join "invitation" i on i.id = f.invitation_id and i."organizationId" = f.tenant_id
      where f.tenant_id = ${tenantId} for update of f, i`.execute(tx)).rows.at(0);
    if (last?.used) throw new FirstInviteRefused('第一張邀請已經被接受過，不能再建。');
    if (last?.open && last.email.toLowerCase() === email) {
      return { id: last.id, email, expiresAt: last.expires_at, created: false, replaced: null };
    }
    if (last?.open && !input.replace) {
      throw new FirstInviteRefused(`已經有一張還有效的第一張邀請，給的是 ${last.email}，不是 ${email}。確定要換人就加上 --replace，舊的連結會立刻失效。`);
    }
    if (last?.status === 'pending') {
      await sql`update "invitation" set status = 'canceled' where id = ${last.id}
        and "organizationId" = ${tenantId}`.execute(tx);
      await audit.record(tx, { tenantId, actorId: null, action: 'invitation.canceled', objectId: last.id,
        metadata: { reason: 'bell_tech' } });
    }
    await ensureInviter(tx);
    const id = 'inv_' + randomUUID();
    const expiresAt = (await sql<{ expires_at: Date }>`insert into "invitation"
        (id, "organizationId", email, role, tier, status, "expiresAt", "inviterId")
      values (${id}, ${tenantId}, ${email}, 'member', 'core', 'pending', now() + make_interval(days => ${lastsDays}), ${inviter.id})
      returning "expiresAt" as expires_at`.execute(tx)).rows[0].expires_at;
    await sql`insert into first_core_invitations (tenant_id, invitation_id) values (${tenantId}, ${id})
      on conflict (tenant_id) do update set invitation_id = excluded.invitation_id, created_at = now()`.execute(tx);
    await audit.record(tx, { tenantId, actorId: null, action: 'invitation.first_core_created', objectId: id,
      metadata: { reason: 'bell_tech' } });
    return { id, email, expiresAt, created: true, replaced: last?.open ? last.email : null };
  });
}
