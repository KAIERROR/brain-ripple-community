import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';

const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to the migrated test database (owner)');
const admin = openDb(adminUrl);
after(() => admin.destroy());

const refused = { code: '42501' };

// A company with a core admin (alice) and an outer member (erin), and a public confidential channel with one message.
async function fixture() {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p167_' + suffix;
  const ids = { alice: 'usr_s6p167_alice_' + suffix, erin: 'usr_s6p167_erin_' + suffix };
  const channelId = 'chn_s6p167_' + suffix;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-167 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-167 fixture', ${tenantId}, now())`
      .execute(tx);
    for (const [name, tier] of [['alice', 'core'], ['erin', 'outer']] as const) {
      await tx.insertInto('user').values({ id: ids[name], name, email: ids[name] + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: ids[name], role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${ids[name]}`.execute(tx);
    }
    await sql`insert into channels (id, tenant_id, name, description, visibility, data_level, created_by)
      values (${channelId}, ${tenantId}, 'S6p-167 public confidential', '', 'public', 'confidential', ${ids.alice})`.execute(tx);
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id)
      values (${'msg_s6p167_' + suffix}, ${tenantId}, ${channelId}, 1, 'plan', 'S6p-167 confidential plan', ${ids.alice})`.execute(tx);
  });
  return { tenantId, ids, channelId };
}

/** Runs `query` as the knowledge role for `userId` in `tenantId`, the way src/kb.ts withKb sets it up. */
function asKnowledge<T>(tenantId: string, userId: string, query: (tx: DbTransaction) => Promise<T>) {
  return admin.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(tx);
    await sql`set local role brain_ripple_knowledge`.execute(tx);
    return query(tx);
  });
}

void test('as an outer member, the knowledge role reads no message of a public confidential channel and no work item', async () => {
  const f = await fixture();
  // Control: the same session still does its kb work, so a refusal below is the grant, not the fixture.
  assert.equal(await asKnowledge(f.tenantId, f.ids.erin, async (tx) =>
    (await sql<{ n: number }>`select count(*)::int as n from kb_docs where tenant_id = ${f.tenantId}`.execute(tx)).rows[0]?.n), 0);
  // The message is there (the owner reads it).
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from messages where channel_id = ${f.channelId}`
    .execute(admin)).rows[0]?.n, 1);
  await assert.rejects(asKnowledge(f.tenantId, f.ids.erin, (tx) =>
    sql`select body from messages where channel_id = ${f.channelId}`.execute(tx)), refused, 'messages');
  for (const table of ['channels', 'channel_members', 'message_edits', 'message_mentions', 'work_items', 'goals', 'spaces',
    'waits', 'decisions', 'sources', 'run_records', 'events', 'tenants', 'agents', 'agent_cards']) {
    await assert.rejects(asKnowledge(f.tenantId, f.ids.erin, (tx) => sql`select 1 from ${sql.table(table)} limit 1`.execute(tx)),
      refused, table);
  }
});

void test('in the catalog, the knowledge role reads kb_* tables only and has no policy outside them', async () => {
  const readable = (await sql<{ relname: string }>`select relname from pg_class
    where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm')
      and has_any_column_privilege('brain_ripple_knowledge', oid, 'SELECT') and left(relname, 3) <> 'kb_'
    order by relname`.execute(admin)).rows.map((row) => row.relname);
  assert.deepEqual(readable, [], `The knowledge role reads ${readable.join(', ')}. It reads kb_* only (S6p-167): a new reader
of another table uses the app role's read functions (br_can_read_channel and the rest) in its own reviewed ticket.`);
  const policies = (await sql<{ name: string }>`select tablename || '.' || policyname as name from pg_policies
    where schemaname = 'public' and 'brain_ripple_knowledge' = any(roles) and left(tablename, 3) <> 'kb_'
    order by 1`.execute(admin)).rows.map((row) => row.name);
  assert.deepEqual(policies, [], `Policies for the knowledge role outside kb_*: ${policies.join(', ')} (S6p-167).`);
  // Functions: a definer function answers for rows the role itself cannot read, so it may call these only, whether the
  // right comes from a grant or from PUBLIC. Any other function granted to it by name counts too (107 did that with the
  // Work Graph read functions). Plain functions open to PUBLIC run with its own rights and need no listing.
  const functions = (await sql<{ name: string }>`select p.oid::regprocedure::text as name from pg_proc p
    where p.pronamespace = 'public'::regnamespace and has_function_privilege('brain_ripple_knowledge', p.oid, 'EXECUTE')
      and (p.prosecdef or not exists (
        select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0))
      and not exists (select from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
    order by p.oid::regprocedure::text collate "C"`.execute(admin)).rows.map((row) => row.name);
  assert.deepEqual(functions, [
    'br_kb_bridge_online(text,double precision)',
    'br_kb_can_read(text,text)',
    'br_kb_can_read_revision(text,text,text,text)',
    'br_kb_can_see_space(text,text)',
    'br_kb_is_core(text)',
    'br_kb_is_member(text)',
    // The background work of 193, as the sync writer only (br_kb_link_runner_check or br_kb_writer() in each). begin
    // answers with ids of the documents the caller named, end and recover answer nothing, failed with a count. The
    // three runner functions run with the caller's rights and read nothing but this connection's own advisory lock.
    'br_kb_link_begin(text,text,text[])',
    'br_kb_link_end(text,text)',
    'br_kb_link_failed(text,text,integer,text,interval[])',
    // The source id of one document, for the sync writer or for a person who may manage it (br_kb_can_manage), and
    // nothing otherwise; settle answers nothing and closes repairs only for the writer or for who may edit the document.
    'br_kb_link_lock(text)',
    'br_kb_link_recover(text,text,interval[])',
    'br_kb_link_runner()',
    'br_kb_link_runner_release()',
    'br_kb_link_runner_take()',
    'br_kb_link_settle(text)',
    'br_kb_lock_owner_tier(text)',
    'br_kb_recheck_held(text)',
    'br_kb_resolve_share(text[])',
  ], `Functions the knowledge role may call changed (S6p-167). Revoke a new definer function from PUBLIC and grant it to the
app role; add it here only when the knowledge base itself calls it, and say in the pull request what it lets the role read.`);
  // Control: the kb tables it works on are still there for it.
  const kb = (await sql<{ n: number }>`select count(*)::int as n from pg_class where relnamespace = 'public'::regnamespace
    and left(relname, 3) = 'kb_' and has_table_privilege('brain_ripple_knowledge', oid, 'SELECT')`.execute(admin)).rows[0]?.n ?? 0;
  assert.ok(kb >= 8, `kb tables the knowledge role reads: ${String(kb)}`);
});
