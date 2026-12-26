import { notify } from './chat.ts';
import { deleteDriveGrant, recordRevokeFailure } from './drive.ts';
import type { DeletedDriveGrant, DriveService } from './drive.ts';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  aboveTierResolve, aboveTierRow, aboveTierRowList, defaultTierLabels, lateChanges, memberApiPaths, memberDetailList, memberTierList, memberWithTier, ownTierLabels, repeatsTierName, soleAdminDuty, tierChangeConfirm, tierChangeList, tierChangeRecord, tierNameTaken, tierSettings, tierSettingsUpdate, tierUpdate,
  workspaceAdminResult, workspaceAdminTransfer, workspaceApiPaths, workspaceLeave, workspaceLeaveRefusal,
} from '@brain-ripple/contracts/members';
import { tierAtLeast } from '@brain-ripple/contracts/members';
import { googleAccessPage } from '@brain-ripple/contracts/drive';
import type { AboveTierResolve, AboveTierRow, Tier, TierChange } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
import type { Audit } from './audit-port.ts';
import { voidStaleDrafts } from './change-drafts.ts';
import { requireDesktopProof } from './computer-use.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import type { AuthzObject, AuthzObjectType, AuthzSync } from './authz-sync.ts';
import { withSession, withSystemTenant } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { auditHeld } from './kb-held.ts';
import type { Orchestrator } from './orchestration.ts';
import { ApiError, readBody } from './http.ts';
import { tierNames } from './tier-names.ts';

export async function lockMembership(tx: DbTransaction, tenantId: string) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);
}

/** What the workspace stored: only the tier names it chose itself. */
async function storedSettings(tx: DbTransaction, tenantId: string) {
  return (await sql<{ tier_labels: Partial<Record<Tier, string>>; hidden_tiers: Tier[] }>`
    select tier_labels, hidden_tiers from tenant_settings where tenant_id = ${tenantId}`.execute(tx)).rows.at(0)
    ?? { tier_labels: {}, hidden_tiers: [] };
}

async function settingsFor(tx: DbTransaction, tenantId: string) {
  const stored = await storedSettings(tx, tenantId);
  return tierSettings.parse({
    tier_labels: { ...defaultTierLabels, ...stored.tier_labels }, hidden_tiers: stored.hidden_tiers,
    admin_user_id: await workspaceAdmin(tx),
  });
}

export async function workspaceAdmin(tx: DbTransaction) {
  return (await sql<{ admin: string | null }>`select br_workspace_admin() as admin`.execute(tx)).rows.at(0)?.admin ?? null;
}

/** The caller is the workspace admin (and core) right now. br_is_admin() still means 「core」. */
export async function isWorkspaceAdmin(tx: DbTransaction) {
  return (await sql<{ ok: boolean }>`select br_is_workspace_admin() as ok`.execute(tx)).rows.at(0)?.ok === true;
}

export async function requireWorkspaceAdmin(tx: DbTransaction) {
  if (!await isWorkspaceAdmin(tx)) throw new ApiError('FORBIDDEN');
}

export async function assertTierVisible(tx: DbTransaction, tenantId: string, tier: Tier) {
  if ((await settingsFor(tx, tenantId)).hidden_tiers.includes(tier)) throw new ApiError('CONFLICT');
}

async function memberForChange(tx: DbTransaction, session: DbSession, target: string, sync: AuthzSync) {
  await lockMembership(tx, session.tenantId);
  await sync.require(tx, session, 'manage_tiers');
  if (target === session.userId) throw new ApiError('BAD_REQUEST');
  const members = (await sql<{ user_id: string; tier: Tier }>`select user_id, tier from br_authz_tiers_for_core()`.execute(tx)).rows;
  const member = members.find((row) => row.user_id === target);
  if (!member) throw new ApiError('NOT_FOUND');
  if (target === await workspaceAdmin(tx)) throw new ApiError('FORBIDDEN');
  if (member.tier === 'core' && members.filter((row) => row.tier === 'core').length === 1) throw new ApiError('CONFLICT');
  return member;
}

async function readMembers(tx: DbTransaction, session: DbSession, includeTier: boolean, target?: string) {
  const { tenantId } = session;
  const rows = (await sql<{ id: string; name: string; image: string | null; tier?: Tier; joined_at?: Date }>`
    select u.id, u.name, u.image ${includeTier ? sql`, t.tier, m."createdAt" as joined_at` : sql``}
    from "member" m join "user" u on u.id = m."userId"
    ${includeTier ? sql`join member_tiers t on t.tenant_id = m."organizationId" and t.user_id = u.id` : sql``}
    where m."organizationId" = ${tenantId} ${target ? sql`and u.id = ${target}` : sql``}
    order by u.name, u.id`.execute(tx)).rows;
  const admin = await workspaceAdmin(tx);
  return rows.map((row) => memberWithTier.parse({
    ...row, joined_at: row.joined_at?.toISOString(), is_admin: row.id === admin,
  }));
}

/** For manage_tiers only: the caller checks. Channels come through the reader's own RLS, so one they may not see is left out. */
async function readMemberDetails(tx: DbTransaction, { tenantId }: DbSession) {
  const rows = (await sql<{ id: string; name: string; image: string | null; tier: Tier; joined_at: Date; email: string;
    departments: { id: string; name: string }[]; channels: { id: string; name: string }[] | null }>`
    select u.id, u.name, u.image, t.tier, m."createdAt" as joined_at, u.email,
      (select coalesce(json_agg(json_build_object('id', d.id, 'name', d.name) order by d.name, d.id), '[]'::json)
        from org_unit_members p join org_units d on d.tenant_id = p.tenant_id and d.id = p.unit_id
        where p.tenant_id = t.tenant_id and p.member_kind = 'user' and p.member_id = u.id
          and d.kind = 'department' and not d.archived) as departments,
      case when t.tier = 'guest' then
        (select coalesce(json_agg(json_build_object('id', c.id, 'name', c.name) order by c.name, c.id), '[]'::json)
          from channel_members p join channels c on c.tenant_id = p.tenant_id and c.id = p.channel_id
          where p.tenant_id = t.tenant_id and p.user_id = u.id and not c.archived) end as channels
    from "member" m join "user" u on u.id = m."userId"
    join member_tiers t on t.tenant_id = m."organizationId" and t.user_id = u.id
    where m."organizationId" = ${tenantId} order by u.name, u.id`.execute(tx)).rows;
  const admin = await workspaceAdmin(tx);
  return memberDetailList.parse({ items: rows.map((row) => ({
    ...row, joined_at: row.joined_at.toISOString(), is_admin: row.id === admin, channels: row.channels ?? undefined,
  })) });
}

type Db = ReturnType<typeof openDb>;
interface ChangeRow {
  id: string; tenant_id: string; kind: TierChange['kind']; target_id: string; requested_by: string;
  to_tier: Tier | null; status: TierChange['status'];
  subject: 'user' | 'agent'; from_tier: Tier | null;
  from_channel_scope_id: string | null; to_channel_scope_id: string | null;
  target_name: string; requested_by_name: string;
  created_at: Date; expires_at: Date | null; effective_at: Date | null;
}
interface Revocation {
  objects: AuthzObject[]; taskIds: string[];
  /** The Drive grant this change deleted, whose it was and who made the change. */
  drive?: { grant: DeletedDriveGrant; userId: string; actorId: string } | null;
}
type ChangeDecision = 'confirm' | 'reject' | 'withdraw';
type Resolution = 'confirmed' | 'rejected' | 'withdrawn' | 'expired' | 'void';
const activeStates = ['pending_confirmation', 'cooling_down'];

function changeView(row: ChangeRow) {
  return tierChangeRecord.parse({
    ...row, from_tier: row.subject === 'agent' ? row.from_tier : row.from_tier ?? 'core', subject: row.subject,
    from_channel_scope_id: row.subject === 'agent' ? row.from_channel_scope_id : undefined,
    to_channel_scope_id: row.subject === 'agent' ? row.to_channel_scope_id : undefined,
    created_at: row.created_at.toISOString(),
    expires_at: row.expires_at?.toISOString(), effective_at: row.effective_at?.toISOString(),
  });
}

async function activeChanges(tx: DbTransaction, tenantId: string, changeId?: string) {
  // Agents through br_tier_change_agent: the sweep has no user, and RLS hides agents from it (041).
  return (await sql<ChangeRow>`select c.*, coalesce(target.name, agent.name) as target_name, proposer.name as requested_by_name
    from core_tier_changes c
    left join "user" target on c.subject = 'user' and target.id = c.target_id
    left join lateral br_tier_change_agent(c.target_id) agent on c.subject = 'agent'
    join "user" proposer on proposer.id = c.requested_by
    where c.tenant_id = ${tenantId} and c.status = any(${activeStates}::text[])
      ${changeId ? sql`and c.id = ${changeId}` : sql``}
    order by c.created_at, c.id`.execute(tx)).rows;
}

async function coreMembers(tx: DbTransaction) {
  return (await sql<{ user_id: string; updated_at: Date }>`select * from br_core_tier_tenure()`.execute(tx)).rows;
}

type Core = Awaited<ReturnType<typeof coreMembers>>[number];
const tenureMs = 168 * 3_600_000;

export function mayConfirm(core: Core, row: Pick<ChangeRow, 'subject' | 'kind' | 'requested_by' | 'target_id' | 'created_at'>) {
  if (core.user_id === row.requested_by) return false;
  if (row.subject === 'agent' || row.kind === 'promote') return true;
  return core.user_id !== row.target_id && core.updated_at.getTime() <= row.created_at.getTime() - tenureMs;
}

async function asUser(tx: DbTransaction, userId: string) {
  await sql`select set_config('app.user_id', ${userId}, true)`.execute(tx);
}

/** Staff notices to these people, written as each of them (staff_messages is per owner), then back to the caller. */
export async function notifyPeople(tx: DbTransaction, orchestrator: Orchestrator, session: DbSession,
  recipients: readonly string[], text: string) {
  for (const recipient of new Set(recipients)) {
    await asUser(tx, recipient);
    await orchestrator.staffSay(tx, { tenantId: session.tenantId, userId: recipient }, 'staff', text);
  }
  await asUser(tx, session.userId);
}

export async function notifyCoreChange(tx: DbTransaction, orchestrator: Orchestrator, session: DbSession,
  people: readonly string[], text: string) {
  const cores = (await coreMembers(tx)).map((core) => core.user_id);
  await notifyPeople(tx, orchestrator, session, [...people, ...cores], text);
}

export async function staffNoticePlain(tx: DbTransaction, tenantId: string, recipients: readonly string[], text: string,
  backTo: string) {
  for (const recipient of new Set(recipients)) {
    await asUser(tx, recipient);
    await sql`insert into staff_messages (id, tenant_id, owner_id, role, body)
      values (${'stm_' + randomUUID()}, ${tenantId}, ${recipient}, 'staff', ${cutText(text, 8000)})`.execute(tx);
  }
  await asUser(tx, backTo);
}

/** The core members right now (tenure order). */
export async function coreMemberIds(tx: DbTransaction) {
  return (await coreMembers(tx)).map((core) => core.user_id);
}

async function nameOf(tx: DbTransaction, userId: string) {
  return (await sql<{ name: string }>`select name from "user" where id = ${userId}`.execute(tx)).rows.at(0)?.name ?? '';
}

async function namesOf(tx: DbTransaction, userIds: readonly string[]) {
  const rows = (await sql<{ id: string; name: string }>`select id, name from "user"
    where id = any(${[...new Set(userIds)]}::text[])`.execute(tx)).rows;
  return new Map(rows.map((row) => [row.id, row.name]));
}

interface SweepRow {
  channel_id: string; channel_name: string | null; in_unit: boolean; data_level: DataLevel; member_id: string;
  member_tier: Tier; member_role: 'owner' | 'member'; owner_ids: string[];
}

function sweepView(row: SweepRow, names: ReadonlyMap<string, string>): AboveTierRow {
  return aboveTierRow.parse({
    channel_id: row.channel_id, channel_name: row.channel_name, in_unit: row.in_unit, data_level: row.data_level,
    member: { id: row.member_id, name: names.get(row.member_id) ?? '', tier: row.member_tier, role: row.member_role },
    owners: row.owner_ids.map((id) => ({ id, name: names.get(id) ?? '' })),
  });
}

async function tierLabel(tx: DbTransaction, tenantId: string, tier: Tier) {
  return (await settingsFor(tx, tenantId)).tier_labels[tier];
}

const driveRemovalNotice = (name: string) => `${name} 已移出工作區。這邊存的 Google Drive 授權已刪除，但 Google 沒有確認取消。`
  + `請轉告對方：到 Google 帳號的存取權頁面，移除 Brain Ripple 的存取權。${googleAccessPage}`;

export class TierChanges {
  private readonly drive: Pick<DriveService, 'revoke'> | undefined;
  private readonly db: Db;
  private readonly audit: Audit;
  private readonly sync: AuthzSync;
  private readonly orchestrator: Orchestrator;

  /** `drive` ends a removed member's grant at Google; the caller that only sweeps does not need it. */
  constructor(db: Db, audit: Audit, sync: AuthzSync, orchestrator: Orchestrator, drive?: Pick<DriveService, 'revoke'>) {
    this.drive = drive;
    this.db = db;
    this.audit = audit;
    this.sync = sync;
    this.orchestrator = orchestrator;
  }

  private async auditInviterCancellations(tx: DbTransaction, tenantId: string, actorId: string, inviterId: string,
    reason: 'inviter_demoted' | 'inviter_removed') {
    const canceled = (await sql<{ id: string }>`select id from "invitation" where "organizationId" = ${tenantId}
      and "inviterId" = ${inviterId} and status = 'canceled' and xmin = pg_current_xact_id()::xid
      order by id`.execute(tx)).rows;
    for (const { id } of canceled) {
      await this.audit.record(tx, { tenantId, actorId, action: 'invitation.canceled', objectId: id, metadata: { reason } });
    }
  }

  private async leaveChannelsAboveTier(tx: DbTransaction, session: DbSession, target: string,
    leaving: readonly { channel_id: string; channel_name: string; in_unit: boolean; notify_ids: string[] }[]) {
    if (leaving.length === 0) return;
    const { tenantId, userId } = session;
    const person = await nameOf(tx, target);
    for (const row of leaving) {
      await this.audit.record(tx, { tenantId, actorId: userId, action: 'channel.member_removed', objectId: row.channel_id,
        metadata: { conversation_id: row.channel_id, member_id: target, reason: 'tier_lowered' } });
      await notify(tx, { tenant_id: tenantId, scope: 'channel', conversation_id: row.channel_id, kind: 'channel.member_removed', user_id: target });
      if (row.notify_ids.length > 0) {
        await this.notify(tx, session, row.notify_ids, `${person} 因為身分調整，已退出頻道「${row.channel_name}」。`
          + (row.in_unit ? '要讓這位成員留下，請主要管理員在這個部門或專案裡把人移除，再重新加入。' : '要讓這位成員留下，請主要管理員用「例外加入」加回來。'));
      }
    }
  }

  async aboveTierRows(session: DbSession) {
    return withSession(this.db, session, async (tx) => {
      await requireWorkspaceAdmin(tx);
      const rows = (await sql<SweepRow>`select channel_id, channel_name, in_unit, data_level, member_id, member_tier,
        member_role, owner_ids from br_admin_channel_rows_above_tier()`.execute(tx)).rows;
      const names = await namesOf(tx, rows.flatMap((row) => [row.member_id, ...row.owner_ids]));
      return aboveTierRowList.parse({ items: rows.map((row) => sweepView(row, names)) });
    });
  }

  async resolveAboveTier(session: DbSession, input: AboveTierResolve) {
    const { tenantId, userId } = session;
    const { channel_id: channel, member_id: target } = input;
    const keep = input.action === 'keep';
    const result = await withSession(this.db, session, async (tx) => {
      await lockMembership(tx, tenantId);
      await requireWorkspaceAdmin(tx);
      const row = (await sql<SweepRow & { notice_name: string }>`select channel_id, channel_name, in_unit, data_level, member_id,
        member_tier, member_role, owner_ids, notice_name from br_admin_resolve_channel_row(${channel}, ${target}, ${keep})`
        .execute(tx)).rows.at(0);
      if (!row) throw new ApiError('NOT_FOUND');
      const names = await namesOf(tx, [row.member_id, ...row.owner_ids]);
      if (keep) {
        await this.audit.record(tx, { tenantId, actorId: userId, action: 'channel.member_added', objectId: channel,
          metadata: { conversation_id: channel, member_id: target, exception: true, reason: 'tier_sweep' } });
        return { view: sweepView(row, names), work: undefined };
      }
      await this.audit.record(tx, { tenantId, actorId: userId, action: 'channel.member_removed', objectId: channel,
        metadata: { conversation_id: channel, member_id: target, reason: 'tier_sweep' } });
      await notify(tx, { tenant_id: tenantId, scope: 'channel', conversation_id: channel, kind: 'channel.member_removed', user_id: target });
      const others = row.owner_ids.filter((id) => id !== target);
      const admin = await workspaceAdmin(tx);
      // The admin hears the name only of a channel they read (155 (1)); the owners read theirs.
      const [recipients, name] = others.length > 0 ? [others, row.notice_name]
        : [admin && admin !== target ? [admin] : [], row.channel_name];
      if (recipients.length > 0) {
        await this.notify(tx, session, recipients, `${names.get(target) ?? ''} 的身分讀不到這個頻道，主要管理員清查後已讓這位成員退出`
          + (name === null ? '一個你沒加入的頻道。' : `頻道「${name}」。`)
          + (row.in_unit ? '這位成員仍在部門或專案裡。' : '要讓這位成員留下，請主要管理員用「例外加入」加回來。'));
      }
      const objects: AuthzObject[] = [{ type: 'channel', id: channel }];
      await this.sync.markPending(tx, tenantId, objects);
      return { view: sweepView(row, names), work: { objects, taskIds: [] } };
    });
    await this.publish(tenantId, result.work);
    return result.view;
  }

  async list(session: DbSession) {
    return withSession(this.db, session, async (tx) => {
      await this.sync.require(tx, session, 'manage_tiers');
      const cores = await coreMembers(tx);
      const items = (await activeChanges(tx, session.tenantId)).filter((row) => !legacy(row)).map((row) => ({
        ...changeView(row),
        ...(row.status === 'pending_confirmation' && {
          eligible_confirmers: cores.filter((core) => mayConfirm(core, row)).length,
        }),
      }));
      const admin = await workspaceAdmin(tx);
      return tierChangeList.parse({ items, admin_user_id: admin,
        ...(admin === session.userId && { admin_successor: await adminSuccessor(tx) }) });
    });
  }

  private async record(tx: DbTransaction, tenantId: string, actorId: string | null,
    row: ChangeRow, action: 'requested' | 'cooling' | Resolution) {
    await this.audit.record(tx, {
      tenantId, actorId, action: (row.subject === 'agent' ? 'agent.position_change_' : 'member.tier_change_') + action,
      objectId: row.id, metadata: { target_id: row.target_id, kind: row.kind, to_tier: row.to_tier },
    });
  }

  async soleCore(tx: DbTransaction, session: DbSession) {
    await lockMembership(tx, session.tenantId);
    const cores = await coreMembers(tx);
    return cores.length === 1 && cores[0]?.user_id === session.userId;
  }

  async requestAgentPromotion(tx: DbTransaction, session: DbSession, agentId: string, from: Tier | null, to: Tier) {
    const { core } = await tierNames(tx, session.tenantId);
    return this.requestAgentChange(tx, session, agentId, { kind: 'promote', from, to },
      (row) => `${row.requested_by_name} 申請把公司 Agent「${row.target_name}」的職位升高，需要另一位${core}確認。請到「人員與權限」的「進階」查看。`);
  }

  async requestAgentScope(tx: DbTransaction, session: DbSession, agentId: string, from: string, to: string | null) {
    const { core } = await tierNames(tx, session.tenantId);
    return this.requestAgentChange(tx, session, agentId, { kind: 'scope', from, to },
      (row) => `${row.requested_by_name} 申請放寬公司 Agent「${row.target_name}」的頻道範圍，需要另一位${core}確認。請到「人員與權限」的「進階」查看。`);
  }

  private async requestAgentChange(tx: DbTransaction, session: DbSession, agentId: string,
    change: { kind: 'promote'; from: Tier | null; to: Tier } | { kind: 'scope'; from: string; to: string | null },
    notice: (row: ChangeRow) => string) {
    const { tenantId, userId } = session;
    const cores = await coreMembers(tx);
    if (cores.filter((core) => core.user_id !== userId).length === 0) throw new ApiError('CONFLICT');
    const id = 'tch_' + randomUUID().replaceAll('-', '');
    const promote = change.kind === 'promote';
    await sql`insert into core_tier_changes (id, tenant_id, subject, target_id, requested_by, kind, from_tier, to_tier,
        from_channel_scope_id, to_channel_scope_id, status, created_at, expires_at)
      values (${id}, ${tenantId}, 'agent', ${agentId}, ${userId}, ${change.kind}, ${promote ? change.from : null},
        ${promote ? change.to : null}, ${promote ? null : change.from}, ${promote ? null : change.to}, 'pending_confirmation',
        clock_timestamp(), clock_timestamp() + interval '168 hours')`.execute(tx);
    const row = (await activeChanges(tx, tenantId, id)).at(0);
    if (!row) throw new Error('New position change is missing');
    await this.record(tx, tenantId, userId, row, 'requested');
    for (const { user_id: recipient } of cores) {
      if (recipient === userId) continue;
      await asUser(tx, recipient);
      await this.orchestrator.staffSay(tx, { tenantId, userId: recipient }, 'staff', notice(row));
    }
    await asUser(tx, userId);
    return changeView(row);
  }

  /** Writes a confirmed scope change (agent.updated) and marks the agent for OpenFGA. */
  async applyAgentScope(tx: DbTransaction, session: DbSession, agentId: string, to: string | null, soleCore = false): Promise<Revocation> {
    await sql`update agents set channel_scope_id = ${to}, updated_at = now()
      where tenant_id = ${session.tenantId} and id = ${agentId}`.execute(tx);
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'agent.updated', objectId: agentId,
      metadata: { fields: ['channel_scope_id'], ...(soleCore ? { sole_core: true } : {}) } });
    const objects: AuthzObject[] = [{ type: 'agent', id: agentId }];
    await this.sync.markPending(tx, session.tenantId, objects);
    return { objects, taskIds: [] };
  }

  /** Writes a company agent's new position (demotion at once, or a confirmed promotion) and marks it for OpenFGA. */
  async applyAgentPosition(tx: DbTransaction, session: DbSession, agentId: string, before: Tier | null, after: Tier,
    actorId: string | null = session.userId, soleCore = false): Promise<Revocation> {
    await sql`update agents set position_tier = ${after}, updated_at = now()
      where tenant_id = ${session.tenantId} and id = ${agentId}`.execute(tx);
    await this.audit.record(tx, { tenantId: session.tenantId, actorId, action: 'agent.position_changed', objectId: agentId,
      metadata: { position_before: before, position_after: after, ...(soleCore ? { sole_core: true } : {}) } });
    const objects: AuthzObject[] = [{ type: 'agent', id: agentId }];
    await this.sync.markPending(tx, session.tenantId, objects);
    return { objects, taskIds: [] };
  }

  /** Staff notices to these people, written as each of them (staff_messages is per owner), then back to the caller. */
  async notify(tx: DbTransaction, session: DbSession, recipients: readonly string[], text: string) {
    await notifyPeople(tx, this.orchestrator, session, recipients, text);
  }

  async notifyCoreChange(tx: DbTransaction, session: DbSession, people: readonly string[], text: string) {
    await notifyCoreChange(tx, this.orchestrator, session, people, text);
  }

  async notifyOtherCores(tx: DbTransaction, session: DbSession, text: string) {
    const cores = await coreMembers(tx);
    await this.notify(tx, session, cores.map((core) => core.user_id).filter((id) => id !== session.userId), text);
  }

  /** Every core member, for a caller who may not read who they are (br_core_tier_tenure answers core and the system). */
  async notifyCores(tx: DbTransaction, session: DbSession, text: string) {
    await asUser(tx, '');
    const cores = await coreMemberIds(tx);
    await this.notify(tx, session, cores, text);
  }

  async notifyUnresolvedShares(tenantId: string,
    items: readonly { doc_id: string; path: string; names: readonly string[]; owner_id: string | null }[]) {
    const text = (list: typeof items) => '知識庫同步：下列文件開頭 share 寫的名稱對不到工作區裡的人、群組或頻道，'
      + '對方目前看不到這些文件。請修正名稱後再同步。\n'
      + list.slice(0, 10).map((item) => `- ${item.path}：${item.names.join('、')}`).join('\n')
      + (list.length > 10 ? `\n…另有 ${String(list.length - 10)} 份文件，請到知識庫來源的同步紀錄查看。` : '');
    await withSystemTenant(this.db, tenantId, async (tx) => {
      const recipients = new Set([...(await coreMembers(tx)).map((core) => core.user_id),
        ...items.flatMap((item) => item.owner_id ?? [])]);
      const ids = items.map((item) => item.doc_id);
      for (const recipient of recipients) {
        await asUser(tx, recipient);
        const readable = new Set((await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId}
          and id = any(${ids}::text[])`.execute(tx)).rows.map((row) => row.id));
        const list = items.filter((item) => readable.has(item.doc_id));
        if (list.length > 0) await this.orchestrator.staffSay(tx, { tenantId, userId: recipient }, 'staff', text(list));
      }
      await asUser(tx, '');
    });
  }

  private async unitsLeftWithoutLead(tx: DbTransaction, session: DbSession,
    rows: { object_type: AuthzObjectType | 'org_unit_vacant'; object_id: string }[], gone: string) {
    for (const row of rows) {
      if (row.object_type !== 'org_unit_vacant') continue;
      await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'org_unit.lead_vacated',
        objectId: row.object_id, metadata: { member_id: gone } });
    }
    return rows.filter((row): row is { object_type: AuthzObjectType; object_id: string } => row.object_type !== 'org_unit_vacant');
  }

  private async unitsLedBy(tx: DbTransaction, tenantId: string, target: string) {
    return (await sql<{ id: string }>`select u.id from org_units u where u.tenant_id = ${tenantId} and not u.archived
      and ${target} in (select br_unit_leads(u.tenant_id, u.id)) order by u.id`.execute(tx)).rows.map((row) => row.id);
  }

  private async auditUnitsLeftWithoutLead(tx: DbTransaction, session: DbSession, units: string[], target: string) {
    for (const unit of units) {
      const left = (await sql<{ any: boolean }>`select exists (select from br_unit_leads(${session.tenantId}, ${unit})) as any`
        .execute(tx)).rows[0];
      if (left.any) continue;
      await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'org_unit.lead_vacated',
        objectId: unit, metadata: { member_id: target } });
    }
  }

  /**
   * PUT /members/:id/tier and an applied member request both come here, so neither can skip a check: manage_tiers, the
   * last core member, the workspace admin for core, a hidden tier. The caller publishes `work` after the commit.
   */
  async changeTier(tx: DbTransaction, session: DbSession, target: string, to: Tier) {
    const before = await memberForChange(tx, session, target, this.sync);
    await assertTierVisible(tx, session.tenantId, to);
    const core = before.tier === 'core' || to === 'core';
    if (core) await requireWorkspaceAdmin(tx);
    if (before.tier !== to && tierAtLeast(to, before.tier)) await refuseWhileComputerUse(tx, session);
    const work = before.tier === to ? undefined
      : core ? await this.changeCore(tx, session, target, before.tier, to)
        : await this.applyMember(tx, session, target, before.tier, to);
    return { member: (await readMembers(tx, session, true, target))[0], work };
  }

  /** Closes the open member requests and change drafts whose facts changed, and records each one closed in this transaction once. */
  async voidStaleRequests(tx: DbTransaction, tenantId: string) {
    await sql`select br_void_stale_member_changes()`.execute(tx);
    const rows = (await sql<{ id: string; subject_id: string; requested_by: string; to_tier: Tier }>`select id, subject_id,
      requested_by, to_tier from br_voided_member_changes()`.execute(tx)).rows;
    for (const row of rows) {
      await this.audit.record(tx, { tenantId, actorId: null, action: 'member_request.void', objectId: row.id,
        metadata: { member_id: row.subject_id, requester_id: row.requested_by, to_tier: row.to_tier } });
    }
    // The changes that staff agents prepared rest on the same tiers.
    await voidStaleDrafts(tx, this.audit, tenantId);
  }

  async applyMember(tx: DbTransaction, session: DbSession, target: string, before: Tier, to: Tier | null,
    options: { succession?: boolean } = {}): Promise<Revocation> {
    const { tenantId, userId } = session;
    if (to === null || before === 'core') {
      await asUser(tx, target);
      await this.orchestrator.lockMemberWork(tx, { tenantId, userId: target });
      await asUser(tx, userId);
    }
    let objects: AuthzObject[];
    let drive: Revocation['drive'] = null;
    if (to === null) {
      const rows = (await sql<{ object_type: AuthzObjectType | 'org_unit_vacant'; object_id: string }>`
        select distinct object_type, object_id from br_remove_member(${target}) order by object_type, object_id
      `.execute(tx)).rows;
      const changes = await this.unitsLeftWithoutLead(tx, session, rows, target);
      objects = changes.map((row) => ({ type: row.object_type, id: row.object_id }));
      for (const change of changes) {
        if (change.object_type !== 'channel') continue;
        await notify(tx, { tenant_id: tenantId, scope: 'channel', conversation_id: change.object_id, kind: 'channel.member_removed', user_id: target });
      }
      await this.audit.record(tx, { tenantId, actorId: userId, action: 'member.revoked', objectId: target,
        metadata: { tier: before } });
      await auditHeld(tx, this.audit, tenantId, userId);
      await this.auditInviterCancellations(tx, tenantId, userId, target, 'inviter_removed');
      // Review 3: a removed member's Google Drive grant goes too (they can no longer press 「中斷連結」 themselves).
      const grant = await deleteDriveGrant(tx, target);
      if (grant) {
        drive = { grant, userId: target, actorId: userId };
        await this.audit.record(tx, { tenantId, actorId: userId, action: 'drive.unlinked', objectId: target });
      }
    } else {
      const leaving = (await sql<{ channel_id: string; channel_name: string; in_unit: boolean; notify_ids: string[] }>`select
          channel_id, channel_name, in_unit, notify_ids from br_tier_lowered_channels(${target}, ${to})`.execute(tx)).rows;
      const led = await this.unitsLedBy(tx, tenantId, target);
      await sql`update member_tiers set tier = ${to}, updated_by = ${userId}, updated_at = clock_timestamp()
        where tenant_id = ${tenantId} and user_id = ${target}`.execute(tx);
      objects = [{ type: 'tenant', id: tenantId }, ...leaving.map((row) => ({ type: 'channel' as const, id: row.channel_id }))];
      await this.audit.record(tx, { tenantId, actorId: userId, action: 'member.tier_changed', objectId: target,
        metadata: { before, after: to, ...(options.succession ? { succession: true as const } : {}) } });
      await auditHeld(tx, this.audit, tenantId, userId);
      await this.auditUnitsLeftWithoutLead(tx, session, led, target);
      await this.auditInviterCancellations(tx, tenantId, userId, target, 'inviter_demoted');
      await this.leaveChannelsAboveTier(tx, session, target, leaving);
    }
    await this.voidStaleRequests(tx, tenantId);
    await this.sync.markPending(tx, tenantId, objects);
    if (to !== null && before !== 'core') return { objects, taskIds: [] };
    if (before === 'core') {
      for (const row of await activeChanges(tx, tenantId)) {
        if (row.requested_by === target || row.target_id === target) await this.resolve(tx, tenantId, row, 'void', null);
      }
    }
    await asUser(tx, target);
    const taskIds = await this.orchestrator.revokeMemberWork(tx, { tenantId, userId: target });
    await asUser(tx, userId);
    return { objects, taskIds, drive };
  }

  async publish(tenantId: string, work?: Revocation) {
    if (!work) return;
    this.orchestrator.cloud.abort(work.taskIds);
    await Promise.all([this.sync.flush(tenantId, work.objects), this.endDrive(tenantId, work.drive)]);
  }

  /** Never rejects: the change is committed, whatever becomes of the grant at Google. */
  private async endDrive(tenantId: string, ended: Revocation['drive']) {
    if (!ended || await this.drive?.revoke(ended.grant)) return;
    const { userId, actorId } = ended;
    await recordRevokeFailure(this.db, this.audit, { tenantId, actorId, userId });
    // Someone who leaves was told before they left, and cannot read anything here now.
    if (userId === actorId) return;
    try {
      await withSystemTenant(this.db, tenantId, async (tx) => {
        const admin = await workspaceAdmin(tx);
        if (admin) await this.notify(tx, { tenantId, userId: actorId }, [admin], driveRemovalNotice(await nameOf(tx, userId)));
      });
    } catch (problem) {
      console.warn('[drive] telling the admin about an unconfirmed revoke failed: '
        + (problem instanceof Error ? problem.name : 'unknown'));
    }
  }

  private async resolve(tx: DbTransaction, tenantId: string, row: ChangeRow, status: Resolution, actorId: string | null) {
    await sql`update core_tier_changes set status = ${status}, resolved_at = clock_timestamp(), resolved_by = ${actorId}
      where tenant_id = ${tenantId} and id = ${row.id}`.execute(tx);
    await this.record(tx, tenantId, actorId, row, status);
    return changeView({ ...row, status });
  }

  private async unusable(tx: DbTransaction, row: ChangeRow) {
    if (legacy(row)) return 'void' as const;
    const cores = await coreMembers(tx);
    // The proposer must still be core and the agent still where the request started from: the same position (null =
    // none yet, must-fix 3) for a promotion, the same channel scope for a scope change.
    const current = (await sql<{ position_tier: Tier | null; channel_scope_id: string | null }>`select position_tier,
      channel_scope_id from br_tier_change_agent(${row.target_id})`.execute(tx)).rows.at(0);
    const unchanged = current !== undefined && (row.kind === 'scope'
      ? current.channel_scope_id === row.from_channel_scope_id
      : current.position_tier === row.from_tier);
    return !cores.some((core) => core.user_id === row.requested_by) || !unchanged ? 'void' as const : null;
  }

  async decide(session: DbSession, changeId: string, decision: ChangeDecision, proof?: string) {
    const { tenantId, userId } = session;
    const result = await withSession(this.db, session, async (tx) => {
      await lockMembership(tx, tenantId);
      await this.sync.require(tx, session, 'manage_tiers');
      const row = (await activeChanges(tx, tenantId, changeId)).at(0);
      if (!row) throw new ApiError('NOT_FOUND');
      if (decision === 'withdraw') {
        if (row.requested_by !== userId) throw new ApiError('FORBIDDEN');
      } else {
        const me = (await coreMembers(tx)).find((core) => core.user_id === userId);
        if (!me || row.requested_by === userId || (!legacy(row) && !mayConfirm(me, row))) throw new ApiError('FORBIDDEN');
      }
      const invalid = await this.unusable(tx, row);
      if (invalid) return { view: await this.resolve(tx, tenantId, row, invalid, null) };
      const now = (await sql<{ at: Date }>`select clock_timestamp() as at`.execute(tx)).rows[0].at;
      if (row.expires_at && row.expires_at <= now) return { view: await this.resolve(tx, tenantId, row, 'expired', null) };
      if (decision === 'withdraw') return { view: await this.resolve(tx, tenantId, row, 'withdrawn', userId) };
      if (decision === 'reject') return { view: await this.resolve(tx, tenantId, row, 'rejected', userId) };
      await requireDesktopProof(tx, session, { kind: 'tier_change', id: row.id, answer: 'confirm', issuedAt: row.created_at }, proof);
      if (row.kind === 'scope') {
        const view = await this.resolve(tx, tenantId, row, 'confirmed', userId);
        return { view, work: await this.applyAgentScope(tx, session, row.target_id, row.to_channel_scope_id) };
      }
      if (!row.to_tier) throw new Error('An agent promotion without a position');
      const view = await this.resolve(tx, tenantId, row, 'confirmed', userId);
      return { view, work: await this.applyAgentPosition(tx, session, row.target_id, row.from_tier, row.to_tier) };
    });
    await this.publish(tenantId, result.work);
    return result.view;
  }

  async sweep() {
    const tenants = (await sql<{ tenant_id: string }>`
      select br_core_tier_change_tenants() as tenant_id`.execute(this.sync.syncDb)).rows;
    for (const { tenant_id: tenantId } of tenants) {
      await withSystemTenant(this.db, tenantId, async (tx) => {
        await lockMembership(tx, tenantId);
        const now = (await sql<{ at: Date }>`select clock_timestamp() as at`.execute(tx)).rows[0].at;
        for (const row of await activeChanges(tx, tenantId)) {
          const invalid = await this.unusable(tx, row);
          if (invalid) await this.resolve(tx, tenantId, row, invalid, null);
          else if (row.expires_at && row.expires_at <= now) await this.resolve(tx, tenantId, row, 'expired', null);
        }
      });
    }
    const stale = (await sql<{ tenant_id: string }>`select br_stale_core_invitation_tenants() as tenant_id
      union select br_stale_invitation_tenants()`.execute(this.sync.syncDb)).rows;
    for (const { tenant_id: tenantId } of stale) {
      await withSystemTenant(this.db, tenantId, async (tx) => {
        await lockMembership(tx, tenantId);
        const canceled = [
          ...(await sql<{ id: string }>`select br_cancel_stale_core_invitations() as id`.execute(tx)).rows,
          ...(await sql<{ id: string }>`select br_cancel_stale_invitations() as id`.execute(tx)).rows,
        ];
        for (const { id } of canceled) {
          await this.audit.record(tx, { tenantId, actorId: null, action: 'invitation.canceled', objectId: id,
            metadata: { reason: 'inviter_lost_right' } });
        }
      });
    }
  }

  async changeCore(tx: DbTransaction, session: DbSession, target: string, before: Tier, to: Tier | null) {
    await requireWorkspaceAdmin(tx);
    const work = await this.applyMember(tx, session, target, before, to);
    const [admin, person] = [await nameOf(tx, session.userId), await nameOf(tx, target)];
    const text = to === null
      ? `主要管理員 ${admin} 已把 ${person}（${await tierLabel(tx, session.tenantId, before)}）移出工作區，立即生效。`
      : `主要管理員 ${admin} 已把 ${person} 從${await tierLabel(tx, session.tenantId, before)}調整為`
        + `${await tierLabel(tx, session.tenantId, to)}，立即生效。`;
    await this.notifyCoreChange(tx, session, to === null ? [] : [target], text);
    return work;
  }

  async transferAdmin(session: DbSession, to: string) {
    return withSession(this.db, session, async (tx) => {
      await lockMembership(tx, session.tenantId);
      await requireWorkspaceAdmin(tx);
      if (to === session.userId) throw new ApiError('BAD_REQUEST');
      const member = (await sql<{ tier: Tier }>`select tier from br_authz_tiers_for_core() where user_id = ${to}`.execute(tx)).rows.at(0);
      if (!member) throw new ApiError('NOT_FOUND');
      if (member.tier !== 'core') throw new ApiError('BAD_REQUEST');
      await refuseWhileComputerUse(tx, session);
      await this.handOver(tx, session, to, 'handover');
      return workspaceAdminResult.parse({ admin_user_id: to });
    });
  }

  private async handOver(tx: DbTransaction, session: DbSession, to: string, reason: 'handover' | 'leave') {
    await sql`select br_transfer_workspace_admin(${to})`.execute(tx);
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'workspace.admin_transferred',
      objectId: session.tenantId, metadata: { from_user_id: session.userId, to_user_id: to, reason } });
    const [from, next] = [await nameOf(tx, session.userId), await nameOf(tx, to)];
    await this.notify(tx, session, [to], (reason === 'leave'
      ? `${from} 離開了工作區，你已接手成為主要管理員：`
      : `${from} 把主要管理員交給你，立即生效：`) + soleAdminDuty((await tierNames(tx, session.tenantId)).core));
    const cores = (await coreMembers(tx)).map((core) => core.user_id).filter((id) => id !== to);
    await this.notify(tx, session, cores, reason === 'leave'
      ? `${from} 離開了工作區，主要管理員改由 ${next} 接手，立即生效。`
      : `${from} 把主要管理員交給 ${next}，立即生效。`);
  }

  async leave(session: DbSession, expectedSuccessor?: string) {
    const { tenantId, userId } = session;
    const work = await withSession(this.db, session, async (tx) => {
      await lockMembership(tx, tenantId);
      const tier = (await sql<{ tier: Tier | null }>`select br_tier() as tier`.execute(tx)).rows.at(0)?.tier ?? null;
      if (!tier) throw new ApiError('NOT_FOUND');
      await this.orchestrator.lockMemberWork(tx, session);
      const revocations: Revocation[] = [];
      if (await isWorkspaceAdmin(tx)) {
        const next = await adminSuccessor(tx);
        if (expectedSuccessor !== undefined && expectedSuccessor !== next?.user_id) throw new ApiError('SUCCESSOR_CHANGED');
        if (!next) throw new ApiError('CONFLICT', workspaceLeaveRefusal);
        await refuseWhileComputerUse(tx, session);
        if (next.tier !== 'core') {
          revocations.push(await this.applyMember(tx, session, next.user_id, next.tier, 'core', { succession: true }));
        }
        await this.handOver(tx, session, next.user_id, 'leave');
      }
      const objects = (await this.unitsLeftWithoutLead(tx, session, (await sql<{ object_type: AuthzObjectType | 'org_unit_vacant'; object_id: string }>`
        select distinct object_type, object_id from br_leave_workspace() order by object_type, object_id`.execute(tx)).rows, userId))
        .map((row) => ({ type: row.object_type, id: row.object_id }));
      for (const object of objects) {
        if (object.type !== 'channel') continue;
        await notify(tx, { tenant_id: tenantId, scope: 'channel', conversation_id: object.id, kind: 'channel.member_removed', user_id: userId });
      }
      await this.audit.record(tx, { tenantId, actorId: userId, action: 'member.left', objectId: userId, metadata: { tier } });
      await auditHeld(tx, this.audit, tenantId, userId);
      await this.auditInviterCancellations(tx, tenantId, userId, userId, 'inviter_removed');
      const grant = await deleteDriveGrant(tx, userId);
      if (grant) {
        await this.audit.record(tx, { tenantId, actorId: userId, action: 'drive.unlinked', objectId: userId });
      }
      await this.voidStaleRequests(tx, tenantId);
      await this.sync.markPending(tx, tenantId, objects);
      for (const row of await activeChanges(tx, tenantId)) {
        if (row.requested_by === userId) await this.resolve(tx, tenantId, row, 'void', null);
      }
      const taskIds = await this.orchestrator.revokeMemberWork(tx, session);
      return [...revocations, { objects, taskIds, drive: grant && { grant, userId, actorId: userId } }];
    });
    for (const entry of work) await this.publish(tenantId, entry);
  }
}

async function adminSuccessor(tx: DbTransaction) {
  return (await sql<{ user_id: string; name: string; tier: 'core' | 'inner' | 'outer' }>`select s.user_id, u.name, s.tier
    from br_admin_successor() s join "user" u on u.id = s.user_id`.execute(tx)).rows.at(0) ?? null;
}

function legacy(row: Pick<ChangeRow, 'subject' | 'to_tier'>) {
  return row.subject === 'user' || row.to_tier === 'core';
}

export function memberRoutes(db: Db, audit: Audit, sync: AuthzSync, changes: TierChanges) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  routes.get('/members', async (c) => {
    const session = c.get('session');
    const items = await withSession(db, session, async (tx) =>
      readMembers(tx, session, await sync.check(tx, session, 'manage_tiers')));
    return c.json(memberTierList.parse({ items }));
  });

  routes.get(memberApiPaths.memberDetails.replace(/^\/api/, ''), async (c) => {
    const session = c.get('session');
    c.header('cache-control', 'no-store');
    return c.json(await withSession(db, session, async (tx) => {
      await sync.require(tx, session, 'manage_tiers');
      return readMemberDetails(tx, session);
    }));
  });

  routes.put('/members/:id/tier', async (c) => {
    const input = tierUpdate.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    const target = c.req.param('id');
    const result = await withSession(db, session, (tx) => changes.changeTier(tx, session, target, input.data.tier));
    await changes.publish(session.tenantId, result.work);
    return c.json(result.member);
  });

  routes.delete('/members/:id', async (c) => {
    const session = c.get('session');
    const target = c.req.param('id');
    const work = await withSession(db, session, async (tx) => {
      const before = await memberForChange(tx, session, target, sync);
      if (before.tier === 'core') return changes.changeCore(tx, session, target, before.tier, null);
      return changes.applyMember(tx, session, target, before.tier, null);
    });
    await changes.publish(session.tenantId, work);
    return c.body(null, 204);
  });

  routes.post(workspaceApiPaths.admin.replace(/^\/api/, ''), async (c) => {
    const input = workspaceAdminTransfer.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    return c.json(await changes.transferAdmin(c.get('session'), input.data.user_id));
  });
  routes.post(workspaceApiPaths.leave.replace(/^\/api/, ''), async (c) => {
    // No body, or workspaceLeave.
    const input = workspaceLeave.safeParse(c.req.header('content-type') ? await readBody(c.req.raw) : {});
    if (!input.success) throw new ApiError('BAD_REQUEST');
    await changes.leave(c.get('session'), input.data.expected_successor_id);
    return c.body(null, 204);
  });

  routes.get(workspaceApiPaths.aboveTierRows.replace(/^\/api/, ''), async (c) => c.json(await changes.aboveTierRows(c.get('session'))));
  routes.post(workspaceApiPaths.aboveTierResolve.replace(/^\/api/, ''), async (c) => {
    const input = aboveTierResolve.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    return c.json(await changes.resolveAboveTier(c.get('session'), input.data));
  });

  // Who asks is read from Postgres alone: this must answer when the permission service does not.
  routes.get(workspaceApiPaths.lateChanges.replace(/^\/api/, ''), async (c) => {
    const session = c.get('session');
    await withSession(db, session, (tx) => requireWorkspaceAdmin(tx));
    const { count, since } = sync.late.late(session.tenantId);
    return c.json(lateChanges.parse({ count, since: since?.toISOString() ?? null }));
  });

  routes.get('/tier-changes', async (c) => c.json(await changes.list(c.get('session'))));
  for (const decision of ['confirm', 'reject', 'withdraw'] as const) {
    routes.post('/tier-changes/:id/' + decision, async (c) => {
      const id = c.req.param('id');
      if (!id) throw new ApiError('NOT_FOUND');
      const input = tierChangeConfirm.safeParse(decision === 'confirm' && c.req.header('content-type') ? await readBody(c.req.raw) : {});
      if (!input.success) throw new ApiError('BAD_REQUEST');
      return c.json(await changes.decide(c.get('session'), id, decision, input.data.desktop_proof));
    });
  }

  routes.get('/tier-settings', async (c) => {
    const session = c.get('session');
    return c.json(await withSession(db, session, (tx) => settingsFor(tx, session.tenantId)));
  });

  routes.put('/tier-settings', async (c) => {
    const input = tierSettingsUpdate.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    const { tenantId, userId } = session;
    return c.json(await withSession(db, session, async (tx) => {
      await lockMembership(tx, tenantId);
      await sync.require(tx, session, 'manage_tiers');
      const before = await storedSettings(tx, tenantId);
      const tier_labels = ownTierLabels({ ...before.tier_labels, ...input.data.tier_labels });
      if (input.data.tier_labels && repeatsTierName(tier_labels)) throw new ApiError('BAD_REQUEST', tierNameTaken);
      const hidden_tiers = [...new Set(input.data.hidden_tiers ?? before.hidden_tiers)];
      if (input.data.admin_user_id !== undefined) throw new ApiError('BAD_REQUEST');
      if ((await sql`select 1 from member_tiers where tenant_id = ${tenantId}
        and tier = any(${hidden_tiers}::text[])`.execute(tx)).rows.length
        || (await activeChanges(tx, tenantId)).some((change) => change.to_tier && hidden_tiers.includes(change.to_tier))) {
        throw new ApiError('CONFLICT');
      }
      await sql`insert into tenant_settings (tenant_id, tier_labels, hidden_tiers)
        values (${tenantId}, ${JSON.stringify(tier_labels)}::jsonb, ${hidden_tiers}::text[])
        on conflict (tenant_id) do update set tier_labels = excluded.tier_labels,
          hidden_tiers = excluded.hidden_tiers, updated_at = now()`.execute(tx);
      await audit.record(tx, { tenantId, actorId: userId, action: 'tenant.tiers_display_changed', objectId: tenantId });
      return settingsFor(tx, tenantId);
    }));
  });
  return routes;
}

