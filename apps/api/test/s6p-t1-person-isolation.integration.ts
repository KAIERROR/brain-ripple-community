import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { startWorld } from './s6p-08-world.ts';

const world = await startWorld('s6pt1');
after(world.close);

const t = await world.tenant({ ann: 'core', amy: 'core' });
const agent = await t.company('ann', { position: 'outer' });
const bridge = await t.bridge('amy');
const secret = 'FAKE-T1-SECRET';

// amy's Agent direct message, claimed by amy's Bridge, with a step and a piece of text; then a request to the 幕僚.
const direct = (await t.askDm('amy', agent.id, secret + ' direct')).task?.id ?? '';
await t.until(async () => (await bridge.claim())?.task_id === direct, 'the claim');
assert.equal((await bridge.events(direct, [{ type: 'step', label: secret + ' step' }])).status, 200);
assert.equal((await bridge.events(direct, [{ type: 'text_delta', text: secret + ' text' }])).status, 200);
await t.askStaff('amy', secret + ' staff');
const directMessage = (await t.dmThread('amy', agent.id))[0]?.id ?? '';
const staffMessage = (await t.staffThread('amy')).find((message) => message.body.includes(secret))?.id ?? '';
assert.ok(directMessage && staffMessage);

// The handoff keeps the words of the request itself (task title and instructions), so it is closed like the run.
const handoff = (await sql<{ id: string }>`select handoff_id as id from agent_tasks where id = ${direct}`.execute(world.admin)).rows[0]?.id ?? '';
assert.ok(handoff);

const rows = async (tx: DbTransaction) => {
  const count = async (query: ReturnType<typeof sql>) => (await query.execute(tx)).rows.length;
  return {
    tasks: await count(sql`select id from agent_tasks where tenant_id = ${t.tenantId} and id = ${direct}`),
    handoffs: await count(sql`select id from handoffs where tenant_id = ${t.tenantId} and id = ${handoff}`),
    events: await count(sql`select id from task_events where tenant_id = ${t.tenantId} and task_id = ${direct}`),
    direct: await count(sql`select id from staff_messages where tenant_id = ${t.tenantId} and owner_id = ${t.ids.amy} and agent_id is not null`),
    staff: await count(sql`select id from staff_messages where tenant_id = ${t.tenantId} and owner_id = ${t.ids.amy} and agent_id is null`),
  };
};
const as = <T>(who: 'ann' | 'amy', run: (tx: DbTransaction) => Promise<T>) => withSession(world.db, { tenantId: t.tenantId, userId: t.ids[who] }, run);

/** Rows a statement changes when `who` runs it; always rolled back. */
async function changes(who: 'ann' | 'amy', statement: ReturnType<typeof sql>) {
  const undo = new Error('undo');
  let changed = -1;
  await assert.rejects(as(who, async (tx) => {
    changed = Number((await statement.execute(tx)).numAffectedRows ?? 0);
    throw undo;
  }), (problem) => problem === undo);
  return changed;
}

void test('T-1 database: another person reads none of the rows and changes none of them', async () => {
  const own = await as('amy', rows);
  for (const [name, n] of Object.entries(own)) assert.ok(n > 0, 'control: the asker reads their own ' + name);
  assert.deepEqual(await as('ann', rows), { tasks: 0, handoffs: 0, events: 0, direct: 0, staff: 0 });

  const named = sql`update agent_tasks set summary = 'FAKE changed' where tenant_id = ${t.tenantId} and id = ${direct}`;
  assert.equal(await changes('amy', named), 1, 'control: the asker may change their own run');
  assert.equal(await changes('ann', named), 0);
  // With no WHERE the read policy takes no part, so this one is the update policy alone. ann has no run of their own.
  assert.equal(await changes('ann', sql`update agent_tasks set summary = 'FAKE changed'`), 0);

  // Handoffs, events and messages are append-only for the app: not even their own person may rewrite them.
  for (const statement of [sql`update task_events set payload = '{}'`, sql`update staff_messages set body = 'FAKE changed'`,
    sql`delete from task_events`, sql`delete from staff_messages`, sql`update handoffs set body = '{}'`, sql`delete from handoffs`]) {
    await assert.rejects(changes('ann', statement), /permission denied/);
  }
});

/** Policies that let the app role read (and, for runs, lock) every row, so only the routes' own checks are left. */
async function databaseStandsOpen(check: () => Promise<void>) {
  const standIns = [['agent_tasks', 'select'], ['agent_tasks', 'update'], ['handoffs', 'select'], ['task_events', 'select'],
    ['staff_messages', 'select']] as const;
  const name = (table: string, verb: string) => 's6pt1_' + table + '_' + verb;
  try {
    for (const [table, verb] of standIns) {
      await sql.raw(`create policy ${name(table, verb)} on ${table} for ${verb} to brain_ripple_app using (true)`).execute(world.admin);
    }
    assert.deepEqual(await as('ann', rows), await as('amy', rows), 'the stand-ins let ann read everything of amy in the database');
    await check();
  } finally {
    for (const [table, verb] of standIns) await sql.raw(`drop policy if exists ${name(table, verb)} on ${table}`).execute(world.admin);
  }
}

void test('T-1 routes: another person\'s run is not found, even when the database would hand it over', async () => {
  await databaseStandsOpen(async () => {
    const wrong: string[] = [];
    const asks: [string, object?][] = [['/tasks/' + direct], ['/tasks/' + direct + '/timeline'], ['/tasks/' + direct + '/events'],
      ['/tasks/' + direct + '/instructions', { body: 'FAKE' }], ['/tasks/' + direct + '/cancel', {}]];
    for (const [path, body] of asks) {
      const answer = await t.call('ann', path, body);
      if (answer.status !== 404 || answer.text.includes(secret)) wrong.push(path + ' → ' + String(answer.status));
    }
    assert.deepEqual(wrong, []);
    const theirBridge = await t.bridge('ann');
    assert.equal((await theirBridge.events(direct, [{ type: 'step', label: 'FAKE' }])).status, 404);
  });
  assert.equal((await t.task('amy', direct)).status, 'running', 'control: untouched, and the asker still reads it');
});

void test('T-1 routes: lists and threads carry nothing of another person, even when the database would hand it over', async () => {
  const thread = '/agents/' + agent.id + '/direct-messages';
  await databaseStandsOpen(async () => {
    for (const path of ['/tasks', '/tasks?agent_id=' + agent.id, '/staff/messages', thread]) {
      const answer = await t.call('ann', path);
      assert.equal(answer.status, 200, path + ' ' + answer.text);
      assert.ok(!answer.text.includes(secret) && !answer.text.includes(direct), path);
    }
    // Paging from amy's message: the cursor is looked up among ann's own, so it is no cursor at all.
    assert.equal((await t.call('ann', thread + '?before=' + directMessage)).status, 400);
    assert.equal((await t.call('ann', '/staff/messages?before=' + staffMessage)).status, 400);
  });
  for (const path of ['/tasks', '/staff/messages', thread]) {
    assert.ok((await t.call('amy', path)).text.includes(secret), 'control: the asker sees it in ' + path);
  }
});
