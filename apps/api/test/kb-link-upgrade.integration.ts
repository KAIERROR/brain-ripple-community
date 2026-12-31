import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { openDb } from '../src/db.ts';

// 193 came after migrations with a higher number, so a database that people use gets it last, and a new one gets it in
// its place. Both are made here with the command that a deployment runs, and then compared. Every text is FAKE.
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to make databases of its own');
const late = '193-kb-link-repairs.sql';
const api = fileURLToPath(new URL('..', import.meta.url));
const run = randomUUID().replaceAll('-', '').slice(0, 12);
const names = { used: 'brain_ripple_kbup_used_' + run, fresh: 'brain_ripple_kbup_new_' + run };
const at = (database: string) => {
  const url = new URL(adminUrl);
  url.pathname = '/' + database;
  return url.toString();
};
const server = openDb(adminUrl);
const used = openDb(at(names.used));
const fresh = openDb(at(names.fresh));
type Db = typeof server;

const migrate = (database: string, folder: string) => {
  const done = spawnSync(process.execPath, ['--experimental-strip-types', 'src/db-cli.ts', 'migrate'], {
    cwd: folder,
    env: { ...process.env, ATTACHMENT_MEMBER_DAILY_MIB: '', ATTACHMENT_WORKSPACE_MIB: '', DATABASE_MIGRATION_URL: at(database) },
    encoding: 'utf8',
  });
  assert.equal(done.status, 0, done.stderr);
};

/** The API's command and its migrations without 193, in a folder of their own: the version from before it. */
async function migrateWithoutLate(database: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'kb-link-upgrade-'));
  try {
    const folder = path.join(root, 'apps', 'api');
    for (const part of ['src', 'migrations', 'package.json']) await cp(path.join(api, part), path.join(folder, part), { recursive: true });
    await rm(path.join(folder, 'migrations', late));
    await symlink(path.join(api, 'node_modules'), path.join(folder, 'node_modules'));
    migrate(database, folder);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const applied = async (db: Db) => (await sql<{ name: string }>`select name from brain_ripple_migrations order by name collate "C"`
  .execute(db)).rows.map(({ name }) => name);
/** Every column of the documents and their versions, with the row's own xmin: a row that was written again has another. */
const documents = async (db: Db) => (await sql<{ line: string }>`select format('document %s %s', d.xmin, to_jsonb(d)) as line from kb_docs d
  union all select format('version %s %s', v.xmin, to_jsonb(v)) from kb_revisions v order by 1`.execute(db)).rows.map(({ line }) => line);

async function addDocuments(db: Db) {
  const commit = 'a'.repeat(40);
  const space = 'ksp_' + 'a'.repeat(24);
  await db.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values ('tnt_used', 'FAKE company')`.execute(tx);
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values ('kbs_used', 'tnt_used', 'FAKE', 'example/notes', 'main', 'usr_owner', 60, 'usr_owner')`.execute(tx);
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, awaiting_setup)
      values (${space}, 'tnt_used', 'kbs_used', 'Notes', true)`.execute(tx);
    // One whose links are right, one whose links are behind its text, and one in the trash.
    for (const [name, linksRev, trashed] of [['right', 2, false], ['behind', 1, false], ['trash', 2, true]] as const) {
      const file = 'Notes/' + name + '.md';
      const body = 'FAKE text with a link to [[right]]';
      await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev,
          links_rev, trashed_at, trashed_by)
        values (${'kbd_' + name}, 'tnt_used', 'kbs_used', ${space}, ${file}, ${name}, ${body}, 'internal', 'internal', ${commit}, 2,
          ${linksRev}, ${trashed ? new Date() : null}, ${trashed ? 'usr_owner' : null})`.execute(tx);
      for (const rev of [1, 2]) await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
        values ('tnt_used', ${'kbd_' + name}, ${rev}, ${file}, ${name}, ${body}, 'import', now(), ${commit})`.execute(tx);
    }
  });
}

/** Who may do what, in one order: null in the catalog means the rights that the kind of object starts with. */
const rights = (acl: string, kind: string, owner: string) => `(select coalesce(string_agg(one, ', ' order by one collate "C"), 'nobody')
  from (select case e.grantee when 0 then 'PUBLIC' else pg_get_userbyid(e.grantee)::text end || ' ' || e.privilege_type
      || case when e.is_grantable then ' and may grant it' else '' end || ' from ' || pg_get_userbyid(e.grantor)::text as one
    from aclexplode(coalesce(${acl}, acldefault(${kind}, ${owner}))) e) lines)`;
const inPublic = `'public'::regnamespace`;
/** What the migrations made, one line for each thing. */
const catalog = {
  tables: `select format('%s kind %s owner %s row security %s forced %s options %s rights %s %s', c.relname, c.relkind,
      pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity, c.reloptions,
      ${rights('c.relacl', `(case c.relkind when 'S' then 's' else 'r' end)::"char"`, 'c.relowner')},
      case when c.relkind in ('v', 'm') then pg_get_viewdef(c.oid) end) as line
    from pg_class c where c.relnamespace = ${inPublic} and c.relkind in ('r', 'p', 'v', 'm', 'S')`,
  columns: `select format('%s %s %s %s not null %s default %s identity %s generated %s collation %s rights %s', c.relname, a.attnum,
      a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), a.attidentity, a.attgenerated,
      a.attcollation::regcollation, ${rights('a.attacl', `'c'`, 'c.relowner')}) as line
    from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where c.relnamespace = ${inPublic} and c.relkind in ('r', 'p', 'v', 'm')`,
  constraints: `select format('%s %s %s valid %s', k.conrelid::regclass, k.conname, pg_get_constraintdef(k.oid), k.convalidated) as line
    from pg_constraint k where k.connamespace = ${inPublic}`,
  indexes: `select format('%s valid %s', pg_get_indexdef(i.indexrelid), i.indisvalid) as line
    from pg_index i join pg_class c on c.oid = i.indrelid where c.relnamespace = ${inPublic}`,
  triggers: `select format('%s enabled %s', pg_get_triggerdef(t.oid), t.tgenabled) as line
    from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = ${inPublic} and not t.tgisinternal`,
  policies: `select format('%s %s %s for %s to %s using %s check %s', p.tablename, p.policyname, p.permissive, p.cmd, p.roles, p.qual,
      p.with_check) as line from pg_policies p where p.schemaname = 'public'`,
  // The definition has the body, who it runs as and its search_path.
  functions: `select format('%s owner %s rights %s', pg_get_functiondef(f.oid), pg_get_userbyid(f.proowner),
      ${rights('f.proacl', `'f'`, 'f.proowner')}) as line
    from pg_proc f where f.pronamespace = ${inPublic} and f.prokind in ('f', 'p')`,
  'database and schema': `select 'database rights ' || ${rights('b.datacl', `'d'`, 'b.datdba')} as line
      from pg_database b where b.datname = current_database()
    union all select 'schema rights ' || ${rights('n.nspacl', `'n'`, 'n.nspowner')} from pg_namespace n where n.oid = ${inPublic}
    union all select format('rights of new objects %s %s %s', pg_get_userbyid(r.defaclrole), r.defaclobjtype, r.defaclacl)
      from pg_default_acl r`,
};
const read = async (db: Db, query: string) => (await sql.raw<{ line: string }>(query).execute(db)).rows.map(({ line }) => line);

let start: string[] = [];
let written: string[] = [];
before(async () => {
  for (const name of Object.values(names)) await sql.raw('create database ' + name).execute(server);
  await migrateWithoutLate(names.used);
  await addDocuments(used);
  start = await applied(used);
  written = await documents(used);
  migrate(names.used, api);
  migrate(names.fresh, api);
});
after(async () => {
  await used.destroy();
  await fresh.destroy();
  for (const name of Object.values(names)) await sql.raw('drop database if exists ' + name + ' with (force)').execute(server);
  await server.destroy();
});

void test('a database that gets 193 after every other migration ends up the same as a new one', async () => {
  const all = (await readdir(path.join(api, 'migrations'))).filter((file) => file.endsWith('.sql')).sort();
  assert.ok(all.includes(late) && all.some((file) => file > late), 'there are migrations with a higher number');
  assert.deepEqual(start, all.filter((file) => file !== late), 'it had every other one');
  assert.deepEqual(await applied(used), all);
  assert.deepEqual(await applied(fresh), all);

  for (const [what, query] of Object.entries(catalog)) {
    const [one, other] = [await read(used, query), await read(fresh, query)];
    assert.ok(one.length > 0, what + ': there is something to compare');
    const missingIn = (lines: string[], from: string[]) => from.filter((line) => !lines.includes(line)).sort();
    assert.deepEqual({ onlyInUsed: missingIn(other, one), onlyInNew: missingIn(one, other), count: one.length },
      { onlyInUsed: [], onlyInNew: [], count: other.length }, what);
  }
});

void test('193 writes nothing into the documents that are there, and lists none of them', async () => {
  assert.equal(written.length, 9, 'three documents and two versions of each');
  assert.deepEqual(await documents(used), written);
  const { rows } = await sql`select doc_id from kb_link_attempts union all select doc_id from kb_link_repairs`.execute(used);
  assert.deepEqual(rows, []);
});
