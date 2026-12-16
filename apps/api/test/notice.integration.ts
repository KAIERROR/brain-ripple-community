import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { joinNoticeRequired, joinNoticeVersion, joinNoticeView } from '@brain-ripple/contracts/auth';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { noticeExempt, noticeGate } from '../src/notice.ts';
import type { NoticeOptions } from '../src/notice.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

async function fixture(names: string[], preaccept: string[] = []) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p24_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_s6p24_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-24 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-24 fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      await tx.insertInto('user').values({ id: ids[name], name, email: ids[name] + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: ids[name], role: 'member', createdAt: new Date() }).execute();
    }
  });
  const resolve = (request: Request) => {
    const who = request.headers.get('cookie');
    const userId = who ? ids[who] : undefined;
    return Promise.resolve(userId ? { tenantId, userId } : null);
  };
  const notice = { preaccepted: new Set(preaccept.map((name) => ids[name] + '@example.test')) } satisfies NoticeOptions;
  // As in the signed-in server (auth.ts): the gate in front of every route.
  const app = new Hono();
  app.use('/api/*', noticeGate(db, resolve, notice));
  app.route('/', createApp(db, resolve, audit, { notice }));
  async function call(who: string, path: string, body?: object, method = body ? 'POST' : 'GET') {
    const response = await app.request('/api' + path, {
      method, headers: { ...(who && { cookie: who }), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as unknown };
  }
  const rows = async () => (await sql<{ user_id: string; version: string }>`select user_id, version from notice_acceptances
    where tenant_id = ${tenantId} order by accepted_at`.execute(admin)).rows;
  return { tenantId, ids, call, rows };
}

void test('not accepted until 「我已了解」; accepting is recorded once with the version and is idempotent', async () => {
  const { ids, call, rows } = await fixture(['ann', 'ben']);
  const before = await call('ann', '/notice');
  assert.equal(before.status, 200);
  assert.deepEqual(joinNoticeView.parse(before.body), { version: joinNoticeVersion, accepted: false, accepted_at: null });

  const accepted = await call('ann', '/notice/acceptance', { version: joinNoticeVersion });
  assert.equal(accepted.status, 200);
  const view = joinNoticeView.parse(accepted.body);
  assert.equal(view.accepted, true);
  assert.ok(view.accepted_at);
  assert.equal(joinNoticeView.parse((await call('ann', '/notice/acceptance', { version: joinNoticeVersion })).body).accepted_at, view.accepted_at);
  assert.deepEqual(await rows(), [{ user_id: ids.ann, version: joinNoticeVersion }]);

  // Ben has not accepted: one person's acceptance is never another's.
  assert.equal(joinNoticeView.parse((await call('ben', '/notice')).body).accepted, false);
});

void test('an older version is refused (409) and a bad body is 400; nothing is written', async () => {
  const { call, rows } = await fixture(['ann']);
  assert.equal((await call('ann', '/notice/acceptance', { version: 'older' })).status, 409);
  assert.equal((await call('ann', '/notice/acceptance', { version: '' })).status, 400);
  assert.equal((await call('ann', '/notice/acceptance', { version: joinNoticeVersion, extra: 1 })).status, 400);
  assert.deepEqual(await rows(), []);
});

void test('an acceptance of an earlier version, or from an earlier membership, does not count', async () => {
  const { tenantId, ids, call } = await fixture(['ann']);
  await sql`insert into notice_acceptances (tenant_id, user_id, version, accepted_at)
    values (${tenantId}, ${ids.ann}, 'older-draft', now())`.execute(admin);
  assert.equal(joinNoticeView.parse((await call('ann', '/notice')).body).accepted, false);

  // Accepted, then removed and invited back: the new membership reads it again.
  await call('ann', '/notice/acceptance', { version: joinNoticeVersion });
  await sql`update "member" set "createdAt" = clock_timestamp() + interval '1 second' where "organizationId" = ${tenantId}
    and "userId" = ${ids.ann}`.execute(admin);
  assert.equal(joinNoticeView.parse((await call('ann', '/notice')).body).accepted, false);
});

void test('RLS: the app role sees and adds only the caller\'s own rows', async () => {
  const { tenantId, ids, call } = await fixture(['ann', 'ben']);
  await call('ann', '/notice/acceptance', { version: joinNoticeVersion });
  const seen = await db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${ids.ben}, true)`.execute(tx);
    return (await sql<{ user_id: string }>`select user_id from notice_acceptances`.execute(tx)).rows;
  });
  assert.deepEqual(seen, []);
  await assert.rejects(db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${ids.ben}, true)`.execute(tx);
    await sql`insert into notice_acceptances (tenant_id, user_id, version) values (${tenantId}, ${ids.ann}, ${joinNoticeVersion})`.execute(tx);
  }), /row-level security/);
});

void test('dev fixture: preaccepted emails count as accepted without a record; others still read it', async () => {
  const { call, rows } = await fixture(['ann', 'ben'], ['ann']);
  assert.deepEqual(joinNoticeView.parse((await call('ann', '/notice')).body), { version: joinNoticeVersion, accepted: true, accepted_at: null });
  assert.equal(joinNoticeView.parse((await call('ben', '/notice')).body).accepted, false);
  assert.deepEqual(await rows(), []);
});


const gated = (response: { status: number; body: unknown }) => response.status === 403
  && (response.body as { error?: { code?: string } } | null)?.error?.code === joinNoticeRequired;
// One write of each method, on routes that exist (the gate answers before the route does).
const writes: [string, string, object][] = [
  ['POST', '/channels', { name: 'gate', visibility: 'public', member_ids: [] }],
  ['PUT', '/members/usr_nobody/tier', { tier: 'inner' }],
  ['PATCH', '/agents/agt_nobody', { name: 'x' }],
  ['DELETE', '/members/usr_nobody', {}],
];

void test('gate: before 「我已了解」 every write is 403 NOTICE_REQUIRED; reads and the notice itself are not', async () => {
  const { call } = await fixture(['ann']);
  for (const [method, path, body] of writes) {
    const answer = await call('ann', path, method === 'DELETE' ? undefined : body, method);
    assert.ok(gated(answer), method + ' ' + path + ' → ' + String(answer.status));
  }
  // Reads stay open; a Bridge-token route and a request without a session are not this gate's.
  assert.equal((await call('ann', '/notice')).status, 200);
  assert.equal(gated(await call('ann', '/channels')), false);
  assert.equal(gated(await call('ann', '/bridge/claim', {})), false);
  assert.equal(gated(await call('', '/channels', writes[0][2])), false);
  // Accepting is let through, and afterwards writes reach their routes.
  assert.equal((await call('ann', '/notice/acceptance', { version: joinNoticeVersion })).status, 200);
  for (const [method, path, body] of writes) {
    assert.equal(gated(await call('ann', path, method === 'DELETE' ? undefined : body, method)), false, method + ' ' + path);
  }
});

void test('gate: a new version closes writes again until it is accepted', async () => {
  const { tenantId, ids, call } = await fixture(['ann']);
  await sql`insert into notice_acceptances (tenant_id, user_id, version) values (${tenantId}, ${ids.ann}, 'older-draft')`.execute(admin);
  assert.ok(gated(await call('ann', '/channels', writes[0][2])));
  await call('ann', '/notice/acceptance', { version: joinNoticeVersion });
  assert.equal(gated(await call('ann', '/channels', writes[0][2])), false);
});

void test('gate: the dev fixture people (preaccepted) are never stopped', async () => {
  const { call } = await fixture(['ann', 'ben'], ['ann']);
  assert.equal(gated(await call('ann', '/channels', writes[0][2])), false);
  assert.ok(gated(await call('ben', '/channels', writes[0][2])));
});

void test('gate: exempt routes (notice, sign-in and sign-out, accepting an invitation, Bridge tokens, webhooks, reads)', () => {
  for (const [method, path] of ([['POST', '/api/notice/acceptance'], ['POST', '/api/auth/sign-out'],
    ['POST', '/api/auth/sign-in/social'], ['POST', '/api/invitations/inv_abc/accept'], ['POST', '/api/bridge/claim'],
    ['POST', '/api/bridge/kb/claim'], ['POST', '/api/hooks/sch_x'], ['GET', '/api/me'], ['GET', '/api/members']] as const)) {
    assert.equal(noticeExempt(method, path), true, method + ' ' + path);
  }
  for (const [method, path] of ([['POST', '/api/invitations'], ['DELETE', '/api/invitations/inv_abc'],
    ['POST', '/api/bridges'], ['POST', '/api/drive/link'], ['POST', '/api/invitations/inv_abc/accept/x'], ['PUT', '/api/notice']] as const)) {
    assert.equal(noticeExempt(method, path), false, method + ' ' + path);
  }
});
