import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  orgUnitCreate, orgUnitDetail, orgUnitKind, orgUnitList, orgUnitMemberAdd, orgUnitNameOnly, orgUnitPatch, orgUnitRecord,
} from '@brain-ripple/contracts/org-units';
import type { OrgUnitDetail, OrgUnitMember, OrgUnitNameOnly, OrgUnitRecord } from '@brain-ripple/contracts/org-units';
import { OrgUnitId } from '@brain-ripple/contracts';
import type { Audit } from './audit-port.ts';
import type { AuthzObject, AuthzSync } from './authz-sync.ts';
import { memberException, notify } from './chat.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';

type Db = ReturnType<typeof openDb>;

const iso = (value: Date | string) => new Date(value).toISOString();
const day = (value: Date | string | null) => value === null ? null
  : typeof value === 'string' ? value.slice(0, 10) : new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Object && 'code' in error) {
      if (error.code === '42501') throw new ApiError('FORBIDDEN');
      const constraint = 'constraint' in error ? error.constraint : undefined;
      if (error.code === '23505' && constraint === 'org_units_department_name') throw new ApiError('NAME_TAKEN');
      if (error.code === '23505' && constraint === 'channels_private_name') throw new ApiError('CONFLICT', '你已經有同名的頻道。');
    }
    throw error;
  }
}

async function parse<T>(request: Request, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) {
  const result = schema.safeParse(await readBody(request));
  if (!result.success) throw new ApiError('BAD_REQUEST');
  return result.data;
}

function unitId(value: string | undefined) {
  const parsed = OrgUnitId.safeParse(value);
  // A malformed id is the same answer as an unknown or hidden one.
  if (!parsed.success) throw new ApiError('NOT_FOUND');
  return parsed.data;
}

interface UnitRow {
  id: string; tenant_id: string; kind: 'department' | 'project'; name: string; description: string; archived: boolean;
  due_on: Date | string | null; data_level: OrgUnitRecord['data_level']; created_by: string; created_at: Date; updated_at: Date;
  channel_id: string | null; space_id: string | null; member_count: number; has_lead: boolean; my_role: 'lead' | 'member' | null;
}

const unitColumns = sql`u.id, u.tenant_id, u.kind, u.name, u.description, u.archived, u.due_on, u.data_level, u.created_by,
  u.created_at, u.updated_at,
  (select c.id from channels c where c.tenant_id = u.tenant_id and c.unit_id = u.id) as channel_id,
  br_unit_space(u.tenant_id, u.id) as space_id,
  (select count(*)::int from org_unit_members m where m.tenant_id = u.tenant_id and m.unit_id = u.id) as member_count,
  exists (select from br_unit_leads(u.tenant_id, u.id)) as has_lead,
  (select case when br_unit_lead(u.tenant_id, u.id) then 'lead' else 'member' end from org_unit_members m
    where m.tenant_id = u.tenant_id and m.unit_id = u.id and m.member_kind = 'user' and m.member_id = br_user()) as my_role`;

/**
 * A row under the reader's RLS (br_can_list_unit decides which rows exist for them). Core, members and a project's 督導 get
 * everything; an inner reader of a department they are not in gets only its id, kind, name and state.
 */
function toRecord(row: UnitRow, core: boolean): OrgUnitRecord | OrgUnitNameOnly {
  if (!core && row.my_role === null && row.kind === 'department') {
    return orgUnitNameOnly.parse({ id: row.id, tenant_id: row.tenant_id, kind: row.kind, name: row.name, archived: row.archived, name_only: true });
  }
  return orgUnitRecord.parse({
    id: row.id, tenant_id: row.tenant_id, kind: row.kind, name: row.name, description: row.description, archived: row.archived,
    due_on: day(row.due_on), data_level: row.data_level, created_by: row.created_by, channel_id: row.channel_id,
    space_id: row.space_id, member_count: row.member_count, has_lead: row.has_lead, my_role: row.my_role,
    created_at: iso(row.created_at), updated_at: iso(row.updated_at),
  });
}

interface ListFilter { id?: string; kind?: 'department' | 'project'; archived?: boolean }

async function readUnits(tx: DbTransaction, session: DbSession, core: boolean, filter: ListFilter = {}) {
  const rows = (await sql<UnitRow>`select ${unitColumns} from org_units u where u.tenant_id = ${session.tenantId}
    ${filter.id ? sql`and u.id = ${filter.id}` : sql``}
    ${filter.kind ? sql`and u.kind = ${filter.kind}` : sql``}
    ${filter.archived === undefined ? sql`` : sql`and u.archived = ${filter.archived}`}
    order by u.kind, lower(u.name), u.id`.execute(tx)).rows;
  return rows.map((row) => toRecord(row, core));
}

async function readMembers(tx: DbTransaction, session: DbSession, id: string): Promise<OrgUnitMember[]> {
  const rows = (await sql<{ member_kind: 'user' | 'agent'; member_id: string; name: string | null; role: 'lead' | 'member' }>`
    select m.member_kind, m.member_id, m.role,
      case m.member_kind when 'user' then (select u.name from "user" u where u.id = m.member_id)
        else (select a.name from agents a where a.tenant_id = m.tenant_id and a.id = m.member_id) end as name
    from org_unit_members m where m.tenant_id = ${session.tenantId} and m.unit_id = ${id}
    order by (m.role = 'lead') desc, m.member_kind, 3, m.member_id`.execute(tx)).rows;
  return rows.map((row) => ({ ...row, name: row.name ?? '（已不在工作區）' }));
}

async function detail(tx: DbTransaction, session: DbSession, core: boolean, id: string) {
  const unit = (await readUnits(tx, session, core, { id })).at(0);
  if (!unit) throw new ApiError('NOT_FOUND');
  if ('name_only' in unit) return unit;
  return { ...unit, members: await readMembers(tx, session, id) } satisfies OrgUnitDetail;
}

async function workspacePeople(tx: DbTransaction, tenantId: string, userIds: readonly string[]) {
  if (userIds.length === 0) return new Set<string>();
  const rows = await tx.selectFrom('member').select('userId').where('organizationId', '=', tenantId)
    .where('userId', 'in', [...userIds]).execute();
  return new Set(rows.map((row) => row.userId));
}

/** Company agents (kind team) of this workspace; anything else is not a unit member. */
async function companyAgents(tx: DbTransaction, tenantId: string, agentIds: readonly string[]) {
  if (agentIds.length === 0) return new Set<string>();
  const rows = (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId} and kind = 'team'
    and id = any(${agentIds})`.execute(tx)).rows;
  return new Set(rows.map((row) => row.id));
}

/** Company agents are the only agents in a unit. Core, a project's overseer and the unit's people may read its members (RLS). */
async function hasAgents(tx: DbTransaction, session: DbSession, unit: string) {
  return (await sql<{ found: boolean }>`select exists (select from org_unit_members where tenant_id = ${session.tenantId}
    and unit_id = ${unit} and member_kind = 'agent') as found`.execute(tx)).rows[0].found;
}

async function unitChannel(tx: DbTransaction, tenantId: string, unit: string) {
  return (await sql<{ id: string }>`select id from channels where tenant_id = ${tenantId} and unit_id = ${unit}`.execute(tx)).rows.at(0)?.id ?? null;
}

async function recordEvent(tx: DbTransaction, session: DbSession, type: 'created' | 'updated', unit: string,
  payload: Record<string, string | number | null>) {
  await tx.insertInto('events').values({
    id: 'evt_' + randomUUID(), tenant_id: session.tenantId, object_type: 'org_unit', object_id: unit,
    actor_id: session.userId, type, payload,
  }).execute();
}

/** The reader's own tier decides the list; the database filters the rows, the API only shapes them. */
export interface SharesUnitOptions {
  mayUseAgent?: (agentId: string) => Promise<boolean>;
}

export async function sharesUnit(
  tx: DbTransaction, session: DbSession,
  a: { kind: 'user' | 'agent'; id: string }, b: { kind: 'user' | 'agent'; id: string }, options: SharesUnitOptions = {},
) {
  const mine = (subject: { kind: 'user' | 'agent'; id: string }) => subject.kind === 'user' && subject.id === session.userId;
  const usable = async (subject: { kind: 'user' | 'agent'; id: string }) =>
    subject.kind === 'agent' && options.mayUseAgent !== undefined && await options.mayUseAgent(subject.id);
  if (!(mine(a) || mine(b) || await usable(a) || await usable(b))) throw new ApiError('FORBIDDEN');
  const answer = (await sql<{ shares: boolean }>`select br_shares_unit(${a.id}, ${a.kind}, ${b.id}, ${b.kind}) as shares`.execute(tx)).rows.at(0);
  return answer?.shares === true;
}

export function orgUnitRoutes(db: Db, audit: Audit, sync: AuthzSync) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();

  const flush = (session: DbSession, objects: readonly AuthzObject[]) => sync.flush(session.tenantId, objects);

  async function joinChannel(tx: DbTransaction, session: DbSession, channelId: string, userId: string, role: 'owner' | 'member') {
    const exception = await memberException(tx, session, channelId, userId,
      '對方的身分讀不到這個部門或專案的等級；要加入，請主要管理員來加。');
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role, exception)
      values (${session.tenantId}, ${channelId}, ${userId}, ${role}, ${exception})`.execute(tx);
    if (exception) {
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'channel.member_added', objectId: channelId,
        metadata: { conversation_id: channelId, member_id: userId, exception: true } });
    }
  }

  routes.get('/org-units', async (c) => {
    const session = c.get('session');
    const kind = orgUnitKind.safeParse(c.req.query('kind') ?? undefined);
    const archivedQuery = c.req.query('archived');
    if ((c.req.query('kind') !== undefined && !kind.success) || (archivedQuery !== undefined && archivedQuery !== 'true' && archivedQuery !== 'false')) {
      throw new ApiError('BAD_REQUEST');
    }
    const items = await withSession(db, session, async (tx) => readUnits(tx, session, await sync.check(tx, session, 'manage_units'), {
      kind: kind.success ? kind.data : undefined, archived: archivedQuery === undefined ? undefined : archivedQuery === 'true',
    }));
    return c.json(orgUnitList.parse({ items }));
  });

  routes.post('/org-units', async (c) => {
    const input = await parse(c.req.raw, orgUnitCreate);
    const session = c.get('session');
    const id = 'ou_' + randomUUID();
    const channelId = 'chn_' + randomUUID();
    const members = [...new Set(input.member_ids)];
    const agents = [...new Set(input.agent_ids)];
    const objects: AuthzObject[] = [{ type: 'org_unit', id }, { type: 'channel', id: channelId }];
    const created = await guarded(() => withSession(db, session, async (tx) => {
      const core = await sync.check(tx, session, 'manage_units');
      if (input.kind === 'department') await sync.require(tx, session, 'manage_units');
      else await sync.require(tx, session, 'create_channel');
      if (agents.length > 0 && !core) throw new ApiError('FORBIDDEN');
      const lead = input.lead_user_id ?? session.userId;
      const others = members.filter((userId) => userId !== lead);
      const people = [lead, ...others];
      const known = await workspacePeople(tx, session.tenantId, people);
      if (people.some((userId) => !known.has(userId))) throw new ApiError('BAD_REQUEST');
      const company = await companyAgents(tx, session.tenantId, agents);
      if (agents.some((agentId) => !company.has(agentId))) throw new ApiError('NOT_COMPANY_AGENT');
      // Company Agents in one unit may pass work to each other without asking, also in a new unit. Someone other than the
      // caller, as lead or member, is put in the unit's new private channel: the same rule as a new room with them in it.
      if (agents.length > 0 || people.some((userId) => userId !== session.userId)) await refuseWhileComputerUse(tx, session);
      await sql`insert into org_units (id, tenant_id, kind, name, description, due_on, data_level, created_by)
        values (${id}, ${session.tenantId}, ${input.kind}, ${input.name}, ${input.description}, ${input.due_on},
          ${input.data_level}, ${session.userId})`.execute(tx);
      for (const [userId, role] of [[lead, 'lead'] as const, ...others.map((userId) => [userId, 'member'] as const)]) {
        await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
          values (${session.tenantId}, ${id}, 'user', ${userId}, ${role}, ${session.userId})`.execute(tx);
      }
      for (const agentId of agents) {
        await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
          values (${session.tenantId}, ${id}, 'agent', ${agentId}, 'member', ${session.userId})`.execute(tx);
      }
      // The unit's private channel at the unit's level: same name, the lead owns it, the other people are members (company
      // agents are not channel members, A-1). A name taken by another of the creator's private channels fails the whole create.
      await sql`insert into channels (id, tenant_id, name, description, visibility, created_by, unit_id, data_level)
        values (${channelId}, ${session.tenantId}, ${input.name}, ${input.description}, 'private', ${session.userId}, ${id},
          ${input.data_level})`.execute(tx);
      for (const [userId, role] of [[lead, 'owner'] as const, ...others.map((userId) => [userId, 'member'] as const)]) {
        await joinChannel(tx, session, channelId, userId, role);
        await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: channelId, kind: 'channel.member_added', user_id: userId });
      }
      await recordEvent(tx, session, 'created', id, { kind: input.kind, member_count: people.length + agents.length });
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'org_unit.created', objectId: id,
        metadata: { kind: input.kind, channel_id: channelId, lead_id: lead, data_level: input.data_level } });
      await sync.markPending(tx, session.tenantId, objects);
      return detail(tx, session, core, id);
    }));
    await flush(session, objects);
    return c.json(orgUnitDetail.parse(created), 201);
  });

  routes.get('/org-units/:id', async (c) => {
    const session = c.get('session');
    const id = unitId(c.req.param('id'));
    const found = await withSession(db, session, async (tx) => detail(tx, session, await sync.check(tx, session, 'manage_units'), id));
    return c.json('name_only' in found ? orgUnitNameOnly.parse(found) : orgUnitDetail.parse(found));
  });

  routes.patch('/org-units/:id', async (c) => {
    const input = await parse(c.req.raw, orgUnitPatch);
    const session = c.get('session');
    const id = unitId(c.req.param('id'));
    const result = await guarded(() => withSession(db, session, async (tx) => {
      const core = await sync.check(tx, session, 'manage_units');
      // One change at a time, read after the lock: what follows compares with `before` and writes its other fields back.
      await sql`select id from org_units where tenant_id = ${session.tenantId} and id = ${id} for no key update`.execute(tx);
      const before = (await readUnits(tx, session, core, { id })).at(0);
      // A reader who may not see the unit gets the same 404 as for a unit that does not exist; one who sees only its name
      // (inner, not a member) may not change it.
      if (!before) throw new ApiError('NOT_FOUND');
      if ('name_only' in before) throw new ApiError('FORBIDDEN');
      if (input.due_on !== undefined && input.due_on !== null && before.kind !== 'project') throw new ApiError('BAD_REQUEST');
      // An archived unit does not let its company Agents pass work to each other; back from the archive, it does again.
      if (before.archived && input.archived === false && await hasAgents(tx, session, id)) await refuseWhileComputerUse(tx, session);
      // What this reader may change is enforced in the database (policy unit_update: core, lead, 督導; trigger: archive only
      // by core or the 督導). A rename also renames the channel (trigger org_units_cascade, policy unit_channel_change).
      const changed = (await sql<{ id: string }>`update org_units set
          name = ${input.name ?? before.name},
          description = ${input.description ?? before.description},
          due_on = ${input.due_on === undefined ? before.due_on : input.due_on},
          archived = ${input.archived ?? before.archived},
          updated_at = now()
        where tenant_id = ${session.tenantId} and id = ${id} returning id`.execute(tx)).rows.at(0);
      // RLS hid the row from the update: a plain member of the unit, who may read but not edit.
      if (!changed) throw new ApiError('FORBIDDEN');
      const fields = Object.keys(input).sort();
      await recordEvent(tx, session, 'updated', id, { fields: fields.join(',') });
      if (input.name !== undefined && input.name !== before.name) {
        await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'org_unit.renamed', objectId: id });
      }
      if (input.archived !== undefined && input.archived !== before.archived) {
        await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId,
          action: input.archived ? 'org_unit.archived' : 'org_unit.unarchived', objectId: id });
      }
      return detail(tx, session, core, id);
    }));
    return c.json('name_only' in result ? orgUnitNameOnly.parse(result) : orgUnitDetail.parse(result));
  });

  routes.post('/org-units/:id/members', async (c) => {
    const input = await parse(c.req.raw, orgUnitMemberAdd);
    const session = c.get('session');
    const id = unitId(c.req.param('id'));
    const objects: AuthzObject[] = [{ type: 'org_unit', id }];
    const result = await guarded(() => withSession(db, session, async (tx) => {
      const core = await sync.check(tx, session, 'manage_units');
      const unit = (await readUnits(tx, session, core, { id })).at(0);
      if (!unit) throw new ApiError('NOT_FOUND');
      if ('name_only' in unit) throw new ApiError('FORBIDDEN');
      const memberId = input.member_id;
      if (input.member_kind === 'agent') {
        // Only core adds an agent (A-5 stricter reading); the database repeats it (policy unit_member_add).
        if (!core) throw new ApiError('FORBIDDEN');
        if (!(await companyAgents(tx, session.tenantId, [memberId])).has(memberId)) throw new ApiError('NOT_COMPANY_AGENT');
      } else if (!(await workspacePeople(tx, session.tenantId, [memberId])).has(memberId)) {
        throw new ApiError('BAD_REQUEST');
      }
      if (unit.archived) throw new ApiError('UNIT_ARCHIVED');
      await refuseWhileComputerUse(tx, session);
      const inserted = (await sql<{ member_id: string }>`insert into org_unit_members
          (tenant_id, unit_id, member_kind, member_id, role, added_by)
        values (${session.tenantId}, ${id}, ${input.member_kind}, ${memberId}, ${input.role}, ${session.userId})
        on conflict do nothing returning member_id`.execute(tx)).rows.at(0);
      if (inserted) {
        const channelId = await unitChannel(tx, session.tenantId, id);
        // Agents are never channel members (A-1). For a person the channel row is made under br_can_add_member's unit rule
        // (the adder is core, the lead or the 督導, the person is already in the unit with the matching role).
        if (input.member_kind === 'user' && channelId) {
          await joinChannel(tx, session, channelId, memberId, input.role === 'lead' ? 'owner' : 'member');
          await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: channelId, kind: 'channel.member_added', user_id: memberId });
          objects.push({ type: 'channel', id: channelId });
        }
        await recordEvent(tx, session, 'updated', id, { member_kind: input.member_kind, role: input.role });
        await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'org_unit.member_added', objectId: id,
          metadata: { member_kind: input.member_kind, member_id: memberId, role: input.role } });
        await sync.markPending(tx, session.tenantId, objects);
      }
      return { inserted: !!inserted, unit: await detail(tx, session, core, id) };
    }));
    if (result.inserted) await flush(session, objects);
    return c.json(orgUnitDetail.parse(result.unit), result.inserted ? 201 : 200);
  });

  routes.delete('/org-units/:id/members/:kind/:memberId', async (c) => {
    const session = c.get('session');
    const id = unitId(c.req.param('id'));
    const kind = c.req.param('kind');
    const memberId = c.req.param('memberId');
    if (kind !== 'user' && kind !== 'agent') throw new ApiError('NOT_FOUND');
    const objects: AuthzObject[] = [{ type: 'org_unit', id }];
    await guarded(() => withSession(db, session, async (tx) => {
      const core = await sync.check(tx, session, 'manage_units');
      const unit = (await readUnits(tx, session, core, { id })).at(0);
      if (!unit) throw new ApiError('NOT_FOUND');
      if ('name_only' in unit) throw new ApiError('FORBIDDEN');
      const row = (await sql<{ role: 'lead' | 'member' }>`select role from org_unit_members where tenant_id = ${session.tenantId}
        and unit_id = ${id} and member_kind = ${kind} and member_id = ${memberId}`.execute(tx)).rows.at(0);
      if (!row) throw new ApiError('NOT_FOUND');
      if (row.role === 'lead') {
        await sql`select id from org_units where tenant_id = ${session.tenantId} and id = ${id} for update`.execute(tx);
        const leads = (await sql<{ lead: string }>`select lead from br_unit_leads(${session.tenantId}, ${id}) as lead`.execute(tx)).rows
          .map((lead) => lead.lead);
        if (leads.includes(memberId) && leads.length <= 1) throw new ApiError('LAST_LEAD');
      }
      // Policy unit_member_remove decides who may take out whom. A refused delete removes no row (RLS): that is a 403.
      const removed = (await sql<{ member_id: string }>`delete from org_unit_members where tenant_id = ${session.tenantId}
        and unit_id = ${id} and member_kind = ${kind} and member_id = ${memberId} returning member_id`.execute(tx)).rows.at(0);
      if (!removed) throw new ApiError('FORBIDDEN');
      const channelId = await unitChannel(tx, session.tenantId, id);
      if (kind === 'user' && channelId) {
        await sql`delete from channel_members where tenant_id = ${session.tenantId} and channel_id = ${channelId}
          and user_id = ${memberId}`.execute(tx);
        const kept = (await sql<{ user_id: string }>`select user_id from channel_members where tenant_id = ${session.tenantId}
          and channel_id = ${channelId} and user_id = ${memberId}`.execute(tx)).rows.at(0);
        if (kept) throw new ApiError('FORBIDDEN');
        objects.push({ type: 'channel', id: channelId });
        await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: channelId, kind: 'channel.member_removed', user_id: memberId });
      }
      await recordEvent(tx, session, 'updated', id, { member_kind: kind });
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'org_unit.member_removed', objectId: id,
        metadata: { member_kind: kind, member_id: memberId, role: row.role } });
      await sync.markPending(tx, session.tenantId, objects);
    }));
    await flush(session, objects);
    return c.body(null, 204);
  });

  return routes;
}

