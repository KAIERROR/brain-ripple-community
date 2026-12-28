import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import pg from 'pg';
import { audit } from '@brain-ripple/audit';
import { finalTaskStatuses, stopResult } from '@brain-ripple/contracts/a2a';
import { eventsResponse } from '@brain-ripple/contracts/bridge';
import { dispatchStopNotes } from '@brain-ripple/contracts/dispatch';
import type { Tier } from '@brain-ripple/contracts/members';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { DispatchTasks } from '../src/dispatch-tasks.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { bridgeTokenHash } from '../src/orchestration-routes.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { TestAuthzSync } from './fga-test.ts';

// 「停止」 also stops the dispatch cards that have not started yet and would start by themselves.

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
type Db = typeof db;
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz(),
  () => undefined);
const pepper = 'test-pepper-' + randomUUID();
const tenantOf = new Map<string, string>();
const access = new AgentAccess(sync);
/** What the stop says about the parts it could not do. */
const stopLog: string[] = [];
const orchestrator = new Orchestrator(db, audit, access, { log: (line) => { if (line.startsWith('[stop] ')) stopLog.push(line); } });
const logged: string[] = [];
/** What the routes do after a commit, and the sweep every 5 minutes. */
const tasks = new DispatchTasks(db, audit, { sync, access, orchestrator }, { log: (message) => { logged.push(message); } });
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, agentAccess: access, orchestrator, bridgeTokenPepper: pepper, claimWaitMs: 0,
  rateLimits: { post: slidingWindowLimiter(1000, 10_000) } });
after(async () => {
  await db.destroy();
  await admin.destroy();
});

interface Card {
  id: string; status: string; version: number; work_item_id: string; assignee_id: string; origin_user_id: string;
  status_before_request: string | null; auto: boolean; redo_count: number;
}
interface CardTask { id: string; agent_id: string; status: string }
interface Waiting { card_id: string; origin_user_id: string; previous_status: string; transfer_withdrawn: boolean; more: boolean }

const open = ['queued', 'waiting_bridge', 'running'];
const ended = (status: string) => (finalTaskStatuses as readonly string[]).includes(status);
const note = '停止 Agent 時，這張卡還沒開工，已一起停止。';
const stoppedSentence = '這張卡已停止，不能再確認。需要的話請重新派一張。';
const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A workspace of fake people (inner unless `tiers` says otherwise), each with a 幕僚. */
async function fixture(names: string[], tiers: Record<string, Tier> = {}) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_stopwait_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_stopwait_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'stop waiting cards fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'stop waiting cards fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tiers[name] ?? 'inner'}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${'agt_' + randomUUID()}, ${tenantId}, 'staff', '幕僚', ${id}, 'test', 'cloud', '{"engine":"claude","model":""}',
          '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}')`.execute(tx);
    }
  });
  const push = async (object: { type: 'tenant' | 'agent'; id: string }) => {
    await sync.markPendingCommitted(tenantId, object);
    assert.equal(await sync.flush(tenantId, [object]), true);
  };
  await push({ type: 'tenant', id: tenantId });
  const tier = async (name: string, to: Tier) => {
    await sql`update member_tiers set tier = ${to}, updated_at = now() - interval '10 days'
      where tenant_id = ${tenantId} and user_id = ${ids[name]}`.execute(admin);
    await push({ type: 'tenant', id: tenantId });
  };
  /** A team Agent on a Bridge. */
  const agent = async (owner: string) => {
    const id = 'agt_' + randomUUID();
    const channel = 'chn_' + randomUUID();
    await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids[owner]})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, 'team', ${'派工 ' + id.slice(4, 12)}, ${ids[owner]}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel}, 'inner')`.execute(admin);
    await push({ type: 'agent', id });
    return id;
  };
  const bridges = new Map<string, { id: string; token: string }>();
  const bridgeOf = async (name: string) => {
    const had = bridges.get(name);
    if (had) return had;
    const id = 'brg_' + randomUUID().slice(0, 12);
    const token = createHash('sha256').update(id).digest('base64url');
    await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
      values (${id}, ${tenantId}, ${ids[name]}, 'test', ${bridgeTokenHash(pepper, token)}, now())`.execute(admin);
    bridges.set(name, { id, token });
    return { id, token };
  };
  /** A running task of `agentId` that `asker` asked, claimed by the asker's Bridge. */
  const task = async (agentId: string, asker: string) => {
    const id = 'tsk_' + randomUUID().slice(0, 12);
    const bridge = await bridgeOf(asker);
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + id.slice(4)}, ${tenantId}, ${ids[asker]}, ${agentId}, 1, ${JSON.stringify({
        version: 1, id: 'hnd_' + id.slice(4), tenant_id: tenantId, origin_user_id: ids[asker],
        chain: [{ kind: 'user', id: ids[asker] }, { kind: 'agent', id: agentId }], hop: 1, to_agent_id: agentId, action_level: 'A1',
        data_level: 'internal', task: { title: '派工測試', instructions: '派工測試', expected_output: '' },
        context: { message_ids: [], source_ids: [] }, entry: { kind: 'agent_dm', agent_id: agentId },
        parent_task_id: null, request_id: 'req_' + id.slice(4), created_at: new Date().toISOString() })}::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id,
        claimed_by_bridge)
      values (${id}, ${tenantId}, ${'hnd_' + id.slice(4)}, ${agentId}, ${ids[asker]}, 'running', 'bridge', 'internal',
        ${'req_' + id.slice(4)}, ${bridge.id})`.execute(admin);
    return id;
  };
  const bridgeCall = async (who: string, path: string, body: object) => {
    const response = await app.request('/api/bridge' + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + (await bridgeOf(who)).token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) as unknown : null };
  };
  /** Sends one batch as `who`'s Bridge; the result of each event. */
  const send = async (who: string, taskId: string, ...events: object[]) => {
    const answer = await bridgeCall(who, '/tasks/' + taskId + '/events', { events });
    assert.equal(answer.status, 200, answer.text);
    return eventsResponse.parse(answer.json).results;
  };
  /** One event's answer as [outcome, reason]. */
  const said = async (who: string, taskId: string, event: object) => {
    const [result] = await send(who, taskId, event);
    return [result.outcome, result.reason];
  };
  /** The tasks of a card, oldest first. */
  const cardTasks = async (id: string) => (await sql<CardTask>`select id, agent_id, status from agent_tasks
    where tenant_id = ${tenantId} and dispatch_card_id = ${id} order by created_at, id`.execute(admin)).rows;
  /** `who`'s Bridge runs the last task of the card; its id. */
  const start = async (who: string, id: string) => {
    const { id: work } = (await cardTasks(id)).at(-1) ?? { id: '' };
    await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${(await bridgeOf(who)).id} where id = ${work}`.execute(admin);
    return work;
  };
  /** `who`'s Bridge reports the end of a task. */
  const finish = async (who: string, taskId: string, status = 'succeeded') => {
    const answer = await bridgeCall(who, '/tasks/' + taskId + '/complete',
      { status, text: '結束', summary: '結束', engine: 'claude', account: 'personal', model_used: 'sonnet' });
    assert.equal(answer.status, 204, answer.text);
  };
  /** As if the server went away between the card's change and its task: the card has none. */
  const forget = async (id: string, unfinishedOnly = false) => {
    // A task opened more than ten seconds after the Bridge was last seen waits for it, and that wait is counted.
    const which = sql`select id from agent_tasks where tenant_id = ${tenantId} and dispatch_card_id = ${id}
      and (${!unfinishedOnly}::boolean or not (status = any (${[...finalTaskStatuses]}::text[])))`;
    await sql`delete from task_wait_entries where tenant_id = ${tenantId} and task_id in (${which})`.execute(admin);
    await sql`delete from agent_tasks where tenant_id = ${tenantId} and id in (${which})`.execute(admin);
  };
  const told = async (who: string) => (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${tenantId}
    and owner_id = ${ids[who]} and body like '派工卡%' order by created_at`.execute(admin)).rows.map((row) => row.body);
  const notified = async (who: string) => (await sql<{ n: number }>`select count(*)::int as n from notifications
    where tenant_id = ${tenantId} and recipient_id = ${ids[who]} and kind = 'dispatch.stopped'`.execute(admin)).rows[0].n;
  const settle = (who: string, id: string) => tasks.settle({ tenantId, userId: ids[who] }, id);
  const card = async (id: string) => (await sql<Card>`select * from dispatch_cards where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  const audits = async (action: string, objectId?: string) => (await sql<{ metadata: Record<string, unknown> }>`select metadata from audit_records
    where tenant_id = ${tenantId} and action = ${action} and (${objectId ?? null}::text is null or object_id = ${objectId ?? null})
    order by seq`.execute(admin)).rows.map((row) => row.metadata);
  const as = <T>(name: string, work: (tx: DbTransaction) => Promise<T>) => withSession(db, { tenantId, userId: ids[name] }, work);
  /** A person's route, as `who`. */
  const call = async (who: string, path: string, body: object) => {
    const response = await app.request('/api' + path, { method: 'POST',
      headers: { cookie: ids[who], 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  /** The Agent dispatches; the card's id. */
  const dispatch = async (who: string, taskId: string, to: { kind: string; id: string }, extra: object = {}) => {
    const [result] = await send(who, taskId, request(to, extra));
    assert.equal(result.outcome, 'created', result.reason);
    assert.ok(result.card_id);
    return result.card_id;
  };
  /** `who` presses 「停止」. */
  const stop = async (who: string, scope: 'mine' | 'tenant' = 'mine') => {
    const answer = await call(who, '/stop', { scope });
    assert.equal(answer.status, 200, answer.text);
    return stopResult.parse(JSON.parse(answer.text));
  };
  /** The database function on its own, as `who`. */
  const stopWaiting = (who: string, everyone = false) => as(who, async (tx) =>
    (await sql<Waiting>`select * from br_stop_waiting_card_batch(${everyone}::boolean)`.execute(tx)).rows);
  /** The card's 'stopped' events. */
  const stops = async (id: string) => (await sql<{ actor_kind: string; actor_id: string; note: string | null }>`select actor_kind,
      actor_id, note from dispatch_card_events where tenant_id = ${tenantId} and card_id = ${id} and type = 'stopped'
    order by occurred_at, id`.execute(admin)).rows;
  /** The card's last transfer request. */
  const transferOf = async (id: string) => (await sql<{ id: string; status: string }>`select id, status from dispatch_transfer_requests
    where tenant_id = ${tenantId} and card_id = ${id} order by created_at desc, id desc limit 1`.execute(admin)).rows.at(0);
  return { tenantId, ids, tier, agent, task, send, said, start, finish, cardTasks, forget, told, notified, settle, card, audits, as, call,
    dispatch, stop, stopWaiting, stops, transferOf };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const request = (to: { kind: string; id: string }, extra: object = {}) =>
  ({ type: 'dispatch_request', to, title: '整理名單', reason: '請幫忙整理', expected_output: '一份名單', ...extra });
const user = (id: string) => ({ kind: 'user', id });
const bot = (id: string) => ({ kind: 'agent', id });
const on = (type: string, card: Card, extra: object = {}) => ({ type, card_id: card.id, expected_version: card.version, ...extra });
const errorOf = (text: string) => (JSON.parse(text) as { error: { code: string; message: string } }).error;

/** A pending card of `worker` with no task yet (as if the server went away), its dispatching task already ended. */
async function waitingCard(f: Fixture, asker = 'boss', worker?: string, extra: object = {}) {
  const lead = await f.agent(asker);
  const from = await f.task(lead, asker);
  const to = worker ?? await f.agent(asker);
  const id = await f.dispatch(asker, from, bot(to), extra);
  await f.forget(id);
  await f.finish(asker, from);
  return { id, from, lead, worker: to };
}

/** Dispatches until the asker's cap is reached; the card that waits for the asker's confirmation. The others are retired. */
async function overCap(f: Fixture, from: string, to: { kind: string; id: string }, asker = 'boss') {
  const made: string[] = [];
  for (let sent = 0; sent < 10; sent += 1) {
    const [result] = await f.send(asker, from, request(to));
    if (result.outcome === 'needs_confirm') {
      for (const id of made) {
        await f.forget(id);
        await sql`update dispatch_cards set status = 'stopped', auto = false where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
      }
      return result.card_id ?? '';
    }
    assert.equal(result.outcome, 'created', result.reason);
    made.push(result.card_id ?? '');
  }
  return assert.fail('the cap was never reached');
}

/** A card `worker` was given by `lead`, accepted and handed in once. */
async function handedIn(f: Fixture) {
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const from = await f.task(lead, 'boss');
  const id = await f.dispatch('boss', from, bot(worker));
  const work = await f.start('boss', id);
  assert.deepEqual(await f.said('boss', work, on('dispatch_accept', await f.card(id))), ['allowed', undefined]);
  assert.deepEqual(await f.said('boss', work, on('dispatch_submit', await f.card(id), { summary: '做好了' })), ['allowed', undefined]);
  return { from, id, lead, worker, work };
}

/** Sent back by its Agent after its task ended, no new task yet, then offered for transfer to `doer`: back, it would start. */
async function offeredAfterRedo(f: Fixture) {
  const handed = await handedIn(f);
  const { from, id, worker, work } = handed;
  await f.finish('boss', work);
  assert.deepEqual(await f.said('boss', from, on('dispatch_review', await f.card(id), { decision: 'redo', note: '再改一下' })),
    ['allowed', undefined]);
  await f.forget(id, true);
  const run = await f.task(worker, 'boss');
  assert.deepEqual(await f.said('boss', run, on('dispatch_transfer', await f.card(id), { to: user(f.ids.doer), reason: '他比較熟' })),
    ['allowed', undefined]);
  await f.finish('boss', from);
  const card = await f.card(id);
  assert.deepEqual([card.status, card.status_before_request, card.redo_count], ['transfer_pending', 'in_progress', 1]);
  return { ...handed, run };
}

/** A transaction that holds what `take` locks until it is released or committed. */
async function hold(take: (tx: DbTransaction) => Promise<unknown>, pool: Db = admin) {
  const tx = await pool.startTransaction().execute();
  let held = true;
  const end = async (commit: boolean) => {
    if (!held) return;
    held = false;
    await (commit ? tx.commit() : tx.rollback()).execute();
  };
  try {
    const { rows: [{ pid }] } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx);
    await take(tx);
    return { pid, release: () => end(false), commit: () => end(true) };
  } catch (error) {
    await end(false);
    throw error;
  }
}
const holdCard = (f: Fixture, id: string) => hold((tx) =>
  sql`select from dispatch_cards where tenant_id = ${f.tenantId} and id = ${id} for update`.execute(tx));
const holdAgent = (f: Fixture, id: string) => hold((tx) =>
  sql`select from agents where tenant_id = ${f.tenantId} and id = ${id} for update`.execute(tx));
/** The lock every audit record of this company takes first. */
const holdAudit = (f: Fixture) => hold((tx) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${'brain_ripple.audit:' + f.tenantId}, 0))`.execute(tx));

/** Resolves once a statement like `like` waits, directly or through others, for the backend `holder`. */
async function waitsFor(holder: number, like: string) {
  const end = Date.now() + 10_000;
  for (;;) {
    const { rows: [row] } = await sql<{ waits: boolean }>`with recursive blocked (pid) as (
        select a.pid from pg_stat_activity a where ${holder}::int = any (pg_blocking_pids(a.pid))
        union
        select a.pid from pg_stat_activity a join blocked b on b.pid = any (pg_blocking_pids(a.pid)))
      select exists (select from blocked b join pg_stat_activity a on a.pid = b.pid where a.query like ${like}) as waits`.execute(admin);
    if (row.waits) return;
    if (Date.now() > end) assert.fail('nothing like ' + like + ' waited');
    await sleep(5);
  }
}

/** Starts `first`, then `second`, each once the one before is seen waiting for `held`; lets go and gives both results. */
async function inTurn<A, B>(held: Awaited<ReturnType<typeof hold>>, first: () => Promise<A>, firstWaits: string,
  second: () => Promise<B>, secondWaits: string): Promise<[A, B]> {
  const started: Promise<unknown>[] = [];
  const start = <T>(work: () => Promise<T>) => {
    const running = work();
    // Its error is thrown below; until then, and when a wait fails first, it is not an unhandled one.
    running.catch(() => undefined);
    started.push(running);
    return running;
  };
  try {
    const one = start(first);
    await waitsFor(held.pid, firstWaits);
    const two = start(second);
    await waitsFor(held.pid, secondWaits);
    await held.release();
    return await Promise.all([one, two]);
  } finally {
    await held.release();
    await Promise.allSettled(started);
  }
}

async function until(check: () => boolean, what: string) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) assert.fail(what);
    await sleep(5);
  }
}

/**
 * `count` copies of a card, each with a work item of its own, written straight to the database; their ids. In id order, the
 * copies with one `first` letter come before those with a later one.
 */
async function copyCards(f: Fixture, template: string, count: number, status: (n: number) => string = () => 'pending', first = '') {
  const tag = first + randomUUID().slice(0, 8);
  const ids = Array.from({ length: count }, (_, n) => 'dsp_copy_' + tag + '_' + String(n + 1));
  const statuses = Array.from({ length: count }, (_, n) => status(n + 1));
  await sql`insert into work_items select (jsonb_populate_record(null::work_items, to_jsonb(w)
      || jsonb_build_object('id', 'wi_copy_' || ${tag} || '_' || n))).*
    from work_items w, generate_series(1, ${count}::int) n
    where w.tenant_id = ${f.tenantId} and w.id = (select work_item_id from dispatch_cards where tenant_id = ${f.tenantId} and id = ${template})`
    .execute(admin);
  await sql`insert into dispatch_cards select (jsonb_populate_record(null::dispatch_cards, to_jsonb(c)
      || jsonb_build_object('id', 'dsp_copy_' || ${tag} || '_' || n, 'work_item_id', 'wi_copy_' || ${tag} || '_' || n,
        'status', (${statuses}::text[])[n], 'status_before_request', null, 'auto', false, 'version', 1, 'redo_count', 0))).*
    from dispatch_cards c, generate_series(1, ${count}::int) n where c.tenant_id = ${f.tenantId} and c.id = ${template}`.execute(admin);
  return ids;
}

/** A copy of an ended task for each card (pending, of the Agent that holds it), with `status`; their ids. */
async function copyTasks(f: Fixture, taskId: string, cards: readonly string[], status: string) {
  const ids = cards.map(() => 'tsk_copy_' + randomUUID().replaceAll('-', '').slice(0, 16));
  await sql`insert into agent_tasks select (jsonb_populate_record(null::agent_tasks, to_jsonb(t) || jsonb_build_object(
      'id', (${ids}::text[])[n], 'dispatch_card_id', (${cards}::text[])[n], 'status', ${status}::text, 'status_message_id', null,
      'result_message_id', null, 'claimed_by_bridge', null, 'lease_until', null, 'finished_at', now()))).*
    from agent_tasks t, generate_series(1, ${cards.length}::int) n where t.tenant_id = ${f.tenantId} and t.id = ${taskId}`.execute(admin);
  return ids;
}

/** The plan of the statement that locks the cards inside br_stop_waiting_card_batch, logged by auto_explain; rolled back. */
async function stopPlan(f: Fixture, who: string) {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  const lines: string[] = [];
  client.on('notice', (notice) => { lines.push(notice.message ?? ''); });
  try {
    await client.query('begin');
    await client.query(`select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`, [f.tenantId, f.ids[who]]);
    await client.query(`load 'auto_explain'`);
    await client.query(`set local auto_explain.log_min_duration = 0`);
    await client.query(`set local auto_explain.log_nested_statements = on`);
    await client.query(`set local auto_explain.log_analyze = on`);
    await client.query(`set local client_min_messages = log`);
    const { rows } = await client.query<{ card_id: string }>(`select card_id from br_stop_waiting_card_batch(false)`);
    await client.query('rollback');
    return { plan: lines.filter((line) => line.includes('WITH picked')).join('\n'), cards: rows.map((row) => row.card_id) };
  } finally {
    await client.end();
  }
}

void test('a waiting card stops with the stop and the sweep opens nothing', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id, lead, worker } = await waitingCard(f);
  const confirming = await overCap(f, await f.task(lead, 'boss'), bot(worker));
  // Its dispatching task ended too: only the stop of waiting cards can stop it.
  await sql`update agent_tasks set status = 'succeeded', finished_at = now() where tenant_id = ${f.tenantId}
    and id = (select parent_task_id from dispatch_cards where tenant_id = ${f.tenantId} and id = ${confirming})`.execute(admin);
  assert.equal((await f.stop('boss')).complete, true);
  for (const card of [id, confirming]) {
    assert.equal((await f.card(card)).status, 'stopped', card);
    assert.deepEqual(await f.stops(card), [{ actor_kind: 'user', actor_id: f.ids.boss, note }]);
    assert.equal(await f.settle('boss', card), true);
  }
  // What the sweep of this company reads: nothing left to open.
  const due = await withSystemTenant(db, f.tenantId, async (tx) =>
    (await sql<{ card_id: string }>`select card_id from br_dispatch_task_due(null)`.execute(tx)).rows.map((row) => row.card_id));
  assert.deepEqual(due.filter((card) => card === id || card === confirming), []);
  assert.deepEqual([await f.cardTasks(id), await f.cardTasks(confirming)], [[], []]);
});

void test('a waiting card whose parent task ended before the stop stops too', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { from, id, work } = await handedIn(f);
  await f.finish('boss', work);
  assert.deepEqual(await f.said('boss', from, on('dispatch_review', await f.card(id), { decision: 'redo', note: '再改一下' })),
    ['allowed', undefined]);
  await f.forget(id, true);
  await f.finish('boss', from, 'failed');
  assert.equal((await f.stop('boss')).complete, true);
  assert.equal((await f.card(id)).status, 'stopped');
  assert.deepEqual(await f.audits('dispatch.stopped', id), [{ status: 'in_progress' }]);
  assert.deepEqual((await f.cardTasks(id)).map((task) => task.status), ['succeeded']);
});

void test('an opening that waits for the stop opens no task and logs no failure', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id } = await waitingCard(f);
  const failures = logged.length;
  const stopping = await hold(async (tx) => {
    await sql`select set_config('app.tenant_id', ${f.tenantId}, true), set_config('app.user_id', ${f.ids.boss}, true)`.execute(tx);
    assert.deepEqual((await sql<Waiting>`select * from br_stop_waiting_card_batch(false)`.execute(tx)).rows.map((row) => row.card_id), [id]);
  }, db);
  const settling = f.settle('boss', id);
  try {
    await waitsFor(stopping.pid, '%dispatch_cards%for update%');
  } finally {
    await stopping.commit();
  }
  assert.equal(await settling, true);
  assert.deepEqual(await f.cardTasks(id), []);
  assert.equal((await f.card(id)).status, 'stopped');
  assert.deepEqual(logged.slice(failures), []);
});

void test('a task opened just before the stop ends with it', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id, worker } = await waitingCard(f);
  const agentRow = await holdAgent(f, worker);
  const settling = f.settle('boss', id);
  let stopping: ReturnType<typeof f.stop> | undefined;
  try {
    // The opening holds the card and waits for the Agent's row.
    await waitsFor(agentRow.pid, '%br_refresh_agent_status%');
    stopping = f.stop('boss');
    await waitsFor(agentRow.pid, '%br_stop_waiting_card_batch%');
  } finally {
    await agentRow.release();
  }
  assert.equal(await settling, true);
  assert.ok(stopping);
  assert.equal((await stopping).complete, true);
  assert.equal((await f.card(id)).status, 'stopped');
  const opened = await f.cardTasks(id);
  assert.equal(opened.length, 1);
  assert.ok(ended(opened[0].status), opened[0].status);
});

void test('a stop and an opening of the same cards finish without a deadlock', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const from = await f.task(lead, 'boss');
  const id = await f.dispatch('boss', from, bot(worker));
  await f.forget(id);
  const parent = await hold((tx) => sql`select from agent_tasks where tenant_id = ${f.tenantId} and id = ${from}
    for no key update`.execute(tx));
  const stopping = f.stop('boss');
  try {
    await waitsFor(parent.pid, '%br_stop_mine%');
    // The stop waits for a task and holds no card yet: the card is locked after every task.
    await assert.doesNotReject(admin.transaction().execute(async (tx) => {
      const { rows } = await sql`select id from dispatch_cards where tenant_id = ${f.tenantId} and id = ${id} for update nowait`.execute(tx);
      assert.equal(rows.length, 1);
    }), 'the stop holds the card while it waits for a task');
    assert.equal(await f.settle('boss', id), true);
    assert.equal((await f.cardTasks(id)).length, 1);
  } finally {
    await parent.release();
  }
  assert.equal((await stopping).complete, true);
  assert.equal((await f.card(id)).status, 'stopped');
  for (const opened of await f.cardTasks(id)) assert.ok(ended(opened.status), opened.status);
});

void test('confirming a card after the stop answers 409 and opens no task', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { lead, worker } = await waitingCard(f);
  const from = await f.task(lead, 'boss');
  const id = await overCap(f, from, bot(worker));
  await f.finish('boss', from);
  const before = await f.card(id);
  assert.equal(before.status, 'needs_confirm');
  assert.equal((await f.stop('boss')).complete, true);
  for (const version of [before.version, (await f.card(id)).version]) {
    const confirmed = await f.call('boss', '/dispatch-cards/' + id + '/confirm', { expected_version: version });
    assert.equal(confirmed.status, 409, confirmed.text);
    assert.deepEqual([errorOf(confirmed.text).code, errorOf(confirmed.text).message], ['NOT_ALLOWED_NOW', stoppedSentence]);
  }
  assert.deepEqual([await f.cardTasks(id), (await f.card(id)).status], [[], 'stopped']);
});

void test('a card made after the stop opens its task', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id, lead, worker } = await waitingCard(f);
  assert.equal((await f.stop('boss')).complete, true);
  assert.equal((await f.card(id)).status, 'stopped');
  const made = await f.dispatch('boss', await f.task(lead, 'boss'), bot(worker));
  const [opened, ...more] = await f.cardTasks(made);
  assert.deepEqual([more.length, open.includes(opened.status), (await f.card(made)).status], [0, true, 'pending']);
});

void test('a stop for everyone leaves the cards of another company', async () => {
  const f = await fixture(['boss', 'ben'], { ben: 'core' });
  const g = await fixture(['boss'], { boss: 'core' });
  const { id } = await waitingCard(f);
  const { id: other } = await waitingCard(g);
  const [said, notices] = [await f.told('boss'), await f.notified('boss')];
  assert.equal((await f.stop('ben', 'tenant')).complete, true);
  assert.equal((await f.card(id)).status, 'stopped');
  assert.deepEqual(await f.stops(id), [{ actor_kind: 'user', actor_id: f.ids.ben, note }]);
  // Someone else's stop of the whole company tells the asker nothing: the card shows it.
  assert.deepEqual([await f.told('boss'), await f.notified('boss')], [said, notices]);
  assert.deepEqual([(await g.card(other)).status, await g.stops(other)], ['pending', []]);
  assert.deepEqual(await g.stopWaiting('boss', true), [{ card_id: other, origin_user_id: g.ids.boss, previous_status: 'pending',
    transfer_withdrawn: false, more: false }]);
});

void test('each stopped card has one audit record with its earlier status and a second stop adds none', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id, lead, worker } = await waitingCard(f);
  const from = await f.task(lead, 'boss');
  const confirming = await overCap(f, from, bot(worker));
  await f.finish('boss', from);
  assert.equal((await f.stop('boss')).complete, true);
  const expected = [[{ status: 'pending' }], [{ status: 'needs_confirm' }]];
  assert.deepEqual([await f.audits('dispatch.stopped', id), await f.audits('dispatch.stopped', confirming)], expected);
  const versions = [(await f.card(id)).version, (await f.card(confirming)).version];
  assert.equal((await f.stop('boss')).complete, true);
  assert.deepEqual([await f.audits('dispatch.stopped', id), await f.audits('dispatch.stopped', confirming)], expected);
  assert.deepEqual([(await f.card(id)).version, (await f.card(confirming)).version], versions);
  assert.deepEqual([(await f.stops(id)).length, (await f.stops(confirming)).length], [1, 1]);
});

void test('stopping waiting cards reads them through the index', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id } = await waitingCard(f);
  // Ten thousand cards that are done or stopped next to the one that waits.
  await copyCards(f, id, 10_000, (n) => (n % 2 === 0 ? 'done' : 'stopped'));
  await sql`analyze dispatch_cards`.execute(admin);
  const { plan, cards } = await stopPlan(f, 'boss');
  assert.deepEqual(cards, [id]);
  assert.ok(plan.includes('dispatch_cards_waiting'), plan);
  assert.doesNotMatch(plan, /Seq Scan on dispatch_cards/);
});

for (const approve of [false, true]) {
  void test((approve ? 'approving' : 'rejecting') + ' a transfer after the stop answers 409 and opens no task', async () => {
    const f = await fixture(['boss', 'doer'], { boss: 'core' });
    const { id } = await offeredAfterRedo(f);
    const offered = await f.transferOf(id);
    assert.equal((await f.stop('boss')).complete, true);
    assert.equal((await f.card(id)).status, 'stopped');
    const decided = await f.call('boss', '/dispatch-cards/' + id + '/transfer-requests/' + (offered?.id ?? '') + '/decide',
      { expected_version: (await f.card(id)).version, approve });
    assert.equal(decided.status, 409, decided.text);
    assert.equal(errorOf(decided.text).code, 'NOT_ALLOWED_NOW');
    assert.equal((await f.card(id)).status, 'stopped');
    assert.deepEqual((await f.cardTasks(id)).filter((task) => !ended(task.status)), []);
  });
}

void test('a card sent back and then offered for transfer stops too', async () => {
  const f = await fixture(['boss', 'doer'], { boss: 'core' });
  const { id } = await offeredAfterRedo(f);
  assert.equal((await f.stop('boss')).complete, true);
  const card = await f.card(id);
  assert.deepEqual([card.status, card.status_before_request], ['stopped', null]);
  assert.deepEqual(await f.stops(id), [{ actor_kind: 'user', actor_id: f.ids.boss, note }]);
  assert.deepEqual(await f.audits('dispatch.stopped', id), [{ status: 'transfer_pending' }]);
});

void test('a stopped transfer is withdrawn and has one audit record', async () => {
  const f = await fixture(['boss', 'doer'], { boss: 'core' });
  const { id } = await offeredAfterRedo(f);
  const offered = await f.transferOf(id);
  assert.equal(offered?.status, 'pending');
  const [row] = await f.stopWaiting('boss');
  assert.deepEqual(row, { card_id: id, origin_user_id: f.ids.boss, previous_status: 'transfer_pending', transfer_withdrawn: true,
    more: false });
  assert.deepEqual(await f.transferOf(id), { id: offered.id, status: 'withdrawn' });
  const card = await f.card(id);
  assert.deepEqual([card.status, card.status_before_request], ['stopped', null]);

  // Through 「停止」: one record for the card and one for its request.
  const g = await fixture(['boss', 'doer'], { boss: 'core' });
  const { id: other } = await offeredAfterRedo(g);
  assert.equal((await g.stop('boss')).complete, true);
  assert.equal((await g.transferOf(other))?.status, 'withdrawn');
  assert.deepEqual(await g.audits('dispatch.stopped', other), [{ status: 'transfer_pending' }]);
  assert.deepEqual(await g.audits('dispatch.transfer_withdrawn', other), [{ status: 'transfer_pending', stopped: true }]);
});

void test('a transfer that would not start work again is left as it is', async () => {
  const f = await fixture(['boss', 'doer'], { boss: 'core' });
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const from = await f.task(lead, 'boss');
  const id = await f.dispatch('boss', from, bot(worker));
  const work = await f.start('boss', id);
  assert.deepEqual(await f.said('boss', work, on('dispatch_accept', await f.card(id))), ['allowed', undefined]);
  await f.finish('boss', work);
  // Its task ended and nothing was sent back: back in progress, it would get no task.
  const run = await f.task(worker, 'boss');
  assert.deepEqual(await f.said('boss', run, on('dispatch_transfer', await f.card(id), { to: user(f.ids.doer), reason: '他比較熟' })),
    ['allowed', undefined]);
  await f.finish('boss', from);
  const before = await f.card(id);
  assert.deepEqual([before.status, before.status_before_request], ['transfer_pending', 'in_progress']);
  assert.equal((await f.stop('boss')).complete, true);
  const after = await f.card(id);
  assert.deepEqual([after.status, after.version, after.status_before_request], ['transfer_pending', before.version, 'in_progress']);
  assert.equal((await f.transferOf(id))?.status, 'pending');
  assert.deepEqual(await f.stops(id), []);
});

void test('a card confirmed while the stop waits for it stops too', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  // The only card that waits: behind another one, a stop that judges it too early would still find it in its next read.
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const from = await f.task(lead, 'boss');
  const id = await overCap(f, from, bot(worker));
  await f.finish('boss', from);
  const version = (await f.card(id)).version;
  // The confirmation holds the card and waits to write its audit record.
  const [confirmed, rows] = await inTurn(await holdAudit(f),
    () => f.call('boss', '/dispatch-cards/' + id + '/confirm', { expected_version: version }), '%pg_advisory_xact_lock(hashtextextended(%',
    () => f.stopWaiting('boss'), '%br_stop_waiting_card_batch%');
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.deepEqual(rows.filter((row) => row.card_id === id).map((row) => row.previous_status), ['pending']);
  assert.equal((await f.card(id)).status, 'stopped');
  assert.deepEqual(await f.cardTasks(id), []);
});

void test('a transfer rejected while the stop waits for the card stops too', async () => {
  const f = await fixture(['boss', 'doer'], { boss: 'core' });
  const { id } = await offeredAfterRedo(f);
  const offered = await f.transferOf(id);
  const version = (await f.card(id)).version;
  // The rejection holds the card and waits to write its audit record.
  const [rejected, rows] = await inTurn(await holdAudit(f),
    () => f.call('boss', '/dispatch-cards/' + id + '/transfer-requests/' + (offered?.id ?? '') + '/decide',
      { expected_version: version, approve: false }), '%pg_advisory_xact_lock(hashtextextended(%',
    () => f.stopWaiting('boss'), '%br_stop_waiting_card_batch%');
  assert.equal(rejected.status, 200, rejected.text);
  assert.deepEqual(rows.filter((row) => row.card_id === id).map((row) => [row.previous_status, row.transfer_withdrawn]),
    [['in_progress', false]]);
  assert.deepEqual([(await f.card(id)).status, (await f.transferOf(id))?.status], ['stopped', 'rejected']);
  assert.deepEqual((await f.cardTasks(id)).filter((task) => !ended(task.status)), []);
});

void test('the database refuses the stop of waiting cards below the core tier', async () => {
  const f = await fixture(['boss', 'amy'], { boss: 'core' });
  const { id } = await waitingCard(f);
  for (const everyone of [false, true]) await assert.rejects(f.stopWaiting('amy', everyone), { code: '42501' });
  await assert.rejects(withSystemTenant(db, f.tenantId, (tx) => sql`select * from br_stop_waiting_card_batch(false)`.execute(tx)),
    { code: '42501' }, 'no signed-in person');
  await assert.rejects(f.as('boss', (tx) => sql`select * from br_stop_waiting_card_batch(null::boolean)`.execute(tx)), { code: '22004' });
  for (const role of ['brain_ripple_knowledge', 'brain_ripple_sync']) {
    await assert.rejects(admin.transaction().execute(async (tx) => {
      await sql.raw('set local role ' + role).execute(tx);
      await sql`select set_config('app.tenant_id', ${f.tenantId}, true), set_config('app.user_id', ${f.ids.boss}, true)`.execute(tx);
      await sql`select * from br_stop_waiting_card_batch(false)`.execute(tx);
    }), { code: '42501' }, role);
  }
  assert.deepEqual([(await f.card(id)).status, await f.stops(id)], ['pending', []]);
});

void test('a stop for my work leaves the cards of others', async () => {
  const f = await fixture(['boss', 'ben'], { boss: 'core' });
  const { id: bens } = await waitingCard(f, 'ben');
  // Given to an Agent of the person who stops: theirs to stop, whoever sent it.
  const { id: toBoss } = await waitingCard(f, 'ben', await f.agent('boss'));
  assert.equal((await f.stop('boss')).complete, true);
  assert.deepEqual([(await f.card(bens)).status, (await f.card(toBoss)).status], ['pending', 'stopped']);
  assert.deepEqual(await f.stops(toBoss), [{ actor_kind: 'user', actor_id: f.ids.boss, note }]);
});

void test('a waiting card stops when its asker no longer reads its level', async () => {
  const f = await fixture(['boss', 'ben'], { boss: 'core' });
  const { id } = await waitingCard(f, 'ben', await f.agent('boss'), { data_level: 'confidential' });
  await f.tier('ben', 'outer');
  assert.equal((await f.stop('boss')).complete, true);
  assert.equal((await f.card(id)).status, 'stopped');
  assert.deepEqual(await f.audits('dispatch.stopped', id), [{ status: 'pending' }]);
});

void test('a held card does not keep the stop from being stored', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id, worker } = await waitingCard(f);
  const running = await f.task(worker, 'boss');
  const lines = stopLog.length;
  const held = await holdCard(f, id);
  // Let go after a while in any case, so that a stop that waits for the card ends and is seen.
  const letGo = setTimeout(() => { void held.release(); }, 3000);
  const started = performance.now();
  let result: Awaited<ReturnType<typeof f.stop>>;
  try {
    result = await f.stop('boss');
  } finally {
    clearTimeout(letGo);
    await held.release();
  }
  assert.ok(performance.now() - started < 3000, 'the stop waited for the card');
  assert.equal(result.complete, false);
  assert.deepEqual(result.stopped_task_ids, [running]);
  assert.equal((await f.card(id)).status, 'pending');
  const { rows } = await sql<{ status: string }>`select status from agent_tasks where id = ${running}`.execute(admin);
  assert.equal(rows[0].status, 'stopped');
  assert.equal((await f.audits('agent.emergency_stop')).length, 1);
  assert.deepEqual(stopLog.slice(lines), ['[stop] waiting cards not stopped with the stop (57014)',
    ...[1, 2, 3].map((attempt) => '[stop] waiting cards not stopped after the stop, attempt ' + String(attempt) + ' (57014)')]);
});

void test('a card that was held stops in the follow-up', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id } = await waitingCard(f);
  const lines = stopLog.length;
  const held = await holdCard(f, id);
  const stopping = f.stop('boss');
  try {
    await until(() => stopLog.length > lines, 'the stop said nothing about the card');
  } finally {
    await held.release();
  }
  assert.equal((await stopping).complete, true);
  assert.deepEqual(stopLog.slice(lines), ['[stop] waiting cards not stopped with the stop (57014)']);
  assert.equal((await f.card(id)).status, 'stopped');
  assert.deepEqual(await f.audits('dispatch.stopped', id), [{ status: 'pending' }]);
});

void test('a stop whose new task did not end is not reported as complete', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const from = await f.task(lead, 'boss');
  const id = await f.dispatch('boss', from, bot(worker));
  await f.finish('boss', from);
  const [{ id: work }] = await f.cardTasks(id);
  // The card's task does not end, whatever ends it.
  const name = 'keep_open_' + randomUUID().replaceAll('-', '').slice(0, 12);
  await sql.raw(`create function ${name}() returns trigger language plpgsql as $$ begin return null; end $$`).execute(admin);
  try {
    await sql.raw(`create trigger ${name} before update of status on agent_tasks for each row
      when (new.tenant_id = '${f.tenantId}' and new.id = '${work}' and new.status in ('cancelled', 'stopped'))
      execute function ${name}()`).execute(admin);
    assert.equal((await f.stop('boss')).complete, false);
    assert.equal((await f.card(id)).status, 'stopped');
    assert.ok(open.includes((await f.cardTasks(id))[0].status));
  } finally {
    await sql.raw(`drop trigger if exists ${name} on agent_tasks`).execute(admin);
    await sql.raw(`drop function ${name}()`).execute(admin);
    await sql`update agent_tasks set status = 'cancelled', finished_at = now() where id = ${work}`.execute(admin);
  }
});

void test('someone else who confirms a stopped card learns nothing new', async () => {
  const f = await fixture(['boss', 'doer'], { boss: 'core' });
  const helper = await f.agent('doer');
  // One card that went out to doer's Agent, and one held at the cap for boss's confirmation.
  const { id: sent, lead } = await waitingCard(f, 'boss', helper);
  const from = await f.task(lead, 'boss');
  const id = await overCap(f, from, bot(helper));
  await f.finish('boss', from);
  assert.equal((await f.stop('boss')).complete, true);
  const before = { sent: await f.card(sent), unsent: await f.card(id) };
  assert.deepEqual([before.sent.status, before.unsent.status], ['stopped', 'stopped']);
  const events = async () => (await sql<{ card_id: string; n: string }>`select card_id, count(*) as n from dispatch_card_events
    where tenant_id = ${f.tenantId} and card_id in (${sent}, ${id}) group by card_id order by card_id`.execute(admin)).rows;
  const eventsBefore = await events();
  // A card that went out is doer's to read: confirming it is not theirs to do, and says nothing of the stop.
  const other = await f.call('doer', '/dispatch-cards/' + sent + '/confirm', { expected_version: before.sent.version });
  assert.equal(other.status, 403, other.text);
  assert.equal(other.text.includes('已停止'), false, other.text);
  // Stopped before it was confirmed, the card never went out: to the owner of its Agent it is as a card that does not exist.
  const confirmed = await f.call('doer', '/dispatch-cards/' + id + '/confirm', { expected_version: before.unsent.version });
  const none = await f.call('doer', '/dispatch-cards/dsp_' + randomUUID() + '/confirm', { expected_version: before.unsent.version });
  assert.equal(none.status, 404, 'control: a card that does not exist');
  assert.deepEqual([confirmed.status, confirmed.text], [none.status, none.text]);
  assert.equal(confirmed.text.includes('已停止'), false, confirmed.text);
  assert.deepEqual({ sent: await f.card(sent), unsent: await f.card(id) }, before);
  assert.deepEqual(await events(), eventsBefore);
});

void test('an older copy of a stopped card cannot be changed', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id, worker } = await waitingCard(f);
  const old = await f.card(id);
  assert.equal((await f.stop('boss')).complete, true);
  const now = await f.card(id);
  assert.deepEqual([now.status, now.version], ['stopped', old.version + 1]);
  const stale = await f.call('boss', '/dispatch-cards/' + id + '/cancel', { expected_version: old.version, reason: '不用了' });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(errorOf(stale.text).code, 'CARD_CHANGED');
  const current = await f.call('boss', '/dispatch-cards/' + id + '/cancel', { expected_version: now.version, reason: '不用了' });
  assert.equal(current.status, 409, current.text);
  assert.equal(errorOf(current.text).code, 'NOT_ALLOWED_NOW');
  const run = await f.task(worker, 'boss');
  assert.deepEqual(await f.said('boss', run, on('dispatch_accept', old)), ['denied', 'card_changed']);
  assert.equal((await f.card(id)).version, now.version);
});

/** A card's status and its last task (minutes after the start, created and updated), its last redo and how often. */
interface Case {
  label: string; status: 'pending' | 'in_progress'; task?: [string, number, number]; other?: boolean;
  redo?: 'agent' | 'user'; count?: number; next: string | null;
}
const cases: Case[] = [
  { label: 'pending, no task', status: 'pending', next: 'open' },
  { label: 'pending, its task ended', status: 'pending', task: ['succeeded', 5, 8], next: 'ended' },
  { label: 'pending, only another Agent had a task', status: 'pending', task: ['cancelled', 5, 8], other: true, next: 'open' },
  { label: 'in progress, no task and nothing sent back', status: 'in_progress', next: null },
  { label: 'sent back by an Agent after its task', status: 'in_progress', task: ['succeeded', 5, 8], redo: 'agent', count: 1, next: 'open' },
  { label: 'sent back before its last task', status: 'in_progress', task: ['succeeded', 15, 18], redo: 'agent', count: 1, next: 'ended' },
  { label: 'its task cancelled after it was sent back', status: 'in_progress', task: ['cancelled', 5, 12], redo: 'agent', count: 1,
    next: 'ended' },
  { label: 'its task cancelled before it was sent back', status: 'in_progress', task: ['cancelled', 5, 8], redo: 'agent', count: 1,
    next: 'open' },
  { label: 'sent back by an Agent a fourth time', status: 'in_progress', task: ['succeeded', 5, 8], redo: 'agent', count: 4,
    next: 'redo_limit' },
  { label: 'sent back by a person a fourth time', status: 'in_progress', task: ['succeeded', 5, 8], redo: 'user', count: 4, next: 'open' },
  { label: 'sent back, the Agent that holds it never had a task', status: 'in_progress', task: ['succeeded', 15, 18], other: true,
    redo: 'agent', count: 1, next: 'open' },
  { label: 'its task stopped as it was sent back', status: 'in_progress', task: ['stopped', 5, 10], redo: 'agent', count: 1, next: 'ended' },
  { label: 'in progress, its task failed', status: 'in_progress', task: ['failed', 5, 8], next: 'ended' },
  { label: 'pending, its task held by policy', status: 'pending', task: ['blocked_policy', 5, 8], redo: 'agent', count: 1, next: 'ended' },
];

void test('a card waiting for a transfer decision stops exactly when going back would open its task', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const [lead, worker, other] = [await f.agent('boss'), await f.agent('boss'), await f.agent('boss')];
  const template = await f.dispatch('boss', await f.task(lead, 'boss'), bot(worker));
  const [{ id: templateTask }] = await f.cardTasks(template);
  const start = Date.now() - 3_600_000;
  const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
  const direct = await copyCards(f, template, cases.length);
  const waiting = await copyCards(f, template, cases.length);
  for (const [index, row] of cases.entries()) {
    for (const [card, transfer] of [[direct[index], false], [waiting[index], true]] as const) {
      if (row.task) {
        const [taskId] = await copyTasks(f, templateTask, [card], row.task[0]);
        await sql`update agent_tasks set created_at = ${at(row.task[1])}::timestamptz, updated_at = ${at(row.task[2])}::timestamptz,
          finished_at = ${at(row.task[2])}::timestamptz where tenant_id = ${f.tenantId} and id = ${taskId}`.execute(admin);
      }
      if (row.other) {
        await sql`update dispatch_cards set assignee_id = ${other}, handler_ids = array['agent:' || ${other}]
          where tenant_id = ${f.tenantId} and id = ${card}`.execute(admin);
      }
      if (row.redo) {
        await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note, occurred_at)
          values (${'dce_' + randomUUID().replaceAll('-', '')}, ${f.tenantId}, ${card}, 'redo', ${row.redo},
            ${row.redo === 'agent' ? lead : f.ids.boss}, '再改', ${at(10)}::timestamptz)`.execute(admin);
      }
      await sql`update dispatch_cards set status = ${transfer ? 'transfer_pending' : row.status},
          status_before_request = ${transfer ? row.status : null}, redo_count = ${row.count ?? 0}
        where tenant_id = ${f.tenantId} and id = ${card}`.execute(admin);
    }
  }
  // The template is out of the way: stopped, its task ended.
  await sql`update agent_tasks set status = 'cancelled', finished_at = now() where tenant_id = ${f.tenantId} and id = ${templateTask}`.execute(admin);
  await sql`update dispatch_cards set status = 'stopped', auto = false where tenant_id = ${f.tenantId} and id = ${template}`.execute(admin);
  for (const [index, row] of cases.entries()) {
    const { rows } = await sql<{ next: string | null }>`select br_dispatch_task_next(${f.tenantId}, ${direct[index]}) as next`.execute(admin);
    assert.equal(rows[0].next, row.next, row.label);
  }
  const opening = cases.flatMap((row, index) => (row.next === 'open' ? [direct[index], waiting[index]] : [])).sort();
  const stopped = (await f.stopWaiting('boss')).map((row) => row.card_id).sort();
  for (const [index, row] of cases.entries()) {
    assert.equal(stopped.includes(direct[index]), row.next === 'open', row.label);
    assert.equal(stopped.includes(waiting[index]), row.next === 'open', row.label + ', waiting for a transfer decision');
  }
  assert.deepEqual(stopped, opening);
});

void test('stopping leaves two thousand started cards whose task ended in under half a second', async (t) => {
  const f = await fixture(['boss'], { boss: 'core' });
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const template = await f.dispatch('boss', await f.task(lead, 'boss'), bot(worker));
  const work = await f.start('boss', template);
  assert.deepEqual(await f.said('boss', work, on('dispatch_accept', await f.card(template))), ['allowed', undefined]);
  await f.finish('boss', work);
  const cards = await copyCards(f, template, 2000);
  await copyTasks(f, work, cards, 'succeeded');
  await sql`update dispatch_cards set status = 'in_progress' where tenant_id = ${f.tenantId} and id = any (${cards}::text[])`.execute(admin);
  await sql`analyze dispatch_cards`.execute(admin);
  await sql`analyze agent_tasks`.execute(admin);
  const { ms, rows } = await f.as('boss', async (tx) => {
    const started = performance.now();
    const { rows: stopped } = await sql<Waiting>`select * from br_stop_waiting_card_batch(false)`.execute(tx);
    return { ms: performance.now() - started, rows: stopped };
  });
  t.diagnostic('stopping beside 2000 started cards took ' + ms.toFixed(1) + ' ms');
  assert.deepEqual(rows, []);
  assert.ok(ms < 500, String(Math.round(ms)) + ' ms');
});

void test('a card that stays held does not undo the plans cancelled in the follow-up', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id, worker } = await waitingCard(f);
  const running = await f.task(worker, 'boss');
  const plan = 'spl_' + randomUUID().slice(0, 8);
  await sql`insert into staff_plans (id, tenant_id, owner_id, request_id, status, input, candidate_ids, expires_at)
    values (${plan}, ${f.tenantId}, ${f.ids.boss}, ${'req_' + plan.slice(4)}, 'proposed', '{}'::jsonb, '{}'::text[], now() + interval '1 hour')`
    .execute(admin);
  const lines = stopLog.length;
  const heldCard = await holdCard(f, id);
  let result: Awaited<ReturnType<typeof f.stop>>;
  try {
    const heldPlan = await hold((tx) =>
      sql`select from staff_plans where tenant_id = ${f.tenantId} and id = ${plan} for update`.execute(tx));
    const stopping = f.stop('boss');
    try {
      await until(() => stopLog.length >= lines + 2, 'the stop said nothing about the plan and the card');
    } finally {
      await heldPlan.release();
    }
    result = await stopping;
  } finally {
    await heldCard.release();
  }
  assert.deepEqual(stopLog.slice(lines, lines + 2), ['[stop] open plans not cancelled with the stop (57014)',
    '[stop] waiting cards not stopped with the stop (57014)']);
  assert.equal(result.complete, false);
  assert.deepEqual(result.stopped_task_ids, [running]);
  const { rows } = await sql<{ status: string }>`select status from staff_plans where tenant_id = ${f.tenantId} and id = ${plan}`.execute(admin);
  assert.equal(rows[0].status, 'cancelled');
  assert.equal((await f.audits('staff_plan.cancelled', plan)).length, 1);
  assert.equal((await f.card(id)).status, 'pending');
  assert.deepEqual(await f.audits('dispatch.stopped', id), []);
  assert.equal((await f.audits('agent.emergency_stop')).length, 1);
});

/** A plan of `who` that waits for a confirmation; its id. */
async function proposedPlan(f: Fixture, who = 'boss') {
  const plan = 'spl_' + randomUUID().slice(0, 8);
  await sql`insert into staff_plans (id, tenant_id, owner_id, request_id, status, input, candidate_ids, expires_at)
    values (${plan}, ${f.tenantId}, ${f.ids[who]}, ${'req_' + plan.slice(4)}, 'proposed', '{}'::jsonb, '{}'::text[], now() + interval '1 hour')`
    .execute(admin);
  return plan;
}
const planStatus = async (f: Fixture, plan: string) => (await sql<{ status: string }>`select status from staff_plans
  where tenant_id = ${f.tenantId} and id = ${plan}`.execute(admin)).rows[0].status;

/**
 * Waits until the running stop is stored, then makes what a stop for everyone ends: an approval that waits for an answer,
 * of the ended task `taskId`, and a computer use grant of boss.
 */
async function madeAfterTheStop(f: Fixture, taskId: string, agentId: string) {
  const end = Date.now() + 10_000;
  while ((await f.audits('agent.emergency_stop')).length === 0) {
    if (Date.now() > end) assert.fail('the stop was not stored');
    await sleep(5);
  }
  const [approval, used, grant] = ['apr_' + randomUUID(), 'apr_' + randomUUID(), 'cug_' + randomUUID()];
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status)
    select a.id, ${f.tenantId}, ${taskId}, ${agentId}, ${f.ids.boss}, 'fixture.action', 'Fixture approval', a.status
    from (values (${approval}, 'pending'), (${used}, 'stopped')) a (id, status)`.execute(admin);
  await sql`insert into computer_use_grants (id, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, server_key,
      tool, schema_hash, accepted_id, bridge_id, approval_id, created_at, expires_at)
    values (${grant}, ${f.tenantId}, ${f.ids.boss}, ${agentId}, ${agentId}, ${'start_' + randomUUID()}, ${randomBytes(16).toString('hex')},
      'search_docs', ${randomBytes(32).toString('hex')}, ${randomBytes(24).toString('base64url')}, 'brg_fixture', ${used},
      clock_timestamp(), clock_timestamp() + interval '24 hours')`.execute(admin);
  /** The approval's status and why the grant ended. */
  return async () => {
    const { rows: [row] } = await sql<{ approval: string; grant: string | null }>`select p.status as approval, g.end_reason as grant
      from approvals p, computer_use_grants g where p.tenant_id = ${f.tenantId} and p.id = ${approval}
        and g.tenant_id = ${f.tenantId} and g.id = ${grant}`.execute(admin);
    return [row.approval, row.grant];
  };
}

void test('a plan that stays held does not keep the waiting cards from stopping in the follow-up', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id } = await waitingCard(f);
  // More cards than fit into what is left when the plan alone uses up an attempt.
  const cards = [id, ...await copyCards(f, id, 30)];
  const plan = await proposedPlan(f);
  const lines = stopLog.length;
  const heldPlan = await hold((tx) =>
    sql`select from staff_plans where tenant_id = ${f.tenantId} and id = ${plan} for update`.execute(tx));
  let result: Awaited<ReturnType<typeof f.stop>>;
  try {
    const heldCard = await holdCard(f, id);
    const stopping = f.stop('boss');
    try {
      await until(() => stopLog.length >= lines + 2, 'the stop said nothing about the plan and the card');
    } finally {
      await heldCard.release();
    }
    result = await stopping;
  } finally {
    await heldPlan.release();
  }
  assert.deepEqual(stopLog.slice(lines, lines + 2), ['[stop] open plans not cancelled with the stop (57014)',
    '[stop] waiting cards not stopped with the stop (57014)']);
  assert.deepEqual(stopLog.slice(lines + 2).filter((line) => line.startsWith('[stop] open plans')),
    [1, 2, 3].map((attempt) => '[stop] open plans not cancelled after the stop, attempt ' + String(attempt) + ' (57014)'));
  assert.equal(result.complete, false, 'the plan still waits for its confirmation');
  assert.equal(await planStatus(f, plan), 'proposed');
  const { rows } = await sql<{ status: string; n: number }>`select status, count(*)::int as n from dispatch_cards
    where tenant_id = ${f.tenantId} and id = any (${cards}::text[]) group by status`.execute(admin);
  assert.deepEqual(rows, [{ status: 'stopped', n: cards.length }]);
  assert.deepEqual(await f.audits('dispatch.stopped', id), [{ status: 'pending' }]);
});

void test('follow-ups that stop nothing leave the approvals and grants made since the stop', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id, from, worker } = await waitingCard(f);
  const lines = stopLog.length;
  const held = await holdCard(f, id);
  let ends: Awaited<ReturnType<typeof madeAfterTheStop>>;
  try {
    const stopping = f.stop('boss', 'tenant');
    ends = await madeAfterTheStop(f, from, worker);
    assert.equal((await stopping).complete, false);
  } finally {
    await held.release();
  }
  assert.equal(stopLog.length, lines + 4, 'the stop and its three follow-ups all failed to get the card');
  assert.deepEqual(await ends(), ['pending', null]);
  // Pressed again, the stop ends both: they were in its reach all along.
  assert.equal((await f.stop('boss', 'tenant')).complete, true);
  assert.deepEqual(await ends(), ['stopped', 'emergency_stop']);
});

void test('follow-ups that cannot cancel a plan leave the approvals and grants made since the stop', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const worker = await f.agent('boss');
  const ended = await f.task(worker, 'boss');
  await f.finish('boss', ended);
  const plan = await proposedPlan(f);
  const lines = stopLog.length;
  const held = await hold((tx) =>
    sql`select from staff_plans where tenant_id = ${f.tenantId} and id = ${plan} for update`.execute(tx));
  let ends: Awaited<ReturnType<typeof madeAfterTheStop>>;
  try {
    const stopping = f.stop('boss', 'tenant');
    ends = await madeAfterTheStop(f, ended, worker);
    assert.ok(stopLog.length < lines + 4, 'both were made before the last follow-up ended');
    assert.equal((await stopping).complete, false);
  } finally {
    await held.release();
  }
  // No card waits here, so the plan was all that the three follow-ups tried, and each of them failed.
  assert.deepEqual(stopLog.slice(lines), ['[stop] open plans not cancelled with the stop (57014)',
    ...[1, 2, 3].map((attempt) => '[stop] open plans not cancelled after the stop, attempt ' + String(attempt) + ' (57014)')]);
  assert.equal(await planStatus(f, plan), 'proposed');
  assert.deepEqual(await ends(), ['pending', null]);
  // Pressed again, the stop ends both: they were in its reach all along.
  assert.equal((await f.stop('boss', 'tenant')).complete, true);
  assert.equal(await planStatus(f, plan), 'cancelled');
  assert.deepEqual(await ends(), ['stopped', 'emergency_stop']);
});

void test('a follow-up that stops a card also ends the approvals and grants made since the stop', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id, from, worker } = await waitingCard(f);
  const held = await holdCard(f, id);
  const stopping = f.stop('boss', 'tenant');
  let ends: Awaited<ReturnType<typeof madeAfterTheStop>>;
  try {
    ends = await madeAfterTheStop(f, from, worker);
  } finally {
    await held.release();
  }
  assert.equal((await stopping).complete, true);
  assert.equal((await f.card(id)).status, 'stopped');
  assert.deepEqual(await f.audits('dispatch.stopped', id), [{ status: 'pending' }]);
  assert.deepEqual(await ends(), ['stopped', 'emergency_stop']);
});

void test('a stopped card behind a full list of newer cards is not reported as settled', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const from = await f.task(lead, 'boss');
  const template = await f.dispatch('boss', from, bot(worker));
  const done = await f.start('boss', template);
  await f.finish('boss', done);
  const older = await f.dispatch('boss', from, bot(worker));
  const running = await f.start('boss', older);
  await sql`update dispatch_cards set status = 'stopped' where tenant_id = ${f.tenantId} and id = ${older}`.execute(admin);
  // Each of these has something left to do, a notice about its ended task, and changed after the stopped card.
  const newer = await copyCards(f, template, 200);
  // A copy keeps the time its template last changed, which is before the stopped card's.
  await sql`update dispatch_cards c set updated_at = s.updated_at + interval '1 millisecond' from dispatch_cards s
    where s.tenant_id = ${f.tenantId} and s.id = ${older} and c.tenant_id = ${f.tenantId} and c.id = any (${newer}::text[])`.execute(admin);
  await copyTasks(f, done, newer, 'succeeded');
  const listed = await f.as('boss', async (tx) =>
    (await sql<{ card_id: string }>`select card_id from br_dispatch_task_due(null)`.execute(tx)).rows.map((row) => row.card_id));
  assert.deepEqual([listed.length, listed.includes(older)], [200, false], 'the list is full without the stopped card');
  const statusOf = async () => (await f.cardTasks(older)).map((task) => [task.id, task.status]);

  assert.equal(await tasks.settleStopped(f.tenantId, [f.ids.boss]), false);
  assert.deepEqual(await statusOf(), [[running, 'running']]);
  await sql`update dispatch_cards set status = 'stopped' where tenant_id = ${f.tenantId} and id = any (${newer}::text[])`.execute(admin);
  assert.equal(await tasks.settleStopped(f.tenantId, [f.ids.boss]), true);
  assert.deepEqual(await statusOf(), [[running, 'cancelled']]);
});

void test('a waiting card whose dispatching task ends in the same stop is recorded once, as a waiting card', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const from = await f.task(lead, 'boss');
  const waiting = await f.dispatch('boss', from, bot(worker));
  await f.forget(waiting);
  const started = await f.dispatch('boss', from, bot(worker));
  assert.deepEqual(await f.said('boss', await f.start('boss', started), on('dispatch_accept', await f.card(started))), ['allowed', undefined]);
  assert.equal((await f.stop('boss')).complete, true);
  assert.deepEqual([(await f.card(waiting)).status, (await f.card(started)).status], ['stopped', 'stopped']);
  assert.deepEqual(await f.audits('dispatch.stopped', waiting), [{ status: 'pending' }]);
  assert.deepEqual(await f.audits('dispatch.stopped', started), [{ status: 'in_progress', upstream: true }]);
  // The dispatching task has a record of its own.
  assert.deepEqual(await f.audits('task.status_changed', from), [{ from: 'open', to: 'stopped' }]);
  // The page tells the two apart by these notes.
  const by = { actor_kind: 'user', actor_id: f.ids.boss };
  assert.deepEqual(await f.stops(waiting), [{ ...by, note: dispatchStopNotes.waiting }]);
  assert.deepEqual(await f.stops(started), [{ ...by, note: dispatchStopNotes.upstream }]);
});

/** How many cards one call of br_stop_waiting_card_batch stops at most. */
const batch = 100;
/** These cards in the order the stop goes through them, with their status. */
const inOrder = async (f: Fixture, cards: readonly string[]) => (await sql<{ id: string; status: string }>`select id, status
  from dispatch_cards where tenant_id = ${f.tenantId} and id = any (${cards}::text[]) order by id`.execute(admin)).rows;
const notStopped = async (f: Fixture, cards: readonly string[]) =>
  (await inOrder(f, cards)).filter((card) => card.status !== 'stopped').map((card) => card.id);
/** The records and events of these cards' stops, and of how many different cards. */
async function recorded(f: Fixture, cards: readonly string[]) {
  const { rows: [row] } = await sql<{ audits: number; audited: number; events: number; noted: number }>`select
      (select count(*)::int from audit_records where tenant_id = ${f.tenantId} and action = 'dispatch.stopped'
        and object_id = any (${cards}::text[])) as audits,
      (select count(distinct object_id)::int from audit_records where tenant_id = ${f.tenantId} and action = 'dispatch.stopped'
        and object_id = any (${cards}::text[])) as audited,
      (select count(*)::int from dispatch_card_events where tenant_id = ${f.tenantId} and type = 'stopped'
        and card_id = any (${cards}::text[])) as events,
      (select count(distinct card_id)::int from dispatch_card_events where tenant_id = ${f.tenantId} and type = 'stopped'
        and card_id = any (${cards}::text[])) as noted`.execute(admin);
  return row;
}
const once = (count: number) => ({ audits: count, audited: count, events: count, noted: count });
/** A pending card to copy, itself stopped. */
async function stoppedTemplate(f: Fixture, asker = 'boss') {
  const { id } = await waitingCard(f, asker);
  await sql`update dispatch_cards set status = 'stopped' where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  return id;
}

void test('a stop of more than six hundred waiting cards gets further with every press and ends complete', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const cards = await copyCards(f, await stoppedTemplate(f), 650);
  await sql`analyze dispatch_cards`.execute(admin);
  let waiting = cards.length;
  for (let press = 1; waiting > 0; press += 1) {
    assert.ok(press <= Math.ceil(cards.length / batch), String(waiting) + ' cards still wait after ' + String(press - 1) + ' presses');
    const { complete } = await f.stop('boss');
    const left = (await notStopped(f, cards)).length;
    // The batch of the stop itself has its own time, however long the follow-ups take.
    assert.ok(left <= Math.max(0, waiting - batch), 'press ' + String(press) + ' left ' + String(left) + ' of ' + String(waiting));
    assert.equal(complete, left === 0, 'press ' + String(press) + ' left ' + String(left));
    assert.deepEqual(await recorded(f, cards), once(cards.length - left));
    waiting = left;
  }
});

void test('waiting cards behind a batch of cards that need no stop are stopped', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const template = await stoppedTemplate(f);
  // In progress without a task and with nothing sent back: such a card gets no task, so the stop leaves it.
  const passed = await copyCards(f, template, 150, () => 'in_progress', 'a');
  const cards = await copyCards(f, template, 120, () => 'pending', 'b');
  assert.deepEqual((await inOrder(f, [...passed, ...cards])).map((card) => card.status),
    [...passed.map(() => 'in_progress'), ...cards.map(() => 'pending')]);
  const rows = await f.stopWaiting('boss');
  assert.deepEqual([rows.length, rows.filter((row) => !cards.includes(row.card_id))], [batch, []]);
  // The batch was full in the middle of the cards locked last, so the ones behind it still have to stop.
  assert.ok(rows.every((row) => row.more), 'cards behind the full batch still wait');
  assert.equal((await f.stop('boss')).complete, true);
  assert.deepEqual(await notStopped(f, cards), []);
  assert.deepEqual((await inOrder(f, passed)).filter((card) => card.status !== 'in_progress'), []);
  assert.deepEqual(await recorded(f, passed), once(0));
});

void test('a full batch says that more may be left only when another card waits behind it', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const template = await stoppedTemplate(f);
  const said = (rows: Waiting[]) => [rows.length, [...new Set(rows.map((row) => row.more))]];
  await copyCards(f, template, batch);
  assert.deepEqual(said(await f.stopWaiting('boss')), [batch, [false]], 'exactly one batch');
  assert.deepEqual(await f.stopWaiting('boss'), []);
  const cards = await copyCards(f, template, batch + 1);
  const order = (await inOrder(f, cards)).map((card) => card.id);
  const first = await f.stopWaiting('boss');
  assert.deepEqual(said(first), [batch, [true]], 'one card more than a batch');
  assert.deepEqual(first.map((row) => row.card_id), order.slice(0, batch));
  const second = await f.stopWaiting('boss');
  assert.deepEqual([said(second), second.map((row) => row.card_id)], [[1, [false]], order.slice(batch)]);
});

void test('a stop of one batch, or of one card more, is complete with one press', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const template = await stoppedTemplate(f);
  for (const count of [batch, batch + 1]) {
    const cards = await copyCards(f, template, count);
    assert.equal((await f.stop('boss')).complete, true, String(count));
    assert.deepEqual([await notStopped(f, cards), await recorded(f, cards)], [[], once(count)], String(count));
  }
  // A card behind a full batch that needs no stop: the next batch finds nothing, and the stop is complete.
  const cards = await copyCards(f, template, batch, () => 'pending', 'a');
  const [passed] = await copyCards(f, template, 1, () => 'in_progress', 'b');
  assert.equal((await f.stop('boss')).complete, true);
  assert.deepEqual([await notStopped(f, cards), (await f.card(passed)).status], [[], 'in_progress']);
});

void test('a batch of cards stays stopped when the next one cannot get its card', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const cards = await copyCards(f, await stoppedTemplate(f), 150);
  const order = (await inOrder(f, cards)).map((card) => card.id);
  const lines = stopLog.length;
  // The first card behind the batch.
  const held = await holdCard(f, order[batch]);
  // Let go after a while in any case, so that a stop that waits for the card ends and is seen.
  const letGo = { inAnyCase: false };
  const timer = setTimeout(() => { letGo.inAnyCase = true; void held.release(); }, 10_000);
  let result: Awaited<ReturnType<typeof f.stop>>;
  try {
    result = await f.stop('boss');
  } finally {
    clearTimeout(timer);
    await held.release();
  }
  assert.equal(letGo.inAnyCase, false, 'the stop waited for the card');
  assert.equal(result.complete, false);
  assert.deepEqual(await notStopped(f, cards), order.slice(batch));
  assert.deepEqual([await recorded(f, order.slice(0, batch)), await recorded(f, order.slice(batch))], [once(batch), once(0)]);
  assert.deepEqual(stopLog.slice(lines),
    [1, 2, 3].map((attempt) => '[stop] waiting cards not stopped after the stop, attempt ' + String(attempt) + ' (57014)'));
  // Pressed again, the stop goes on with the rest, and says nothing twice of the first batch.
  assert.equal((await f.stop('boss')).complete, true);
  assert.deepEqual([await notStopped(f, cards), await recorded(f, cards)], [[], once(cards.length)]);
});

void test('a plan that stays held does not undo a batch of cards or keep the next one from stopping', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const cards = await copyCards(f, await stoppedTemplate(f), 120);
  const plan = await proposedPlan(f);
  const held = await hold((tx) =>
    sql`select from staff_plans where tenant_id = ${f.tenantId} and id = ${plan} for update`.execute(tx));
  let result: Awaited<ReturnType<typeof f.stop>>;
  try {
    result = await f.stop('boss');
  } finally {
    await held.release();
  }
  assert.equal(result.complete, false, 'the plan still waits for its confirmation');
  assert.equal(await planStatus(f, plan), 'proposed');
  assert.deepEqual([await notStopped(f, cards), await recorded(f, cards)], [[], once(cards.length)]);
});

void test('batches leave the cards of others and of another company, and say nothing of them', async () => {
  const f = await fixture(['boss', 'ben'], { boss: 'core' });
  const g = await fixture(['boss'], { boss: 'core' });
  const [mine, bens, others] = [await stoppedTemplate(f), await stoppedTemplate(f, 'ben'), await stoppedTemplate(g)];
  // In the order the stop goes through them: boss's cards, ben's, then those of the other company.
  await copyCards(f, mine, batch, () => 'pending', 'a');
  const toBen = await copyCards(f, bens, 4, () => 'pending', 'b');
  const elsewhere = await copyCards(g, others, 3, () => 'pending', 'c');
  const own = await f.stopWaiting('boss');
  assert.deepEqual([own.length, own.filter((row) => row.origin_user_id !== f.ids.boss), own.some((row) => row.more)], [batch, [], false]);
  assert.deepEqual([(await notStopped(f, toBen)).length, (await notStopped(g, elsewhere)).length], [4, 3]);

  await copyCards(f, mine, batch - toBen.length, () => 'pending', 'a');
  const all = await f.stopWaiting('boss', true);
  assert.deepEqual([all.length, all.some((row) => row.more)], [batch, false]);
  assert.deepEqual([(await notStopped(f, toBen)).length, (await notStopped(g, elsewhere)).length], [0, 3]);
  assert.deepEqual(await recorded(g, elsewhere), once(0));
  for (const id of elsewhere) assert.equal((await g.card(id)).version, 1);
});

void test('a card is stopped once when another company has a card with the same id', async () => {
  const f = await fixture(['boss'], { boss: 'core' });
  const g = await fixture(['boss'], { boss: 'core' });
  const [id] = await copyCards(f, await stoppedTemplate(f), 1);
  const [other] = await copyCards(g, await stoppedTemplate(g), 1);
  // An id is unique within its company only. The server makes random ones, so the test writes the same one itself.
  await sql`update dispatch_cards set id = ${id} where tenant_id = ${g.tenantId} and id = ${other}`.execute(admin);
  assert.deepEqual(await f.stopWaiting('boss', true), [{ card_id: id, origin_user_id: f.ids.boss, previous_status: 'pending',
    transfer_withdrawn: false, more: false }]);
  assert.deepEqual([(await f.stops(id)).length, (await f.card(id)).version], [1, 2]);
  assert.deepEqual([(await g.card(id)).status, await g.stops(id)], ['pending', []]);

  // One that needs no stop, and the other company's with its id does: each is judged by its own company's card.
  const [passed] = await copyCards(f, await stoppedTemplate(f), 1, () => 'in_progress');
  const [waiting] = await copyCards(g, await stoppedTemplate(g), 1);
  await sql`update dispatch_cards set id = ${passed} where tenant_id = ${g.tenantId} and id = ${waiting}`.execute(admin);
  assert.deepEqual(await f.stopWaiting('boss', true), []);
  assert.deepEqual([(await f.card(passed)).status, (await f.card(passed)).version, await f.stops(passed)], ['in_progress', 1, []]);
  assert.deepEqual([(await g.card(passed)).status, await g.stops(passed)], ['pending', []]);
});

void test('the function of the version before still stops every waiting card at once, for the core tier only', async () => {
  const f = await fixture(['boss', 'amy'], { boss: 'core' });
  const cards = await copyCards(f, await stoppedTemplate(f), batch + 20);
  const order = (await inOrder(f, cards)).map((card) => card.id);
  const stopAll = (who: string, everyone = false) => f.as(who, async (tx) =>
    (await sql<Omit<Waiting, 'more'>>`select * from br_stop_waiting_cards(${everyone}::boolean)`.execute(tx)).rows);
  for (const everyone of [false, true]) await assert.rejects(stopAll('amy', everyone), { code: '42501' });
  assert.deepEqual([await notStopped(f, cards), (await recorded(f, cards)).events], [order, 0]);
  // The same four columns as before, for all of them in one call.
  assert.deepEqual(await stopAll('boss'), order.map((id) => ({ card_id: id, origin_user_id: f.ids.boss, previous_status: 'pending',
    transfer_withdrawn: false })));
  assert.deepEqual([await notStopped(f, cards), (await recorded(f, cards)).events], [[], cards.length]);
});

// No time limit is asserted in the two below: they print what a stop of many waiting cards takes, to be read where they run.
void test('one hundred to two thousand waiting cards stop one hundred at a time, in order', async (t) => {
  const f = await fixture(['boss'], { boss: 'core' });
  const template = await stoppedTemplate(f);
  for (const count of [100, 500, 1000, 2000]) {
    const order = (await inOrder(f, await copyCards(f, template, count))).map((card) => card.id);
    await sql`analyze dispatch_cards`.execute(admin);
    const took: number[] = [];
    for (let from = 0; from < count; from += batch) {
      const { ms, rows } = await f.as('boss', async (tx) => {
        const started = performance.now();
        const { rows: stopped } = await sql<Waiting>`select * from br_stop_waiting_card_batch(false)`.execute(tx);
        return { ms: performance.now() - started, rows: stopped };
      });
      took.push(ms);
      assert.deepEqual(rows.map((row) => row.card_id), order.slice(from, from + batch));
    }
    t.diagnostic('each batch of ' + String(count) + ' waiting cards took at most ' + Math.max(...took).toFixed(1) + ' ms, together '
      + took.reduce((sum, ms) => sum + ms, 0).toFixed(1) + ' ms');
  }
});

void test('a stop with five hundred waiting cards is complete exactly when none of them waits any more', async (t) => {
  const f = await fixture(['boss'], { boss: 'core' });
  const { id: template } = await waitingCard(f);
  const cards = [template, ...await copyCards(f, template, 499)];
  await sql`analyze dispatch_cards`.execute(admin);
  const lines = stopLog.length;
  const started = performance.now();
  const { complete } = await f.stop('boss');
  const ms = performance.now() - started;
  const { rows: [{ n: left }] } = await sql<{ n: number }>`select count(*)::int as n from dispatch_cards
    where tenant_id = ${f.tenantId} and id = any (${cards}::text[]) and status <> 'stopped'`.execute(admin);
  t.diagnostic('a stop with 500 waiting cards took ' + ms.toFixed(1) + ' ms, left ' + String(left) + ', and logged '
    + String(stopLog.length - lines) + ' failed tries');
  assert.equal(complete, left === 0);
  assert.equal((await f.audits('dispatch.stopped')).length, cards.length - left);
});
