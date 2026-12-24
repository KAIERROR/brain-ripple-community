import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { createApp } from '../src/app.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { deploymentProblems, isLocalOrCi, localDefaults, syncDatabaseUrl } from '../src/deployment-guard.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('Run locally or in CI, or set DATABASE_SYNC_URL');
const syncDb = openDb(syncUrl, undefined, { max: 2, name: 'test sync pool' });
after(async () => {
  await db.destroy();
  await admin.destroy();
  await syncDb.destroy();
});

const secret = 'f'.repeat(64);
const server = {
  BETTER_AUTH_URL: 'https://brain-ripple.example.test',
  OPENFGA_API_URL: 'http://openfga:8080', OPENFGA_API_TOKEN: secret,
  DATABASE_URL: 'postgresql://brain_ripple_app:' + secret + '@db:5432/brain_ripple',
  DATABASE_MIGRATION_URL: 'postgresql://brain_ripple:' + secret + '@db:5432/brain_ripple',
  DATABASE_SYNC_URL: 'postgresql://brain_ripple_sync:' + secret + '@db:5432/brain_ripple',
};

void test('a shared server with OpenFGA and generated secrets starts', () => {
  assert.equal(isLocalOrCi(server), false);
  assert.deepEqual(deploymentProblems(server), []);
});

void test('memory or no permissions refuse to start outside local and CI', () => {
  const withoutFga = { BETTER_AUTH_URL: server.BETTER_AUTH_URL, DATABASE_URL: server.DATABASE_URL,
    DATABASE_MIGRATION_URL: server.DATABASE_MIGRATION_URL, DATABASE_SYNC_URL: server.DATABASE_SYNC_URL };
  for (const mode of ['memory', 'none', undefined]) {
    const problems = deploymentProblems({ ...withoutFga, ...(mode && { AUTHZ_MODE: mode }) });
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0] ?? '', new RegExp('^AUTHZ_MODE=' + (mode ?? 'none') + ' runs only locally or in CI'));
  }
  // Locally and in CI they still run (dev:up, e2e, the integration suites).
  for (const env of [{ ...withoutFga, AUTHZ_MODE: 'memory', CI: 'true' }, { AUTHZ_MODE: 'memory' },
    { AUTHZ_MODE: 'none', BETTER_AUTH_URL: 'http://localhost:4310' }, { BETTER_AUTH_URL: 'http://127.0.0.1:4410' }]) {
    assert.equal(isLocalOrCi(env), true, JSON.stringify(env));
    assert.deepEqual(deploymentProblems(env), []);
  }
  // An address that does not parse is not local.
  assert.equal(isLocalOrCi({ BETTER_AUTH_URL: 'not a url' }), false);
  for (const env of [{ NODE_ENV: 'production', BETTER_AUTH_URL: 'https://localhost:8443' }, { NODE_ENV: 'production', CI: 'true' },
    { NODE_ENV: 'production', CI: 'true', BETTER_AUTH_URL: 'https://brain.example.test' },
    { NODE_ENV: 'production' }]) {
    assert.equal(isLocalOrCi(env), false, JSON.stringify(env));
    assert.match(deploymentProblems({ ...env, AUTHZ_MODE: 'memory' }).join('\n'), /^AUTHZ_MODE=memory runs only locally or in CI/m);
  }
});

void test('the local default OpenFGA key and database passwords refuse to start; messages never echo them', () => {
  const cases: [Partial<typeof server>, RegExp][] = [
    [{ OPENFGA_API_TOKEN: localDefaults.openfgaToken }, /^OPENFGA_API_TOKEN must be a random value/],
    [{ OPENFGA_API_TOKEN: 'short' }, /^OPENFGA_API_TOKEN must be a random value/],
    [{ DATABASE_URL: 'postgresql://brain_ripple_app:brain_ripple_app@db:5432/brain_ripple' }, /^DATABASE_URL must use a random password/],
    [{ DATABASE_URL: 'postgresql://brain_ripple_app:brain_ripple_app@/brain_ripple?host=/var/run/postgresql' },
      /^DATABASE_URL must be a URL with a host/],
    [{ DATABASE_MIGRATION_URL: 'postgresql://brain_ripple:brain_ripple@db:5432/brain_ripple' }, /^DATABASE_MIGRATION_URL must use a random password/],
    [{ DATABASE_SYNC_URL: 'postgresql://brain_ripple_sync:brain_ripple_sync@db:5432/brain_ripple' }, /^DATABASE_SYNC_URL must use a random password/],
    [{ DATABASE_SYNC_URL: undefined }, /^DATABASE_SYNC_URL must be set/],
  ];
  for (const [change, expected] of cases) {
    const problems = deploymentProblems({ ...server, ...change });
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0] ?? '', expected);
    for (const value of [localDefaults.openfgaToken, 'short', 'brain_ripple']) assert.ok(!problems[0]?.includes(value), problems[0]);
  }
  assert.equal(deploymentProblems({ ...server, OPENFGA_API_TOKEN: undefined }).length, 1);
});

void test('only the app role and the owner may connect to the database', async () => {
  const role = 'br_s6p33a_' + randomUUID().slice(0, 8);
  await sql.raw('create role ' + role + ' login').execute(admin);
  try {
    const can = async (who: string) => (await sql<{ ok: boolean }>`select has_database_privilege(${who}, current_database(),
      'CONNECT') as ok`.execute(admin)).rows[0]?.ok;
    assert.equal(await can('brain_ripple_app'), true);
    assert.equal(await can('brain_ripple_sync'), true);
    assert.equal(await can(role), false, 'a role with no grant cannot connect');
    const publicAcl = (await sql<{ acl: string | null }>`select datacl::text as acl from pg_database
      where datname = current_database()`.execute(admin)).rows[0]?.acl ?? '';
    assert.ok(!/(^|[{,])=[A-Za-z]*c/.test(publicAcl), 'PUBLIC has no CONNECT: ' + publicAcl);
  } finally {
    await sql.raw('drop role ' + role).execute(admin);
  }
});

void test('an unexpected error is logged by class and code, never by its message', async () => {
  const app = createApp(db, () => Promise.reject(new TypeError('row says agt_secret_42 and alice@example.test')), audit);
  const lines: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args); };
  const answer = async () => {
    const response = await app.request('/api/me');
    return { status: response.status, body: await response.text() };
  };
  const { status, body } = await answer().finally(() => { console.error = original; });
  assert.equal(status, 500);
  assert.ok(!body.includes('agt_secret_42'));
  const logged = lines.map((args) => args.map(String).join(' ')).join('\n');
  assert.match(logged, /\[onError\] TypeError \| code=$/m);
  assert.ok(!logged.includes('agt_secret_42') && !logged.includes('alice@example.test'), logged);
});

void test('the sync connection: DATABASE_SYNC_URL, or locally and in CI the local sync role', () => {
  assert.equal(syncDatabaseUrl(server), server.DATABASE_SYNC_URL);
  const local = 'postgresql://brain_ripple_app:brain_ripple_app@127.0.0.1:54329/brain_ripple';
  assert.equal(syncDatabaseUrl({ DATABASE_URL: local }), 'postgresql://brain_ripple_sync:brain_ripple_sync@127.0.0.1:54329/brain_ripple');
  assert.equal(syncDatabaseUrl({ DATABASE_URL: local, CI: 'true', BETTER_AUTH_URL: server.BETTER_AUTH_URL }),
    'postgresql://brain_ripple_sync:brain_ripple_sync@127.0.0.1:54329/brain_ripple');
  // A shared server never derives it from the app's connection.
  assert.equal(syncDatabaseUrl({ ...server, DATABASE_SYNC_URL: undefined }), undefined);
  assert.equal(syncDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: local }), undefined);
});

void test('the snapshots and the sweep tenant list are the sync role\'s; the app gets core-only variants', async () => {
  // A workspace of its own: its first core member becomes its admin (049), which must never be a shared fixture's.
  // Left behind like the other fixtures (unique ids); the admin guards refuse removing the admin row by row.
  const run = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p33a_' + run;
  const core = 'usr_s6p33a_core_' + run;
  const member = 'usr_s6p33a_member_' + run;
  const agent = 'agt_s6p33a_' + run;
  const channel = 'chn_s6p33a_' + run;
  await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-33a fixture')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-33a fixture', ${tenantId}, now())`
    .execute(admin);
  for (const [id, role, tier] of [[core, 'admin', 'core'], [member, 'member', 'inner']] as const) {
    await admin.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role, createdAt: new Date() }).execute();
    await sql`insert into member_tiers (tenant_id, user_id, tier) values (${tenantId}, ${id}, ${tier})
      on conflict (tenant_id, user_id) do update set tier = excluded.tier`.execute(admin);
  }
  // A private channel of both and a company agent with one grant, so each snapshot has something in it.
  await sql`insert into channels (id, tenant_id, name, visibility, created_by)
    values (${channel}, ${tenantId}, 'S6p-33a', 'private', ${core})`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${tenantId}, ${channel}, ${core}, 'owner'), (${tenantId}, ${channel}, ${member}, 'member')`.execute(admin);
  await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
      home_channel_id, position_tier)
    values (${agent}, ${tenantId}, 'team', 'S6p-33a', ${core}, 'test', 'bridge', '{"engine":"claude","model":""}',
      '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel}, 'inner')`
    .execute(admin);
  await sql`insert into agent_grants (tenant_id, agent_id, subject, subject_id, level)
    values (${tenantId}, ${agent}, 'user', ${member}, 'ask')`.execute(admin);
  const revoked = [sql`select br_authz_agent(${agent})`, sql`select * from br_authz_channel_members(${channel})`,
    sql`select br_authz_kb_space('kbs_none')`, sql`select br_authz_kb_doc('kbd_none')`, sql`select br_bridge_sweep_tenants()`,
    sql`select * from br_authz_tiers()`, sql`select br_kb_tenants()`, sql`select br_schedule_tenants()`,
    sql`select br_attachment_sweep_tenants(30)`, sql`select br_dm_file_sweep_tenants()`, sql`select br_departed_dm_file_tenants()`,
    sql`select br_core_tier_change_tenants()`, sql`select br_stale_core_invitation_tenants()`,
    sql`select br_stale_invitation_tenants()`];
  // The app role, in a member's session or in none, cannot call them (42501: permission denied).
  for (const query of revoked) {
    await assert.rejects(withSession(db, { tenantId, userId: core }, (tx) => query.execute(tx)), { code: '42501' });
    await assert.rejects(withSystemTenant(db, tenantId, (tx) => query.execute(tx)), { code: '42501' });
  }
  // The sync role can, and reads nothing else: no table outside authz_sync, groups and group_members (a group's
  // push reads its members), no row-security bypass.
  await withSystemTenant(syncDb, tenantId, async (tx) => {
    for (const query of revoked) await query.execute(tx);
    await sql`select br_authz_tiers()`.execute(tx);
    await sql`select count(*) from authz_sync`.execute(tx);
    await sql`select count(*) from groups`.execute(tx);
    await sql`select count(*) from group_members`.execute(tx);
  });
  for (const table of ['agents', 'agent_grants', 'channel_members', 'messages', 'member_tiers']) {
    await assert.rejects(withSystemTenant(syncDb, tenantId, (tx) => sql.raw('select 1 from ' + table + ' limit 1').execute(tx)),
      { code: '42501' }, table);
  }
  const role = (await sql<{ rolsuper: boolean; rolbypassrls: boolean }>`select rolsuper, rolbypassrls from pg_roles
    where rolname = 'brain_ripple_sync'`.execute(admin)).rows[0];
  assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });

  const variants = [sql`select br_authz_agent_for_admin(${agent}) as snapshot`,
    sql`select * from br_authz_channel_members_for_admin(${channel})`,
    sql`select * from br_authz_tiers_for_core()`];
  for (const query of variants) {
    await withSession(db, { tenantId, userId: core }, (tx) => query.execute(tx));
    await assert.rejects(withSession(db, { tenantId, userId: member }, (tx) => query.execute(tx)), { code: '42501' });
    await assert.rejects(withSystemTenant(db, tenantId, (tx) => query.execute(tx)), { code: '42501' });
  }
  const [fromSync, fromCore] = [
    await withSystemTenant(syncDb, tenantId, (tx) => sql<{ s: { kind: string; grants: unknown[] } | null }>`
      select br_authz_agent(${agent}) as s`.execute(tx)),
    await withSession(db, { tenantId, userId: core }, (tx) => sql<{ s: { kind: string; grants: unknown[] } | null }>`
      select br_authz_agent_for_admin(${agent}) as s`.execute(tx)),
  ];
  assert.equal(fromSync.rows[0]?.s?.kind, 'team');
  assert.equal(fromSync.rows[0]?.s?.grants.length, 1);
  assert.deepEqual(fromCore.rows, fromSync.rows, 'the same snapshot');
  const [membersFromSync, membersFromCore] = [
    await withSystemTenant(syncDb, tenantId, (tx) => sql`select * from br_authz_channel_members(${channel}) order by user_id`
      .execute(tx)),
    await withSession(db, { tenantId, userId: core }, (tx) => sql`select * from br_authz_channel_members_for_admin(${channel})
      order by user_id`.execute(tx)),
  ];
  assert.equal(membersFromSync.rows.length, 2);
  assert.deepEqual(membersFromCore.rows, membersFromSync.rows, 'the same members');
});

void test('no function or policy reads app.approvable_agents any more', async () => {
  const functions = (await sql<{ name: string }>`select proname as name from pg_proc where pronamespace = 'public'::regnamespace
    and prosrc like '%approvable_agents%'`.execute(admin)).rows;
  const policies = (await sql<{ name: string }>`select tablename || '.' || policyname as name from pg_policies
    where coalesce(qual, '') || coalesce(with_check, '') like '%approvable_agents%'`.execute(admin)).rows;
  assert.deepEqual([...functions, ...policies], []);
});


function freePort() {
  return new Promise<string>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => { if (port) resolve(String(port)); else reject(new Error('no port from listen(0)')); });
    });
  });
}

/** Runs src/server.ts on a spare local port with `env`; `served` when it still ran after `ms` (then stopped). */
function startServer(env: NodeJS.ProcessEnv, ms: number, whileUp?: () => Promise<boolean>) {
  return new Promise<{ served: boolean; code: number | null; stderr: string; seen: boolean }>((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/server.ts'], {
      env: { PATH: process.env.PATH, DATABASE_URL: url, BETTER_AUTH_SECRET: randomBytes(24).toString('hex'),
        SCHEDULER: 'off', ALLOWED_EMAILS: '', OPENFGA_API_URL: '', ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    let seen = false;
    let done = false;
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const finish = (served: boolean, code: number | null) => {
      if (done) return;
      done = true;
      resolve({ served, code, stderr, seen });
    };
    const started = Date.now();
    const poll = async () => {
      while (!done && Date.now() - started < ms) {
        if (whileUp && !seen) seen = await whileUp().catch(() => false);
        await new Promise((wait) => { setTimeout(wait, 250); });
      }
      if (!done) {
        child.kill();
        finish(true, null);
      }
    };
    child.on('exit', (code) => { finish(false, code); });
    void poll();
  });
}

void test('the real server refuses to start outside local and CI, names the setting, never a password', async () => {
  const password = 'FAKE-app-password-' + randomBytes(12).toString('hex');
  const run = await startServer({
    NODE_ENV: 'production', BETTER_AUTH_URL: 'https://brain.example.test', API_PORT: await freePort(), WEB_PORT: await freePort(),
    BRIDGE_TOKEN_PEPPER: randomBytes(24).toString('hex'), KB_SOURCE_EMAIL_HMAC_KEY: randomBytes(24).toString('hex'), AUTHZ_MODE: 'memory',
    DATABASE_URL: 'postgresql://brain_ripple_app:' + password + '@127.0.0.1:1/brain_ripple',
    DATABASE_SYNC_URL: 'postgresql://brain_ripple_sync:' + password + '@127.0.0.1:1/brain_ripple',
  }, 20_000);
  assert.equal(run.served, false, 'the server must not start');
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /Refusing to start outside local or CI/);
  assert.match(run.stderr, /AUTHZ_MODE=memory runs only locally or in CI/);
  assert.ok(!run.stderr.includes(password), 'no password in the message');
});

void test('the real server runs the permission sync as brain_ripple_sync', async () => {
  const name = 's6p33a-' + randomUUID().slice(0, 8);
  const syncing = async () => (await sql<{ count: number }>`select count(*)::int as count from pg_stat_activity
    where application_name = ${name} and usename = 'brain_ripple_sync'`.execute(admin)).rows[0]?.count !== 0;
  const run = await startServer({ PGAPPNAME: name, AUTHZ_MODE: 'memory', API_PORT: await freePort(),
    WEB_PORT: await freePort() }, 20_000, syncing);
  assert.equal(run.served, true, run.stderr);
  assert.equal(run.seen, true, 'a brain_ripple_sync connection of this server');
});
