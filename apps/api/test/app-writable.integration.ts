import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb } from '../src/db.ts';
import { type AppWritable, appWritableProblems, type CatalogFunction, type Definer, definerTexts, type Granted, mentionedBy }
  from './app-writable-check.ts';

const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to read the catalog of the migrated test database');
const admin = openDb(adminUrl);
after(() => admin.destroy());
type Db = typeof admin;

const registryDir = new URL('./app-writable/', import.meta.url);
/** Every registry file, one per feature; a file that exports nothing usable fails the load. */
async function loadRegistry() {
  const rows: AppWritable[] = [];
  const files = readdirSync(registryDir).filter((name) => name.endsWith('.ts')).sort();
  assert.ok(files.length > 0, 'test/app-writable/ has no registry files');
  for (const file of files) {
    const module = (await import(new URL(file, registryDir).href)) as { default?: unknown };
    assert.ok(Array.isArray(module.default), `test/app-writable/${file}: export default an array of AppWritable rows`);
    rows.push(...(module.default as AppWritable[]));
  }
  return rows;
}

// Every schema but the system ones, every kind of relation a GRANT UPDATE can name, and has_column_privilege, so a
// right through PUBLIC or a role brain_ripple_app inherits from counts too (information_schema shows direct grants
// only). A role it can only SET ROLE to is not counted: setRoleOnly below pins that list.
async function granted(db: Db, role = 'brain_ripple_app') {
  const { rows } = await sql<Granted>`select case when n.nspname = 'public' then c.relname else n.nspname || '.' || c.relname end as table,
      a.attname as column
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'v', 'm', 'f') and a.attnum > 0 and not a.attisdropped
      and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_toast%'
      and n.nspname not like 'pg\\_temp%'
      and has_column_privilege(${role}, c.oid, a.attnum, 'UPDATE')
    order by 1, 2`.execute(db);
  return rows;
}

// Every function and procedure outside the system schemas, by its full definition (a body in SQL-standard form,
// BEGIN ATOMIC with an empty prosrc, is read too), and the tables its triggers sit on. definerTexts turns them into
// one text per SECURITY DEFINER name: its own source, its trigger tables, and the plain functions it calls.
async function definers(db: Db): Promise<Definer[]> {
  const { rows } = await sql<CatalogFunction>`select case when n.nspname = 'public' then p.proname else n.nspname || '.' || p.proname end as name,
      pg_get_functiondef(p.oid) as source, p.prosecdef as definer,
      coalesce((select string_agg(case when tn.nspname = 'public' then tc.relname else tn.nspname || '.' || tc.relname end, ' ')
        from pg_trigger t join pg_class tc on tc.oid = t.tgrelid join pg_namespace tn on tn.oid = tc.relnamespace
        where t.tgfoid = p.oid and not t.tgisinternal), '') as "triggerTables"
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prokind in ('f', 'p') and n.nspname not in ('pg_catalog', 'information_schema')
    order by 1, p.oid`.execute(db);
  return definerTexts(rows);
}

// has_column_privilege counts roles brain_ripple_app inherits from, not ones it can only SET ROLE to: list those, at
// any depth (a role granted to one of them counts too), so the test below can pin the list.
async function setRoleOnly(db: Db) {
  const { rows } = await sql<{ role: string }>`select rolname as role from pg_roles where rolname <> 'brain_ripple_app'
    and pg_has_role('brain_ripple_app', oid, 'SET') and not pg_has_role('brain_ripple_app', oid, 'USAGE')
    order by 1`.execute(db);
  return rows.map((row) => row.role);
}

void test('every column brain_ripple_app may UPDATE is registered, with every definer that names it', async () => {
  const problems = appWritableProblems(await granted(admin), await definers(admin), await loadRegistry());
  assert.deepEqual(problems, [], `\n${problems.join('\n')}\n`);
});

void test('the registry is in feature files, columns with readers first in each file', async () => {
  const files = readdirSync(registryDir).filter((name) => name.endsWith('.ts')).sort();
  const late: string[] = [];
  for (const file of files) {
    const rows = ((await import(new URL(file, registryDir).href)) as { default: AppWritable[] }).default;
    const firstEmpty = rows.findIndex((row) => Object.keys(row.readBy).length === 0);
    if (firstEmpty >= 0) {
      for (const row of rows.slice(firstEmpty)) {
        if (Object.keys(row.readBy).length > 0) late.push(`${file}: ${row.table}.${row.columns.join(',')}`);
      }
    }
  }
  assert.deepEqual(late, [], 'Rows with readBy go first in each file: move these up');
});

/** The problems a change adds: problems in trx minus the ones the database had before it (same registry). */
async function added(trx: Db, registry: AppWritable[], before: string[]) {
  return appWritableProblems(await granted(trx), await definers(trx), registry).filter((line) => !before.includes(line));
}
const problemsNow = async (registry: AppWritable[]) => appWritableProblems(await granted(admin), await definers(admin), registry);

/** Runs fn as the migration owner inside a transaction that is always rolled back. */
async function rolledBack(fn: (trx: Db) => Promise<void>) {
  const rollback = new Error('rollback');
  await assert.rejects(admin.transaction().execute(async (trx) => {
    await fn(trx);
    throw rollback;
  }), (error) => error === rollback);
}

void test('red: a new GRANT UPDATE, unregistered, names the column and says where to register it', async () => {
  const table = 'zz_app_writable_' + randomUUID().slice(0, 8);
  const registry = await loadRegistry();
  const before = await problemsNow(registry);
  await rolledBack(async (trx) => {
    await sql`${sql.raw(`create table ${table} (id text primary key, note text)`)}`.execute(trx);
    await sql`${sql.raw(`grant update (note) on ${table} to brain_ripple_app`)}`.execute(trx);
    const problems = await added(trx, registry, before);
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], new RegExp(`^${table}\\.note 給了 app 角色 UPDATE：登記到 apps/api/test/app-writable/`));
    assert.match(problems[0], /只能從 NULL 寫一次的觸發器/);
  });
});

void test('red: a right through PUBLIC or a role the API is a member of counts as a grant', async () => {
  const table = 'zz_app_writable_' + randomUUID().slice(0, 8);
  const role = 'zz_app_writable_role_' + randomUUID().slice(0, 8);
  const registry = await loadRegistry();
  const before = await problemsNow(registry);
  await rolledBack(async (trx) => {
    await sql`${sql.raw(`create table ${table} (id text primary key, a text, b text)`)}`.execute(trx);
    await sql`${sql.raw(`grant update (a) on ${table} to public`)}`.execute(trx);
    await sql`${sql.raw(`create role ${role} nologin`)}`.execute(trx);
    await sql`${sql.raw(`grant ${role} to brain_ripple_app`)}`.execute(trx);
    await sql`${sql.raw(`grant update on ${table} to ${role}`)}`.execute(trx);
    const problems = await added(trx, registry, before);
    assert.deepEqual(problems.map((line) => line.split('：')[0]),
      [`${table}.a 給了 app 角色 UPDATE`, `${table}.b 給了 app 角色 UPDATE`, `${table}.id 給了 app 角色 UPDATE`]);
  });
});

void test('red: a registered column whose right was revoked must leave the registry', async () => {
  const registry = await loadRegistry();
  const row = registry.find((entry) => Object.keys(entry.readBy).length === 0 && !entry.table.includes('.'));
  assert.ok(row, 'the registry has a row without readers');
  const before = await problemsNow(registry);
  await rolledBack(async (trx) => {
    await sql`${sql.raw(`revoke update on "${row.table}" from brain_ripple_app`)}`.execute(trx);
    for (const column of row.columns) {
      await sql`${sql.raw(`revoke update ("${column}") on "${row.table}" from brain_ripple_app`)}`.execute(trx);
    }
    const problems = await added(trx, registry, before);
    // Revoking the table's UPDATE takes every column of it, so every registered column of the table goes red.
    const columns = registry.filter((entry) => entry.table === row.table).flatMap((entry) => entry.columns);
    assert.equal(problems.length, columns.length, problems.join('\n'));
    for (const column of columns) {
      assert.ok(problems.includes(`${row.table}.${column} 登記了，但 app 角色已經不能 UPDATE 它（權限收回或欄位不在了）：從登記檔刪掉`),
        problems.join('\n'));
    }
  });
});

void test('red: a new definer that names a registered column must be listed in readBy', async () => {
  const registry = await loadRegistry();
  const row = registry.find((entry) => Object.keys(entry.readBy).length === 0 && !entry.table.includes('.'));
  assert.ok(row, 'the registry has a row without readers');
  const column = row.columns[0];
  const name = 'zz_app_writable_definer_' + randomUUID().slice(0, 8);
  const before = await problemsNow(registry);
  await rolledBack(async (trx) => {
    await sql`${sql.raw(`create function ${name}() returns integer language sql security definer set search_path = public
      as $$ select count(*)::integer from "${row.table}" where "${column}" is not null $$`)}`.execute(trx);
    const problems = await added(trx, registry, before);
    assert.equal(problems.length, 1, problems.join('\n'));
    const line = problems[0];
    assert.ok(line.startsWith(`${row.table}.${column}：`), line);
    assert.match(line, new RegExp(`${name} 的原始碼提到這個表和欄位，沒列在 readBy`));
  });
});

void test('red: a definer in SQL-standard form (BEGIN ATOMIC, no prosrc) is read too', async () => {
  const name = 'zz_app_writable_atomic_' + randomUUID().slice(0, 8);
  await rolledBack(async (trx) => {
    await sql`${sql.raw(`create function ${name}() returns bigint language sql security definer
      begin atomic select count(*) from agent_tasks where status = 'running'; end`)}`.execute(trx);
    const found = (await definers(trx)).filter((definer) => definer.name === name);
    assert.equal(mentionedBy(found, 'agent_tasks', 'status').length, 1);
  });
});

void test('red: a definer trigger that reads NEW.col without naming its own table must be listed', async () => {
  const registry = await loadRegistry();
  const row = registry.find((entry) => entry.table === 'schedules' && entry.columns.includes('instructions'));
  assert.ok(row, 'schedules.instructions is registered');
  const name = 'zz_app_writable_trigger_' + randomUUID().slice(0, 8);
  const before = await problemsNow(registry);
  await rolledBack(async (trx) => {
    await sql`${sql.raw(`create table ${name}_log (owner text)`)}`.execute(trx);
    await sql`${sql.raw(`create function ${name}() returns trigger language plpgsql security definer set search_path = public
      as $$ begin insert into ${name}_log values (NEW.instructions); return NEW; end $$`)}`.execute(trx);
    await sql`${sql.raw(`create trigger ${name} after update on schedules for each row execute function ${name}()`)}`.execute(trx);
    const problems = await added(trx, registry, before);
    assert.ok(problems.some((line) => line.startsWith('schedules.instructions：') && line.includes(`${name} 的原始碼`)),
      problems.join('\n'));
  });
});

void test('red: a definer that reads a column through a plain helper function must be listed', async () => {
  const registry = await loadRegistry();
  const row = registry.find((entry) => Object.keys(entry.readBy).length === 0 && !entry.table.includes('.'));
  assert.ok(row, 'the registry has a row without readers');
  const column = row.columns[0];
  const name = 'zz_app_writable_via_' + randomUUID().slice(0, 8);
  const before = await problemsNow(registry);
  await rolledBack(async (trx) => {
    await sql`${sql.raw(`create function ${name}_inner() returns integer language sql set search_path = public
      as $$ select count(*)::integer from "${row.table}" where "${column}" is not null $$`)}`.execute(trx);
    await sql`${sql.raw(`create function ${name}_middle() returns integer language sql set search_path = public
      as $$ select ${name}_inner() $$`)}`.execute(trx);
    await sql`${sql.raw(`create function ${name}() returns integer language sql security definer set search_path = public
      as $$ select ${name}_middle() $$`)}`.execute(trx);
    const problems = await added(trx, registry, before);
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.ok(problems[0].startsWith(`${row.table}.${column}：${name} 的原始碼`), problems[0]);
  });
});

void test('definerTexts: overloads joined, trigger tables and reached helpers added, other definers and strangers not', () => {
  const fns: CatalogFunction[] = [
    { name: 'br_d', source: 'select br_help(1)', definer: true, triggerTables: '' },
    { name: 'br_d', source: 'select 2', definer: true, triggerTables: '' },
    { name: 'br_help', source: 'select br_deep()', definer: false, triggerTables: '' },
    { name: 'br_deep', source: 'select name from "user"', definer: false, triggerTables: '' },
    { name: 'br_stranger', source: 'select secret from vault', definer: false, triggerTables: '' },
    { name: 'br_other_definer', source: 'select secret from vault', definer: true, triggerTables: '' },
    { name: 'br_trg', source: 'begin return new.tier; end', definer: true, triggerTables: 'member_tiers ops.audit' },
    { name: 'br_plain_trg', source: 'begin return new.x; end', definer: false, triggerTables: 'agents' },
  ];
  const texts = new Map(definerTexts(fns).map((fn) => [fn.name, fn.source]));
  assert.deepEqual([...texts.keys()], ['br_d', 'br_other_definer', 'br_trg']);
  assert.deepEqual(mentionedBy(definerTexts(fns), 'user', 'name'), ['br_d']);
  assert.deepEqual(mentionedBy(definerTexts(fns), 'vault', 'secret'), ['br_other_definer']);
  assert.deepEqual(mentionedBy(definerTexts(fns), 'member_tiers', 'tier'), ['br_trg']);
  assert.deepEqual(mentionedBy(definerTexts(fns), 'ops.audit', 'tier'), ['br_trg']);
  assert.match(texts.get('br_d') ?? '', /select 2/);
});

void test('the roles brain_ripple_app can only SET ROLE to are pinned (the grant check does not see their rights)', async () => {
  assert.deepEqual(await setRoleOnly(admin), ['brain_ripple_knowledge'],
    'brain_ripple_app 多了或少了只能 SET ROLE 的角色：has_column_privilege 不算它的權限。新角色的 UPDATE 要先登記（照 的做法），再改這裡的清單');
});

void test('red: readBy naming a function that is no definer, or no longer names the column', () => {
  const problems = appWritableProblems(
    [{ table: 'things', column: 'note' }],
    [{ name: 'br_other', source: 'select 1 from elsewhere' }],
    [{ table: 'things', columns: ['note'], readBy: { br_other: 'reads the note to decide what to send next' },
      why: 'only the owner row, policy things_own (tenant and user)' }],
  );
  assert.deepEqual(problems, ['things.note：readBy 的 br_other 不是 SECURITY DEFINER，或原始碼已經不提這個表和欄位，從 readBy 刪掉']);
});

void test('red: a short why, two columns on a row with readers, a column registered twice', () => {
  const definer = { name: 'br_x', source: 'select a, b from things' };
  const problems = appWritableProblems(
    [{ table: 'things', column: 'a' }, { table: 'things', column: 'b' }],
    [definer],
    [
      { table: 'things', columns: ['a', 'b'], readBy: { br_x: 'reads both to decide the next step of a run' }, why: 'fine' },
      { table: 'things', columns: ['a'], readBy: { br_x: 'reads it to decide the next step of a run' },
        why: 'only the owner row, policy things_own (tenant and user)' },
    ],
  );
  assert.ok(problems.some((line) => line.startsWith('things.a,b：why 太短')), problems.join('\n'));
  assert.ok(problems.some((line) => line.startsWith('things.a,b：有 readBy 的列一列只放一個欄位')), problems.join('\n'));
  assert.ok(problems.includes('things.a 登記了兩次，留一列'), problems.join('\n'));
});

void test('whole words only, the way Postgres sees them: user is not inside user_id or current_user', () => {
  assert.deepEqual(mentionedBy([{ name: 'f', source: 'select user_id, current_user from "member"' }], 'user', 'id'), []);
  assert.deepEqual(mentionedBy([{ name: 'f', source: 'select u.id from "user" u' }], 'user', 'id'), ['f']);
  assert.deepEqual(mentionedBy([{ name: 'f', source: 'SELECT I."expiresAt" FROM invitation I' }], 'invitation', 'expiresAt'), ['f']);
});
