import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { audit } from '@brain-ripple/audit';
import { sql } from 'kysely';
import { unsyncedAmong } from '../src/agents.ts';
import { AttachmentRetention } from '../src/attachment-retention.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { KbPersonalRetention } from '../src/kb-retention.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { ScheduleService } from '../src/schedules.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('Run locally or in CI, or set DATABASE_SYNC_URL');
const server = openDb(adminUrl); // only to create and drop the scratch database

const scratch = 'br_s6p33e_' + randomUUID().replaceAll('-', '').slice(0, 12);
const inScratch = (value: string) => {
  const next = new URL(value);
  next.pathname = '/' + scratch;
  return next.toString();
};
type Db = ReturnType<typeof openDb>;
let db: Db;
let admin: Db;
let syncDb: Db;

before(async () => {
  await sql.raw('create database ' + scratch).execute(server);
  const migrated = spawnSync(process.execPath, ['--experimental-strip-types', 'src/db-cli.ts', 'migrate'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, DATABASE_MIGRATION_URL: inScratch(adminUrl) },
    encoding: 'utf8',
  });
  assert.equal(migrated.status, 0, migrated.stderr);
  db = openDb(inScratch(url));
  admin = openDb(inScratch(adminUrl));
  syncDb = openDb(inScratch(syncUrl), undefined, { max: 2, name: 'test sync pool' });
});
after(async () => {
  await Promise.all([db.destroy(), admin.destroy(), syncDb.destroy()]);
  await sql.raw('drop database if exists ' + scratch + ' with (force)').execute(server);
  await server.destroy();
});

/** One company: its workspace admin (core), a second core member who is not the admin, an inner member, and two team
 *  agents with a permission push still waiting. */
async function company(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `tnt_s6p33e_${label}_${suffix}`;
  const people = { admin: `usr_s6p33e_${label}_adm_${suffix}`, core: `usr_s6p33e_${label}_core_${suffix}`,
    inner: `usr_s6p33e_${label}_inn_${suffix}` };
  await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-33e fixture')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-33e fixture', ${tenantId}, now())`
    .execute(admin);
  for (const [id, role, tier] of [[people.admin, 'admin', 'core'], [people.core, 'member', 'core'],
    [people.inner, 'member', 'inner']] as const) {
    await admin.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role, createdAt: new Date() }).execute();
    await sql`insert into member_tiers (tenant_id, user_id, tier) values (${tenantId}, ${id}, ${tier})
      on conflict (tenant_id, user_id) do update set tier = excluded.tier`.execute(admin);
  }
  const channel = `chn_s6p33e_${label}_${suffix}`;
  await sql`insert into channels (id, tenant_id, name, visibility, created_by)
    values (${channel}, ${tenantId}, 'S6p-33e', 'private', ${people.admin})`.execute(admin);
  const agents: string[] = [];
  for (const [index, pending] of [true, false].entries()) {
    const id = `agt_s6p33e_${label}${String(index)}_${suffix}`;
    agents.push(id);
    await insertAgent({ tenantId, owner: people.admin, channel }, id, 'team', pending);
  }
  return { tenantId, people, channel, agents, pending: agents[0], settled: agents[1] };
}

/** An agent of the company with its permission push waiting (`pending`) or done; a 'personal' one has no channel. */
async function insertAgent(of: { tenantId: string; owner: string; channel: string }, id: string, kind: 'team' | 'personal',
  pending: boolean) {
  await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
      home_channel_id, position_tier)
    values (${id}, ${of.tenantId}, ${kind}, 'S6p-33e', ${of.owner}, 'test', 'bridge', '{"engine":"claude","model":""}',
      '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}',
      ${kind === 'team' ? of.channel : null}, ${kind === 'team' ? 'inner' : null})`.execute(admin);
  await sql`insert into authz_sync (tenant_id, object_type, object_id, version, synced_version)
    values (${of.tenantId}, 'agent', ${id}, ${pending ? 2 : 1}, 1)`.execute(admin);
}

/** What the app role must not call: br_authz_tiers() and the lists of workspaces (first entry is the tiers). */
const closedToApp = [sql`select * from br_authz_tiers()`, sql`select br_kb_tenants()`, sql`select br_schedule_tenants()`,
  sql`select br_attachment_sweep_tenants(365::integer)`, sql`select br_dm_file_sweep_tenants()`,
  sql`select br_departed_dm_file_tenants()`, sql`select br_core_tier_change_tenants()`,
  sql`select br_stale_core_invitation_tenants()`, sql`select br_stale_invitation_tenants()`,
  sql`select br_kb_personal_purge_tenants()`];

const asApp = <T>(who: { tenantId: string; userId: string }, run: (tx: Parameters<Parameters<typeof withSession>[2]>[0]) => Promise<T>) =>
  withSession(db, who, run);

void test('the app role cannot call br_authz_tiers', async () => {
  const a = await company('t1');
  const query = sql`select * from br_authz_tiers()`;
  for (const userId of [a.people.admin, a.people.core, a.people.inner]) {
    await assert.rejects(asApp({ tenantId: a.tenantId, userId }, (tx) => query.execute(tx)), { code: '42501' });
  }
  await assert.rejects(withSystemTenant(db, a.tenantId, (tx) => query.execute(tx)), { code: '42501' });
  // The permission sync still reads the tiers (it builds the snapshots that go to OpenFGA).
  const tiers = await withSystemTenant(syncDb, a.tenantId, (tx) => sql<{ user_id: string; tier: string }>`
    select * from br_authz_tiers()`.execute(tx));
  assert.deepEqual(tiers.rows.map((row) => [row.user_id, row.tier]).sort(),
    [[a.people.admin, 'core'], [a.people.core, 'core'], [a.people.inner, 'inner']].sort());
});

void test('br_authz_tiers_for_core gives a core member every tier of the workspace and refuses anyone else', async () => {
  const a = await company('t2');
  const b = await company('t3');
  const expected = [[a.people.admin, 'core'], [a.people.core, 'core'], [a.people.inner, 'inner']].sort();
  // Both core members, the workspace admin and the one who is not, get the same list, and only their own workspace.
  for (const userId of [a.people.admin, a.people.core]) {
    const rows = await asApp({ tenantId: a.tenantId, userId }, async (tx) =>
      (await sql<{ user_id: string; tier: string }>`select * from br_authz_tiers_for_core()`.execute(tx)).rows);
    assert.deepEqual(rows.map((row) => [row.user_id, row.tier]).sort(), expected);
  }
  // Not a core member: refused with an error, never an empty list.
  await assert.rejects(asApp({ tenantId: a.tenantId, userId: a.people.inner }, (tx) =>
    sql`select * from br_authz_tiers_for_core()`.execute(tx)), { code: '42501' });
  // No signed-in person: refused.
  await assert.rejects(withSystemTenant(db, a.tenantId, (tx) => sql`select * from br_authz_tiers_for_core()`.execute(tx)),
    { code: '42501' });
  // A core member of another company is not a member here: a session that mixes the two answers nothing for a.
  await assert.rejects(asApp({ tenantId: a.tenantId, userId: b.people.admin }, (tx) =>
    sql`select * from br_authz_tiers_for_core()`.execute(tx)), { code: '42501' });
});

void test('the seven workspace lists are closed to the app role and open to the sync role', async () => {
  const a = await company('t4');
  for (const query of closedToApp.slice(1)) {
    await assert.rejects(asApp({ tenantId: a.tenantId, userId: a.people.admin }, (tx) => query.execute(tx)), { code: '42501' });
    await assert.rejects(withSystemTenant(db, a.tenantId, (tx) => query.execute(tx)), { code: '42501' });
    await withSystemTenant(syncDb, a.tenantId, (tx) => query.execute(tx));
  }
});

void test('br_authz_unsynced_agents answers only for the ids given', async () => {
  const a = await company('t5');
  const waiting = (ids: string[], who = { tenantId: a.tenantId, userId: a.people.inner }) => asApp(who, async (tx) =>
    (await sql<{ id: string }>`select br_authz_unsynced_agents(${ids}::text[]) as id`.execute(tx)).rows.map((row) => row.id));
  assert.deepEqual(await waiting([a.pending, a.settled]), [a.pending], 'only the agent whose push is waiting');
  assert.deepEqual(await waiting([a.settled]), [], 'a settled agent');
  assert.deepEqual(await waiting([]), [], 'no ids, no answer (it no longer lists the whole workspace)');
  assert.deepEqual(await waiting(['agt_does_not_exist']), []);
});

void test('br_authz_unsynced_agents never answers for another workspace', async () => {
  const a = await company('t6');
  const b = await company('t7');
  const among = (ids: string[], tenantId: string, userId: string) => asApp({ tenantId, userId }, async (tx) =>
    (await sql<{ id: string }>`select br_authz_unsynced_agents(${ids}::text[]) as id`.execute(tx)).rows.map((row) => row.id));
  // b's pending agent named by a member of a: nothing; and the other way round.
  assert.deepEqual(await among([b.pending], a.tenantId, a.people.inner), []);
  assert.deepEqual(await among([a.pending], b.tenantId, b.people.inner), []);
  assert.deepEqual(await among([a.pending, b.pending], a.tenantId, a.people.inner), [a.pending]);
});

void test('br_authz_unsynced_agents takes at most 1000 ids and has no version without ids', async () => {
  const a = await company('t8');
  const among = (ids: string[]) => asApp({ tenantId: a.tenantId, userId: a.people.inner }, async (tx) =>
    (await sql<{ id: string }>`select br_authz_unsynced_agents(${ids}::text[]) as id`.execute(tx)).rows.map((row) => row.id));
  const ids = (count: number) => Array.from({ length: count }, (_, index) => 'agt_s6p33e_fill_' + String(index));
  assert.deepEqual(await among([a.pending, ...ids(999)]), [a.pending], '1000 ids are fine');
  await assert.rejects(among([a.pending, ...ids(1000)]), { code: '54000' });
  // The old no-argument version is gone: calling it fails (undefined function).
  await assert.rejects(asApp({ tenantId: a.tenantId, userId: a.people.inner }, (tx) =>
    sql`select br_authz_unsynced_agents()`.execute(tx)), { code: '42883' });
});

void test('the app role keeps what a request needs: tiers_for_core and unsynced_agents execute', async () => {
  const privileges = await sql<{ proname: string; app: boolean; sync: boolean }>`
    select p.proname, has_function_privilege('brain_ripple_app', p.oid, 'execute') as app,
      has_function_privilege('brain_ripple_sync', p.oid, 'execute') as sync
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any(${[
      'br_authz_tiers', 'br_authz_tiers_for_core', 'br_authz_unsynced_agents', 'br_kb_tenants', 'br_schedule_tenants',
      'br_attachment_sweep_tenants', 'br_dm_file_sweep_tenants', 'br_departed_dm_file_tenants',
      'br_core_tier_change_tenants', 'br_stale_core_invitation_tenants', 'br_stale_invitation_tenants',
      'br_kb_personal_purge_tenants']}::text[]) order by p.proname`.execute(admin);
  const by = new Map(privileges.rows.map((row) => [row.proname, row]));
  assert.equal(by.size, 12);
  for (const name of ['br_authz_tiers_for_core', 'br_authz_unsynced_agents']) assert.equal(by.get(name)?.app, true, name);
  for (const name of ['br_authz_tiers', 'br_kb_tenants', 'br_schedule_tenants', 'br_attachment_sweep_tenants',
    'br_dm_file_sweep_tenants', 'br_departed_dm_file_tenants', 'br_core_tier_change_tenants',
    'br_stale_core_invitation_tenants', 'br_stale_invitation_tenants', 'br_kb_personal_purge_tenants']) {
    assert.equal(by.get(name)?.app, false, name + ' is not for the app');
    assert.equal(by.get(name)?.sync, true, name + ' is for the sync role');
  }
});

void test('the lists and br_authz_tiers are closed to every role the app role can SET ROLE to', async () => {
  const a = await company('t9');
  const roles = (await sql<{ rolname: string }>`select r.rolname from pg_auth_members m
    join pg_roles r on r.oid = m.roleid join pg_roles g on g.oid = m.member
    where g.rolname = 'brain_ripple_app' and m.set_option order by r.rolname`.execute(admin)).rows.map((row) => row.rolname);
  assert.ok(roles.includes('brain_ripple_knowledge'), 'the check is not empty: ' + roles.join(','));
  for (const role of roles) {
    for (const query of closedToApp) {
      await assert.rejects(asApp({ tenantId: a.tenantId, userId: a.people.admin }, async (tx) => {
        await sql`set local role ${sql.id(role)}`.execute(tx);
        await query.execute(tx);
      }), { code: '42501' }, role);
    }
  }
});

void test('br_authz_unsynced_agents answers for team agents only', async () => {
  const a = await company('t10');
  const personal = 'agt_s6p33e_personal_' + randomUUID().slice(0, 8);
  await insertAgent({ tenantId: a.tenantId, owner: a.people.inner, channel: a.channel }, personal, 'personal', true);
  const answer = await asApp({ tenantId: a.tenantId, userId: a.people.inner }, (tx) => unsyncedAmong(tx, [personal, a.pending]));
  assert.deepEqual(answer, [a.pending], 'a personal agent with a waiting row is not a team agent');
});

void test('br_authz_tiers_for_core lists members only', async () => {
  const a = await company('t11');
  const ghost = 'usr_s6p33e_ghost_' + randomUUID().slice(0, 8);
  await admin.insertInto('user').values({ id: ghost, name: ghost, email: ghost + '@example.test', emailVerified: true }).execute();
  // A tier row of someone who is not (or no longer) a member of the workspace is not listed.
  await sql`insert into member_tiers (tenant_id, user_id, tier) values (${a.tenantId}, ${ghost}, 'core')`.execute(admin);
  const rows = await asApp({ tenantId: a.tenantId, userId: a.people.admin }, async (tx) =>
    (await sql<{ user_id: string }>`select user_id from br_authz_tiers_for_core()`.execute(tx)).rows);
  assert.equal(rows.some((row) => row.user_id === ghost), false);
  assert.equal(rows.length, 3);
});

void test('unsyncedAmong asks for every chunk of 500 ids, not only the first', async () => {
  const a = await company('t12');
  const suffix = randomUUID().slice(0, 8);
  // Waiting agents at the edges of the chunks (index 0, 499 | 500, 999 | 1000, 1100).
  const at = new Map([0, 499, 500, 999, 1000, 1100].map((index) => [index, `agt_s6p33e_edge${String(index)}_${suffix}`]));
  for (const id of at.values()) await insertAgent({ tenantId: a.tenantId, owner: a.people.admin, channel: a.channel }, id, 'team', true);
  for (const size of [501, 1001, 1200]) {
    const ids = Array.from({ length: size }, (_, index) => at.get(index) ?? `agt_s6p33e_none_${String(index)}`);
    const expected = [...at].filter(([index]) => index < size).map(([, id]) => id).sort();
    const waiting = await asApp({ tenantId: a.tenantId, userId: a.people.inner }, (tx) => unsyncedAmong(tx, ids));
    assert.deepEqual(waiting.sort(), expected, String(size) + ' ids');
  }
});

void test('the sweeps list their workspaces through the sync pool, not the app pool', async () => {
  // db is the app role's pool: a sweep that listed through it would fail with 42501 (the lists are closed to it).
  const lines: string[] = [];
  const log = (line: string) => { lines.push(line); };
  const schedules = new ScheduleService(db, audit, { syncDb, log });
  await schedules.tickAll();
  await schedules.digestAll();
  const retention = new AttachmentRetention(db, audit, { retentionDays: 365, log, syncDb });
  await retention.sweep();
  await retention.sweepDmFiles();
  await retention.sweepDeparted();
  const kbRetention = new KbPersonalRetention(db, audit, () => Promise.resolve(), log, syncDb);
  assert.equal((await kbRetention.sweep()).failed, 0);
});
