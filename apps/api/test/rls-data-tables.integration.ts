import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { memoryAuthz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession, withSystemTenant, type DbTransaction } from '../src/db.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';

const appUrl = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!appUrl || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const app = openDb(appUrl);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const fga = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz();
const sync = new TestAuthzSync(app, fga, undefined, {
  retry: { off: 'The fixture observes pending rows before flushing them explicitly.' },
});

const suffix = randomUUID().slice(0, 8);
const tenantId = `tnt_tables_${suffix}`;
const outsideTenant = `tnt_other_${suffix}`;
const channelId = `chn_tables_${suffix}`;
// Members: owner and guest. The core member created it but is not in it.
const guestChannel = `chn_guests_${suffix}`;
// Members: core and peer.
const namesChannel = `chn_names_${suffix}`;
const agentId = `agt_tables_${suffix}`;
const outsideAgent = `agt_other_${suffix}`;
const tiers = { core: 'core', owner: 'outer', peer: 'outer', guest: 'guest' } as const;
type Person = keyof typeof tiers;
const userId = (person: Person) => `usr_${person}_${suffix}`;
const as = <T>(person: Person, operation: (tx: DbTransaction) => Promise<T>, tenant = tenantId) =>
  withSession(app, { tenantId: tenant, userId: userId(person) }, operation);

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Tables'), (${outsideTenant}, 'Other')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'Tables', ${tenantId}, now()), (${outsideTenant}, 'Other', ${outsideTenant}, now())`.execute(tx);
    for (const [person, tier] of Object.entries(tiers) as [Person, string][]) {
      const id = userId(person);
      await tx.insertInto('user').values({ id, name: person, email: `${id}@example.test`, emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
    await tx.insertInto('member').values({
      id: randomUUID(), organizationId: outsideTenant, userId: userId('core'), role: 'member', createdAt: new Date(),
    }).execute();
    // Core over there too, so only the company check separates this person from the tables here.
    await sql`update member_tiers set tier = 'core' where tenant_id = ${outsideTenant} and user_id = ${userId('core')}`.execute(tx);
    const model = JSON.stringify({ engine: 'claude', model: '' });
    const scope = JSON.stringify({ space_ids: [], channel_ids: [], tools: [] });
    const capability = JSON.stringify({ summary: 'Tables', skills: [], examples: [] });
    for (const [tenant, id] of [[tenantId, agentId], [outsideTenant, outsideAgent]] as const) {
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${id}, ${tenant}, 'personal', ${id}, ${userId('core')}, 'test', 'bridge', ${model}, ${scope}, ${capability})`
        .execute(tx);
    }
    await sql`insert into channels (tenant_id, id, name, visibility, created_by)
      values (${tenantId}, ${channelId}, 'Tables channel', 'public', ${userId('core')}),
             (${tenantId}, ${guestChannel}, 'Guest channel', 'public', ${userId('core')}),
             (${tenantId}, ${namesChannel}, 'Names channel', 'public', ${userId('core')})`.execute(tx);
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role) values
      (${tenantId}, ${channelId}, ${userId('core')}, 'owner'),
      (${tenantId}, ${channelId}, ${userId('owner')}, 'member'),
      (${tenantId}, ${guestChannel}, ${userId('owner')}, 'owner'),
      (${tenantId}, ${guestChannel}, ${userId('guest')}, 'member'),
      (${tenantId}, ${namesChannel}, ${userId('core')}, 'owner'),
      (${tenantId}, ${namesChannel}, ${userId('peer')}, 'member')`.execute(tx);
  });
});

after(async () => {
  await Promise.all([app.destroy(), admin.destroy()]);
});

async function createTable(
  person: Person, table: string, scope = 'tenant', level = 'internal', { name = table, channel = channelId } = {},
) {
  return as(person, async (tx) => (await sql<{ owner_id: string }>`
    insert into data_tables (tenant_id, id, name, scope, data_level, channel_id)
    values (${tenantId}, ${table}, ${name}, ${scope}, ${level}, ${scope === 'channel' ? channel : null})
    returning owner_id`.execute(tx)).rows[0]?.owner_id);
}

async function visible(person: Person, table: string, tenant = tenantId) {
  return as(person, async (tx) => (await sql<{ id: string }>`select id from data_tables
    where tenant_id = ${tenantId} and id = ${table}`.execute(tx)).rows.map((row) => row.id), tenant);
}

async function addRow(person: Person, table: string, row: string, cells: Record<string, string> = {}) {
  return as(person, (tx) => sql`insert into data_table_rows (tenant_id, table_id, id, cells)
    values (${tenantId}, ${table}, ${row}, ${JSON.stringify(cells)}::jsonb)`.execute(tx));
}

async function addColumn(person: Person, table: string, column: string, kind = 'text', options: object | null = null) {
  return as(person, (tx) => sql`insert into data_table_columns (tenant_id, table_id, id, name, kind, options, position)
    values (${tenantId}, ${table}, ${column}, ${column}, ${kind}, ${options && JSON.stringify(options)}::jsonb, 1)`.execute(tx));
}

/** Runs one UPDATE or DELETE and returns how many rows it reached: row security hides a row, it does not raise. */
async function changed(person: Person, statement: ReturnType<typeof sql>, tenant = tenantId) {
  return Number((await as(person, (tx) => statement.execute(tx), tenant)).numAffectedRows);
}

/** The ids of a table's columns and rows this person can read. */
async function children(person: Person, table: string, tenant = tenantId) {
  return as(person, async (tx) => (await sql<{ id: string }>`
    select id from data_table_columns where table_id = ${table}
    union all select id from data_table_rows where table_id = ${table} order by id`.execute(tx)).rows.map((row) => row.id), tenant);
}

const refuses = { code: '42501' };
// The trigger's own message: row security answers 42501 as well, so the code alone cannot tell which guard refused.
const aboveClearance = { code: '42501', message: "table scope or data level exceeds the writer's access" };

void test('personal tables and child rows are visible only to the owner in their own workspace', async () => {
  assert.equal(await createTable('owner', 'dt_personal', 'personal'), userId('owner'));
  await addRow('owner', 'dt_personal', 'drw_personal');
  assert.deepEqual(await visible('owner', 'dt_personal'), ['dt_personal']);
  assert.deepEqual(await visible('core', 'dt_personal'), []);
  assert.deepEqual(await visible('core', 'dt_personal', outsideTenant), []);
  const children = await as('core', (tx) => sql`select id from data_table_rows where table_id = 'dt_personal'`.execute(tx));
  assert.deepEqual(children.rows, []);
  await assert.rejects(addRow('core', 'dt_personal', 'drw_disallowed'), refuses);
});

void test('a public channel table still requires membership and responds to removal immediately', async () => {
  await createTable('core', 'dt_channel', 'channel');
  assert.deepEqual(await visible('peer', 'dt_channel'), []);
  assert.deepEqual(await visible('owner', 'dt_channel'), ['dt_channel']);
  await addRow('owner', 'dt_channel', 'drw_channel');
  await sql`delete from channel_members where tenant_id = ${tenantId} and channel_id = ${channelId}
    and user_id = ${userId('owner')}`.execute(admin);
  assert.deepEqual(await visible('owner', 'dt_channel'), []);
  await assert.rejects(addRow('owner', 'dt_channel', 'drw_removed'), refuses);
});

void test('company tables apply clearance and allow writes only to the creator or core members', async () => {
  await createTable('owner', 'dt_public', 'tenant', 'public');
  assert.deepEqual(await visible('guest', 'dt_public'), ['dt_public']);
  assert.deepEqual(await visible('peer', 'dt_public'), ['dt_public']);
  await assert.rejects(addRow('guest', 'dt_public', 'drw_guest'), refuses);
  await assert.rejects(addRow('peer', 'dt_public', 'drw_peer'), refuses);
  await assert.rejects(createTable('guest', 'dt_guest', 'personal', 'public'), refuses);
  await assert.rejects(createTable('owner', 'dt_too_high', 'tenant', 'confidential'), aboveClearance);
  await addRow('owner', 'dt_public', 'drw_owner');
  await addRow('core', 'dt_public', 'drw_core');
  await as('owner', (tx) => sql`update data_tables set data_level = 'internal' where id = 'dt_public'`.execute(tx));
  await assert.rejects(as('owner', (tx) => sql`update data_tables set data_level = 'public'
    where id = 'dt_public'`.execute(tx)), refuses);
  await as('core', (tx) => sql`update data_tables set data_level = 'confidential' where id = 'dt_public'`.execute(tx));
  assert.deepEqual(await visible('owner', 'dt_public'), []);
  assert.deepEqual(await visible('core', 'dt_public'), ['dt_public']);
  await as('core', (tx) => sql`update data_tables set data_level = 'public' where id = 'dt_public'`.execute(tx));
  assert.deepEqual(await visible('owner', 'dt_public'), ['dt_public']);
});

void test('a core member of another company reads and changes nothing in a company table', async () => {
  await createTable('owner', 'dt_company', 'tenant', 'public');
  await addColumn('owner', 'dt_company', 'dc_company');
  await addRow('owner', 'dt_company', 'drw_company');
  // The same person is core here as well, so every check but the company one lets them through.
  assert.deepEqual(await visible('core', 'dt_company'), ['dt_company']);
  assert.deepEqual(await children('core', 'dt_company'), ['dc_company', 'drw_company']);

  assert.deepEqual(await visible('core', 'dt_company', outsideTenant), []);
  assert.deepEqual(await children('core', 'dt_company', outsideTenant), []);
  const helpers = await as('core', (tx) => sql`select br_dt_can_read(${tenantId}, 'dt_company') as read,
    br_dt_can_write(${tenantId}, 'dt_company') as write`.execute(tx), outsideTenant);
  assert.deepEqual(helpers.rows, [{ read: false, write: false }]);
  for (const statement of [
    sql`update data_tables set name = 'Taken' where id = 'dt_company'`,
    sql`update data_tables set archived = true where id = 'dt_company'`,
    sql`update data_table_columns set name = 'Taken' where id = 'dc_company'`,
    sql`delete from data_table_columns where id = 'dc_company'`,
    sql`update data_table_rows set cells = '{}' where id = 'drw_company'`,
    sql`delete from data_table_rows where id = 'drw_company'`,
  ]) assert.equal(await changed('core', statement, outsideTenant), 0);
  for (const statement of [
    sql`insert into data_tables (tenant_id, id, name, scope, data_level)
      values (${tenantId}, 'dt_planted', 'Planted', 'tenant', 'public')`,
    sql`insert into data_table_columns (tenant_id, table_id, id, name, kind, position)
      values (${tenantId}, 'dt_company', 'dc_planted', 'Planted', 'text', 2)`,
    sql`insert into data_table_rows (tenant_id, table_id, id, cells)
      values (${tenantId}, 'dt_company', 'drw_planted', '{}')`,
  ]) await assert.rejects(as('core', (tx) => statement.execute(tx), outsideTenant), refuses);
});

void test('a guest in the channel reads its table but cannot write it', async () => {
  await createTable('owner', 'dt_guests', 'channel', 'public', { channel: guestChannel });
  await addColumn('owner', 'dt_guests', 'dc_guests');
  await addRow('owner', 'dt_guests', 'drw_guests');
  assert.deepEqual(await visible('guest', 'dt_guests'), ['dt_guests']);
  assert.deepEqual(await children('guest', 'dt_guests'), ['dc_guests', 'drw_guests']);
  await assert.rejects(addRow('guest', 'dt_guests', 'drw_by_guest'), refuses);
  await assert.rejects(addColumn('guest', 'dt_guests', 'dc_by_guest'), refuses);
  assert.equal(await changed('guest', sql`update data_tables set name = 'Guest' where id = 'dt_guests'`), 0);
  assert.equal(await changed('guest', sql`delete from data_table_rows where id = 'drw_guests'`), 0);
});

void test('a core member outside the channel cannot see its table', async () => {
  await createTable('owner', 'dt_no_core', 'channel', 'public', { channel: guestChannel });
  await addColumn('owner', 'dt_no_core', 'dc_no_core');
  assert.deepEqual(await visible('core', 'dt_no_core'), []);
  assert.deepEqual(await children('core', 'dt_no_core'), []);
});

void test('someone who only reads a company table cannot change the table itself', async () => {
  await createTable('owner', 'dt_read_only', 'tenant', 'public');
  assert.deepEqual(await visible('peer', 'dt_read_only'), ['dt_read_only']);
  for (const change of [sql`name = 'Renamed'`, sql`archived = true`, sql`data_level = 'internal'`]) {
    assert.equal(await changed('peer', sql`update data_tables set ${change} where id = 'dt_read_only'`), 0);
  }
  // The same statement from the creator reaches the row, so the zeros above come from the guard.
  assert.equal(await changed('owner', sql`update data_tables set name = 'Renamed' where id = 'dt_read_only'`), 1);
});

void test('someone who only reads a company table cannot change its columns', async () => {
  await createTable('owner', 'dt_fixed_columns');
  await addColumn('owner', 'dt_fixed_columns', 'dc_fixed');
  assert.deepEqual(await children('peer', 'dt_fixed_columns'), ['dc_fixed']);
  await assert.rejects(addColumn('peer', 'dt_fixed_columns', 'dc_by_peer'), refuses);
  assert.equal(await changed('peer', sql`update data_table_columns set name = 'Peer' where id = 'dc_fixed'`), 0);
  assert.equal(await changed('peer', sql`delete from data_table_columns where id = 'dc_fixed'`), 0);
  assert.equal(await changed('owner', sql`delete from data_table_columns where id = 'dc_fixed'`), 1);
});

void test('someone who only reads a company table cannot change its rows', async () => {
  await createTable('owner', 'dt_fixed_rows');
  await addRow('owner', 'dt_fixed_rows', 'drw_fixed');
  assert.deepEqual(await children('peer', 'dt_fixed_rows'), ['drw_fixed']);
  assert.equal(await changed('peer', sql`delete from data_table_rows where id = 'drw_fixed'`), 0);
  assert.equal(await changed('peer', sql`update data_table_rows set cells = '{}' where id = 'drw_fixed'`), 0);
  assert.equal(await changed('owner', sql`delete from data_table_rows where id = 'drw_fixed'`), 1);
});

void test('a table above the reader hides its columns and rows too', async () => {
  await createTable('core', 'dt_above', 'tenant', 'confidential');
  await addColumn('core', 'dt_above', 'dc_above');
  await addRow('core', 'dt_above', 'drw_above');
  assert.deepEqual(await children('core', 'dt_above'), ['dc_above', 'drw_above']);
  const columns = await as('owner', (tx) => sql`select id from data_table_columns where table_id = 'dt_above'`.execute(tx));
  assert.deepEqual(columns.rows, []);
  const rows = await as('owner', (tx) => sql`select id from data_table_rows where table_id = 'dt_above'`.execute(tx));
  assert.deepEqual(rows.rows, []);
});

void test('archiving a table hides its columns and rows and ends every write', async () => {
  await createTable('owner', 'dt_archived');
  await addColumn('owner', 'dt_archived', 'dc_archived');
  await addRow('owner', 'dt_archived', 'drw_archived');
  assert.equal(await changed('owner', sql`update data_tables set archived = true where id = 'dt_archived'`), 1);
  assert.deepEqual(await children('owner', 'dt_archived'), []);
  await assert.rejects(addRow('owner', 'dt_archived', 'drw_late'), refuses);
  for (const person of ['owner', 'core'] as const) {
    assert.equal(await changed(person, sql`update data_tables set archived = false where id = 'dt_archived'`), 0);
  }
});

void test('nobody raises a table above their own clearance', async () => {
  await createTable('owner', 'dt_raise');
  await assert.rejects(changed('owner', sql`update data_tables set data_level = 'confidential' where id = 'dt_raise'`), aboveClearance);
  assert.deepEqual(await visible('owner', 'dt_raise'), ['dt_raise']);
});

void test('a name conflict never reveals a table the writer cannot see', async () => {
  await createTable('core', 'dt_hidden', 'tenant', 'secret', { name: 'Layoffs 2027' });
  await createTable('core', 'dt_hidden_channel', 'channel', 'secret', { name: 'Layoffs 2027', channel: namesChannel });
  assert.deepEqual(await visible('peer', 'dt_hidden'), []);
  assert.deepEqual(await visible('peer', 'dt_hidden_channel'), []);
  // Same place, same name: it succeeds exactly as it would if the secret table did not exist.
  await createTable('peer', 'dt_guess', 'tenant', 'internal', { name: 'Layoffs 2027' });
  await createTable('peer', 'dt_guess_channel', 'channel', 'internal', { name: 'Layoffs 2027', channel: namesChannel });
  await createTable('core', 'dt_hidden_rename', 'tenant', 'secret', { name: 'Merger' });
  await createTable('peer', 'dt_rename', 'tenant', 'internal', { name: 'Something else' });
  assert.equal(await changed('peer', sql`update data_tables set name = 'Merger' where id = 'dt_rename'`), 1);

  // Among tables of one level, the name is still taken, whatever its case.
  const taken = { code: '23505', constraint: 'data_tables_active_name' };
  await assert.rejects(createTable('owner', 'dt_same', 'tenant', 'internal', { name: 'LAYOFFS 2027' }), taken);
  await createTable('owner', 'dt_other_name', 'tenant', 'internal', { name: 'Free' });
  await assert.rejects(changed('owner', sql`update data_tables set name = 'layoffs 2027' where id = 'dt_other_name'`), taken);
});

void test('a row keeps who created it and records who changed it last', async () => {
  await createTable('owner', 'dt_editors');
  await addRow('owner', 'dt_editors', 'drw_editors');
  const people = async () => (await as('owner', (tx) => sql`select created_by, updated_by from data_table_rows
    where id = 'drw_editors'`.execute(tx))).rows;
  assert.deepEqual(await people(), [{ created_by: userId('owner'), updated_by: userId('owner') }]);
  assert.equal(await changed('core', sql`update data_table_rows set cells = '{"a":"b"}' where id = 'drw_editors'`), 1);
  assert.deepEqual(await people(), [{ created_by: userId('owner'), updated_by: userId('core') }]);
});

void test('an agent label on a row never replaces the person, and stays within the company', async () => {
  await createTable('owner', 'dt_agent_rows');
  await addColumn('owner', 'dt_agent_rows', 'dc_agent_rows');
  const insert = (row: string, agent: string) => as('owner', (tx) => sql`
    insert into data_table_rows (tenant_id, table_id, id, cells, updated_by_agent)
    values (${tenantId}, 'dt_agent_rows', ${row}, '{"dc_agent_rows":"x"}', ${agent})`.execute(tx));
  await insert('drw_agent', agentId);
  const row = async () => (await as('owner', (tx) => sql`select created_by, updated_by, updated_by_agent
    from data_table_rows where id = 'drw_agent'`.execute(tx))).rows;
  assert.deepEqual(await row(), [{ created_by: userId('owner'), updated_by: userId('owner'), updated_by_agent: agentId }]);
  await assert.rejects(insert('drw_foreign_agent', outsideAgent), { code: '23503' });
  await assert.rejects(changed('owner', sql`update data_table_rows set updated_by_agent = ${outsideAgent}
    where id = 'drw_agent'`), { code: '23503' });
  // Removing a column is a person's change to every row that had a value in it.
  assert.equal(await changed('core', sql`delete from data_table_columns where id = 'dc_agent_rows'`), 1);
  assert.deepEqual(await row(), [{ created_by: userId('owner'), updated_by: userId('core'), updated_by_agent: null }]);
});

void test('the app role cannot say who created or changed a row, and that is always a person', async () => {
  await createTable('owner', 'dt_authors');
  await addRow('owner', 'dt_authors', 'drw_authors');
  for (const column of ['created_by', 'updated_by']) {
    await assert.rejects(changed('owner', sql`update data_table_rows set ${sql.ref(column)} = ${userId('core')}
      where id = 'drw_authors'`), refuses);
    await assert.rejects(as('owner', (tx) => sql`insert into data_table_rows (tenant_id, table_id, id, cells, ${sql.ref(column)})
      values (${tenantId}, 'dt_authors', 'drw_forged', '{}', ${userId('core')})`.execute(tx)), refuses);
  }
  await assert.rejects(withSession(admin, { tenantId, userId: agentId }, (tx) => sql`
    insert into data_table_rows (tenant_id, table_id, id, cells)
    values (${tenantId}, 'dt_authors', 'drw_agent_author', '{}')`.execute(tx)), { code: '23514' });
});

void test('a column takes only options that fit its kind', async () => {
  await createTable('owner', 'dt_options');
  await addColumn('owner', 'dt_options', 'dc_choices', 'select', { choices: ['Open', 'Done'] });
  for (const [kind, options] of [
    ['text', { choices: ['Open'] }], ['select', null], ['select', { choices: 'Open' }], ['select', { choices: [1] }],
    ['select', { choices: ['x'.repeat(41)] }], ['select', { choices: ['Open'], formula: 'x' }],
    ['select', { choices: Array.from({ length: 51 }, (_, index) => `c${String(index)}`) }],
  ] as const) await assert.rejects(addColumn('owner', 'dt_options', 'dc_bad', kind, options), { code: '23514' });
});

void test('guarded version updates allow one writer and deleting a column clears that key', async () => {
  await createTable('owner', 'dt_versions');
  await as('owner', (tx) => sql`insert into data_table_columns (tenant_id, table_id, id, name, kind, position)
    values (${tenantId}, 'dt_versions', 'dc_remove', 'Remove', 'text', 1),
           (${tenantId}, 'dt_versions', 'dc_keep', 'Keep', 'text', 2)`.execute(tx));
  await addRow('owner', 'dt_versions', 'drw_versions', { dc_remove: 'old', dc_keep: 'kept' });
  const update = (person: Person, value: string) => as(person, (tx) => sql<{ version: number }>`
    update data_table_rows set cells = jsonb_set(cells, '{dc_remove}', to_jsonb(${value}::text))
    where id = 'drw_versions' and version = 1 returning version`.execute(tx));
  const [first, second] = await Promise.all([update('owner', 'owner'), update('core', 'core')]);
  assert.deepEqual([...first.rows, ...second.rows], [{ version: 2 }]);
  await as('owner', (tx) => sql`delete from data_table_columns where id = 'dc_remove'`.execute(tx));
  const row = await as('owner', (tx) => sql`select cells, version from data_table_rows
    where id = 'drw_versions'`.execute(tx));
  assert.deepEqual(row.rows, [{ cells: { dc_keep: 'kept' }, version: 3 }]);
});

void test('column count, row count and row size are enforced by PostgreSQL', async () => {
  await createTable('owner', 'dt_capacity');
  const columns = (start: number, end: number) => as('owner', (tx) => sql`
    insert into data_table_columns (tenant_id, table_id, id, name, kind, position)
    select ${tenantId}, 'dt_capacity', 'dc_cap_' || n, 'Col ' || n, 'text', n
    from generate_series(${start}::int, ${end}::int) n`.execute(tx));
  const rows = (start: number, end: number) => as('owner', (tx) => sql`
    insert into data_table_rows (tenant_id, table_id, id, cells)
    select ${tenantId}, 'dt_capacity', 'drw_cap_' || n, '{}'::jsonb
    from generate_series(${start}::int, ${end}::int) n`.execute(tx));
  await columns(1, 30);
  await assert.rejects(columns(31, 31), { message: 'table_columns_full', code: '23514' });
  await assert.rejects(addRow('owner', 'dt_capacity', 'drw_large', { dc_cap_1: randomUUID().repeat(500) }), { code: '23514' });
  await rows(1, 5000);
  await assert.rejects(rows(5001, 5001), { message: 'table_full', code: '23514' });
});

void test('the table snapshot covers only the caller company', async () => {
  await createTable('owner', 'dt_snapshot');
  const snapshot = async (tenant: string) => (await withSystemTenant(admin, tenant, (tx) => sql<{ snapshot: unknown }>`
    select br_authz_data_table('dt_snapshot') as snapshot`.execute(tx))).rows[0]?.snapshot;
  assert.deepEqual(await snapshot(tenantId), { scope: 'tenant', channel_id: null, owner_id: userId('owner'), level: 'internal' });
  assert.equal(await snapshot(outsideTenant), null);
});

void test('a level change is sent to the permission service again', async () => {
  await createTable('owner', 'dt_resync', 'tenant', 'public');
  const pending = async () => (await sql`select version > synced_version as pending from authz_sync
    where tenant_id = ${tenantId} and object_type = 'data_table' and object_id = 'dt_resync'`.execute(admin)).rows;
  assert.equal(await sync.flush(tenantId, [{ type: 'data_table', id: 'dt_resync' }]), true);
  assert.deepEqual(await pending(), [{ pending: false }]);
  assert.equal(await changed('owner', sql`update data_tables set data_level = 'internal' where id = 'dt_resync'`), 1);
  assert.deepEqual(await pending(), [{ pending: true }]);
});

void test('only the sync role gets the table snapshot and knowledge gets no table access', async () => {
  await createTable('owner', 'dt_sync');
  const acl = await sql`select
    has_function_privilege('brain_ripple_sync', 'br_authz_data_table(text)', 'EXECUTE') as sync_snapshot,
    has_function_privilege('brain_ripple_app', 'br_authz_data_table(text)', 'EXECUTE') as app_snapshot,
    has_function_privilege('brain_ripple_knowledge', 'br_authz_data_table(text)', 'EXECUTE') as knowledge_snapshot,
    (select bool_or(has_table_privilege('brain_ripple_knowledge', relation, 'SELECT,INSERT,UPDATE,DELETE'))
       from unnest(array['data_tables','data_table_columns','data_table_rows']) as relations(relation)) as knowledge_tables`
    .execute(admin);
  assert.deepEqual(acl.rows, [{ sync_snapshot: true, app_snapshot: false, knowledge_snapshot: false, knowledge_tables: false }]);
  const state = () => sql`select version = synced_version + 1 as pending from authz_sync
    where tenant_id = ${tenantId} and object_type = 'data_table' and object_id = 'dt_sync'`.execute(admin);
  assert.deepEqual((await state()).rows, [{ pending: true }]);
  const object = { type: 'data_table', id: 'dt_sync' } as const;
  await fga.syncTenantTiers(tenantId, (Object.keys(tiers) as Person[]).map((person) => ({ user_id: userId(person), tier: tiers[person] })),
    await fga.syncFence(tenantId, 'tenant', tenantId));
  await fga.ensureStore(outsideTenant);
  assert.equal(await sync.flush(tenantId, [object]), true);
  assert.deepEqual((await state()).rows, [{ pending: false }]);
  const check = (person: Person, permission: 'read' | 'write', tenant = tenantId) =>
    fga.checkDataTable(tenant, userId(person), object.id, permission);
  assert.equal(await check('owner', 'write'), true);
  assert.equal(await check('peer', 'read'), true);
  assert.equal(await check('peer', 'write'), false);
  assert.equal(await check('guest', 'read'), false);
  assert.equal(await check('core', 'read', outsideTenant), false);
  await as('owner', (tx) => sql`update data_tables set archived = true where id = 'dt_sync'`.execute(tx));
  assert.deepEqual((await state()).rows, [{ pending: true }]);
  assert.equal(await sync.flush(tenantId, [object]), true);
  assert.equal(await check('owner', 'read'), false);
});
