// Copyright (c) 2026 貝爾科技有限公司
// The database functions the app reads audit records with: who may call each one, that each stays within its own company,
// and what the program makes of the answers.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import type { DatabaseConnection } from 'kysely';
import { audit, shownAuditActions } from '@brain-ripple/audit';
import { kbUnansweredDays } from '@brain-ripple/contracts/kb';
import { withSession, withSystemTenant } from '../src/db.ts';
import type { Database, DbTransaction } from '../src/db.ts';
import { staffPlanCardMs } from '../src/staff-plan-dispatch.ts';
import { stoppedAfter, stopSinceAsked } from '../src/stop-record.ts';
import { startWorld } from './s6p-08-world.ts';

const world = await startWorld('audit-functions');
after(world.close);

/** ana is the workspace admin, ben is another core member, cora is below the core tier. */
const company = () => world.tenant({ ana: 'core', ben: 'core', cora: 'inner' });
type Company = Awaited<ReturnType<typeof company>>;
type Who = 'ana' | 'ben' | 'cora';
type Call<T> = (tx: DbTransaction) => Promise<T>;

const as = <T>(t: Company, who: Who, call: Call<T>) => withSession(world.db, t.sessionOf(who), call);
/** As the scheduler and the sweeps read: a company, and no signed-in person. */
const asNobody = <T>(t: Company, call: Call<T>) => withSystemTenant(world.db, t.tenantId, call);

interface Entry { action: string; actor?: string; object?: string; metadata?: object; at?: number }
/** Writes records as they are, oldest first, `ahead` numbers after the newest one. Gives the id and the number of each. */
async function put(t: Company, entries: readonly Entry[], ahead = 0) {
  const rows = entries.map((entry, index) => ({
    id: 'aud_' + randomUUID(), n: ahead + index + 1, action: entry.action, actor_id: entry.actor ?? null, object_id: entry.object ?? null,
    metadata: entry.metadata ?? {}, recorded_at: new Date(entry.at ?? Date.now()).toISOString(),
  }));
  return (await sql<{ id: string; seq: string }>`insert into audit_records
      (id, tenant_id, seq, actor_id, action, object_id, metadata, recorded_at, prev_hash, hash)
    select e.id, ${t.tenantId}, coalesce((select max(seq) from audit_records where tenant_id = ${t.tenantId}), 0) + e.n,
      e.actor_id, e.action, e.object_id, e.metadata, e.recorded_at, repeat('0', 64), repeat('0', 64)
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      as e(id text, n bigint, actor_id text, action text, object_id text, metadata jsonb, recorded_at timestamptz)
    order by e.n returning id, seq`.execute(world.admin)).rows;
}
/** One such record. */
async function putOne(t: Company, entry: Entry, ahead = 0) {
  const row = (await put(t, [entry], ahead)).at(0);
  assert.ok(row);
  return row;
}
/** So far ahead that no other company of this file has such a number. */
const farAhead = 5_000_000_000;

/** A staff plan of `owner` that waits for a confirmation. */
async function planOf(t: Company, owner: string) {
  const id = 'spl_' + randomUUID();
  await sql`insert into staff_plans (id, tenant_id, owner_id, request_id, status, input, candidate_ids, expires_at)
    values (${id}, ${t.tenantId}, ${owner}, ${'req_' + randomUUID()}, 'proposed', '{}'::jsonb, '{}'::text[], now() + interval '1 day')`
    .execute(world.admin);
  return id;
}
/** A schedule of ana's that waits for `event` on any object and has read every record so far. */
async function scheduleFor(t: Company, event: string) {
  const id = 'sch_' + randomUUID();
  const agent = await t.personal('ana');
  await sql`insert into schedules (id, tenant_id, owner_id, agent_id, company, title, instructions, trigger, completion, action_level,
      data_level, event_cursor)
    values (${id}, ${t.tenantId}, ${t.ids.ana}, ${agent.id}, false, 'FAKE', 'FAKE', ${JSON.stringify({ kind: 'event', event })}::jsonb,
      '{"kind":"never"}'::jsonb, 'A1', 'internal',
      (select coalesce(max(seq), 0) from audit_records where tenant_id = ${t.tenantId}))`.execute(world.admin);
  return id;
}

const page = (actions: readonly string[] = shownAuditActions) => async (tx: DbTransaction) =>
  (await sql<{ id: string }>`select id from br_audit_records_page(${[...actions]}::text[], null, null, null, null, null, null, 500)`
    .execute(tx)).rows;
const placeOfRecord = (id: string) => async (tx: DbTransaction) =>
  (await sql<{ seq: string }>`select seq from br_audit_place(${id}, null)`.execute(tx)).rows;
const timeOfNumber = (seq: string) => async (tx: DbTransaction) =>
  (await sql<{ recorded_at: Date }>`select recorded_at from br_audit_place(null, ${seq}::bigint)`.execute(tx)).rows;
const eventsOf = (schedule: string) => async (tx: DbTransaction) =>
  (await sql<{ event: string; read_to: string; seq: string | null; object_id: string | null }>`
    select event, read_to, seq, object_id from br_audit_schedule_events(${schedule})`.execute(tx)).rows;
const totals = async (tx: DbTransaction) =>
  (await sql<{ since: Date; until: Date; questions: number; with_source: number }>`
    select since, until, questions, with_source from br_audit_question_totals()`.execute(tx)).rows;
const sinceAsked = (plan: string) => async (tx: DbTransaction) =>
  (await sql<{ asked: boolean; stopped: boolean; newest: string }>`
    select asked, stopped, newest from br_audit_stop_since_asked(${plan})`.execute(tx)).rows;
const stopAfter = (plan: string, newest: string) => async (tx: DbTransaction) =>
  (await sql<{ stopped: boolean }>`select stopped from br_audit_stopped_after(${plan}, ${newest}::bigint)`.execute(tx)).rows;

/** Refused with this sentence and nothing more: no number, action or company. */
const refusedWith = (sentence: string) => (error: Error & { code?: string; detail?: string; hint?: string }) => {
  assert.deepEqual([error.code, error.message, error.detail, error.hint], ['42501', sentence, undefined, undefined]);
  return true;
};
/** The same call of a person, and of nobody, while no company is set. */
async function needsACompany(t: Company, call: Call<unknown>) {
  await assert.rejects(withSession(world.db, { tenantId: '', userId: t.ids.ana }, call), refusedWith('tenant required'), 'a person');
  await assert.rejects(world.db.transaction().execute(call), refusedWith('tenant required'), 'nobody');
}

void test('br_audit_records_page answers the workspace admin and refuses another core member', async () => {
  const t = await company();
  await putOne(t, { action: 'auth.logout', actor: t.ids.ana });
  assert.ok((await as(t, 'ana', page())).length > 0);
  await assert.rejects(as(t, 'ben', page()), refusedWith('workspace admin only'));
});

void test('br_audit_records_page refuses a member below the core tier, nobody, and a call without a company', async () => {
  const t = await company();
  await assert.rejects(as(t, 'cora', page()), refusedWith('workspace admin only'));
  await assert.rejects(asNobody(t, page()), refusedWith('workspace admin only'));
  await needsACompany(t, page());
});

void test('br_audit_place answers the workspace admin and refuses another core member', async () => {
  const t = await company();
  const { id, seq } = await putOne(t, { action: 'auth.logout', actor: t.ids.ana });
  assert.deepEqual(await as(t, 'ana', placeOfRecord(id)), [{ seq }]);
  assert.equal((await as(t, 'ana', timeOfNumber(seq))).length, 1);
  for (const call of [placeOfRecord(id), timeOfNumber(seq)]) {
    await assert.rejects(as<unknown>(t, 'ben', call), refusedWith('workspace admin only'));
  }
});

void test('br_audit_place refuses a member below the core tier, nobody, and a call without a company', async () => {
  const t = await company();
  const { id, seq } = await putOne(t, { action: 'auth.logout', actor: t.ids.ana });
  for (const call of [placeOfRecord(id), timeOfNumber(seq)]) {
    await assert.rejects(as<unknown>(t, 'cora', call), refusedWith('workspace admin only'));
    await assert.rejects(asNobody<unknown>(t, call), refusedWith('workspace admin only'));
    await needsACompany(t, call);
  }
});

void test('br_audit_schedule_events answers while nobody is signed in and refuses a signed-in person, also the owner', async () => {
  const t = await company();
  const events = eventsOf(await scheduleFor(t, 'work_item.status_changed'));
  assert.equal((await asNobody(t, events)).length, 1);
  for (const who of ['ana', 'ben', 'cora'] as const) {
    await assert.rejects(as(t, who, events), refusedWith('not for a signed-in person'), who);
  }
  await needsACompany(t, events);
});

void test('br_audit_question_totals answers every core member and refuses everyone else', async () => {
  const t = await company();
  for (const who of ['ana', 'ben'] as const) assert.equal((await as(t, who, totals)).length, 1, who);
  await assert.rejects(as(t, 'cora', totals), refusedWith('core tier only'));
  await assert.rejects(asNobody(t, totals), refusedWith('core tier only'));
  await needsACompany(t, totals);
});

void test('br_audit_stop_since_asked answers the owner of the plan and refuses a call without a signed-in person', async () => {
  const t = await company();
  const call = sinceAsked(await planOf(t, t.ids.cora));
  assert.equal((await as(t, 'cora', call)).length, 1);
  await assert.rejects(asNobody(t, call), refusedWith('signed-in person required'));
  await needsACompany(t, call);
});

void test('br_audit_stopped_after answers the owner of the plan and refuses a call without a signed-in person', async () => {
  const t = await company();
  const call = stopAfter(await planOf(t, t.ids.cora), '0');
  assert.equal((await as(t, 'cora', call)).length, 1);
  await assert.rejects(asNobody(t, call), refusedWith('signed-in person required'));
  await needsACompany(t, call);
});

void test('br_audit_records_page gives the records of the own company only', async () => {
  const [ours, theirs] = [await company(), await company()];
  const mine = await put(ours, [{ action: 'auth.logout', actor: ours.ids.ana }, { action: 'auth.login', actor: ours.ids.ben }]);
  await put(theirs, [{ action: 'auth.logout', actor: theirs.ids.ana }, { action: 'auth.login', actor: theirs.ids.ben }], farAhead);
  const all = (await sql<{ id: string }>`select id from audit_records where tenant_id = ${ours.tenantId} order by seq desc`
    .execute(world.admin)).rows;
  assert.ok(mine.every(({ id }) => all.some((row) => row.id === id)));
  assert.deepEqual(await as(ours, 'ana', page()), all);
});

void test('br_audit_place finds no record of another company by its id', async () => {
  const [ours, theirs] = [await company(), await company()];
  const other = await putOne(theirs, { action: 'auth.logout', actor: theirs.ids.ana });
  assert.deepEqual(await as(theirs, 'ana', placeOfRecord(other.id)), [{ seq: other.seq }]);
  assert.deepEqual(await as(ours, 'ana', placeOfRecord(other.id)), []);
});

void test('br_audit_place gives the time of the last own record for a number that only another company has', async () => {
  const [ours, theirs] = [await company(), await company()];
  const [mineAt, otherAt] = [Date.now() - 60_000, Date.UTC(2020, 0, 1)];
  await putOne(ours, { action: 'auth.logout', actor: ours.ids.ana, at: mineAt });
  const other = await putOne(theirs, { action: 'auth.logout', actor: theirs.ids.ana, at: otherAt }, farAhead);
  assert.deepEqual(await as(theirs, 'ana', timeOfNumber(other.seq)), [{ recorded_at: new Date(otherAt) }]);
  assert.deepEqual(await as(ours, 'ana', timeOfNumber(other.seq)), [{ recorded_at: new Date(mineAt) }]);
});

void test('br_audit_schedule_events gives no row for a schedule of another company', async () => {
  const [ours, theirs] = [await company(), await company()];
  const other = await scheduleFor(theirs, 'work_item.status_changed');
  assert.equal((await asNobody(theirs, eventsOf(other))).length, 1);
  assert.deepEqual(await asNobody(ours, eventsOf(other)), []);
});

void test('br_audit_schedule_events gives no event of another company', async () => {
  const [ours, theirs] = [await company(), await company()];
  const schedule = await scheduleFor(ours, 'decision.superseded');
  const superseded = { action: 'decision.status_changed', metadata: { from: 'decided', to: 'superseded' } };
  await putOne(theirs, { ...superseded, object: 'dec_theirs' }, farAhead);
  assert.deepEqual((await asNobody(ours, eventsOf(schedule))).map((row) => row.object_id), [null]);
  await putOne(ours, { ...superseded, object: 'dec_ours' });
  assert.deepEqual((await asNobody(ours, eventsOf(schedule))).map((row) => row.object_id), ['dec_ours']);
});

void test('br_audit_schedule_events reads to the newest record of the own company, not to that of another', async () => {
  const [ours, theirs] = [await company(), await company()];
  const schedule = await scheduleFor(ours, 'task.succeeded');
  const newest = await putOne(ours, { action: 'auth.logout', actor: ours.ids.ana });
  await putOne(theirs, { action: 'auth.logout', actor: theirs.ids.ana }, farAhead);
  assert.deepEqual(await asNobody(ours, eventsOf(schedule)),
    [{ event: 'task.succeeded', read_to: newest.seq, seq: null, object_id: null }]);
});

void test('br_audit_question_totals counts the questions of the own company only', async () => {
  const [ours, theirs] = [await company(), await company()];
  const question = (hasSource: boolean) => ({ action: 'kb.question_answered', metadata: { has_source: hasSource } });
  const counted = async () => (await as(ours, 'ben', totals)).map((row) => [row.questions, row.with_source]);
  await put(ours, [question(true), question(false), question(false)]);
  assert.deepEqual(await counted(), [[3, 1]]);
  await put(theirs, [question(true), question(true), question(false)]);
  assert.deepEqual(await counted(), [[3, 1]]);
});

void test('br_audit_stop_since_asked gives the newest number of the own company', async () => {
  const [ours, theirs] = [await company(), await company()];
  const plan = await planOf(ours, ours.ids.ana);
  await putOne(ours, { action: 'staff_plan.created', actor: ours.ids.ana, object: plan });
  const newest = await putOne(ours, { action: 'auth.logout', actor: ours.ids.ben });
  await putOne(theirs, { action: 'auth.logout', actor: theirs.ids.ana }, farAhead);
  assert.deepEqual(await as(ours, 'ana', sinceAsked(plan)), [{ asked: true, stopped: false, newest: newest.seq }]);
});

void test('br_audit_stopped_after does not count a stop of another company', async () => {
  const [ours, theirs] = [await company(), await company()];
  const plan = await planOf(ours, ours.ids.ana);
  const newest = await putOne(ours, { action: 'staff_plan.created', actor: ours.ids.ana, object: plan });
  await putOne(theirs, { action: 'agent.emergency_stop', actor: theirs.ids.ana, metadata: { scope: 'tenant' } }, farAhead);
  assert.deepEqual(await as(ours, 'ana', stopAfter(plan, newest.seq)), [{ stopped: false }]);
});

void test('br_audit_stop_since_asked counts a stop of the whole company or of the caller, after the plan was asked for', async () => {
  const stop = (actor: string, scope: 'tenant' | 'mine') => ({ action: 'agent.emergency_stop', actor, metadata: { scope } });
  for (const who of ['ana', 'ben'] as const) {
    const t = await company();
    const plan = await planOf(t, t.ids.ana);
    const answer = async () => (await as(t, 'ana', sinceAsked(plan))).map((row) => [row.asked, row.stopped]);
    await put(t, [stop(t.ids.ben, 'tenant'), stop(t.ids.ana, 'mine')]);
    await putOne(t, { action: 'staff_plan.created', actor: t.ids.ana, object: plan });
    await putOne(t, stop(t.ids.ben, 'mine'));
    assert.deepEqual(await answer(), [[true, false]], 'stops before the plan, and one of someone else for their own work');
    await putOne(t, stop(t.ids[who], who === 'ana' ? 'mine' : 'tenant'));
    assert.deepEqual((await answer()).map(([, stopped]) => stopped), [true], who);
  }
});

void test('br_audit_stopped_after counts a stop of the whole company or of the caller, after the number given', async () => {
  const stop = (actor: string, scope: 'tenant' | 'mine') => ({ action: 'agent.emergency_stop', actor, metadata: { scope } });
  for (const who of ['ana', 'ben'] as const) {
    const t = await company();
    const plan = await planOf(t, t.ids.ana);
    const last = await putOne(t, stop(t.ids.ben, 'tenant'));
    await putOne(t, stop(t.ids.ben, 'mine'));
    assert.deepEqual(await as(t, 'ana', stopAfter(plan, last.seq)), [{ stopped: false }],
      'the record with that number, and a stop of someone else for their own work');
    await putOne(t, stop(t.ids[who], who === 'ana' ? 'mine' : 'tenant'));
    assert.deepEqual(await as(t, 'ana', stopAfter(plan, last.seq)), [{ stopped: true }], who);
  }
});

void test("br_audit_stop_since_asked gives no row for someone else's plan or an id that no plan has", async () => {
  const t = await company();
  const [mine, bens] = [await planOf(t, t.ids.ana), await planOf(t, t.ids.ben)];
  await putOne(t, { action: 'staff_plan.created', actor: t.ids.ben, object: bens });
  assert.equal((await as(t, 'ana', sinceAsked(mine))).length, 1);
  assert.deepEqual(await as(t, 'ana', sinceAsked(bens)), []);
  assert.deepEqual(await as(t, 'ana', sinceAsked('spl_absent')), []);
});

void test("br_audit_stopped_after gives no row for someone else's plan or an id that no plan has", async () => {
  const t = await company();
  const [mine, bens] = [await planOf(t, t.ids.ana), await planOf(t, t.ids.ben)];
  assert.equal((await as(t, 'ana', stopAfter(mine, '0'))).length, 1);
  assert.deepEqual(await as(t, 'ana', stopAfter(bens, '0')), []);
  assert.deepEqual(await as(t, 'ana', stopAfter('spl_absent', '0')), []);
});

void test('br_audit_stop_since_asked gives no row for a plan the caller has in another company', async () => {
  const [ours, theirs] = [await company(), await company()];
  const plan = await planOf(theirs, ours.ids.ana);
  assert.deepEqual(await as(ours, 'ana', sinceAsked(plan)), []);
});

void test('br_audit_stopped_after gives no row for a plan the caller has in another company', async () => {
  const [ours, theirs] = [await company(), await company()];
  const plan = await planOf(theirs, ours.ids.ana);
  assert.deepEqual(await as(ours, 'ana', stopAfter(plan, '0')), []);
});

void test('the actions whose content the database gives are the shown actions of the program, no more and no fewer', async () => {
  const { rows } = await sql<{ actions: string[] }>`select br_audit_shown_actions() as actions`.execute(world.db);
  assert.equal(rows.length, 1);
  assert.deepEqual([...rows[0].actions].sort(), [...shownAuditActions].sort());
});

void test('the audit functions read with the snapshot each one needs, and only the app is granted them', async () => {
  const path = 'search_path=pg_catalog, public, pg_temp';
  const reads = (volatility: 's' | 'v') => ({ volatility, definer: true, config: [path] });
  // Planned anew for the values of each call, not once for the connection.
  const planned = (volatility: 's' | 'v') => ({ ...reads(volatility), config: [path, 'plan_cache_mode=force_custom_plan'] });
  const wanted = {
    br_audit_last_record: reads('v'), br_audit_place: reads('s'), br_audit_question_totals: planned('s'),
    br_audit_records_page: planned('s'), br_audit_schedule_events: planned('s'),
    br_audit_shown_actions: { volatility: 'i', definer: false, config: [path] },
    br_audit_stop_since_asked: planned('s'), br_audit_stopped_after: planned('v'),
  };
  const { rows } = await sql`select p.proname as name, p.provolatile as volatility, p.prosecdef as definer, p.proconfig as config,
      has_function_privilege('brain_ripple_app', p.oid, 'execute') as app, has_function_privilege('public', p.oid, 'execute') as everyone
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any(${Object.keys(wanted)}::text[])
    order by p.proname collate "C"`.execute(world.admin);
  assert.deepEqual(rows, Object.entries(wanted).map(([name, kind]) =>
    ({ name, ...kind, app: true, everyone: false })));
});

void test('br_audit_question_totals counts as many days back as the list of unanswered questions shows', async () => {
  const t = await company();
  const [row] = await as(t, 'ana', totals);
  assert.equal(row.until.getTime() - row.since.getTime(), kbUnansweredDays.shown * 86_400_000);
});

void test('unanswered questions: a member who leaves the core tier after the first check gets the usual 403 from the count itself', async ({ mock }) => {
  const t = await company();
  const check = world.sync.require.bind(world.sync);
  const checked = mock.method(world.sync, 'require', async (...args: Parameters<typeof check>) => {
    await check(...args);
    await sql`update member_tiers set tier = 'inner' where tenant_id = ${t.tenantId} and user_id = ${t.ids.ben}`.execute(world.admin);
  });
  const answer = await t.call('ben', '/kb/unanswered');
  checked.mock.restore();
  assert.equal(checked.mock.callCount(), 1);
  assert.equal(answer.status, 403, answer.text);
  assert.deepEqual(answer, await t.call('cora', '/kb/unanswered'));
});

void test('unanswered questions: 503 and nothing of the report while the permission service cannot answer', async () => {
  const t = await company();
  assert.equal((await t.call('ana', '/kb/unanswered')).status, 200);
  world.failing.add('checkTenant');
  try {
    const answer = await t.call('ana', '/kb/unanswered');
    assert.equal(answer.status, 503, answer.text);
    assert.deepEqual(Object.keys(answer.json as object), ['error']);
  } finally {
    world.failing.delete('checkTenant');
  }
});

void test('br_audit_stop_since_asked looks for the plan back to the life of its card and an hour more', async () => {
  const reach = staffPlanCardMs + 3_600_000;
  const minute = 60_000;
  const asked = async (oldest: number) => {
    const t = await company();
    const plan = await planOf(t, t.ids.ana);
    await putOne(t, { action: 'staff_plan.created', actor: t.ids.ana, object: plan, at: Date.now() - reach - 10 * minute });
    // The 500 records of the first read; the plan's own record is one before them.
    await put(t, Array.from({ length: 500 }, (_, n) =>
      ({ action: 'auth.logout', actor: t.ids.ben, at: n === 0 ? Date.now() - oldest : Date.now() })));
    return (await as(t, 'ana', sinceAsked(plan))).map((row) => row.asked);
  };
  assert.deepEqual(await asked(reach - minute), [true], 'the first read ends inside that time');
  assert.deepEqual(await asked(reach + minute), [false], 'the first read goes past it');
});

/** A stand-in whose every statement answers with `rows`; `sent` keeps the text of each. */
const standIn = (rows: readonly object[], sent: string[] = []) => new Kysely<Database>({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new (class extends DummyDriver {
    override acquireConnection(): Promise<DatabaseConnection> {
      return Promise.resolve({
        executeQuery: (query) => {
          sent.push(query.sql);
          return Promise.resolve({ rows: rows as never[] });
        },
        streamQuery: () => { throw new Error('not used'); },
      });
    }
  })(),
  createIntrospector: (inner) => new PostgresIntrospector(inner),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} });

void test('stopSinceAsked says none only for a clear answer: an unclear stop is a stop, anything else missing is unknown', async () => {
  const answers = [
    [[{ asked: true, stopped: false, newest: '7' }], { newest: '7' }],
    [[{ asked: true, stopped: true, newest: '7' }], 'stopped'],
    [[{ asked: true, stopped: null, newest: '7' }], 'stopped'],
    [[], 'unknown'],
    [[{ asked: true, stopped: false, newest: null }], 'unknown'],
    [[{ asked: null, stopped: false, newest: '7' }], 'unknown'],
    [[{ asked: false, stopped: false, newest: '7' }], 'unknown'],
  ] as const;
  for (const [rows, wanted] of answers) {
    assert.deepEqual(await standIn(rows).transaction().execute((tx) => stopSinceAsked(tx, 'spl_fake')), wanted, JSON.stringify(rows));
  }
});

void test('stoppedAfter says no only for a clear no: an unclear answer and no answer are a stop', async () => {
  const answers = [
    [[{ stopped: false }], false], [[{ stopped: true }], true], [[{ stopped: null }], true], [[], true],
  ] as const;
  for (const [rows, wanted] of answers) {
    assert.equal(await standIn(rows).transaction().execute((tx) => stoppedAfter(tx, 'spl_fake', '7')), wanted, JSON.stringify(rows));
  }
});

/** The place of the only statement that has `part`, among those sent. */
function placeOf(sent: readonly string[], part: string) {
  const places = sent.flatMap((text, place) => text.includes(part) ? [place] : []);
  assert.equal(places.length, 1, part);
  return places[0];
}

void test('audit.record takes the lock in one statement and reads the last record in a later one', async () => {
  const sent: string[] = [];
  await standIn([], sent).transaction().execute((tx) =>
    audit.record(tx, { tenantId: 'tnt_fake', actorId: 'usr_fake', action: 'work_item.created', objectId: 'wi_fake', metadata: {} }));
  const [lock, read] = [placeOf(sent, 'pg_advisory_xact_lock'), placeOf(sent, 'br_audit_last_record')];
  assert.ok(lock < read, sent.join('\n'));
});

void test('stoppedAfter reads in a statement that takes no lock', async () => {
  const sent: string[] = [];
  await standIn([{ stopped: false }], sent).transaction().execute((tx) => stoppedAfter(tx, 'spl_fake', '7'));
  assert.ok(!sent[placeOf(sent, 'br_audit_stopped_after')].includes('pg_advisory_xact_lock'), sent.join('\n'));
});
