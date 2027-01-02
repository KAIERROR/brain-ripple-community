// One company per test for the change drafts (src/change-drafts.ts): real sign-ins, everybody's own staff agent and Bridge,
// and a permission service and an audit store that a test can break. Every name is made up.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { after } from 'node:test';
import { sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { bridgeTask } from '@brain-ripple/contracts/bridge';
import { changeDraftApplied, changeDraftCreateResult, changeDraftView } from '@brain-ripple/contracts/change-drafts';
import type { Tier } from '@brain-ripple/contracts/members';
import type { Audit } from '../src/audit-port.ts';
import { createAuthenticatedApp } from '../src/auth.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';
import { openDb, withSystemTenant } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { bridgeTokenHash } from '../src/orchestration-routes.ts';
import { fgaTestOptions, settled, TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
export const db = openDb(url);
export const admin = openDb(adminUrl);
export const syncDb = openDb(syncDatabaseUrl(process.env) ?? url, undefined, { max: 2, name: 'change draft test pool' });

/** The two faults a test switches on: the permission service does not answer, and one audit record fails. */
export const fault = { permissions: false, audit: '' };
const fgaUrl = process.env.OPENFGA_TEST_URL;
const real: Authz = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz();
const permissions = new Proxy(real, {
  get(target, name) {
    const value: unknown = Reflect.get(target, name);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]): unknown => {
      if (fault.permissions) return Promise.reject(new Error('FAKE: the permission service is down'));
      return Reflect.apply(value, target, args);
    };
  },
});
export const recorder: Audit = {
  record: (tx, input) => input.action === fault.audit ? Promise.reject(new Error('FAKE audit failure')) : audit.record(tx, input),
};
export const sync = new TestAuthzSync(db, permissions, undefined, { syncDb, retryWhen: () => !fault.permissions });

const baseURL = 'http://localhost:4310';
const webOrigin = 'http://localhost:5187';
const secret = randomUUID() + randomUUID();
const pepper = 'test-pepper-' + randomUUID();
const appWith = (staffChangeDrafts: boolean) => createAuthenticatedApp(db, { baseURL, webOrigin, secret }, recorder,
  { authzSync: sync, bridgeTokenPepper: pepper, staffChangeDrafts, claimWaitMs: 0, notice: { gate: false } });
const apps = { on: appWith(true), disabled: appWith(false) };

after(async () => {
  await sync.stopRetry();
  await db.destroy();
  await admin.destroy();
  await syncDb.destroy();
});

export interface TaskOptions {
  agentId?: string;
  origin?: string;
  workOrigin?: string;
  entry?: object;
  /** The task this one takes over from. */
  parent?: string;
  workItem?: string;
  people?: boolean;
}
export interface Answer { status: number; text: string; json: unknown; cache: string | null }
interface Channel { visibility?: 'public' | 'private'; data_level?: string; name?: string }

/** The first core member is the workspace admin. `names` replaces what somebody is called. */
export async function company(tiers: Record<string, Tier>, names: Partial<Record<string, string>> = {}) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_chd_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((who, index) => [who, 'usr_chd_' + String(index) + '_' + suffix]));
  const emailOf = (who: string) => ids[who] + '@example.test';
  const cookies = new Map<string, string>();
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'FAKE change drafts')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'FAKE change drafts', ${tenantId}, now())`.execute(tx);
    for (const [who, tier] of Object.entries(tiers)) {
      const id = ids[who];
      await tx.insertInto('user').values({
        id, name: names[who] ?? 'FAKE-NAME ' + who, email: emailOf(who), emailVerified: true,
      }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - make_interval(days => 10)
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
      const token = createHash('sha256').update('session' + id).digest('hex').slice(0, 32);
      await sql`insert into "session" (id, "userId", token, "expiresAt", "createdAt", "updatedAt", "activeOrganizationId")
        values (${randomUUID()}, ${id}, ${token}, now() + interval '1 day', now(), now(), ${tenantId})`.execute(tx);
      cookies.set(who, 'better-auth.session_token='
        + encodeURIComponent(token + '.' + createHmac('sha256', secret).update(token).digest('base64')));
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  // On a busy machine the first try can run out of time; the retry then confirms it.
  await sync.flush(tenantId, [object]);
  await settled(admin, tenantId);

  const session = (who: string): DbSession => ({ tenantId, userId: ids[who] });
  async function send(headers: Record<string, string>, resource: string, method: string, body: object | undefined, on: boolean): Promise<Answer> {
    const response = await (on ? apps.on : apps.disabled).request(baseURL + '/api' + resource, {
      method, headers: { ...headers, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) as unknown : null, cache: response.headers.get('cache-control') };
  }
  /** As a signed-in person. */
  const call = (who: string, resource: string, method = 'GET', body?: object, on = true) =>
    send({ cookie: cookies.get(who) ?? '', origin: webOrigin }, resource, method, body, on);

  const bridges = new Map<string, { id: string; token: string }>();
  async function bridgeOf(who: string) {
    const known = bridges.get(who);
    if (known) return known;
    const id = 'brg_' + randomUUID().slice(0, 12);
    const token = createHash('sha256').update(id).digest('base64url');
    await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
      values (${id}, ${tenantId}, ${ids[who]}, 'test', ${bridgeTokenHash(pepper, token)}, now())`.execute(admin);
    const made = { id, token };
    bridges.set(who, made);
    return made;
  }
  /** As somebody's Mac. */
  const bridge = async (who: string, resource: string, body: object, on = true) =>
    send({ authorization: 'Bearer ' + (await bridgeOf(who)).token }, '/bridge' + resource, 'POST', body, on);

  const staffOf = async (who: string) => (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId}
    and kind = 'staff' and owner_id = ${ids[who]}`.execute(admin)).rows[0].id;
  async function agent(who: string) {
    const id = 'agt_' + randomUUID();
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${id}, ${tenantId}, 'personal', ${'FAKE agent ' + id.slice(-4)}, ${ids[who]}, 'test', 'bridge',
        '{"engine":"claude","model":""}', '{"space_ids":[],"channel_ids":[],"tools":[]}',
        '{"summary":"test","skills":[],"examples":[]}')`.execute(admin);
    await sync.markPendingCommitted(tenantId, { type: 'agent', id });
    await sync.flush(tenantId, [{ type: 'agent', id }]);
    await settled(admin, tenantId);
    return id;
  }

  /** A running task on `who`'s Mac: unless the options say otherwise, asked in the private conversation with their own staff agent. */
  async function task(who: string, options: TaskOptions = {}) {
    const id = 'tsk_' + randomUUID().slice(0, 12);
    const handoff = 'hnd_' + id.slice(4);
    const agentId = options.agentId ?? await staffOf(who);
    const mac = await bridgeOf(who);
    const hop = options.parent ? 2 : 1;
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body)
      values (${handoff}, ${tenantId}, ${ids[who]}, ${agentId}, ${hop}, ${options.parent ?? null}, ${JSON.stringify({
        version: 1, id: handoff, tenant_id: tenantId, origin_user_id: ids[who],
        chain: [{ kind: 'user', id: ids[who] }, { kind: 'agent', id: agentId }], hop, to_agent_id: agentId, action_level: 'A0',
        data_level: 'internal', task: { title: 'FAKE task', instructions: 'FAKE task', expected_output: '' },
        context: { message_ids: [], source_ids: [], ...(options.workItem && { work_item_id: options.workItem }) },
        ...(options.entry && { entry: options.entry }), parent_task_id: options.parent ?? null, request_id: 'req_' + id.slice(4),
        created_at: new Date().toISOString() })}::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id,
        claimed_by_bridge, work_origin, origin, people_touched)
      values (${id}, ${tenantId}, ${handoff}, ${agentId}, ${ids[who]}, 'running', 'bridge', 'internal', ${'req_' + id.slice(4)},
        ${mac.id}, ${options.workOrigin ?? 'staff'}, ${options.origin ?? 'person'}, ${options.people ?? false})`.execute(admin);
    return id;
  }

  const tool = (who: string, taskId: string, name: 'people' | 'channels' | 'create', body: object, on = true) =>
    bridge(who, '/tasks/' + taskId + '/change-drafts/' + name, body, on);
  /** The task as `who`'s Mac gets it when it asks for work: whether the run is offered the three tools. */
  async function offered(who: string, taskId: string, on = true) {
    return (await handed(who, taskId, on)).change_drafts === true;
  }
  /** The whole task as `who`'s Mac gets it when it asks for work. */
  async function handed(who: string, taskId: string, on = true) {
    await sql`update agent_tasks set status = 'queued', claimed_by_bridge = null where tenant_id = ${tenantId} and id = ${taskId}`
      .execute(admin);
    const beat = await bridge(who, '/heartbeat',
      { accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], running_task_ids: [] }, on);
    assert.equal(beat.status, 200, beat.text);
    const claim = await bridge(who, '/claim', {}, on);
    assert.equal(claim.status, 200, claim.text);
    const given = bridgeTask.parse((claim.json as { task: unknown }).task);
    assert.equal(given.task_id, taskId);
    return given;
  }
  /** What the staff agent hears when it prepares one change, in a task of its own unless there is one. */
  async function prepare(who: string, body: object, taskId?: string) {
    const answer = await tool(who, taskId ?? await task(who), 'create', body);
    assert.equal(answer.status, 200, answer.text);
    return changeDraftCreateResult.parse(answer.json);
  }
  async function draft(who: string, body: object, taskId?: string) {
    const answer = await prepare(who, body, taskId);
    assert.ok(answer.outcome === 'drafted', JSON.stringify(answer));
    return answer.id;
  }
  async function card(who: string, id: string) {
    const answer = await call(who, '/change-drafts/' + id);
    assert.equal(answer.status, 200, answer.text);
    return changeDraftView.parse(answer.json);
  }
  const apply = (who: string, id: string, version: string) => call(who, '/change-drafts/' + id + '/apply', 'POST', { version });
  /** Reads the card and presses it. */
  async function press(who: string, id: string) {
    const answer = await apply(who, id, (await card(who, id)).version);
    assert.equal(answer.status, 200, answer.text);
    return changeDraftApplied.parse(answer.json);
  }

  async function channel(who: string, input: Channel = {}) {
    const answer = await call(who, '/channels', 'POST', { name: 'fake-room-' + randomUUID().slice(0, 8), ...input });
    assert.equal(answer.status, 201, answer.text);
    return (answer.json as { id: string }).id;
  }
  const inChannel = async (id: string, who: string) => (await sql`select 1 from channel_members where tenant_id = ${tenantId}
    and channel_id = ${id} and user_id = ${ids[who]}`.execute(admin)).rows.length > 0;
  const tierOf = async (who: string) => (await sql<{ tier: Tier }>`select tier from member_tiers where tenant_id = ${tenantId}
    and user_id = ${ids[who]}`.execute(admin)).rows.at(0)?.tier;
  const invitations = async () => (await sql<{ id: string; email: string; days: number }>`select id, email,
    round(extract(epoch from "expiresAt" - now()) / 86400)::int as days from "invitation"
    where "organizationId" = ${tenantId}`.execute(admin)).rows;
  /** Every draft the database holds, past every policy, oldest first. */
  const stored = async () => (await sql<Record<string, unknown> & { id: string; status: string }>`select * from staff_change_drafts
    where tenant_id = ${tenantId} order by created_at, id`.execute(admin)).rows;
  const statusOf = async (id: string) => (await stored()).find((row) => row.id === id)?.status;
  const marks = async (taskId: string) => (await sql<{ people_touched: boolean; limited_touched: boolean }>`select people_touched,
    limited_touched from agent_tasks where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin)).rows[0];
  /** The audit records of the drafts, after checking the whole chain. */
  async function records(action = 'change_draft.%') {
    const chain = await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId));
    assert.equal(chain.firstBreak, null);
    return (await sql<{ action: string; actor_id: string | null; object_id: string | null; metadata: Record<string, unknown> }>`select
      action, actor_id, object_id, metadata from audit_records where tenant_id = ${tenantId} and action like ${action}
      order by seq`.execute(admin)).rows;
  }
  /** Closed drafts of `who`, made `ago` before now: they count for the daily limit only. */
  async function pastDrafts(who: string, n: number, ago: string) {
    await sql`insert into staff_change_drafts (id, tenant_id, requested_by, requester_tier, agent_id, task_id, kind, valid_days,
        to_tier, status, created_at, expires_at, decided_at)
      select 'chd_' || md5(${tenantId + who + ago}::text || i), ${tenantId}, ${ids[who]}, 'core', 'agt_fake', 'tsk_fake', 'invite', 7,
        'outer', 'cancelled', now() - ${ago}::interval, now(), now() - ${ago}::interval
      from generate_series(1, ${n}::int) i`.execute(admin);
  }
  const removeMember = async (who: string, by: string) => {
    const answer = await call(by, '/members/' + ids[who], 'DELETE');
    assert.equal(answer.status, 204, answer.text);
  };
  const setTier = async (who: string, tier: Tier, by: string) => {
    const answer = await call(by, '/members/' + ids[who] + '/tier', 'PUT', { tier });
    assert.equal(answer.status, 200, answer.text);
  };
  return {
    tenantId, ids, emailOf, session, call, bridge, bridgeOf, staffOf, agent, task, tool, prepare, draft, card, apply, press, channel,
    offered, handed, inChannel, tierOf, invitations, stored, statusOf, marks, records, pastDrafts, removeMember, setTier,
  };
}
export type Company = Awaited<ReturnType<typeof company>>;
