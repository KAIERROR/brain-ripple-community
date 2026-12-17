import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { type RawBuilder, sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { stopResult } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { channelRecord } from '@brain-ripple/contracts/chat';
import type { Tier } from '@brain-ripple/contracts/members';
import { scheduleRecord, webhookTokenResult } from '@brain-ripple/contracts/schedules';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import type { Audit } from '../src/audit-port.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { bridgeTokenHash } from '../src/orchestration-routes.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import type { Scheduler } from '../src/scheduler.ts';
import { ScheduleService } from '../src/schedules.ts';
import { TestAuthzSync } from './fga-test.ts';

// 「停止」 also pauses schedules (disabled_reason emergency_stop), and only each schedule's owner turns it back on.

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new TestAuthzSync(db, memoryAuthz());
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync));

after(async () => {
  await db.destroy();
  await admin.destroy();
});

const buckets: RateBucket[] = ['post', 'create', 'member', 'read', 'agent', 'search', 'webhook', 'invitation', 'badToken'];
const relaxed = () => Object.fromEntries(buckets.map((bucket) => [bucket, slidingWindowLimiter(10_000, 1000)])) as
  Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const openStatuses = ['queued', 'waiting_bridge', 'waiting_quota', 'running', 'awaiting_approval', 'awaiting_decision', 'on_hold'];
const cron = { kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' } as const;
let minute = 0;
/** A fresh cron slot (minute) per call, so firings never share a slot. */
const nextSlot = () => ({ slot: new Date(Date.UTC(2026, 11, 1, 1, 0) + (minute++) * 60_000) });

/** Records what the service asks pg-boss to schedule, without pg-boss. */
function fakeScheduler() {
  const calls: string[] = [];
  const scheduler = {
    schedule: (...args: unknown[]) => { calls.push('schedule ' + String(args[3])); return Promise.resolve(); },
    unschedule: (...args: unknown[]) => { calls.push('unschedule ' + String(args[1])); return Promise.resolve(); },
    boss: { previewSchedule: () => [] as Date[] },
  };
  return { scheduler: scheduler as unknown as Scheduler, calls };
}

interface Answer { status: number; text: string; json: unknown }

async function fixture(tiers: Record<string, Tier>, scheduler?: Scheduler) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_stopsched_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_stopsched_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Stop pauses schedules')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Stop pauses schedules', ${tenantId}, now())`
      .execute(tx);
    await sql`insert into spaces (id, tenant_id, created_by, name, description, status)
      values (${'spc_' + suffix}, ${tenantId}, 'usr_system', 'Stop', '', 'active')`.execute(tx);
    let order = 0;
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      order += 1;
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - make_interval(days => ${100 - order})
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
    }
    const lastCore = Object.entries(tiers).filter(([, tier]) => tier === 'core').at(-1)?.[0];
    if (lastCore) {
      await sql`update tenant_settings set admin_user_id = ${ids[lastCore]} where tenant_id = ${tenantId}`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  const pepper = 'stop-schedules-' + suffix;
  const service = new ScheduleService(db, audit, { scheduler, baseUrl: 'http://localhost:4310', log: () => undefined });
  const resolve = (request: Request) => {
    const who = request.headers.get('cookie');
    const userId = who ? ids[who] : undefined;
    return Promise.resolve(userId ? { tenantId, userId } : null);
  };
  const app = createApp(db, resolve, audit, { authzSync: sync, orchestrator, schedules: service, bridgeTokenPepper: pepper,
    claimWaitMs: 0, rateLimits: relaxed() });
  // The same API, except that the stop's last audit record fails: everything the stop did must roll back with it.
  const failing: Audit = {
    async record(tx, input) {
      if (input.action === 'agent.emergency_stop') throw new Error('audit write failed');
      await audit.record(tx, input);
    },
  };
  const failingApp = createApp(db, resolve, failing, { authzSync: sync, bridgeTokenPepper: pepper, claimWaitMs: 0,
    rateLimits: relaxed() });
  async function request(on: typeof app, who: string, resource: string, method = 'GET', body?: object,
    headers: Record<string, string> = {}): Promise<Answer> {
    const response = await on.request('/api' + resource, {
      method, headers: { ...(who ? { cookie: who } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = response.status === 204 ? '' : await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) as unknown : null };
  }
  const call = (who: string, resource: string, method = 'GET', body?: object, headers: Record<string, string> = {}) =>
    request(app, who, resource, method, body, headers);
  async function stop(who: string, scope: 'mine' | 'tenant') {
    const answer = await call(who, '/stop', 'POST', { scope });
    assert.equal(answer.status, 200, answer.text);
    return stopResult.parse(answer.json);
  }
  async function agent(who: string, kind: 'personal' | 'team') {
    let home: string | undefined;
    if (kind === 'team') {
      const channel = await call(who, '/channels', 'POST', { name: 'home-' + randomUUID().slice(0, 6), visibility: 'public', member_ids: [] });
      assert.equal(channel.status, 201, channel.text);
      home = channelRecord.parse(channel.json).id;
    }
    const created = await call(who, '/agents', 'POST', {
      kind, name: kind + '-' + randomUUID().slice(0, 6), system_prompt: '你是測試 Agent。', runtime: 'bridge',
      model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
      capability: { summary: '測試用', skills: [], examples: [] }, ...(home ? { home_channel_id: home, position: 'outer' } : {}),
    });
    assert.equal(created.status, 201, created.text);
    return agentDetail.parse(created.json);
  }
  async function schedule(who: string, agentId: string, trigger: object = cron) {
    const created = await call(who, '/schedules', 'POST', { agent_id: agentId, title: '例行-' + randomUUID().slice(0, 4),
      instructions: '整理進度', trigger });
    assert.equal(created.status, 201, created.text);
    return scheduleRecord.parse(created.json);
  }
  /** Pairs (once) and heartbeats this person's Bridge. */
  async function online(name: string) {
    const id = 'brg_stopsched_' + name + '_' + suffix;
    const token = createHash('sha256').update(id).digest('base64url');
    await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
      values (${id}, ${tenantId}, ${ids[name]}, 'test', ${bridgeTokenHash(pepper, token)}, now())
      on conflict (tenant_id, id) do update set last_seen_at = now()`.execute(admin);
    const response = await app.request('/api/bridge/heartbeat', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], running_task_ids: [] }) });
    assert.equal(response.status, 200, await response.text());
  }
  async function row(id: string) {
    const found = (await sql<{ enabled: boolean; disabled_reason: string | null; completed_at: Date | null; updated_at: Date }>`
      select enabled, disabled_reason, completed_at, updated_at from schedules where tenant_id = ${tenantId} and id = ${id}`
      .execute(admin)).rows.at(0);
    assert.ok(found, id);
    return found;
  }
  /** Every task and run of this company: a paused schedule must add neither. */
  async function counts() {
    return (await sql<{ tasks: number; runs: number }>`select
        (select count(*)::int from agent_tasks where tenant_id = ${tenantId}) as tasks,
        (select count(*)::int from schedule_runs where tenant_id = ${tenantId}) as runs`.execute(admin)).rows[0];
  }
  async function taskStatus(taskId: string | null) {
    assert.ok(taskId);
    return (await sql<{ status: string }>`select status from agent_tasks where tenant_id = ${tenantId} and id = ${taskId}`
      .execute(admin)).rows.at(0)?.status;
  }
  /** Tasks these schedules started that are still open. */
  async function openTasksOf(scheduleIds: string[]) {
    return (await sql<{ id: string; status: string }>`select t.id, t.status from schedule_runs r
      join agent_tasks t on t.tenant_id = r.tenant_id and t.id = r.task_id
      where r.tenant_id = ${tenantId} and r.schedule_id = any(${scheduleIds}::text[])
        and t.status = any(${openStatuses}::text[]) order by t.id`.execute(admin)).rows;
  }
  async function auditSince(seq: number) {
    const chain = await withSystemTenant(db, tenantId, (tx) => verifyAudit(tx, tenantId));
    assert.equal(chain.firstBreak, null);
    return (await sql<{ actor_id: string | null; action: string; object_id: string | null; metadata: Record<string, unknown> }>`
      select actor_id, action, object_id, metadata from audit_records where tenant_id = ${tenantId} and seq > ${seq}
      order by seq`.execute(admin)).rows;
  }
  async function lastSeq() {
    return Number((await sql<{ seq: string | null }>`select max(seq)::text as seq from audit_records where tenant_id = ${tenantId}`
      .execute(admin)).rows[0]?.seq ?? 0);
  }
  return { tenantId, ids, service, call, callFailing: (who: string, resource: string, method: string, body?: object) =>
    request(failingApp, who, resource, method, body), stop, agent, schedule, online, row, counts, taskStatus, openTasksOf,
  auditSince, lastSeq };
}

type AdminTx = Parameters<Parameters<ReturnType<typeof admin.transaction>['execute']>[0]>[0];
interface LockWait { pid: number; wait_event: string; query: string; blockers: number[]; behind: boolean }
/** Every backend of this database waiting on a lock; `behind` marks those waiting on `holder`, directly or through others. */
async function lockWaits(holder: number) {
  return (await sql<LockWait>`with recursive waiting as materialized (
      select pid, wait_event, query, pg_blocking_pids(pid) as blockers from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    ), behind as (
      select pid from waiting where ${holder}::int = any(blockers)
      union
      select w.pid from waiting w join behind b on b.pid = any(w.blockers)
    )
    select pid, wait_event, query, blockers, pid in (select pid from behind) as behind from waiting order by pid`.execute(admin)).rows;
}
const describeWaits = (waits: LockWait[]) => waits.length === 0 ? 'no backend waits on a lock' : waits.map((wait) =>
  'backend ' + String(wait.pid) + (wait.behind ? ' (behind this test)' : ' (not behind this test)') + ' waits on ' + wait.wait_event
    + ' for ' + wait.blockers.join(', ') + ': ' + wait.query.replace(/\s+/g, ' ')).join('\n');
const flat = (query: string) => query.replace(/\s+/g, ' ');
/** Resolves with the waits once `count` backends wait behind the locks of `tx`. */
async function lockWaiters(tx: AdminTx, count: number) {
  const holder = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows.at(0)?.pid;
  assert.ok(holder);
  const started = Date.now();
  let waits: LockWait[] = [];
  while (Date.now() - started < 5000) {
    waits = await lockWaits(holder);
    if (waits.filter((wait) => wait.behind).length >= count) return waits.filter((wait) => wait.behind);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return assert.fail('expected ' + String(count) + ' backends waiting behind this transaction\n' + describeWaits(waits));
}
async function within<T>(ms: number, work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new Error('still running after ' + String(ms) + ' ms')); }, ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

void test('stop (mine) pauses the schedules the caller set up and those on their agents, and nobody else\'s', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'core' });
  const aliceTeam = await f.agent('alice', 'team');
  const alicePersonal = await f.agent('alice', 'personal');
  const bobTeam = await f.agent('bob', 'team');
  const carolTeam = await f.agent('carol', 'team');
  const own = await f.schedule('alice', aliceTeam.id);
  const ownPersonal = await f.schedule('alice', alicePersonal.id);
  const onHerAgent = await f.schedule('bob', aliceTeam.id);
  // Set up by her on someone else's Agent: paused because she set it up, not because of the Agent.
  const onBobsAgent = await f.schedule('alice', bobTeam.id);
  const bobs = await f.schedule('bob', bobTeam.id);
  const carols = await f.schedule('carol', carolTeam.id);
  const result = await f.stop('alice', 'mine');
  assert.equal(result.paused_schedule_count, 4);
  for (const s of [own, ownPersonal, onHerAgent, onBobsAgent]) {
    const after = await f.row(s.id);
    assert.equal(after.enabled, false, s.id);
    assert.equal(after.disabled_reason, 'emergency_stop', s.id);
  }
  for (const s of [bobs, carols]) {
    const after = await f.row(s.id);
    assert.equal(after.enabled, true, s.id);
    assert.equal(after.disabled_reason, null, s.id);
  }
  // The list says why, to the owner and to the core tier.
  const seen = scheduleRecord.parse((await f.call('bob', '/schedules/' + onHerAgent.id)).json);
  assert.equal(seen.disabled_reason, 'emergency_stop');
});

void test('stop (everyone) pauses every running schedule of this company, and none of another company', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', dave: 'inner' });
  const other = await fixture({ erin: 'core' });
  const aliceTeam = await f.agent('alice', 'team');
  const bobTeam = await f.agent('bob', 'team');
  const davePersonal = await f.agent('dave', 'personal');
  const erinTeam = await other.agent('erin', 'team');
  const ours = [await f.schedule('alice', aliceTeam.id), await f.schedule('bob', bobTeam.id),
    await f.schedule('dave', davePersonal.id)];
  const theirs = await other.schedule('erin', erinTeam.id);
  const result = await f.stop('alice', 'tenant');
  assert.equal(result.paused_schedule_count, 3);
  for (const s of ours) assert.equal((await f.row(s.id)).disabled_reason, 'emergency_stop', s.id);
  const untouched = await other.row(theirs.id);
  assert.equal(untouched.enabled, true);
  assert.equal(untouched.disabled_reason, null);
});

void test('stop leaves schedules already off or completed as they were, and a second stop pauses nothing', async () => {
  const f = await fixture({ alice: 'core' });
  const team = await f.agent('alice', 'team');
  const running = await f.schedule('alice', team.id);
  const turnedOff = await f.schedule('alice', team.id);
  assert.equal((await f.call('alice', '/schedules/' + turnedOff.id, 'PATCH', { enabled: false })).status, 200);
  const completed = await f.schedule('alice', team.id);
  await sql`update schedules set enabled = false, disabled_reason = 'completed', completed_at = now()
    where tenant_id = ${f.tenantId} and id = ${completed.id}`.execute(admin);
  const lost = await f.schedule('alice', team.id);
  await sql`update schedules set enabled = false, disabled_reason = 'owner_lost_access'
    where tenant_id = ${f.tenantId} and id = ${lost.id}`.execute(admin);
  const before = await Promise.all([turnedOff, completed, lost].map((s) => f.row(s.id)));
  assert.equal((await f.stop('alice', 'tenant')).paused_schedule_count, 1);
  assert.deepEqual(await Promise.all([turnedOff, completed, lost].map((s) => f.row(s.id))), before);
  assert.equal((await f.row(running.id)).disabled_reason, 'emergency_stop');
  const pausedAt = (await f.row(running.id)).updated_at;
  assert.equal((await f.stop('alice', 'tenant')).paused_schedule_count, 0);
  assert.deepEqual((await f.row(running.id)).updated_at, pausedAt);
});

void test('a paused cron schedule fires nothing', async () => {
  const f = await fixture({ alice: 'core' });
  const team = await f.agent('alice', 'team');
  await f.online('alice');
  const s = await f.schedule('alice', team.id);
  assert.ok((await f.service.fire(f.tenantId, s.id, 'cron', nextSlot()))?.task_id, 'it fires before the stop');
  await f.stop('alice', 'mine');
  const before = await f.counts();
  assert.equal(await f.service.fire(f.tenantId, s.id, 'cron', nextSlot()), null);
  assert.equal(await f.service.fire(f.tenantId, s.id, 'condition'), null);
  assert.deepEqual(await f.counts(), before);
});

void test('a paused webhook schedule answers 401 and starts nothing', async () => {
  const f = await fixture({ alice: 'core' });
  const team = await f.agent('alice', 'team');
  await f.online('alice');
  const s = await f.schedule('alice', team.id, { kind: 'webhook' });
  const issued = await f.call('alice', '/schedules/' + s.id + '/webhook-token', 'POST');
  assert.equal(issued.status, 201, issued.text);
  const { token } = webhookTokenResult.parse(issued.json);
  const hook = () => f.call('', '/hooks/schedules/' + s.id, 'POST', { n: 1 }, { authorization: 'Bearer ' + token });
  assert.equal((await hook()).status, 202, 'the token works before the stop');
  await f.stop('alice', 'mine');
  const before = await f.counts();
  assert.equal((await hook()).status, 401);
  assert.deepEqual(await f.counts(), before);
});

void test('a firing that waited for its schedule row reads it again: paused meanwhile, it starts nothing', async () => {
  const f = await fixture({ alice: 'core' });
  const team = await f.agent('alice', 'team');
  await f.online('alice');
  const s = await f.schedule('alice', team.id);
  const before = await f.counts();
  let fired!: ReturnType<typeof f.service.fire>;
  await admin.transaction().execute(async (tx) => {
    await sql`select id from schedules where tenant_id = ${f.tenantId} and id = ${s.id} for update`.execute(tx);
    fired = f.service.fire(f.tenantId, s.id, 'cron', nextSlot());
    const waits = await lockWaiters(tx, 1);
    assert.ok(waits.some((wait) => flat(wait.query).includes('from schedules')), describeWaits(waits));
    // What a stop writes, committed while the firing waits for the row.
    await sql`update schedules set enabled = false, disabled_reason = 'emergency_stop', updated_at = now()
      where tenant_id = ${f.tenantId} and id = ${s.id}`.execute(tx);
  });
  assert.equal(await fired, null);
  assert.deepEqual(await f.counts(), before);
});

void test('a test run that waited for its schedule row reads it again: paused meanwhile, it is refused and starts nothing', async () => {
  const f = await fixture({ alice: 'core' });
  const team = await f.agent('alice', 'team');
  await f.online('alice');
  const s = await f.schedule('alice', team.id);
  const before = await f.counts();
  let outcome!: Promise<unknown>;
  await admin.transaction().execute(async (tx) => {
    await sql`select id from schedules where tenant_id = ${f.tenantId} and id = ${s.id} for update`.execute(tx);
    // Settled into a value at once, so the refusal is not an unhandled rejection before the assertion reads it.
    outcome = f.service.fire(f.tenantId, s.id, 'test').then(() => 'started', (error: unknown) => error);
    const waits = await lockWaiters(tx, 1);
    assert.ok(waits.some((wait) => flat(wait.query).includes('from schedules')), describeWaits(waits));
    // What a stop writes, committed while the test run waits for the row.
    await sql`update schedules set enabled = false, disabled_reason = 'emergency_stop', updated_at = now()
      where tenant_id = ${f.tenantId} and id = ${s.id}`.execute(tx);
  });
  assert.equal((await outcome as { code?: unknown }).code, 'CONFLICT');
  assert.deepEqual(await f.counts(), before);
});

void test('only the owner turns a paused schedule back on, through the API', async () => {
  const { scheduler, calls } = fakeScheduler();
  const f = await fixture({ alice: 'core', bob: 'core', dave: 'inner' }, scheduler);
  const bobTeam = await f.agent('bob', 'team');
  const davePersonal = await f.agent('dave', 'personal');
  const bobs = await f.schedule('bob', bobTeam.id);
  const daves = await f.schedule('dave', davePersonal.id);
  assert.equal((await f.stop('alice', 'tenant')).paused_schedule_count, 2);
  const paused = await f.row(bobs.id);
  // The core member who pressed stop cannot turn it back on; turning it off again changes nothing.
  const refused = await f.call('alice', '/schedules/' + bobs.id, 'PATCH', { enabled: true });
  assert.equal(refused.status, 403, refused.text);
  assert.deepEqual(await f.row(bobs.id), paused);
  const offAgain = await f.call('alice', '/schedules/' + bobs.id, 'PATCH', { enabled: false });
  assert.equal(offAgain.status, 200, offAgain.text);
  assert.equal(scheduleRecord.parse(offAgain.json).disabled_reason, 'emergency_stop');
  assert.deepEqual(await f.row(bobs.id), paused);
  // The owner can, the cron is scheduled again, and so can an owner below the core tier.
  calls.length = 0;
  const resumed = await f.call('bob', '/schedules/' + bobs.id, 'PATCH', { enabled: true });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(scheduleRecord.parse(resumed.json).enabled, true);
  assert.equal(scheduleRecord.parse(resumed.json).disabled_reason, null);
  assert.deepEqual(calls, ['schedule ' + bobs.id]);
  const own = await f.call('dave', '/schedules/' + daves.id, 'PATCH', { enabled: true });
  assert.equal(own.status, 200, own.text);
  assert.equal((await f.row(daves.id)).enabled, true);
});

void test('the database alone: nobody but the owner turns a paused schedule back on', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const bobTeam = await f.agent('bob', 'team');
  const bobs = await f.schedule('bob', bobTeam.id);
  await f.stop('alice', 'tenant');
  const paused = await f.row(bobs.id);
  const resume = (userId: string) => withSession(db, { tenantId: f.tenantId, userId }, (tx) =>
    sql`update schedules set enabled = true, disabled_reason = null where tenant_id = ${f.tenantId} and id = ${bobs.id}`
      .execute(tx));
  await assert.rejects(resume(f.ids.alice), { code: '42501' });
  assert.deepEqual(await f.row(bobs.id), paused);
  // The empty person id that lets the pausing step past the owner rule holds only while that step runs: right after
  // it, in the same transaction, the caller is still themself and the owner rule still refuses them.
  const later = await f.schedule('bob', bobTeam.id);
  await assert.rejects(withSession(db, { tenantId: f.tenantId, userId: f.ids.alice }, async (tx) => {
    const stopped = (await sql<{ schedule_id: string }>`select schedule_id from br_stop_schedules(true)`.execute(tx)).rows;
    assert.deepEqual(stopped.map((row) => row.schedule_id), [later.id]);
    assert.equal((await sql<{ who: string | null }>`select br_user() as who`.execute(tx)).rows[0]?.who, f.ids.alice);
    await sql`update schedules set enabled = true, disabled_reason = null where tenant_id = ${f.tenantId} and id = ${later.id}`
      .execute(tx);
  }), { code: '42501' });
  assert.equal((await f.row(later.id)).enabled, true);
  // The same statement from the owner goes through: the refusal above is the owner rule, not a missing grant.
  await resume(f.ids.bob);
  assert.equal((await f.row(bobs.id)).enabled, true);
});

void test('a paused schedule cannot be test-run until its owner turns it back on', async () => {
  const f = await fixture({ alice: 'core' });
  const team = await f.agent('alice', 'team');
  await f.online('alice');
  const s = await f.schedule('alice', team.id);
  await f.stop('alice', 'mine');
  const before = await f.counts();
  const refused = await f.call('alice', '/schedules/' + s.id + '/test-run', 'POST');
  assert.equal(refused.status, 409, refused.text);
  assert.equal((refused.json as { error: { code: string } }).error.code, 'CONFLICT');
  await assert.rejects(f.service.fire(f.tenantId, s.id, 'test'), { code: 'CONFLICT' });
  assert.deepEqual(await f.counts(), before);
  assert.equal((await f.call('alice', '/schedules/' + s.id, 'PATCH', { enabled: true })).status, 200);
  assert.equal((await f.call('alice', '/schedules/' + s.id + '/test-run', 'POST')).status, 202);
  // Turned off by a person, a test run still works as before.
  assert.equal((await f.call('alice', '/schedules/' + s.id, 'PATCH', { enabled: false })).status, 200);
  assert.equal((await f.call('alice', '/schedules/' + s.id + '/test-run', 'POST')).status, 202);
});

void test('only a signed-in core member pauses schedules; the app role cannot run the pausing step itself', async () => {
  const f = await fixture({ alice: 'core', dave: 'inner' });
  const team = await f.agent('alice', 'team');
  const s = await f.schedule('alice', team.id);
  assert.equal((await f.call('dave', '/stop', 'POST', { scope: 'mine' })).status, 403);
  assert.equal((await f.call('dave', '/stop', 'POST', { scope: 'tenant' })).status, 403);
  const asPerson = (userId: string, statement: (ids: string[]) => RawBuilder<unknown>) =>
    withSession(db, { tenantId: f.tenantId, userId }, (tx) => statement([s.id]).execute(tx));
  for (const userId of [f.ids.dave, f.ids.alice]) {
    await assert.rejects(asPerson(userId, (ids) => sql`select * from br_stop_schedules_apply(${ids}::text[])`), { code: '42501' }, userId);
  }
  await assert.rejects(asPerson(f.ids.dave, () => sql`select * from br_stop_schedules(true)`), { code: '42501' });
  await assert.rejects(withSystemTenant(db, f.tenantId, (tx) => sql`select * from br_stop_schedules(true)`.execute(tx)),
    { code: '42501' });
  const after = await f.row(s.id);
  assert.equal(after.enabled, true);
  assert.equal(after.disabled_reason, null);
});

void test('audit: one schedule.updated per paused schedule with only the two field names, and the stop counts them', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const team = await f.agent('alice', 'team');
  const own = await f.schedule('alice', team.id);
  const onHerAgent = await f.schedule('bob', team.id);
  const seq = await f.lastSeq();
  await f.stop('alice', 'mine');
  const records = await f.auditSince(seq);
  const updates = records.filter((record) => record.action === 'schedule.updated');
  assert.deepEqual(updates.map((record) => record.object_id).sort(), [own.id, onHerAgent.id].sort());
  for (const record of updates) {
    assert.equal(record.actor_id, f.ids.alice);
    assert.deepEqual(record.metadata, { fields: ['enabled', 'disabled_reason'] });
  }
  const stops = records.filter((record) => record.action === 'agent.emergency_stop');
  assert.deepEqual(stops.map((record) => record.metadata), [{ scope: 'mine', task_count: 0, schedule_count: 2 }]);
});

void test('pausing schedules and stopping tasks commit together: a stop that fails pauses nothing', async () => {
  const f = await fixture({ alice: 'core' });
  const team = await f.agent('alice', 'team');
  const s = await f.schedule('alice', team.id);
  const failed = await f.callFailing('alice', '/stop', 'POST', { scope: 'tenant' });
  assert.equal(failed.status, 500, failed.text);
  const after = await f.row(s.id);
  assert.equal(after.enabled, true);
  assert.equal(after.disabled_reason, null);
  assert.equal((await f.stop('alice', 'tenant')).paused_schedule_count, 1);
});

void test('a firing that locked its schedule first finishes, and the stop then stops the task it started', async () => {
  const f = await fixture({ alice: 'core' });
  const team = await f.agent('alice', 'team');
  await f.online('alice');
  const s = await f.schedule('alice', team.id);
  let fired!: ReturnType<typeof f.service.fire>;
  let stopping!: Promise<Answer>;
  await admin.transaction().execute(async (tx) => {
    // The company's audit lock: the firing takes it after it locked the schedule row, and waits here holding that row.
    await sql`select pg_advisory_xact_lock(hashtextextended(${'brain_ripple.audit:' + f.tenantId}, 0))`.execute(tx);
    fired = f.service.fire(f.tenantId, s.id, 'cron', nextSlot());
    const first = await lockWaiters(tx, 1);
    assert.ok(first.some((wait) => wait.wait_event === 'advisory'), 'the firing waits for this audit lock\n' + describeWaits(first));
    stopping = f.call('alice', '/stop', 'POST', { scope: 'tenant' });
    const both = await lockWaiters(tx, 2);
    assert.ok(both.some((wait) => wait.wait_event !== 'advisory' && flat(wait.query).includes('br_stop_schedules')),
      'the stop waits for the schedule row the firing holds\n' + describeWaits(both));
  });
  const run = await fired;
  assert.ok(run?.task_id, 'the firing started a task');
  const stop = await stopping;
  assert.equal(stop.status, 200, stop.text);
  const result = stopResult.parse(stop.json);
  assert.equal(result.paused_schedule_count, 1);
  assert.ok(result.stopped_task_ids.includes(run.task_id), 'the stop stopped the task the firing committed just before');
  assert.equal(await f.taskStatus(run.task_id), 'stopped');
  assert.equal((await f.row(s.id)).disabled_reason, 'emergency_stop');
  assert.deepEqual(await f.openTasksOf([s.id]), []);
});

void test('stops and firings at the same time: no deadlock, and no task of a paused schedule is left open', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const aliceTeam = await f.agent('alice', 'team');
  const bobTeam = await f.agent('bob', 'team');
  await f.online('alice');
  await f.online('bob');
  const all: string[] = [];
  for (let round = 0; round < 20; round += 1) {
    const crons = [await f.schedule('alice', aliceTeam.id), await f.schedule('bob', bobTeam.id),
      await f.schedule('bob', aliceTeam.id)];
    const hooked = await f.schedule('alice', aliceTeam.id, { kind: 'webhook' });
    const issued = await f.call('alice', '/schedules/' + hooked.id + '/webhook-token', 'POST');
    assert.equal(issued.status, 201, issued.text);
    const { token } = webhookTokenResult.parse(issued.json);
    const [stop, runs, hook] = await within(10_000, Promise.all([
      f.call('alice', '/stop', 'POST', { scope: 'tenant' }),
      Promise.all(crons.map((s) => f.service.fire(f.tenantId, s.id, 'cron', nextSlot()))),
      f.call('', '/hooks/schedules/' + hooked.id, 'POST', { round }, { authorization: 'Bearer ' + token }),
    ]));
    // A deadlock (40P01) would answer 503 here, or reject a firing.
    assert.equal(stop.status, 200, 'round ' + String(round) + ': ' + stop.text);
    assert.equal(stopResult.parse(stop.json).paused_schedule_count, 4, 'round ' + String(round));
    assert.equal(runs.length, 3);
    assert.ok([202, 401].includes(hook.status), 'round ' + String(round) + ': ' + hook.text);
    all.push(...crons.map((s) => s.id), hooked.id);
  }
  assert.deepEqual(await f.openTasksOf(all), []);
  for (const id of all) assert.equal((await f.row(id)).disabled_reason, 'emergency_stop', id);
});

// ---- Turned back on, a schedule starts from now: what happened while it was off never runs late ----

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Firings of a schedule: its runs plus the firings folded into a waiting run (the owners' Bridges are offline here). */
async function firings(f: Fixture, scheduleId: string) {
  return (await sql<{ n: number }>`select (count(*) + coalesce(sum(folded), 0))::int as n from schedule_runs
    where tenant_id = ${f.tenantId} and schedule_id = ${scheduleId} and not test`.execute(admin)).rows.at(0)?.n ?? 0;
}
async function workItem(f: Fixture, who: string) {
  const space = (await sql<{ id: string }>`select id from spaces where tenant_id = ${f.tenantId}`.execute(admin)).rows.at(0)?.id;
  assert.ok(space);
  const created = await f.call(who, '/work-items', 'POST', { title: '項目', description: '', owner_id: f.ids[who], space_id: space });
  assert.equal(created.status, 201, created.text);
  return (created.json as { id: string }).id;
}
/** `times` status changes of a work item, recorded as `who` the way a status change is audited. */
async function statusChanged(f: Fixture, who: string, itemId: string, times = 1) {
  await withSession(db, { tenantId: f.tenantId, userId: f.ids[who] }, async (tx) => {
    for (let i = 0; i < times; i += 1) {
      await audit.record(tx, { tenantId: f.tenantId, actorId: f.ids[who], action: 'work_item.status_changed', objectId: itemId,
        metadata: { from: i % 2 === 0 ? 'open' : 'in_progress', to: i % 2 === 0 ? 'in_progress' : 'open' } });
    }
  });
}
async function turnOn(f: Fixture, who: string, scheduleId: string, more: object = {}) {
  const answer = await f.call(who, '/schedules/' + scheduleId, 'PATCH', { enabled: true, ...more });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(scheduleRecord.parse(answer.json).enabled, true);
}
const setItem = (f: Fixture, id: string, status: string) =>
  sql`update work_items set status = ${status} where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);

void test('stop, events while paused, then turned back on: none of those events run late; the next one runs once', async () => {
  const f = await fixture({ alice: 'core' });
  const mine = await f.agent('alice', 'personal');
  const item = await workItem(f, 'alice');
  const onItem = await f.schedule('alice', mine.id, { kind: 'event', event: 'work_item.status_changed', object_id: item });
  const onAny = await f.schedule('alice', mine.id, { kind: 'event', event: 'work_item.status_changed' });
  assert.equal((await f.stop('alice', 'mine')).paused_schedule_count, 2);
  await statusChanged(f, 'alice', item, 2);
  await f.service.checkEvents(f.tenantId);
  assert.equal(await firings(f, onItem.id), 0);
  assert.equal(await firings(f, onAny.id), 0);
  await turnOn(f, 'alice', onItem.id);
  await turnOn(f, 'alice', onAny.id);
  await f.service.checkEvents(f.tenantId);
  await f.service.checkEvents(f.tenantId);
  assert.equal(await firings(f, onItem.id), 0, 'events from while it was paused ran after it was turned back on');
  assert.equal(await firings(f, onAny.id), 0, 'events from while it was paused ran after it was turned back on');
  await statusChanged(f, 'alice', item);
  await f.service.checkEvents(f.tenantId);
  assert.equal(await firings(f, onItem.id), 1);
  assert.equal(await firings(f, onAny.id), 1);
});

void test('stop, a condition comes true while paused, then turned back on: it waits for the next change to run', async () => {
  const f = await fixture({ alice: 'core' });
  const mine = await f.agent('alice', 'personal');
  const item = await workItem(f, 'alice');
  const s = await f.schedule('alice', mine.id, { kind: 'condition', condition: 'work_item.done', object_id: item, every_minutes: 5 });
  await f.service.checkConditions(f.tenantId, minutesFromNow(0));
  assert.equal(await firings(f, s.id), 0);
  assert.equal((await f.stop('alice', 'mine')).paused_schedule_count, 1);
  await setItem(f, item, 'done');
  await f.service.checkConditions(f.tenantId, minutesFromNow(6));
  assert.equal(await firings(f, s.id), 0);
  await turnOn(f, 'alice', s.id);
  await f.service.checkConditions(f.tenantId, minutesFromNow(12));
  assert.equal(await firings(f, s.id), 0, 'a condition that came true while it was paused ran after it was turned back on');
  await setItem(f, item, 'in_progress');
  await f.service.checkConditions(f.tenantId, minutesFromNow(18));
  await setItem(f, item, 'done');
  await f.service.checkConditions(f.tenantId, minutesFromNow(24));
  assert.equal(await firings(f, s.id), 1);
});

void test('turned off by its owner or completed, then on again: it starts from now too, also with a new trigger', async () => {
  const f = await fixture({ alice: 'core' });
  const mine = await f.agent('alice', 'personal');
  const item = await workItem(f, 'alice');
  const event = { kind: 'event', event: 'work_item.status_changed', object_id: item } as const;
  const byPerson = await f.schedule('alice', mine.id, event);
  const completed = await f.schedule('alice', mine.id, event);
  const retriggered = await f.schedule('alice', mine.id, cron);
  const off = await f.call('alice', '/schedules/' + byPerson.id, 'PATCH', { enabled: false });
  assert.equal(off.status, 200, off.text);
  await sql`update schedules set enabled = false, disabled_reason = 'completed', completed_at = now()
    where tenant_id = ${f.tenantId} and id = ${completed.id}`.execute(admin);
  assert.equal((await f.call('alice', '/schedules/' + retriggered.id, 'PATCH', { enabled: false })).status, 200);
  await statusChanged(f, 'alice', item, 2);
  await setItem(f, item, 'done');
  await turnOn(f, 'alice', byPerson.id);
  await turnOn(f, 'alice', completed.id);
  // Turned on and given a condition that already holds, in one PATCH: turning on wins, so it does not run now.
  await turnOn(f, 'alice', retriggered.id,
    { trigger: { kind: 'condition', condition: 'work_item.done', object_id: item, every_minutes: 5 } });
  await f.service.checkEvents(f.tenantId);
  await f.service.checkConditions(f.tenantId, minutesFromNow(6));
  assert.equal(await firings(f, byPerson.id), 0);
  assert.equal(await firings(f, completed.id), 0);
  assert.equal(await firings(f, retriggered.id), 0);
  await statusChanged(f, 'alice', item);
  await f.service.checkEvents(f.tenantId);
  assert.equal(await firings(f, byPerson.id), 1);
  assert.equal(await firings(f, completed.id), 1);
});

void test('one event schedule runs at most 10 times per tick; the rest run on the next tick, none are dropped', async () => {
  const f = await fixture({ alice: 'core' });
  const mine = await f.agent('alice', 'personal');
  const item = await workItem(f, 'alice');
  const s = await f.schedule('alice', mine.id, { kind: 'event', event: 'work_item.status_changed', object_id: item });
  await statusChanged(f, 'alice', item, 12);
  await f.service.checkEvents(f.tenantId);
  assert.equal(await firings(f, s.id), 10);
  await f.service.checkEvents(f.tenantId);
  assert.equal(await firings(f, s.id), 12);
  await f.service.checkEvents(f.tenantId);
  assert.equal(await firings(f, s.id), 12);
});

void test('a schedule held back by that limit does not hold back anyone else\'s: each reads after its own cursor', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  // A batch of 12 records per schedule per tick, so that alice's schedule is behind by more than one batch.
  const service = new ScheduleService(db, audit, { log: () => undefined, eventBatch: 12 }).bind(orchestrator);
  const hers = await f.agent('alice', 'personal');
  const his = await f.agent('bob', 'personal');
  const busy = await workItem(f, 'alice');
  const quiet = await workItem(f, 'bob');
  const behind = await f.schedule('alice', hers.id, { kind: 'event', event: 'work_item.status_changed', object_id: busy });
  const other = await f.schedule('bob', his.id, { kind: 'event', event: 'work_item.status_changed', object_id: quiet });
  await statusChanged(f, 'alice', busy, 25);
  await statusChanged(f, 'bob', quiet);
  await service.checkEvents(f.tenantId);
  assert.equal(await firings(f, behind.id), 10);
  assert.equal(await firings(f, other.id), 1, 'a schedule behind on its own events held back another person\'s schedule');
  await statusChanged(f, 'bob', quiet);
  await service.checkEvents(f.tenantId);
  assert.equal(await firings(f, behind.id), 20);
  assert.equal(await firings(f, other.id), 2);
  await service.checkEvents(f.tenantId);
  assert.equal(await firings(f, behind.id), 25);
  assert.equal(await firings(f, other.id), 2);
});

void test('an event on something its owner cannot read never runs the schedule', async () => {
  const f = await fixture({ alice: 'outer', bob: 'core' });
  const mine = await f.agent('alice', 'personal');
  const own = await workItem(f, 'alice');
  // bob's item is confidential (the default): above alice's ceiling (outer reads up to internal).
  const hidden = await workItem(f, 'bob');
  const s = await f.schedule('alice', mine.id, { kind: 'event', event: 'work_item.status_changed' });
  const seen = await withSession(db, { tenantId: f.tenantId, userId: f.ids.alice }, async (tx) => (await sql<{ id: string }>`
    select id from work_items where tenant_id = ${f.tenantId} and id = any(${[own, hidden]}::text[])`.execute(tx)).rows);
  assert.deepEqual(seen.map((row) => row.id), [own]);
  await statusChanged(f, 'bob', hidden);
  await statusChanged(f, 'alice', own);
  await f.service.checkEvents(f.tenantId);
  assert.equal(await firings(f, s.id), 1, 'an event on a work item its owner cannot read ran the schedule');
});

void test('what a stop records itself never runs the schedules it left on', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const hers = await f.agent('alice', 'personal');
  const his = await f.agent('bob', 'personal');
  const started = await f.schedule('alice', hers.id);
  const run = await f.service.fire(f.tenantId, started.id, 'cron', nextSlot());
  assert.ok(run?.task_id);
  const onTasks = await f.schedule('bob', his.id, { kind: 'event', event: 'task.succeeded' });
  const onItems = await f.schedule('bob', his.id, { kind: 'event', event: 'work_item.status_changed' });
  const before = await f.lastSeq();
  const result = await f.stop('alice', 'mine');
  assert.ok(result.stopped_task_ids.includes(run.task_id));
  assert.ok((await f.auditSince(before)).some((record) => record.action === 'task.status_changed'));
  assert.equal((await f.row(onTasks.id)).enabled, true);
  assert.equal((await f.row(onItems.id)).enabled, true);
  await f.service.checkEvents(f.tenantId);
  assert.equal(await firings(f, onTasks.id), 0);
  assert.equal(await firings(f, onItems.id), 0);
});
