import { randomUUID } from 'node:crypto';
import { after, before } from 'node:test';
import { sql } from 'kysely';
import { openDb } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to a migrated and seeded test database');
export const db = openDb(url);
export const admin = openDb(adminUrl);

const run = randomUUID().slice(0, 8);
export const tenantId = 'tnt_sp_' + run;
export const otherCompany = 'tnt_sp_other_' + run;
const names = ['ann', 'ben', 'gone', 'eli'] as const;
export type Who = typeof names[number];
export const people = Object.fromEntries(names.map((name) => [name, 'usr_sp_' + name + '_' + run])) as Record<Who, string>;
export const as = (who: Who) => ({ tenantId: who === 'eli' ? otherCompany : tenantId, userId: people[who] });
export const agentOf = (who: Who) => 'agt_sp_' + who + '_' + run;
export const bridgeOf = (who: Who) => 'brg_sp_' + who + '_' + run;
let serial = 0;
export const id = (prefix: string) => prefix + '_sp_' + run + '_' + String(++serial);
export const code = (error: unknown) => (error as { code?: string }).code;

before(async () => {
  await admin.transaction().execute(async (tx) => {
    for (const company of [tenantId, otherCompany]) {
      await sql`insert into tenants (id, name) values (${company}, 'S6p-134a fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${company}, 'S6p-134a fixture', ${company}, now())`
        .execute(tx);
    }
    for (const who of names) {
      await tx.insertInto('user').values({ id: people[who], name: who, email: people[who] + '@example.test', emailVerified: true })
        .execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: as(who).tenantId, userId: people[who],
        role: 'member', createdAt: new Date() }).execute();
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${agentOf(who)}, ${as(who).tenantId}, 'personal', 'S6p-134a agent', ${people[who]}, 'test', 'bridge',
          ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
          ${JSON.stringify({ summary: 'S6p-134a', skills: [], examples: [] })})`.execute(tx);
      // Seen long ago: offline for the sweep.
      await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
        values (${bridgeOf(who)}, ${as(who).tenantId}, ${people[who]}, 'S6p-134a', ${randomUUID().replaceAll('-', '').repeat(2)},
          now() - interval '1 hour')`.execute(tx);
    }
  });
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

/** What an 'a2a' task must name (119 agent_tasks_a2a_fields): the Agent message it answers, its asker and a level limit. */
async function askedByBen(tx: DbTransaction, askerTask: string) {
  const channelId = id('chn');
  const messageId = id('msg');
  await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level)
    values (${channelId}, ${tenantId}, ${channelId}, 'private', ${people.ben}, 'internal')`.execute(tx);
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, agent_owner_id, task_id,
      expects_reply, depth)
    values (${messageId}, ${tenantId}, ${channelId}, 1, 'general', 'S6p-134a', ${people.ben}, 'agent_message', ${agentOf('ben')},
      ${people.ben}, ${askerTask}, true, 1)`.execute(tx);
  return { asker: people.ben, message: messageId, ceiling: 'internal' };
}

/** A task of `who` (written as the admin), running on their offline Bridge; an 'a2a' one answers Ben's Agent. */
export async function task(who: Who, origin: 'person' | 'schedule' | 'a2a' | 'staff_plan', runtime: 'bridge' | 'cloud' = 'bridge') {
  const taskId = id('tsk');
  const handoffId = id('hnd');
  const askerTask = origin === 'a2a' ? await task('ben', 'person') : null;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body)
      values (${handoffId}, ${as(who).tenantId}, ${people[who]}, ${agentOf(who)}, 1, null, '{}'::jsonb)`.execute(tx);
    const a2a = askerTask === null ? null : await askedByBen(tx, askerTask);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        claimed_by_bridge, lease_until, request_id, origin, a2a_asker_id, a2a_message_id, a2a_data_ceiling)
      values (${taskId}, ${as(who).tenantId}, ${handoffId}, ${agentOf(who)}, ${people[who]}, 'running', ${runtime}, 'internal',
        ${runtime === 'bridge' ? bridgeOf(who) : null}, ${runtime === 'bridge' ? sql`now() + interval '1 minute'` : null},
        ${id('req')}, ${origin}, ${a2a?.asker ?? null}, ${a2a?.message ?? null}, ${a2a?.ceiling ?? null})`.execute(tx);
  });
  return taskId;
}

interface PlanInput { owner?: Who; status?: string; planTaskId?: string | null; reason?: string | null; decidedAt?: boolean }
export function insertPlan(tx: DbTransaction, plan: PlanInput = {}) {
  const status = plan.status ?? 'planning';
  return sql<{ id: string }>`insert into staff_plans (id, tenant_id, owner_id, request_id, plan_task_id, status, input, candidate_ids,
      fallback_reason, decided_at, expires_at)
    values (${id('spl')}, ${as(plan.owner ?? 'ann').tenantId}, ${people[plan.owner ?? 'ann']}, ${id('req')},
      ${plan.planTaskId ?? null}, ${status}, '{"action_level":"A0"}'::jsonb, ${[agentOf('ann')]}::text[],
      ${plan.reason === undefined ? (status === 'fallback' ? 'offline' : null) : plan.reason},
      ${plan.decidedAt ? sql`now()` : null}, now() + interval '90 seconds')
    returning id`.execute(tx);
}

export const bump = (tx: DbTransaction, who: Who, day = '2000-01-01') => sql<{ day: string; count: number }>`
  insert into staff_ai_usage as u (tenant_id, user_id, day, count) values (${as(who).tenantId}, ${people[who]}, ${day}::date, 1)
  on conflict (tenant_id, user_id, day) do update set count = u.count + 1 returning day::text as day, count`.execute(tx);
