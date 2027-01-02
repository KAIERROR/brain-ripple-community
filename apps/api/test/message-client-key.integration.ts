// Migration 241: the same key from the same person in the same place is stored once, in each of the three tables that hold
// messages. Rows are written straight into the tables, so nothing here leans on what the API checks first.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { type RawBuilder, sql } from 'kysely';
import { openDb, withSession } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

const model = JSON.stringify({ engine: 'claude', model: '' });
const scope = JSON.stringify({ space_ids: [], channel_ids: [], tools: [] });
const capability = JSON.stringify({ summary: 'S6p-1156', skills: [], examples: [] });
const s = randomUUID().slice(0, 8);
const tenant = 'tnt_s1156_' + s;
const otherTenant = 'tnt_s1156o_' + s;
// The two companies hold the same ids on purpose: only the company differs between two rows that are compared.
const ann = 'usr_s1156_a_' + s;
const ben = 'usr_s1156_b_' + s;
const cat = 'usr_s1156_c_' + s;
const agent = 'agt_s1156_1_' + s;
const otherAgent = 'agt_s1156_2_' + s;
const channel = 'chn_s1156_1_' + s;
const otherChannel = 'chn_s1156_2_' + s;
const dm = 'dm_s1156_1_' + s;
const otherDm = 'dm_s1156_2_' + s;

await admin.transaction().execute(async (tx) => {
  for (const t of [tenant, otherTenant]) {
    await sql`insert into tenants (id, name) values (${t}, 'S6p-1156 fixture')`.execute(tx);
    for (const id of [agent, otherAgent]) {
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${id}, ${t}, 'personal', ${id}, ${ann}, 'test', 'bridge', ${model}, ${scope}, ${capability})`.execute(tx);
    }
    for (const id of [channel, otherChannel]) {
      await sql`insert into channels (id, tenant_id, name, visibility, created_by) values (${id}, ${t}, ${id}, 'private', ${ann})`
        .execute(tx);
    }
    for (const [id, other] of [[dm, ben], [otherDm, cat]]) {
      await sql`insert into dm_conversations (id, tenant_id, user_a, user_b) values (${id}, ${t}, ${ann}, ${other})`.execute(tx);
    }
  }
});

let seq = 0;
/** Whether the row was stored, or which of the table's two rules for the key refused it. Any other error fails the test. */
async function stored(table: string, insert: RawBuilder<unknown>) {
  try {
    await insert.execute(admin);
    return 'stored';
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code === '23505' && constraint === table + '_client_key') return 'already there';
    if (code === '23514' && constraint === table + '_client_key_shape') return 'not a key';
    throw error;
  }
}
const toAgent = (key: string | null, at: { tenant?: string; person?: string; agent?: string | null } = {}) =>
  stored('staff_messages', sql`insert into staff_messages (id, tenant_id, owner_id, role, body, agent_id, client_key)
    values (${'stm_' + randomUUID()}, ${at.tenant ?? tenant}, ${at.person ?? ann}, 'user', '假資料',
      ${at.agent === undefined ? agent : at.agent}, ${key})`);
const toChannel = (key: string | null, at: { tenant?: string; person?: string; channel?: string } = {}) =>
  stored('messages', sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, client_key)
    values (${'msg_' + randomUUID()}, ${at.tenant ?? tenant}, ${at.channel ?? channel}, ${++seq}, 'general', '假資料',
      ${at.person ?? ann}, ${key})`);
const toPerson = (key: string | null, at: { tenant?: string; person?: string; dm?: string } = {}) =>
  stored('dm_messages', sql`insert into dm_messages (id, tenant_id, dm_id, seq, body, author_id, client_key)
    values (${'dmm_' + randomUUID()}, ${at.tenant ?? tenant}, ${at.dm ?? dm}, ${++seq}, '假資料', ${at.person ?? ann}, ${key})`);

void test('a message to an Agent: the same key is stored once', async () => {
  const key = randomUUID();
  assert.equal(await toAgent(key), 'stored');
  assert.equal(await toAgent(key), 'already there');
});

void test('a message to the 幕僚, which names no Agent: the same key is stored once', async () => {
  const key = randomUUID();
  assert.equal(await toAgent(key, { agent: null }), 'stored');
  assert.equal(await toAgent(key, { agent: null }), 'already there');
});

void test('a message to an Agent: another company may use the same key', async () => {
  const key = randomUUID();
  assert.equal(await toAgent(key), 'stored');
  assert.equal(await toAgent(key, { tenant: otherTenant }), 'stored');
});

void test('a message to an Agent: another person may use the same key', async () => {
  const key = randomUUID();
  assert.equal(await toAgent(key), 'stored');
  assert.equal(await toAgent(key, { person: ben }), 'stored');
});

void test('a message to an Agent: the same key may go to another Agent and to the 幕僚', async () => {
  const key = randomUUID();
  assert.equal(await toAgent(key), 'stored');
  assert.equal(await toAgent(key, { agent: otherAgent }), 'stored');
  assert.equal(await toAgent(key, { agent: null }), 'stored');
});

void test('messages to the 幕僚 without a key are never compared', async () => {
  assert.equal(await toAgent(null, { agent: null }), 'stored');
  assert.equal(await toAgent(null, { agent: null }), 'stored');
});

void test('a message to an Agent: the key is a UUID, or an attempt at a task', async () => {
  const task = 'tsk_' + randomUUID();
  for (const key of [randomUUID(), `retry:${task}:1`, `retry:${task}:12`]) assert.equal(await toAgent(key), 'stored', key);
  for (const key of ['', 'hello', randomUUID().toUpperCase().replace(/^./, 'A'), randomUUID() + ' ', `retry:${task}`,
    `retry:${task}:0`, `retry:${task}:01`, 'retry:1']) {
    assert.equal(await toAgent(key), 'not a key', key);
  }
});

void test('a channel message: the same key is stored once', async () => {
  const key = randomUUID();
  assert.equal(await toChannel(key), 'stored');
  assert.equal(await toChannel(key), 'already there');
});

void test('a channel message: another company may use the same key', async () => {
  const key = randomUUID();
  assert.equal(await toChannel(key), 'stored');
  assert.equal(await toChannel(key, { tenant: otherTenant }), 'stored');
});

void test('a channel message: the same key may go to another channel', async () => {
  const key = randomUUID();
  assert.equal(await toChannel(key), 'stored');
  assert.equal(await toChannel(key, { channel: otherChannel }), 'stored');
});

void test('a channel message: another person may use the same key', async () => {
  const key = randomUUID();
  assert.equal(await toChannel(key), 'stored');
  assert.equal(await toChannel(key, { person: ben }), 'stored');
});

void test('a channel message: the key is a UUID and nothing else', async () => {
  assert.equal(await toChannel(null), 'stored');
  for (const key of ['', 'hello', randomUUID() + ' ', `retry:tsk_${randomUUID()}:1`]) {
    assert.equal(await toChannel(key), 'not a key', key);
  }
});

void test('a direct message: the same key is stored once', async () => {
  const key = randomUUID();
  assert.equal(await toPerson(key), 'stored');
  assert.equal(await toPerson(key), 'already there');
});

void test('a direct message: another company may use the same key', async () => {
  const key = randomUUID();
  assert.equal(await toPerson(key), 'stored');
  assert.equal(await toPerson(key, { tenant: otherTenant }), 'stored');
});

void test('a direct message: the same key may go to another conversation', async () => {
  const key = randomUUID();
  assert.equal(await toPerson(key), 'stored');
  assert.equal(await toPerson(key, { dm: otherDm }), 'stored');
});

void test('a direct message: the other person may use the same key', async () => {
  const key = randomUUID();
  assert.equal(await toPerson(key), 'stored');
  assert.equal(await toPerson(key, { person: ben }), 'stored');
});

void test('a direct message: the key is a UUID and nothing else', async () => {
  assert.equal(await toPerson(null), 'stored');
  for (const key of ['', 'hello', randomUUID() + ' ', `retry:tsk_${randomUUID()}:1`]) {
    assert.equal(await toPerson(key), 'not a key', key);
  }
});

void test('the API stores a key with its own message and can change none afterwards', async () => {
  const key = randomUUID();
  const kept = await withSession(db, { tenantId: tenant, userId: ann }, async (tx) => {
    await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, agent_id, client_key)
      values (${'stm_' + randomUUID()}, ${tenant}, ${ann}, 'user', '假資料', ${agent}, ${key})`.execute(tx);
    return (await sql<{ n: number }>`select count(*)::int as n from staff_messages where client_key = ${key}`.execute(tx)).rows[0].n;
  });
  assert.equal(kept, 1);
  const { rows } = await sql<{ name: string }>`select t as name from unnest(array['staff_messages', 'messages', 'dm_messages']) t
    where has_column_privilege('brain_ripple_app', t, 'client_key', 'UPDATE')`.execute(admin);
  assert.deepEqual(rows, []);
});
