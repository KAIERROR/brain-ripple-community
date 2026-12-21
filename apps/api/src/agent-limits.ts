import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  AgentPauseId, agentLimitsMe, agentLimitStreakDays, agentPauseCreate, agentPauseCreated, agentPauseList, agentPauseListQuery,
} from '@brain-ripple/contracts/a2a';
import type { AgentLimitsMe } from '@brain-ripple/contracts/a2a';
import type { Audit } from './audit-port.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import { withSession, withSessionReadOnly } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { countUnderLock, dayStart, hourStart, limitDate, limitOf, limitToday, recordLimitRefusal } from './limits.ts';

type Db = ReturnType<typeof openDb>;

export type AgentMessageRefusal = 'daily_limit' | 'hourly_limit' | 'thread_limit';
export type AgentMessageCount = { ok: true } | { ok: false; error_kind: AgentMessageRefusal };

export async function countAgentMessage(tx: DbTransaction, session: DbSession, audit: Audit, input: {
  taskId: string; channelId: string; topic: string; targetAgentIds: readonly string[]; asks: boolean;
}): Promise<AgentMessageCount> {
  const task = (await sql<{ agent_id: string }>`select agent_id from agent_tasks where tenant_id = ${session.tenantId}
    and id = ${input.taskId} and origin_user_id = ${session.userId}`.execute(tx)).rows.at(0);
  if (!task) throw new ApiError('NOT_FOUND');
  const channel = (await sql`select id from channels where tenant_id = ${session.tenantId} and id = ${input.channelId}
    and br_can_read_channel(tenant_id, id)
    for no key update`.execute(tx)).rows.at(0);
  if (!channel) throw new ApiError('NOT_FOUND');
  const refuse = async (kind: AgentMessageRefusal): Promise<AgentMessageCount> => {
    await recordLimitRefusal(tx, audit, {
      tenantId: session.tenantId, actorId: session.userId, action: 'agent_message.refused', objectId: input.taskId,
      metadata: { channel_id: input.channelId, agent_id: task.agent_id, error_kind: kind },
    });
    return { ok: false, error_kind: kind };
  };
  if (input.asks && await roundTripsSincePerson(tx, session, input.channelId, input.topic)
    >= limitOf('a2a_thread_round_trips')) {
    return refuse('thread_limit');
  }
  const window = await countUnderLock(tx,
    sql`select br_count_agent_usage(${input.taskId}, ${sql.val([...input.targetAgentIds])}::text[])`);
  return window ? refuse(window) : { ok: true };
}

/** Agent messages that asked for a reply in this thread since its last person message (any person, any time). */
async function roundTripsSincePerson(tx: DbTransaction, session: DbSession, channelId: string, topic: string) {
  const row = (await sql<{ n: string }>`select count(*) as n from messages m
    where m.tenant_id = ${session.tenantId} and m.channel_id = ${channelId} and m.topic = ${topic}
      and m.kind = 'agent_message' and m.expects_reply
      and m.seq > coalesce((select max(p.seq) from messages p where p.tenant_id = m.tenant_id
        and p.channel_id = m.channel_id and p.topic = m.topic and p.kind = 'user'), 0)`.execute(tx)).rows.at(0);
  return Number(row?.n ?? 0);
}

/** An owner, channel or company pause holds this Agent (in this channel). An Agent the function cannot find: true. */
export async function agentPaused(tx: DbTransaction, agentId: string, channelId: string | null): Promise<boolean> {
  const row = (await sql<{ paused: boolean }>`select paused from br_a2a_target(${agentId}, ${channelId})`.execute(tx))
    .rows.at(0);
  return row?.paused ?? true;
}

// ---- routes ---------------------------------------------------------------------------------------------------------

type PauseScope = 'owner' | 'channel' | 'tenant';

async function isCore(tx: DbTransaction) {
  return (await sql<{ core: boolean | null }>`select br_is_admin() as core`.execute(tx)).rows.at(0)?.core === true;
}

/**
 * The channel owner (br_channel_role): FORBIDDEN for another reader of the channel, NOT_FOUND for anyone else. A unit's
 * manager sees the row of the unit's channel without being in it (081), so the read check is explicit.
 */
async function requireChannelOwner(tx: DbTransaction, session: DbSession, channelId: string) {
  const row = (await sql<{ role: string | null }>`select br_channel_role(c.tenant_id, c.id) as role from channels c
    where c.tenant_id = ${session.tenantId} and c.id = ${channelId} and br_can_read_channel(c.tenant_id, c.id)`
    .execute(tx)).rows.at(0);
  if (!row) throw new ApiError('NOT_FOUND');
  if (row.role !== 'owner') throw new ApiError('FORBIDDEN');
}

export function agentLimitRoutes(db: Db, audit: Audit) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();

  routes.post('/agent-pauses', async (c) => {
    const parsed = agentPauseCreate.safeParse(await readBody(c.req.raw));
    if (!parsed.success) throw new ApiError('BAD_REQUEST');
    const input = parsed.data;
    const session = c.get('session');
    const result = await withSession(db, session, async (tx) => {
      if (input.scope === 'owner' && input.agent_id) {
        // One's own Agent only: another person's Agent one can see is FORBIDDEN, one one cannot see NOT_FOUND.
        const agent = (await sql<{ owner_id: string }>`select owner_id from agents where tenant_id = ${session.tenantId}
          and id = ${input.agent_id}`.execute(tx)).rows.at(0);
        if (!agent) throw new ApiError('NOT_FOUND');
        if (agent.owner_id !== session.userId) throw new ApiError('FORBIDDEN');
      }
      if (input.scope === 'channel' && input.channel_id) await requireChannelOwner(tx, session, input.channel_id);
      if (input.scope === 'tenant' && !await isCore(tx)) throw new ApiError('FORBIDDEN');
      const id = 'aps_' + randomUUID();
      let inserted: { id: string } | undefined;
      try {
        inserted = (await sql<{ id: string }>`insert into agent_auto_pauses (id, tenant_id, scope, agent_id, owner_id,
            channel_id, paused_by)
          values (${id}, ${session.tenantId}, ${input.scope}, ${input.agent_id ?? null},
            ${input.scope === 'owner' ? session.userId : null}, ${input.channel_id ?? null}, ${session.userId})
          on conflict do nothing returning id`.execute(tx)).rows.at(0);
      } catch (error) {
        // An unknown Agent (the foreign key): as unknown as anywhere else.
        if ((error as { code?: unknown }).code === '23503') throw new ApiError('NOT_FOUND');
        throw error;
      }
      if (!inserted) {
        // Already paused in this scope: the same pause, nothing new written.
        const existing = (await sql<{ id: string }>`select id from agent_auto_pauses where tenant_id = ${session.tenantId}
          and scope = ${input.scope} and coalesce(agent_id, '') = ${input.agent_id ?? ''}
          and coalesce(owner_id, '') = ${input.scope === 'owner' ? session.userId : ''}
          and coalesce(channel_id, '') = ${input.channel_id ?? ''}`.execute(tx)).rows.at(0);
        if (!existing) throw new ApiError('CONFLICT');
        return { id: existing.id, created: false };
      }
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'agent.paused', objectId: id,
        metadata: { pause_scope: input.scope, ...(input.agent_id && { agent_id: input.agent_id }),
          ...(input.channel_id && { channel_id: input.channel_id }) },
      });
      return { id, created: true };
    });
    return c.json(agentPauseCreated.parse({ id: result.id }), result.created ? 201 : 200);
  });

  // the pauses of one channel, for its owner only (a member 403, anyone else 404, like POST). Read only.
  routes.get('/agent-pauses', async (c) => {
    const query = agentPauseListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    const pauses = await withSessionReadOnly(db, session, async (tx) => {
      await requireChannelOwner(tx, session, query.data.channel_id);
      return (await sql<{ id: string; agent_id: string | null; channel_id: string; paused_by: string;
        paused_at: Date | string }>`select id, agent_id, channel_id, paused_by, paused_at from agent_auto_pauses
        where tenant_id = ${session.tenantId} and scope = 'channel' and channel_id = ${query.data.channel_id}
        order by paused_at, id`.execute(tx)).rows;
    });
    return c.json(agentPauseList.parse({
      pauses: pauses.map((p) => ({ ...p, scope: 'channel', paused_at: new Date(p.paused_at).toISOString() })),
    }));
  });

  routes.delete('/agent-pauses/:id', async (c) => {
    const id = AgentPauseId.safeParse(c.req.param('id'));
    if (!id.success) throw new ApiError('NOT_FOUND');
    const session = c.get('session');
    await withSession(db, session, async (tx) => {
      // One the caller cannot read is unknown. (No FOR UPDATE: the API role has no UPDATE on pauses; the delete
      // below takes the row lock, before the audit lock.)
      const pause = (await sql<{ scope: PauseScope; agent_id: string | null; owner_id: string | null;
        channel_id: string | null }>`select scope, agent_id, owner_id, channel_id from agent_auto_pauses
        where tenant_id = ${session.tenantId} and id = ${id.data}`.execute(tx)).rows.at(0);
      if (!pause) throw new ApiError('NOT_FOUND');
      // Lifted by the same authority that may add it; others who read it (the Agent's owner, who paused) are refused.
      const allowed = pause.scope === 'owner' ? pause.owner_id === session.userId
        : pause.scope === 'channel' ? await channelOwner(tx, session, pause.channel_id)
          : await isCore(tx);
      if (!allowed) throw new ApiError('FORBIDDEN');
      await refuseWhileComputerUse(tx, session);
      const deleted = await sql`delete from agent_auto_pauses where tenant_id = ${session.tenantId} and id = ${id.data}`
        .execute(tx);
      // Lifted by someone else meanwhile.
      if (Number(deleted.numAffectedRows ?? 0) === 0) throw new ApiError('NOT_FOUND');
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'agent.unpaused', objectId: id.data,
        metadata: { pause_scope: pause.scope, ...(pause.agent_id && { agent_id: pause.agent_id }),
          ...(pause.channel_id && { channel_id: pause.channel_id }) },
      });
    });
    return c.body(null, 204);
  });

  // The caller's own numbers only (counters are read through their RLS, owner_id = the caller). Read only.
  routes.get('/agent-limits/me', async (c) => {
    const session = c.get('session');
    return c.json(agentLimitsMe.parse(await withSessionReadOnly(db, session, (tx) => readLimits(tx, session))));
  });

  return routes;
}

async function channelOwner(tx: DbTransaction, session: DbSession, channelId: string | null) {
  if (!channelId) return false;
  return (await sql<{ role: string | null }>`select br_channel_role(${session.tenantId}, ${channelId}) as role`
    .execute(tx)).rows.at(0)?.role === 'owner';
}

async function readLimits(tx: DbTransaction, session: DbSession): Promise<AgentLimitsMe> {
  const { tenantId, userId } = session;
  const agents = (await sql<{ agent_id: string; today: number }>`select a.id as agent_id, coalesce(c.count, 0) as today
    from agents a left join agent_usage_counters c on c.tenant_id = a.tenant_id and c.subject_kind = 'agent'
      and c.subject_id = a.id and c.window_kind = 'day' and c.window_start = ${dayStart} and c.owner_id = ${userId}
    where a.tenant_id = ${tenantId} and a.owner_id = ${userId} order by a.id`.execute(tx)).rows;
  const mine = (await sql<{ today: number; hour: number }>`select
      coalesce(max(count) filter (where window_kind = 'day' and window_start = ${dayStart}), 0) as today,
      coalesce(max(count) filter (where window_kind = 'hour' and window_start = ${hourStart}), 0) as hour
    from agent_usage_counters where tenant_id = ${tenantId} and subject_kind = 'owner' and subject_id = ${userId}
      and owner_id = ${userId}`.execute(tx)).rows.at(0);
  // Scope 'owner' only: a channel or company pause the caller made or is held by is not theirs to show here.
  const pauses = (await sql<{ id: string; agent_id: string | null; paused_at: Date }>`select id, agent_id, paused_at
    from agent_auto_pauses where tenant_id = ${tenantId} and scope = 'owner' and owner_id = ${userId}
    order by paused_at, id`.execute(tx)).rows;
  const today = await limitToday(tx);
  const streak = streakDays(await limitDays(tx, tenantId, userId), today);
  const company = await isCore(tx) ? streakDays(await limitDays(tx, tenantId, '@company'), today) : null;
  return {
    agents: agents.map((row) => ({ agent_id: row.agent_id, today: row.today, limit: limitOf('a2a_agent_daily') })),
    mine: { today: mine?.today ?? 0, hour: mine?.hour ?? 0 },
    streak_days: streak,
    reminder: streak >= agentLimitStreakDays,
    my_pauses: pauses.map((row) => ({ ...row, paused_at: row.paused_at.toISOString() })),
    ...(company !== null && { company: { streak_days: company, reminder: company >= agentLimitStreakDays } }),
  };
}

/**
 * The Asia/Taipei days (YYYY-MM-DD) on which `who` (the caller, or the company pool '@company') reached a limit: a
 * counter of theirs at its cap (no further message could pass in that window; refused ones roll back and leave no row),
 * or a row of agent_limit_hits. Read through their RLS: another person's rows are never seen.
 */
async function limitDays(tx: DbTransaction, tenantId: string, who: string): Promise<Set<string>> {
  const cap = sql`case c.subject_kind || '/' || c.window_kind
    when 'agent/day' then ${limitOf('a2a_agent_daily')}::int
    when 'owner/day' then ${limitOf('a2a_owner_daily')}::int
    when 'owner/hour' then ${limitOf('a2a_owner_hourly')}::int
    when 'asker_pair/day' then ${limitOf('a2a_asker_pair_daily')}::int
    when 'asker_pair/hour' then ${limitOf('a2a_asker_pair_hourly')}::int end`;
  const rows = (await sql<{ day: string }>`select to_char(${limitDate(sql`c.window_start`)}, 'YYYY-MM-DD') as day
      from agent_usage_counters c
      where c.tenant_id = ${tenantId} and c.owner_id = ${who}
        and c.window_start >= now() - interval '40 days' and c.count >= ${cap}
    union
    select to_char(h.day, 'YYYY-MM-DD') from agent_limit_hits h
      where h.tenant_id = ${tenantId} and h.user_id = ${who} and h.day >= current_date - 40`
    .execute(tx)).rows;
  return new Set(rows.map((row) => row.day));
}

/** Days in a row at a limit, ending today, or yesterday while today has not reached one (yet). */
export function streakDays(days: ReadonlySet<string>, today: string): number {
  const shift = (day: string, by: number) => {
    const at = new Date(day + 'T00:00:00Z');
    at.setUTCDate(at.getUTCDate() + by);
    return at.toISOString().slice(0, 10);
  };
  let day = days.has(today) ? today : shift(today, -1);
  let n = 0;
  while (days.has(day)) {
    n += 1;
    day = shift(day, -1);
  }
  return n;
}
