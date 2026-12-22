// How long a rebuild of a workspace with many documents takes, and when its company permissions answer again. It prints
// the numbers and has no limit for them: they depend on the machine. REBUILD_DOCUMENTS sets how many documents.
// Fake people; nothing leaves the local services.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { AuthzUnavailable, memoryAuthz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const authz = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz();
const sync = new TestAuthzSync(db, authz, () => undefined, { retry: { off: 'only the rebuild that is timed may push' } });
const documents = Number(process.env.REBUILD_DOCUMENTS ?? 200);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

const newId = (prefix: string) => prefix + '_' + randomUUID().replaceAll('-', '').slice(0, 24);

/** A workspace with one member of the inner tier and a company-wide space that holds the documents. */
async function workspace() {
  const tenantId = newId('tnt');
  const userId = newId('usr');
  await sql`insert into tenants (id, name) values (${tenantId}, 'rebuild fixture')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'rebuild fixture', ${tenantId}, now())`.execute(admin);
  await admin.insertInto('user').values({ id: userId, name: userId, email: userId + '@example.test', emailVerified: true }).execute();
  await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId, role: 'member', createdAt: new Date() }).execute();
  await sql`update member_tiers set tier = 'inner' where tenant_id = ${tenantId} and user_id = ${userId}`.execute(admin);
  const source = newId('kbs');
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
    values (${source}, ${tenantId}, 'rebuild', 'fixture/vault', 'main', ${userId}, 60, ${userId})`.execute(admin);
  const space = newId('ksp');
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, awaiting_setup)
    values (${space}, ${tenantId}, ${source}, 'rebuild', 'tenant', true)`.execute(admin);
  await openSpaces(admin, tenantId, [space]);
  const ids = Array.from({ length: documents }, () => newId('kbd'));
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
    select id, ${tenantId}, ${source}, ${space}, id || '.md', 'rebuild', '假資料', 'internal', 'internal', ${'0'.repeat(40)}
    from unnest(${ids}::text[]) as id`.execute(admin);
  await withSystemTenant(db, tenantId, (tx) => sync.markPending(tx, tenantId, [
    { type: 'tenant', id: tenantId }, { type: 'kb_space', id: space }, ...ids.map((id) => ({ type: 'kb_doc' as const, id })),
  ]));
  return { tenantId, userId, ids };
}

void test('the time of a rebuild with many documents is printed', async (t) => {
  assert.ok(Number.isInteger(documents) && documents > 0, 'REBUILD_DOCUMENTS is a whole number above 0');
  const session = await workspace();
  const { tenantId, userId, ids } = session;
  /** Waits for the first answer of a company permission; while the company itself is not confirmed there is none. */
  const answers = async () => {
    for (;;) {
      try {
        return await withSession(db, session, (tx) => sync.check(tx, session, 'read_confidential'));
      } catch (error) {
        if (!(error instanceof AuthzUnavailable)) throw error;
        await new Promise((resolve) => { setTimeout(resolve, 5); });
      }
    }
  };
  for (const what of ['empty permission store', 'restart with nothing changed']) {
    // Pending before the clock starts: an answer from before the rebuild cannot be taken for one of its own.
    await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
    let rounds = 1;
    const start = performance.now();
    const since = () => Math.round(performance.now() - start);
    const [total, usable] = await Promise.all([
      (async () => {
        // A push that fails on a busy machine ends the round; the next round goes on, as it does in the service.
        let isDone = await sync.rebuild(tenantId);
        for (; !isDone && rounds < 20; rounds += 1) isDone = await sync.reconcile(tenantId);
        assert.equal(isDone, true, 'every object is confirmed');
        return since();
      })(),
      answers().then((allowed) => { assert.equal(allowed, true); return since(); }),
    ]);
    t.diagnostic(`rebuild (${what}; ${fgaUrl ? 'OpenFGA' : 'in memory'}): ${String(documents)} documents, total ${String(total)} ms, `
      + `company permissions answer after ${String(usable)} ms, rounds ${String(rounds)}`);
  }
  const inOrder = [...ids].sort();
  for (const id of [inOrder.at(0), inOrder.at(-1)]) {
    assert.ok(id);
    assert.equal(await authz.canReadKbDoc(tenantId, userId, id), true, 'the first and the last document are readable afterwards');
  }
});
