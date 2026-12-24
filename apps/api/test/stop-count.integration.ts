import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { RawNode, sql } from 'kysely';
import type { KyselyPlugin } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { finalTaskStatuses, stopCount, stopResult, taskStatus } from '@brain-ripple/contracts/a2a';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new AuthzSync(db, memoryAuthz());

const run = randomUUID().slice(0, 8);
const tenantId = 'tnt_count_' + run;
const otherTenantId = 'tnt_count_other_' + run;
const person = (name: string, tenant = tenantId): DbSession => ({ tenantId: tenant, userId: 'usr_count_' + name + '_' + run });
const people = {
  core: person('core'), inner: person('inner'), outer: person('outer'),
  otherCore: person('other_core', otherTenantId),
};
type Person = keyof typeof people;
const sessions = new Map<string, DbSession>(Object.entries(people));
const tiers: Record<Person, string> = { core: 'core', inner: 'inner', outer: 'outer', otherCore: 'core' };

const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const appOn = (database: typeof db) => createApp(database,
  (request) => Promise.resolve(sessions.get(request.headers.get('cookie') ?? '') ?? null),
  audit, { authzSync: sync, rateLimits: relaxed(), bridgeTokenPepper: 'stop-count-' + run });
const app = appOn(db);

const readCount = async (who: Person) => {
  const response = await app.request('/api/stop/count', { headers: { cookie: who } });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<unknown>;
};

/** One task asked by `who` of their own staff agent, in this status. */
async function addTask(who: Person, status: string) {
  const { tenantId: tenant, userId } = people[who];
  const key = randomUUID();
  await admin.transaction().execute(async (tx) => {
    const agentId = (await sql<{ id: string }>`select id from agents where tenant_id = ${tenant} and owner_id = ${userId}
      and kind = 'staff'`.execute(tx)).rows.at(0)?.id;
    assert.ok(agentId);
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + key}, ${tenant}, ${userId}, ${agentId}, 1, ${JSON.stringify({
        task: { title: '整理', instructions: '整理', expected_output: '' }, entry: { kind: 'dm' },
        context: { message_ids: [], source_ids: [] }, hop: 1, request_id: 'req_' + key,
      })}::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${'tsk_' + key}, ${tenant}, ${'hnd_' + key}, ${agentId}, ${userId}, ${status}, 'bridge', 'internal', ${'req_' + key})`
      .execute(tx);
  });
  return 'tsk_' + key;
}

before(async () => {
  for (const tenant of [tenantId, otherTenantId]) {
    await admin.transaction().execute(async (tx) => {
      await sql`insert into tenants (id, name) values (${tenant}, 'Stop count fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenant}, 'Stop count fixture', ${tenant}, now())`
        .execute(tx);
      for (const who of Object.keys(people) as Person[]) {
        const { tenantId: home, userId } = people[who];
        if (home !== tenant) continue;
        await tx.insertInto('user').values({ id: userId, name: userId, email: userId + '@example.test', emailVerified: true }).execute();
        await tx.insertInto('member').values({
          id: randomUUID(), organizationId: tenant, userId, role: tiers[who] === 'core' ? 'admin' : 'member', createdAt: new Date(),
        }).execute();
        await sql`update member_tiers set tier = ${tiers[who]} where tenant_id = ${tenant} and user_id = ${userId}`.execute(tx);
      }
    });
    const scope = { type: 'tenant', id: tenant } as const;
    await sync.markPendingCommitted(tenant, scope);
    assert.equal(await sync.flush(tenant, [scope]), true);
  }
  for (const session of Object.values(people)) {
    await withSession(db, session, (tx) => sql`select br_create_staff(${session.tenantId}, ${session.userId})`.execute(tx));
  }
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

void test('the count is the number of tasks a tenant-wide stop then stops, in every status and for every asker', async () => {
  assert.deepEqual(await readCount('core'), { count: 0 });
  const open: string[] = [];
  for (const who of ['inner', 'outer'] as const) {
    for (const status of taskStatus.options) {
      const id = await addTask(who, status);
      if (!finalTaskStatuses.includes(status)) open.push(id);
    }
  }
  await addTask('otherCore', 'running');

  // One number and nothing else: no task, person, agent or status.
  assert.deepEqual(await readCount('core'), { count: open.length });
  assert.deepEqual(await readCount('otherCore'), { count: 1 });

  const stop = await app.request('/api/stop', {
    method: 'POST', headers: { cookie: 'core', 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'tenant' }),
  });
  assert.equal(stop.status, 200, await stop.clone().text());
  assert.deepEqual(stopResult.parse(await stop.json()).stopped_task_ids.sort(), open.sort());
  assert.deepEqual(await readCount('core'), { count: 0 });
  assert.deepEqual(await readCount('otherCore'), { count: 1 });
});

void test('outside the core tier the count is refused, by the route and by the database', async () => {
  await addTask('inner', 'running');
  for (const who of ['inner', 'outer'] as const) {
    const refused = await app.request('/api/stop/count', { headers: { cookie: who } });
    assert.equal(refused.status, 403);
    assert.equal('count' in (await refused.json() as object), false);
    await assert.rejects(withSession(db, people[who], (tx) => sql`select br_count_open_tasks()`.execute(tx)),
      { code: '42501', message: /core tier required/ });
  }
  assert.equal((await app.request('/api/stop/count')).status, 401);
});

void test('outside the core tier the database refuses the tenant-wide stop, and no task stops', async () => {
  const id = await addTask('inner', 'running');
  for (const who of ['inner', 'outer'] as const) {
    await assert.rejects(withSession(db, people[who], (tx) => sql`select * from br_stop_tenant()`.execute(tx)),
      { code: '42501', message: /tenant admin required/ });
  }
  const task = await sql<{ status: string }>`select status from agent_tasks where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  assert.deepEqual(task.rows, [{ status: 'running' }]);
});

void test('a count that cannot be read is an error, never 0', async () => {
  // The database answers the count query with no row; every other query is untouched.
  const counting = new WeakSet<object>();
  const losesCount: KyselyPlugin = {
    transformQuery: ({ node, queryId }) => {
      if (RawNode.is(node) && node.sqlFragments.some((part) => part.includes('br_count_open_tasks'))) counting.add(queryId);
      return node;
    },
    transformResult: ({ queryId, result }) => Promise.resolve(counting.has(queryId) ? { ...result, rows: [] } : result),
  };
  const response = await appOn(db.withPlugin(losesCount)).request('/api/stop/count', { headers: { cookie: 'core' } });
  assert.equal(response.status, 500);
  assert.equal('count' in (await response.json() as object), false);
  assert.equal(stopCount.safeParse({ count: -1 }).success, false);
  assert.equal(stopCount.safeParse({ count: 1, task_ids: [] }).success, false);
});

void test('either stop ends exactly the tasks in the open statuses the count uses, no more and no fewer', async () => {
  const statuses = (await sql<{ open: string[] }>`select br_open_task_statuses() as open`.execute(admin)).rows.at(0)?.open ?? [];
  assert.ok(statuses.length > 0);
  for (const scope of ['mine', 'tenant'] as const) {
    const made: string[] = [];
    const open: string[] = [];
    for (const status of taskStatus.options) {
      const id = await addTask('core', status);
      made.push(id);
      if (statuses.includes(status)) open.push(id);
    }
    const stop = await app.request('/api/stop', {
      method: 'POST', headers: { cookie: 'core', 'content-type': 'application/json' }, body: JSON.stringify({ scope }),
    });
    assert.equal(stop.status, 200, await stop.clone().text());
    const stopped = stopResult.parse(await stop.json()).stopped_task_ids.filter((id) => made.includes(id));
    assert.deepEqual(stopped.sort(), open.sort(), scope);
  }
});
