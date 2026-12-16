import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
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

type Tier = 'core' | 'inner' | 'outer' | 'guest';

// A company with these people. The first core person becomes the workspace admin (049's br_first_core_admin);
// noAdmin clears it afterwards, as in a company created before 049's backfill found one.
async function fixture(tiers: Record<string, Tier>, options: { noAdmin?: boolean } = {}) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p104_' + suffix;
  const ids = Object.fromEntries(['outsider', ...Object.keys(tiers)].map((name) => [name, 'usr_s6p104_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-104 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-104 fixture', ${tenantId}, now())`
      .execute(tx);
    await tx.insertInto('user').values({ id: ids.outsider, name: 'outsider', email: ids.outsider + '@example.test', emailVerified: true })
      .execute();
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
    if (options.noAdmin) await sql`update tenant_settings set admin_user_id = null where tenant_id = ${tenantId}`.execute(tx);
  });
  const as = <T>(who: string, operation: Parameters<typeof withSession<T>>[2]) =>
    withSession(db, { tenantId, userId: ids[who] }, operation);
  async function row(who: string) {
    return (await sql<{ tier: Tier; updated_by: string | null; updated_at: Date }>`select tier, updated_by, updated_at
      from member_tiers where tenant_id = ${tenantId} and user_id = ${ids[who]}`.execute(admin)).rows.at(0);
  }
  async function workspaceAdmin() {
    return (await sql<{ admin_user_id: string | null }>`select admin_user_id from tenant_settings
      where tenant_id = ${tenantId}`.execute(admin)).rows.at(0)?.admin_user_id ?? null;
  }
  async function restoreAdmin(who: string) {
    await sql`update tenant_settings set admin_user_id = ${ids[who]} where tenant_id = ${tenantId}`.execute(admin);
  }
  return { tenantId, ids, as, row, workspaceAdmin, restoreAdmin };
}

// The database's clock, so a stamp is compared with the same clock that wrote it (no drift between Node and Postgres).
async function dbClock() {
  return (await sql<{ t: Date }>`select clock_timestamp() as t`.execute(admin)).rows[0].t.getTime();
}

type Conn = Parameters<Parameters<ReturnType<typeof admin.connection>['execute']>[0]>[0];

// Runs `operation` as a role that exists only inside a rolled-back transaction on the admin connection. ownsTable makes
// the role the table's owner; a role that neither owns the table nor is a superuser gets the app's column grants.
// signedIn sets app.user_id for br_user() (empty: no signed-in user, the system context).
async function inTempRole<T>(
  role: { superuser: boolean; ownsTable: boolean; signedIn?: string },
  operation: (conn: Conn) => Promise<T>,
) {
  const name = 'br_s6p104_' + randomUUID().slice(0, 8);
  return admin.connection().execute(async (conn) => {
    await sql`begin`.execute(conn);
    try {
      // BYPASSRLS: member_tiers forces row security on its owner too; the stamp, not a policy, is under test.
      await sql.raw(`create role ${name} nologin ${role.superuser ? 'superuser' : 'nosuperuser bypassrls'}`).execute(conn);
      if (role.ownsTable) await sql.raw(`alter table member_tiers owner to ${name}`).execute(conn);
      else if (!role.superuser) {
        await sql.raw(`grant select, update (tier, updated_by, updated_at) on member_tiers to ${name}`).execute(conn);
      }
      await sql`select set_config('app.user_id', ${role.signedIn ?? ''}, true)`.execute(conn);
      await sql.raw(`set local role ${name}`).execute(conn);
      return await operation(conn);
    } finally {
      await sql`rollback`.execute(conn);
    }
  });
}

// Writes a back-dated updated_at for `who` as such a role and returns the updated_at that role's write left.
async function backDateAs(f: Awaited<ReturnType<typeof fixture>>, who: string, role: { superuser: boolean; ownsTable: boolean }) {
  return inTempRole(role, async (conn) => {
    await sql`update member_tiers set updated_at = now() - interval '30 days'
      where tenant_id = ${f.tenantId} and user_id = ${f.ids[who]}`.execute(conn);
    return (await sql<{ updated_at: Date }>`select updated_at from member_tiers
      where tenant_id = ${f.tenantId} and user_id = ${f.ids[who]}`.execute(conn)).rows[0].updated_at.getTime();
  });
}

// The column grant refuses ("permission denied for table member_tiers"). An RLS refusal has the same code 42501 but
// says "violates row-level security policy", so the message is checked too: the policy alone must not pass these.
function permissionDenied(error: unknown) {
  const { code, message } = error as { code?: string; message?: string };
  return code === '42501' && (message ?? '').includes('permission denied for table member_tiers');
}

void test('the workspace admin still changes another person\'s tier and updated_by (the API\'s write)', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  await f.as('alice', (tx) => sql`update member_tiers set tier = 'outer', updated_by = ${f.ids.alice}, updated_at = clock_timestamp()
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx));
  const bob = await f.row('bob');
  assert.equal(bob?.tier, 'outer');
  assert.equal(bob.updated_by, f.ids.alice);
});

void test('the app cannot re-point a tier row at another person (user_id)', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  await assert.rejects(
    f.as('alice', (tx) => sql`update member_tiers set user_id = ${f.ids.outsider}
      where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx)),
    permissionDenied,
  );
  assert.equal((await f.row('bob'))?.tier, 'inner');
  assert.equal(await f.row('outsider'), undefined);
});

void test('the app cannot move a tier row to another company (tenant_id)', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const other = await fixture({ carol: 'core' });
  await assert.rejects(
    f.as('alice', (tx) => sql`update member_tiers set tenant_id = ${other.tenantId}
      where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx)),
    permissionDenied,
  );
  assert.equal((await f.row('bob'))?.tier, 'inner');
});

void test('point 16: in a company with no admin, a core member cannot re-point a row and so cannot name an outsider admin',
  async () => {
    const f = await fixture({ alice: 'core', bob: 'inner' }, { noAdmin: true });
    try {
      assert.equal(await f.workspaceAdmin(), null);
      // Control: with no admin, a core member may still change a non-core row's tier (tier_change).
      await f.as('alice', (tx) => sql`update member_tiers set tier = 'outer' where tenant_id = ${f.tenantId}
        and user_id = ${f.ids.bob}`.execute(tx));
      assert.equal((await f.row('bob'))?.tier, 'outer');
      await assert.rejects(
        f.as('alice', (tx) => sql`update member_tiers set user_id = ${f.ids.outsider}, tier = 'core'
          where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx)),
        permissionDenied,
      );
      await assert.rejects(
        f.as('alice', (tx) => sql`update member_tiers set user_id = ${f.ids.outsider}
          where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx)),
        permissionDenied,
      );
      assert.equal(await f.workspaceAdmin(), null);
      assert.equal(await f.row('outsider'), undefined);
    } finally {
      await f.restoreAdmin('alice');
    }
  });

// The INSERT side of point 16 is 049's tier_add (a core row needs the workspace admin), not 075; kept here so the
// whole point stays in one place.
void test('point 16, insert side: in a company with no admin, a core member cannot add an outsider as core', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' }, { noAdmin: true });
  try {
    await assert.rejects(
      f.as('alice', (tx) => sql`insert into member_tiers (tenant_id, user_id, tier)
        values (${f.tenantId}, ${f.ids.outsider}, 'core')`.execute(tx)),
      (error: unknown) => {
        const { code, message } = error as { code?: string; message?: string };
        return code === '42501' && (message ?? '').includes('row-level security policy for table "member_tiers"');
      },
    );
    assert.equal(await f.workspaceAdmin(), null);
    assert.equal(await f.row('outsider'), undefined);
  } finally {
    await f.restoreAdmin('alice');
  }
});

void test('an update by the app gets the database\'s time, whatever updated_at it sends', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', dan: 'inner' });
  const before = await dbClock();
  await f.as('alice', (tx) => sql`update member_tiers set tier = 'outer', updated_at = now() - interval '30 days'
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx));
  await f.as('alice', (tx) => sql`update member_tiers set tier = 'outer', updated_at = now() + interval '30 days'
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.dan}`.execute(tx));
  const after = await dbClock();
  for (const who of ['bob', 'dan']) {
    const stamped = (await f.row(who))?.updated_at.getTime() ?? 0;
    assert.ok(stamped >= before && stamped <= after, `${who}: updated_at ${new Date(stamped).toISOString()}`);
  }
  // Touching only updated_at does not back-date either.
  await f.as('alice', (tx) => sql`update member_tiers set updated_at = now() - interval '30 days'
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx));
  assert.ok(((await f.row('bob'))?.updated_at.getTime() ?? 0) >= before);
});

void test('the stamp is the time of the write, not the transaction start (clock_timestamp, not now)', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const { stamped, started } = await f.as('alice', async (tx) => {
    await sql`select pg_sleep(1)`.execute(tx);
    await sql`update member_tiers set tier = 'outer' where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx);
    return (await sql<{ stamped: Date; started: Date }>`select updated_at as stamped, now() as started from member_tiers
      where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx)).rows[0];
  });
  assert.ok(stamped.getTime() - started.getTime() >= 900,
    `updated_at ${stamped.toISOString()} is the transaction start ${started.toISOString()}`);
});

void test('an insert by the app gets the database\'s time as well', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  await sql`delete from member_tiers where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(admin);
  const before = await dbClock();
  await f.as('alice', (tx) => sql`insert into member_tiers (tenant_id, user_id, tier, updated_at)
    values (${f.tenantId}, ${f.ids.bob}, 'inner', now() - interval '30 days')`.execute(tx));
  const bob = await f.row('bob');
  assert.equal(bob?.tier, 'inner');
  assert.ok(bob.updated_at.getTime() >= before, `updated_at ${bob.updated_at.toISOString()}`);
});

void test('the table owner keeps the updated_at it writes (migrations, SECURITY DEFINER functions, test fixtures)', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const bob = (await f.row('bob'))?.updated_at.getTime() ?? 0;
  assert.ok(await dbClock() - bob > 9 * 86_400_000, `fixture's back-dated updated_at was replaced: ${new Date(bob).toISOString()}`);
});

// The two exemptions one at a time (the fixtures' admin connection is both superuser and owner).
void test('a table owner that is not a superuser keeps the updated_at it writes', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const kept = await backDateAs(f, 'bob', { superuser: false, ownsTable: true });
  assert.ok(await dbClock() - kept > 29 * 86_400_000, `owner's back-dated updated_at was replaced: ${new Date(kept).toISOString()}`);
});

void test('a superuser that does not own the table keeps the updated_at it writes', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const kept = await backDateAs(f, 'bob', { superuser: true, ownsTable: false });
  assert.ok(await dbClock() - kept > 29 * 86_400_000, `superuser's back-dated updated_at was replaced: ${new Date(kept).toISOString()}`);
});

void test('an app write that names someone else in updated_by is recorded as the signed-in user', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner', dan: 'inner' });
  await f.as('alice', (tx) => sql`update member_tiers set tier = 'outer', updated_by = ${f.ids.dan}
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx));
  assert.equal((await f.row('bob'))?.updated_by, f.ids.alice);
  // Touching only updated_by is stamped too.
  await f.as('alice', (tx) => sql`update member_tiers set updated_by = ${f.ids.dan}
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(tx));
  assert.equal((await f.row('bob'))?.updated_by, f.ids.alice);
  // And an insert.
  await sql`delete from member_tiers where tenant_id = ${f.tenantId} and user_id = ${f.ids.carol}`.execute(admin);
  await f.as('alice', (tx) => sql`insert into member_tiers (tenant_id, user_id, tier, updated_by)
    values (${f.tenantId}, ${f.ids.carol}, 'inner', ${f.ids.dan})`.execute(tx));
  assert.equal((await f.row('carol'))?.updated_by, f.ids.alice);
});

// The app role cannot write member_tiers with no signed-in user (tier_change and tier_add need br_is_admin()), so a
// role with the app's grants and no row security stands in for a future system-context writer.
void test('with no signed-in user (system context), the updated_by the app writes is kept', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', dan: 'inner' });
  const before = await dbClock();
  const written = await inTempRole({ superuser: false, ownsTable: false }, async (conn) => {
    await sql`update member_tiers set updated_by = ${f.ids.dan}, updated_at = now() - interval '30 days'
      where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(conn);
    return (await sql<{ updated_by: string | null; updated_at: Date }>`select updated_by, updated_at from member_tiers
      where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(conn)).rows[0];
  });
  assert.equal(written.updated_by, f.ids.dan);
  // Control: the role is one the trigger stamps (updated_at is the database's time), so only br_user() kept updated_by.
  assert.ok(written.updated_at.getTime() >= before, `updated_at ${written.updated_at.toISOString()}`);
  // Control: the same role with a signed-in user is stamped.
  const signedIn = await inTempRole({ superuser: false, ownsTable: false, signedIn: f.ids.alice }, async (conn) => {
    await sql`update member_tiers set updated_by = ${f.ids.dan}
      where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(conn);
    return (await sql<{ updated_by: string | null }>`select updated_by from member_tiers
      where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(conn)).rows[0].updated_by;
  });
  assert.equal(signedIn, f.ids.alice);
});
