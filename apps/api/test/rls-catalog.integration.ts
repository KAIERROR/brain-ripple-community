import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { audit } from '@brain-ripple/audit';
import { sql } from 'kysely';
import type { Audit } from '../src/audit-port.ts';
import { type DbTransaction, openDb } from '../src/db.ts';
import { externalServices, setExternalService } from '../src/external-services.ts';

const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to read the catalog of the migrated test database');
const admin = openDb(adminUrl);
after(() => admin.destroy());

// E-1: the only tables without row level security. better-auth's own five and the migration log hold no company
// data; member and invitation do, and are isolated by the code (every query binds the company, E-3) with their
// grants pinned below (E-2). Add RLS and FORCE to them before a second real company joins.
const withoutRls = ['account', 'brain_ripple_migrations', 'invitation', 'member', 'organization', 'session', 'user', 'verification'];
const ownerOnly = ['attachment_limits', 'attachment_upload_locks', 'attachment_uploads', 'first_core_invitations',
  'kb_owner_allowance_ends', 'kb_owner_allowances', 'kb_sensitive_name_words', 'member_departures'];
// The roles the API runs as. brain_ripple (the migration owner) is not one of them.
const appRoles = ['brain_ripple_app', 'brain_ripple_knowledge'];

void test('every table has row level security and FORCE, except the 8 listed and the owner-only ones', async () => {
  const { rows } = await sql<{ relname: string }>`select relname from pg_class
    where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and not (relrowsecurity and relforcerowsecurity)
    order by relname`.execute(admin);
  const missing = rows.map((row) => row.relname).filter((name) => !withoutRls.includes(name) && !ownerOnly.includes(name));
  assert.deepEqual(missing, [], `Tables without row level security: ${missing.join(', ')}. In the migration add, for each:
  alter table <name> enable row level security; alter table <name> force row level security;
and a policy that compares tenant_id with br_tenant(). Only the 8 in rls-catalog.integration.ts withoutRls are exempt (security E-1),
and the tables in ownerOnly, which only SECURITY DEFINER functions read and write (checked in the next test).`);
  // An exempt table that gains RLS should leave the list, so the list never hides a new gap.
  const stale = withoutRls.filter((name) => !rows.some((row) => row.relname === name));
  assert.deepEqual(stale, [], `These now have row level security and FORCE: remove them from withoutRls: ${stale.join(', ')}`);
});

void test('owner-only tables: RLS on, no policy, no right for anyone but the owner', async () => {
  const { rows } = await sql<{ relname: string; rls: boolean; force: boolean; policies: number; grantees: string[] }>`
    select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as force,
      (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
      array(select distinct case when acl.grantee = 0 then 'PUBLIC' else pg_get_userbyid(acl.grantee) end
        from (select relacl as acl from pg_class where oid = c.oid
          union all select attacl from pg_attribute where attrelid = c.oid and attacl is not null) acls
        cross join aclexplode(acls.acl) acl where acl.grantee <> c.relowner order by 1)::text[] as grantees
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
      and c.relname in (${sql.join(ownerOnly)}) order by 1`.execute(admin);
  const howTo = `These tables are read and written only by SECURITY DEFINER functions. For the API to read one, add FORCE and a
policy that compares the company, and remove it from ownerOnly in rls-catalog.integration.ts.`;
  // Reverse checks, as for withoutRls: the list never keeps a name it no longer needs.
  const gone = ownerOnly.filter((name) => !rows.some((row) => row.relname === name));
  assert.deepEqual(gone, [], `Not a table any more: remove from ownerOnly: ${gone.join(', ')}`);
  const normal = rows.filter((row) => row.force && row.policies > 0).map((row) => row.relname);
  assert.deepEqual(normal, [], `These have FORCE and policies now, like every other table: remove them from ownerOnly: ${normal.join(', ')}`);
  // relacl null is the owner's rights only, so it passes.
  const broken = rows.filter((row) => !row.rls || row.policies > 0 || row.grantees.length > 0)
    .map((row) => `${row.relname} (rls ${String(row.rls)}, ${String(row.policies)} policies, rights for: ${row.grantees.join(', ') || 'owner only'})`);
  assert.deepEqual(broken, [], `Owner-only tables need row level security on, no policy and no right for anyone but the owner
(not PUBLIC, not brain_ripple_app or brain_ripple_knowledge): ${broken.join('; ')}. ${howTo}`);
});

// A deparsed policy side (pg_policies.qual or with_check), split at its top level on AND or OR, outside parentheses
// and quotes; parentheses around the whole are dropped.
function unwrap(expression: string) {
  let text = expression.trim();
  while (text.startsWith('(') && closing(text) === text.length - 1) text = text.slice(1, -1).trim();
  return text;
}
function closing(text: string) {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "'") quoted = !quoted;
    else if (!quoted && text[i] === '(') depth++;
    else if (!quoted && text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}
function topLevel(expression: string, word: 'AND' | 'OR') {
  const text = unwrap(expression);
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "'") quoted = !quoted;
    else if (!quoted && text[i] === '(') depth++;
    else if (!quoted && text[i] === ')') depth--;
    else if (!quoted && depth === 0 && text.startsWith(' ' + word + ' ', i)) {
      parts.push(text.slice(start, i));
      start = i + word.length + 2;
      i = start - 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => unwrap(part).replace(/\s+/g, ' '));
}
// The session's company, as the migrations write it: br_tenant(), app.tenant_id, or br_can_read_channel (which
// compares it inside, 004-chat.sql). tenants compares its own id.
const companyTerms = new Set(['tenant_id = br_tenant()', "tenant_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text)",
  'br_can_read_channel(tenant_id, id)']);
const tenantTerms = new Set(['id = br_tenant()', "id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text)"]);
/** True when a side is "company AND ...": no OR at the top, and one top-level term compares the company. */
function comparesCompany(table: string, side: string) {
  if (topLevel(side, 'OR').length > 1) return false;
  return topLevel(side, 'AND').some((term) => companyTerms.has(term) || (table === 'tenants' && tenantTerms.has(term)));
}

void test("every policy for the API's roles compares the company, on each side it has", async () => {
  const { rows } = await sql<{ table: string; name: string; roles: string[]; qual: string | null; with_check: string | null }>`
    select tablename as table, tablename || '.' || policyname as name, roles::text[] as roles, qual, with_check from pg_policies
    where schemaname = 'public' order by 2`.execute(admin);
  const open = rows.filter((row) => row.roles.some((role) => appRoles.includes(role) || role === 'public'))
    .filter((row) => [row.qual, row.with_check].some((side) => side !== null && !comparesCompany(row.table, side)))
    .map((row) => row.name);
  assert.deepEqual(open, [], `Policies for ${appRoles.join(' or ')} with a side that does not compare the company: ${open.join(', ')}.
Write USING (tenant_id = br_tenant() AND ...) and, for writes, WITH CHECK (tenant_id = br_tenant() AND ...). The company
comparison must stand at the top of each side, joined by AND: not inside an OR, and not br_tenant() IS NOT NULL.`);
  // The check itself: what it must refuse and what it must pass.
  assert.deepEqual(['true', '((tenant_id = br_tenant()) OR true)', '(br_tenant() IS NOT NULL)', '(tenant_id = br_user())',
    "((tenant_id = br_tenant()) OR (kind = 'team'::text))", '(id = br_tenant())'].map((side) => comparesCompany('agents', side)),
  [false, false, false, false, false, false]);
  assert.deepEqual(['(tenant_id = br_tenant())', "((tenant_id = br_tenant()) AND ((kind = 'team'::text) OR (owner_id = br_user())))",
    "((tenant_id = NULLIF(current_setting('app.tenant_id'::text, true), ''::text)) AND (x = 'a AND b'::text))",
    'br_can_read_channel(tenant_id, id)'].map((side) => comparesCompany('agents', side)), [true, true, true, true]);
  assert.equal(comparesCompany('tenants', '(id = br_tenant())'), true);
});

void test('every SECURITY DEFINER function pins search_path and is not executable by PUBLIC', async () => {
  const { rows } = await sql<{ proname: string; public_execute: boolean; pinned: boolean }>`
    select p.proname,
      p.proacl is null or exists (select 1 from aclexplode(p.proacl) acl where acl.grantee = 0 and acl.privilege_type = 'EXECUTE') as public_execute,
      coalesce('search_path=pg_catalog, public, pg_temp' = any(p.proconfig), false) as pinned
    from pg_proc p where p.prosecdef and p.pronamespace = 'public'::regnamespace order by 1`.execute(admin);
  assert.ok(rows.length > 0, 'no SECURITY DEFINER function found: is this the migrated database?');
  const executable = rows.filter((row) => row.public_execute).map((row) => row.proname);
  assert.deepEqual(executable, [], `SECURITY DEFINER functions PUBLIC can run: ${executable.join(', ')}.
Add: revoke all on function <name>(<args>) from public; grant execute on function <name>(<args>) to brain_ripple_app;`);
  const unpinned = rows.filter((row) => !row.pinned).map((row) => row.proname);
  assert.deepEqual(unpinned, [], `SECURITY DEFINER functions without search_path = pg_catalog, public, pg_temp (pg_temp last): ${unpinned.join(', ')}.
Add: set search_path = pg_catalog, public, pg_temp`);
});

const insideDefiners = ['br_a2a_ceiling', 'br_a2a_count_asked', 'br_a2a_count_pairs', 'br_a2a_merge',
  'br_a2a_merged_group', 'br_a2a_settle', 'br_a2a_speak_started', 'br_a2a_w1', 'br_agent_ask_answer',
  'br_agent_ask_group_track', 'br_agent_ask_item', 'br_agent_ask_question', 'br_agent_held_sentence'];
void test('the plain helpers inside definers pin search_path and neither PUBLIC nor an API role may execute them', async () => {
  const { rows } = await sql<{ proname: string; definer: boolean; pinned: boolean; public_execute: boolean; app: boolean;
    knowledge: boolean }>`
    select p.proname, p.prosecdef as definer,
      coalesce('search_path=pg_catalog, public, pg_temp' = any(p.proconfig), false) as pinned,
      p.proacl is null or exists (select 1 from aclexplode(p.proacl) acl where acl.grantee = 0 and acl.privilege_type = 'EXECUTE') as public_execute,
      has_function_privilege('brain_ripple_app', p.oid, 'EXECUTE') as app,
      has_function_privilege('brain_ripple_knowledge', p.oid, 'EXECUTE') as knowledge
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (${sql.join(insideDefiners)})
    order by 1`.execute(admin);
  assert.deepEqual(rows, insideDefiners.map((proname) => ({ proname, definer: false, pinned: true, public_execute: false,
    app: false, knowledge: false })));
});

void test('(migration 069): br_stop_approvals, rebuilt to end kept drafts, says what it ended and only the API role may run it', async () => {
  // 069 drops and recreates the function (it returns from_status now); a recreated function starts with default rights,
  // so the grants are checked here: the owner and brain_ripple_app only (not PUBLIC, sync or knowledge).
  const { rows } = await sql<{ grantee: string }>`
    select case when acl.grantee = 0 then 'PUBLIC' else acl.grantee::regrole::text end as grantee
    from pg_proc p, aclexplode(p.proacl) acl
    where p.proname = 'br_stop_approvals' and p.pronamespace = 'public'::regnamespace and acl.privilege_type = 'EXECUTE'
      and acl.grantee <> p.proowner
    order by 1`.execute(admin);
  assert.deepEqual(rows.map((row) => row.grantee), ['brain_ripple_app']);
  const columns = (await sql<{ names: string[] }>`select p.proargnames as names from pg_proc p
    where p.proname = 'br_stop_approvals' and p.pronamespace = 'public'::regnamespace`.execute(admin)).rows;
  assert.equal(columns.length, 1, 'one br_stop_approvals');
  assert.ok(columns[0]?.names.includes('from_status'), 'br_stop_approvals returns from_status (pending or kept)');
});

void test("the API's roles cannot bypass row level security, inherit no other role, and get no table by default", async () => {
  const { rows } = await sql<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>`
    select rolname, rolsuper, rolbypassrls from pg_roles where rolname in (${sql.join(appRoles)}) order by rolname`.execute(admin);
  assert.deepEqual(rows, appRoles.map((rolname) => ({ rolname, rolsuper: false, rolbypassrls: false })),
    'brain_ripple_app and brain_ripple_knowledge must exist without SUPERUSER or BYPASSRLS (scripts/postgres/init.sql).');
  const memberships = await sql<{ role: string; member: string }>`select r.rolname as role, m.rolname as member
    from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member
    where m.rolname in (${sql.join(appRoles)}) and r.rolname not in (${sql.join(appRoles)}) order by 1, 2`.execute(admin);
  assert.deepEqual(memberships.rows, [], 'The API roles may be members only of each other (brain_ripple_app in brain_ripple_knowledge).');
  const defaults = await sql<{ owner: string; schema: string | null; grantee: string; privilege: string }>`
    select pg_get_userbyid(d.defaclrole) as owner, d.defaclnamespace::regnamespace::text as schema,
      case when acl.grantee = 0 then 'PUBLIC' else pg_get_userbyid(acl.grantee) end as grantee, acl.privilege_type as privilege
    from pg_default_acl d cross join aclexplode(d.defaclacl) acl
    where acl.grantee = 0 or pg_get_userbyid(acl.grantee) in (${sql.join(appRoles)})
    order by 1, 2, 3, 4`.execute(admin);
  assert.deepEqual(defaults.rows, [], 'Default privileges give the API or PUBLIC new objects: grant each one in its migration instead.');
  const creates = await sql<{ role: string; temp: boolean; create: boolean; schema_create: boolean }>`
    select r.role, has_database_privilege(r.role, current_database(), 'TEMP') as temp,
      has_database_privilege(r.role, current_database(), 'CREATE') as create, has_schema_privilege(r.role, 'public', 'CREATE') as schema_create
    from unnest(${sql.val(appRoles)}::text[]) as r(role) order by 1`.execute(admin);
  assert.deepEqual(creates.rows, appRoles.map((role) => ({ role, temp: false, create: false, schema_create: false })),
    'The API roles must not create temporary tables, schemas or objects in public: revoke temp, create on the database and create on schema public.');
});

void test('PUBLIC has no right on any table, and the 8 tables without RLS are granted only to brain_ripple_app', async () => {
  const { rows } = await sql<{ relname: string; grantee: string; privilege: string }>`
    select c.relname, case when acl.grantee = 0 then 'PUBLIC' else pg_get_userbyid(acl.grantee) end as grantee,
      acl.privilege_type as privilege
    from pg_class c cross join lateral (select c.relacl as acl
        union all select attacl from pg_attribute where attrelid = c.oid and attacl is not null) acls
      cross join aclexplode(acls.acl) acl
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f') and acl.grantee <> c.relowner
    group by 1, 2, 3 order by 1, 2, 3`.execute(admin);
  const toPublic = rows.filter((row) => row.grantee === 'PUBLIC').map((row) => `${row.relname} ${row.privilege}`);
  assert.deepEqual(toPublic, [], `Rights for PUBLIC: ${toPublic.join(', ')}. Revoke them: revoke all on <table> from public;
and grant the API role what it needs.`);
  const exempt = rows.filter((row) => withoutRls.includes(row.relname) && row.grantee !== 'brain_ripple_app')
    .map((row) => `${row.relname} ${row.privilege} to ${row.grantee}`);
  assert.deepEqual(exempt, [], `Tables without row level security granted beyond brain_ripple_app: ${exempt.join(', ')}.
Nothing but the API role may reach them (security E-1, E-2).`);
});

// Effective rights, as PostgreSQL decides them: table and column grants, grants to PUBLIC and through roles.
const tablePrivileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

void test('member and invitation rights stay what the code needs (security E-2)', async () => {
  const { rows } = await sql<{ table_name: string; role: string; privileges: string | null }>`
    select t.table_name, r.role, string_agg(p.privilege, ',' order by p.privilege) filter (where
      has_table_privilege(r.role, ('public.' || quote_ident(t.table_name))::regclass, p.privilege)
      or (p.privilege in ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
        and has_any_column_privilege(r.role, ('public.' || quote_ident(t.table_name))::regclass, p.privilege))) as privileges
    from unnest(array['invitation', 'member']) as t(table_name) cross join unnest(${sql.val(appRoles)}::text[]) as r(role)
      cross join unnest(${sql.val(tablePrivileges)}::text[]) as p(privilege)
    group by t.table_name, r.role order by t.table_name, r.role`.execute(admin);
  assert.deepEqual(rows, [
    { table_name: 'invitation', role: 'brain_ripple_app', privileges: 'INSERT,SELECT,UPDATE' },
    { table_name: 'invitation', role: 'brain_ripple_knowledge', privileges: null },
    { table_name: 'member', role: 'brain_ripple_app', privileges: 'INSERT,SELECT' },
    { table_name: 'member', role: 'brain_ripple_knowledge', privileges: null },
  ], `member and invitation have no row level security (E-1), so the API's rights on them are pinned: member SELECT,
INSERT; invitation SELECT, INSERT, UPDATE; nothing for brain_ripple_knowledge, not even one column, not through PUBLIC.
Delete through a SECURITY DEFINER function (br_remove_member, br_cancel_stale_core_invitations) instead of granting DELETE
or UPDATE.`);
});

void test('(migration 133): external services are off by default, the app cannot write them, and one company\'s switch is its own', async () => {
  const suffix = randomUUID().slice(0, 8);
  const [on, off] = ['tnt_s6p29a_on_' + suffix, 'tnt_s6p29a_off_' + suffix];
  await sql`insert into tenants (id, name) values (${on}, 'S6p-29a on'), (${off}, 'S6p-29a off')`.execute(admin);
  // As the API's role in company `tenant`, signed in or not. CI's catalog check (scripts/ci/rls-catalog.sh) has only the
  // owner's connection, so this takes the role inside a transaction; grants and row level security then bind the same.
  const asApp = <T>(tenant: string, user: string, run: (tx: DbTransaction) => Promise<T>) =>
    admin.transaction().execute(async (tx) => {
      await sql`select set_config('app.tenant_id', ${tenant}, true), set_config('app.user_id', ${user}, true)`.execute(tx);
      await sql`set local role brain_ripple_app`.execute(tx);
      return run(tx);
    });
  const who = await asApp(on, '', async (tx) => (await sql`select current_user::text as role,
    (select r.rolsuper or r.rolbypassrls from pg_roles r where r.rolname = current_user) as skips_rls`.execute(tx)).rows);
  assert.deepEqual(who, [{ role: 'brain_ripple_app', skips_rls: false }], 'the checks below run as the API\'s role');
  // The rows it sees with no filter, and what it reads when it asks for `asked`.
  const read = (tenant: string, asked: string) => asApp(tenant, '', async (tx) => ({
    rows: (await sql<{ tenant_id: string }>`select tenant_id from tenant_external_services`.execute(tx)).rows
      .map((row) => row.tenant_id),
    asked: await externalServices(tx, asked),
  }));
  const stored = async () => (await sql<{ tenant_id: string; web_search: boolean }>`select tenant_id, web_search
    from tenant_external_services where tenant_id in (${on}, ${off}) order by tenant_id`.execute(admin)).rows;

  // Off by default: with no row, and in a row that does not say.
  assert.deepEqual(await read(on, on), { rows: [], asked: { web_search: false } });
  assert.deepEqual(await read(off, off), { rows: [], asked: { web_search: false } });
  await admin.transaction().execute(async (tx) => {
    const { rows } = await sql`insert into tenant_external_services (tenant_id) values (${off}) returning web_search`.execute(tx);
    assert.deepEqual(rows, [{ web_search: false }], 'the column default is off');
    await sql`delete from tenant_external_services where tenant_id = ${off}`.execute(tx);
  });

  const slowAudit: Audit = { record: async (tx, input) => { await sleep(300); await audit.record(tx, input); } };
  const both = await Promise.all([1, 2].map(() => setExternalService(admin, slowAudit, on, 'web_search', true)));
  assert.deepEqual(both.map((result) => result.changed).sort(), [false, true]);
  const changes = (await sql<{ metadata: unknown }>`select metadata from audit_records where tenant_id = ${on}
    and action = 'tenant.external_service_changed'`.execute(admin)).rows.map((row) => row.metadata);
  assert.deepEqual(changes, [{ service: 'web_search', enabled: true, by: 'bell_tech' }]);

  assert.deepEqual(await read(on, on), { rows: [on], asked: { web_search: true } });
  assert.deepEqual(await read(off, off), { rows: [], asked: { web_search: false } }, 'the other company is still off');
  assert.deepEqual(await read(off, on), { rows: [], asked: { web_search: false } }, 'and cannot read the first one\'s switch');

  // The app role can write none of it, signed in or not, for its own company or another.
  const writes = {
    'turn its own on': sql`insert into tenant_external_services (tenant_id, web_search) values (${off}, true)`,
    'turn another off': sql`update tenant_external_services set web_search = false where tenant_id = ${on}`,
    'change any row': sql`update tenant_external_services set web_search = not web_search`,
    'delete a row': sql`delete from tenant_external_services`,
  };
  for (const [what, write] of Object.entries(writes)) {
    for (const tenantId of [on, off]) {
      for (const user of ['', 'usr_s6p29a_' + suffix]) {
        await assert.rejects(asApp(tenantId, user, (tx) => write.execute(tx)), { code: '42501' }, what + (user && ' (signed in)'));
      }
    }
  }
  // The knowledge role has no business here at all.
  await assert.rejects(admin.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${on}, true)`.execute(tx);
    await sql`set local role brain_ripple_knowledge`.execute(tx);
    await sql`select web_search from tenant_external_services`.execute(tx);
  }), { code: '42501' });
  assert.deepEqual(await stored(), [{ tenant_id: on, web_search: true }], 'nothing the app tried changed a switch');
});

void test('no role reaches the first invitation marker, and its functions answer only whom they should', async () => {
  const roles = [...appRoles, 'brain_ripple_sync'];
  for (const role of roles) {
    for (const statement of ['select * from first_core_invitations', 'update first_core_invitations set used_at = null',
      "insert into first_core_invitations (tenant_id, invitation_id) values ('tnt_belltech', 'inv_x')",
      "select br_first_core_invitation_open('inv_x')"]) {
      await assert.rejects(admin.transaction().execute(async (tx) => {
        await sql`set local role ${sql.ref(role)}`.execute(tx);
        await sql.raw(statement).execute(tx);
      }), (error: { code?: string }) => error.code === '42501', role + ': ' + statement);
    }
  }
  const { rows } = await sql<{ name: string; roles: string[]; public: boolean }>`select p.proname as name,
      array(select r from unnest(${sql.val(roles)}::text[]) r where has_function_privilege(r, p.oid, 'execute') order by r) as roles,
      p.proacl is null or exists (select from aclexplode(p.proacl) a where a.grantee = 0) as public
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('br_first_core_invitation_open',
      'br_is_first_core_invitation', 'br_apply_first_core_invitation', 'br_stale_core_invitation_tenants',
      'br_stale_invitation_tenants') order by 1`.execute(admin);
  assert.deepEqual(rows, [
    { name: 'br_apply_first_core_invitation', roles: ['brain_ripple_app'], public: false },
    { name: 'br_first_core_invitation_open', roles: [], public: false },
    { name: 'br_is_first_core_invitation', roles: ['brain_ripple_app'], public: false },
    { name: 'br_stale_core_invitation_tenants', roles: ['brain_ripple_sync'], public: false },
    { name: 'br_stale_invitation_tenants', roles: ['brain_ripple_sync'], public: false },
  ]);
});

void test('(migration 145): a read position in an Agent DM belongs to its person; nobody else reads, adds or moves it', async () => {
  const suffix = randomUUID().slice(0, 8);
  const [ours, theirs] = ['tnt_s6p205_a_' + suffix, 'tnt_s6p205_b_' + suffix];
  const [amy, ben, cid] = ['usr_s6p205_amy_' + suffix, 'usr_s6p205_ben_' + suffix, 'usr_s6p205_cid_' + suffix];
  await sql`insert into tenants (id, name) values (${ours}, 'S6p-205 a'), (${theirs}, 'S6p-205 b')`.execute(admin);
  for (const id of [amy, ben, cid]) {
    await sql`insert into "user" (id, name, email, "emailVerified") values (${id}, ${id}, ${id + '@example.test'}, true)`.execute(admin);
  }
  for (const [tenant, user] of [[ours, amy], [ours, ben], [theirs, cid]] as const) {
    await sql`select br_create_staff(${tenant}, ${user})`.execute(admin);
  }
  const staffOf = async (tenant: string, user: string) => (await sql<{ id: string }>`select id from agents
    where tenant_id = ${tenant} and owner_id = ${user} and kind = 'staff'`.execute(admin)).rows[0]?.id ?? '';
  const [amys, bens, cids] = [await staffOf(ours, amy), await staffOf(ours, ben), await staffOf(theirs, cid)];
  await sql`insert into agent_read_positions (tenant_id, user_id, agent_id, last_read_seq) values
    (${ours}, ${amy}, ${amys}, 5), (${ours}, ${ben}, ${bens}, 7), (${theirs}, ${cid}, ${cids}, 9)`.execute(admin);
  const asApp = <T>(tenant: string, user: string, run: (tx: DbTransaction) => Promise<T>, role = 'brain_ripple_app') =>
    admin.transaction().execute(async (tx) => {
      await sql`select set_config('app.tenant_id', ${tenant}, true), set_config('app.user_id', ${user}, true)`.execute(tx);
      await sql.raw('set local role ' + role).execute(tx);
      return run(tx);
    });
  const seen = (tenant: string, user: string) => asApp(tenant, user, async (tx) => (await sql<{ user_id: string; seq: string }>`
    select user_id, last_read_seq::text as seq from agent_read_positions order by user_id`.execute(tx)).rows);

  // Each person sees their own row only; signed out, none; another company's person, theirs only.
  assert.deepEqual(await seen(ours, amy), [{ user_id: amy, seq: '5' }]);
  assert.deepEqual(await seen(ours, ben), [{ user_id: ben, seq: '7' }]);
  assert.deepEqual(await seen(ours, ''), []);
  assert.deepEqual(await seen(theirs, cid), [{ user_id: cid, seq: '9' }]);
  assert.deepEqual(await seen(theirs, amy), [], 'amy in another company sees nothing');

  // Writing another person's position: the insert is refused, an update or a move to oneself changes nothing.
  await assert.rejects(asApp(ours, amy, (tx) => sql`insert into agent_read_positions (tenant_id, user_id, agent_id, last_read_seq)
    values (${ours}, ${ben}, ${amys}, 1)`.execute(tx)), { code: '42501' });
  await assert.rejects(asApp(ours, amy, (tx) => sql`insert into agent_read_positions (tenant_id, user_id, agent_id, last_read_seq)
    values (${theirs}, ${amy}, ${cids}, 1)`.execute(tx)), { code: '42501' });
  const moved = await asApp(ours, amy, async (tx) => (await sql`update agent_read_positions set last_read_seq = 0
    where user_id <> ${amy}`.execute(tx)).numAffectedRows);
  assert.equal(moved, 0n);
  await assert.rejects(asApp(ours, amy, (tx) => sql`update agent_read_positions set user_id = ${ben}
    where user_id = ${amy}`.execute(tx)), { code: '42501' }, 'nor hand one to someone else');
  // No delete right: rows go with the person (br_remove_member_rows) or the Agent (FK).
  await assert.rejects(asApp(ours, amy, (tx) => sql`delete from agent_read_positions`.execute(tx)), { code: '42501' });
  // The knowledge role has no right at all.
  await assert.rejects(asApp(ours, amy, (tx) => sql`select 1 from agent_read_positions`.execute(tx), 'brain_ripple_knowledge'),
    { code: '42501' });
  const stored = (await sql<{ user_id: string; seq: string }>`select user_id, last_read_seq::text as seq from agent_read_positions
    where tenant_id in (${ours}, ${theirs}) order by user_id`.execute(admin)).rows;
  assert.deepEqual(stored, [{ user_id: amy, seq: '5' }, { user_id: ben, seq: '7' }, { user_id: cid, seq: '9' }].sort((a, b) =>
    a.user_id.localeCompare(b.user_id)));
});

void test('(migration 145): the upgrade marks the old Agent DMs of today\'s members as read; someone who left gets no row', async () => {
  const suffix = randomUUID().slice(0, 8);
  const tenant = 'tnt_s6p205_c_' + suffix;
  const [stays, left] = ['usr_s6p205_stays_' + suffix, 'usr_s6p205_left_' + suffix];
  await sql`insert into tenants (id, name) values (${tenant}, 'S6p-205 c')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenant}, 'S6p-205 c', ${tenant}, now())`.execute(admin);
  for (const id of [stays, left]) {
    await sql`insert into "user" (id, name, email, "emailVerified") values (${id}, ${id}, ${id + '@example.test'}, true)`.execute(admin);
    await sql`select br_create_staff(${tenant}, ${id})`.execute(admin);
    await sql`insert into staff_messages (id, tenant_id, owner_id, role, body)
      values (${'stm_' + randomUUID()}, ${tenant}, ${id}, 'staff', '假資料')`.execute(admin);
  }
  // Both wrote with their 幕僚; only one is still a member. The other now works for another company, which does not count here.
  const elsewhere = 'tnt_s6p205_d_' + suffix;
  await sql`insert into tenants (id, name) values (${elsewhere}, 'S6p-205 d')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt") values (${elsewhere}, 'S6p-205 d', ${elsewhere}, now())`.execute(admin);
  await sql`insert into "member" (id, "organizationId", "userId", role, "createdAt") values
    (${randomUUID()}, ${tenant}, ${stays}, 'member', now()), (${randomUUID()}, ${elsewhere}, ${left}, 'member', now())`.execute(admin);
  const migration = await readFile(new URL('../migrations/145-agent-conversations.sql', import.meta.url), 'utf8');
  const backfill = /INSERT INTO agent_read_positions[^;]*GROUP BY[^;]*;/.exec(migration)?.[0];
  assert.ok(backfill, 'the backfill of migration 145');
  // On a table without rows, as at the upgrade; rolled back.
  let marked: { user_id: string; at_end: boolean }[] = [];
  await assert.rejects(admin.transaction().execute(async (tx) => {
    await sql`delete from agent_read_positions`.execute(tx);
    await sql.raw(backfill).execute(tx);
    marked = (await sql<{ user_id: string; at_end: boolean }>`select p.user_id, p.last_read_seq = (select max(s.seq) from staff_messages s
      where s.tenant_id = p.tenant_id and s.owner_id = p.user_id) as at_end
      from agent_read_positions p where p.tenant_id = ${tenant}`.execute(tx)).rows;
    throw new Error('roll back');
  }), /roll back/);
  assert.deepEqual(marked, [{ user_id: stays, at_end: true }]);
});

void test('(migration 169): the helpers of an output removal are run by no role; only the removal and the takeover are the app\'s', async () => {
  // The helpers clear what an Agent wrote in dispatch cards and plans, for any task id they are given, and one of them is the
  // only caller an accepted result lets change it. They are plain functions: the definer removal calls them as their owner.
  const roles = [...appRoles, 'brain_ripple_sync'];
  const { rows } = await sql<{ name: string; definer: boolean; pinned: boolean; roles: string[]; public: boolean }>`select
      p.oid::regprocedure::text as name, p.prosecdef as definer,
      coalesce('search_path=pg_catalog, public, pg_temp' = any(p.proconfig), false) as pinned,
      array(select r from unnest(${sql.val(roles)}::text[]) r where has_function_privilege(r, p.oid, 'execute') order by r) as roles,
      exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('br_find_task_copies', 'br_lock_task_copies',
      'br_clear_task_copies', 'br_remove_task_output', 'br_takeover_begin')
    order by p.oid::regprocedure::text collate "C"`.execute(admin);
  const helper = { definer: false, pinned: true, roles: [], public: false };
  const app = { definer: true, pinned: true, roles: ['brain_ripple_app'], public: false };
  assert.deepEqual(rows, [
    { name: 'br_clear_task_copies(text,text,jsonb)', ...helper },
    { name: 'br_find_task_copies(text,text)', ...helper },
    { name: 'br_lock_task_copies(text,text)', ...helper },
    { name: 'br_remove_task_output(text)', ...app },
    { name: 'br_takeover_begin(text,interval)', ...app },
  ]);
});

void test('(migration 219): the app may write neither search column of a document, and no role runs the function that fills them in', async () => {
  // They are ordinary columns, so the rights decide who may name them in a statement. The role of the knowledge base has
  // the whole table; what it writes there is replaced (kb-search-columns.integration.ts).
  const roles = [...appRoles, 'brain_ripple_sync'];
  const rights = (await sql<{ role: string; name: string; insert: boolean; update: boolean }>`select r as role, a.attname as name,
      has_column_privilege(r, a.attrelid, a.attnum, 'INSERT') as insert, has_column_privilege(r, a.attrelid, a.attnum, 'UPDATE') as update
    from unnest(${sql.val(roles)}::text[]) with ordinality as listed(r, place), pg_attribute a
    where a.attrelid = 'public.kb_docs'::regclass and a.attname in ('search_text', 'grams') and not a.attisdropped
    order by place, a.attname collate "C"`.execute(admin)).rows;
  const both = (role: string, may: boolean) => ['grams', 'search_text'].map((name) => ({ role, name, insert: may, update: may }));
  assert.deepEqual(rights, [...both('brain_ripple_app', false), ...both('brain_ripple_knowledge', true), ...both('brain_ripple_sync', false)]);
  const filled = (await sql<{ definer: boolean; pinned: boolean; roles: string[]; public: boolean }>`select p.prosecdef as definer,
      coalesce('search_path=pg_catalog, public, pg_temp' = any(p.proconfig), false) as pinned,
      array(select r from unnest(${sql.val(roles)}::text[]) r where has_function_privilege(r, p.oid, 'execute') order by r) as roles,
      exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'br_kb_docs_search_columns'`.execute(admin)).rows;
  assert.deepEqual(filled, [{ definer: false, pinned: true, roles: [], public: false }]);
});
