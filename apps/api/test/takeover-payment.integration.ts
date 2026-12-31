import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { approvalList, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, eventsResponse } from '@brain-ripple/contracts/bridge';
import { bridgeTakeoverState, paymentVerifyResponse, takeoverCard, takeoverList } from '@brain-ripple/contracts/takeover-payment';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('Run locally or in CI, or set DATABASE_SYNC_URL');
const server = openDb(adminUrl); // only to create and drop the scratch database
const scratch = 'br_wo71a_' + randomUUID().replaceAll('-', '').slice(0, 12);
const inScratch = (value: string) => {
  const next = new URL(value);
  next.pathname = '/' + scratch;
  return next.toString();
};
let db: ReturnType<typeof openDb>;
let admin: ReturnType<typeof openDb>;
let syncDb: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_wo71a_' + suffix;
const otherTenant = 'tnt_wo71b_' + suffix;
const alice = 'usr_wo71a_alice_' + suffix;
const carol = 'usr_wo71a_carol_' + suffix;
// Dave is in another company only.
const dave = 'usr_wo71a_dave_' + suffix;
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const sessions: Record<string, { tenantId: string; userId: string }> = {
  alice: { tenantId, userId: alice }, carol: { tenantId, userId: carol }, dave: { tenantId: otherTenant, userId: dave },
};
const company = [{ engine: 'claude' as const, account: 'company', models: ['sonnet'] }];
const send = (path: string, body: object, who = 'alice') => app.request('/api' + path, {
  method: 'POST', headers: { cookie: who, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const call = async (path: string, body: object, status = 201, who = 'alice') => {
  const response = await send(path, body, who);
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<unknown>;
};
const bridge = (path: string, body?: object, bearer = token) => app.request('/api/bridge' + path, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: 'Bearer ' + bearer, ...(body !== undefined && { 'content-type': 'application/json' }) },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});
let token = '';
let bridgeId = '';
let carolToken = '';
let carolBridgeId = '';
let agentId = '';

const shop = 'https://shop.example.test';
const pay = 'https://pay.example.test';
const checkout = (total = 12_500) => ({
  type: 'payment_request', merchant_origin: shop, payment_origins: [pay],
  items: [{ name: '假資料：測試咖啡豆', quantity: 1 }], currency: 'TWD', subtotal: total - 500, shipping: 500, tax: 0, total,
  agent_note: '我在結帳頁，總額如上。',
});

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
  const sync = new AuthzSync(db, memoryAuthz(), undefined, { syncDb });
  app = createApp(db, (request) => Promise.resolve(sessions[request.headers.get('cookie') ?? ''] ?? null),
    audit, { authzSync: sync, rateLimits: relaxed(), bridgeTokenPepper: 'wo71a-' + suffix });
  await admin.transaction().execute(async (tx) => {
    for (const [id, name] of [[tenantId, 'WO-71a fixture'], [otherTenant, 'WO-71a other company']]) {
      await sql`insert into tenants (id, name) values (${id}, ${name})`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${id}, ${name}, ${id}, now())`.execute(tx);
    }
    for (const [user, tenant, role, tier] of [[alice, tenantId, 'admin', 'core'], [carol, tenantId, 'member', 'inner'],
      [dave, otherTenant, 'admin', 'core']]) {
      await tx.insertInto('user').values({ id: user, name: user, email: user + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenant, userId: user, role, createdAt: new Date() })
        .execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenant} and user_id = ${user}`.execute(tx);
    }
  });
  for (const [user, tenant] of [[alice, tenantId], [carol, tenantId], [dave, otherTenant]]) {
    await withSession(db, { tenantId: tenant, userId: user }, (tx) => sql`select br_create_staff(${tenant}, ${user})`.execute(tx));
  }
  for (const id of [tenantId, otherTenant]) {
    const tenant = { type: 'tenant', id } as const;
    await sync.markPendingCommitted(id, tenant);
    assert.equal(await sync.flush(id, [tenant]), true);
  }
  agentId = agentDetail.parse(await call('/agents', {
    kind: 'personal', name: '採購助理', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '買東西', skills: [], examples: [] },
  })).id;
  const paired = bridgePairResult.parse(await call('/bridges', { device_name: 'WO-71a 筆電' }));
  token = paired.token;
  bridgeId = paired.bridge.id;
  assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [] })).status, 200);
  const carolPaired = bridgePairResult.parse(await call('/bridges', { device_name: 'WO-71a 卡蘿筆電' }, 201, 'carol'));
  carolToken = carolPaired.token;
  carolBridgeId = carolPaired.bridge.id;
  assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [] }, carolToken)).status, 200);
});

after(async () => {
  await Promise.all([db.destroy(), admin.destroy(), syncDb.destroy()]);
  await sql.raw('drop database if exists ' + scratch + ' with (force)').execute(server);
  await server.destroy();
});

afterEach(async () => {
  for (const who of ['alice', 'carol']) {
    const { items } = takeoverList.parse(await (await app.request('/api/takeovers', { headers: { cookie: who } })).json());
    for (const card of items.filter((item) => item.state === 'waiting')) await send('/takeovers/' + card.id, { result: 'cancel' }, who);
  }
});

/** A task of Alice's that her Bridge is running. */
async function runningTask(origin: 'person' | 'schedule' = 'person') {
  const asked = staffRequestResult.parse(await call('/staff/requests', {
    body: '@[採購助理](' + agentId + ') 幫我買咖啡豆（假資料） ' + randomUUID().slice(0, 6), action_level: 'A3',
  }));
  const task = asked.tasks[0]?.id;
  assert.ok(task, 'the mention started a task');
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${bridgeId}, origin = ${origin},
    lease_until = now() + interval '30 seconds' where tenant_id = ${tenantId} and id = ${task}`.execute(admin);
  return task;
}

async function events(task: string, list: object[], bearer = token) {
  const response = await bridge('/tasks/' + task + '/events', { events: list }, bearer);
  assert.equal(response.status, 200, await response.clone().text());
  return eventsResponse.parse(await response.json()).results;
}

async function paymentCard(total?: number) {
  const task = await runningTask();
  const [result] = await events(task, [checkout(total)]);
  assert.equal(result.outcome, 'pending', JSON.stringify(result));
  assert.ok(result.approval_id);
  return { task, card: result.approval_id };
}

const verify = async (body: object, bearer = token) => {
  const response = await bridge('/payments/verify', body, bearer);
  return { status: response.status, body: response.status === 200 ? paymentVerifyResponse.parse(await response.json()) : null };
};
const page = (card: string, step: 'fill_card' | 'submit', over: object = {}) => ({
  approval_id: card, step, top_origin: shop, frame_origin: pay, total: 12_500, currency: 'TWD', ...over,
});
const row = async (card: string) => (await sql<{ status: string; consumed_at: Date | null; expires_at: Date; decided_at: Date | null }>`
  select status, consumed_at, expires_at, decided_at from approvals where id = ${card}`.execute(admin)).rows[0];
const records = async (objectId: string) => (await sql<{ action: string; metadata: Record<string, unknown> }>`
  select action, metadata from audit_records where tenant_id = ${tenantId} and object_id = ${objectId} order by seq`
  .execute(admin)).rows;

void test('an order that cannot fit on its approval card stays unapproved', async () => {
  const task = await runningTask();
  const items = Array.from({ length: 25 }, () => ({ name: '假資料'.repeat(60), quantity: 1 }));
  const [result] = await events(task, [{ ...checkout(), items }]);
  assert.equal(result.outcome, 'denied');
  assert.equal(result.approval_id, undefined);
});

void test('a payment approval stays pending when asked to keep it as a draft', async () => {
  const { card } = await paymentCard();
  assert.equal((await send('/approvals/' + card, { decision: 'keep_draft' })).status, 409);
  assert.equal((await row(card)).status, 'pending');
});

void test('a payment card says it is one when a hidden Agent named as its action is in the name of an item', async () => {
  const hidden = agentDetail.parse(await call('/agents', {
    kind: 'personal', name: 'checkout', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '卡蘿自己的', skills: [], examples: [] },
  }, 201, 'carol')).id;
  const task = await runningTask();
  const [result] = await events(task, [{ ...checkout(), items: [{ name: '咖啡豆，轉交 ' + hidden, quantity: 1 }] }]);
  assert.equal(result.outcome, 'pending', JSON.stringify(result));
  const { items } = approvalList.parse(await (await app.request('/api/approvals', { headers: { cookie: 'alice' } })).json());
  const card = items.find((item) => item.id === result.approval_id);
  assert.ok(card);
  assert.equal(card.action, 'payment.checkout');
  assert.ok(card.detail.includes('品項：咖啡豆，轉交 @Agent × 1\n'), card.detail);
});

void test('only the asker, a person on screen, approves a payment card; an Agent\'s Bridge token cannot', async () => {
  const { card } = await paymentCard();
  // The Agent reaches the API only through its Bridge token: no user route accepts it.
  const byAgent = await app.request('/api/approvals/' + card, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(byAgent.status, 401);
  assert.ok([401, 404].includes((await bridge('/approvals/' + card, { decision: 'approve' })).status), 'no Bridge route decides a card');
  assert.equal((await send('/approvals/' + card, { decision: 'approve' }, 'carol')).status, 404, 'another person');
  assert.equal((await send('/approvals/' + card, { decision: 'approve' }, 'dave')).status, 404, 'another company');
  assert.equal((await row(card)).status, 'pending');
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  assert.equal((await row(card)).status, 'approved');
});

void test('a payment card lives 10 minutes whatever the API sends', async () => {
  const task = await runningTask();
  const id = 'apr_' + randomUUID();
  await withSession(db, { tenantId, userId: alice }, (tx) => sql`insert into approvals (id, tenant_id, task_id, agent_id,
      origin_user_id, action, detail, expires_at)
    values (${id}, ${tenantId}, ${task}, ${agentId}, ${alice}, 'payment.checkout', '假資料', now() + interval '1 hour')`.execute(tx));
  const left = (await sql<{ seconds: number }>`select extract(epoch from expires_at - now())::float8 as seconds from approvals
    where id = ${id}`.execute(admin)).rows[0]?.seconds ?? 0;
  assert.ok(left > 9 * 60 && left <= 10 * 60 + 5, 'expires in 10 minutes, not the hour the API sent: ' + String(left));
  // Approving starts 10 minutes of use from that moment.
  const { card } = await paymentCard();
  await sql`update approvals set expires_at = now() + interval '1 hour' where id = ${card}`.execute(admin);
  assert.ok((await row(card)).expires_at.getTime() - Date.now() <= 10 * 60_000 + 5_000, 'kept by the database');
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  const approved = await row(card);
  assert.ok(approved.decided_at);
  const span = approved.expires_at.getTime() - approved.decided_at.getTime();
  assert.ok(span > 9 * 60_000 && span <= 10 * 60_000 + 5_000, 'approved: 10 minutes from the approval: ' + String(span));
});

void test('an approved payment is used once, by the final click, never by its delivery', async () => {
  const { task, card } = await paymentCard();
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  const beat = await bridge('/heartbeat', { accounts: company, running_task_ids: [task] });
  assert.equal(beat.status, 200);
  const delivered = ((await beat.json()) as { approvals: { task_id: string }[] }).approvals;
  assert.deepEqual(delivered.filter((item) => item.task_id === task), [{ task_id: task, decision: 'approve', approval_id: card }]);
  assert.equal((await row(card)).consumed_at, null, 'delivered, not used');
  assert.deepEqual((await verify(page(card, 'fill_card', { total: null }))).body, { ok: true });
  assert.equal((await row(card)).consumed_at, null, 'filling the card does not use it');
  assert.deepEqual((await verify(page(card, 'submit'))).body, { ok: true });
  assert.ok((await row(card)).consumed_at, 'the final click used it');
  assert.deepEqual((await verify(page(card, 'submit'))).body, { ok: false, reason: 'used' });
  assert.deepEqual((await verify(page(card, 'fill_card'))).body, { ok: false, reason: 'used' });
  const kinds = (await records(card)).map((record) => record.action);
  assert.deepEqual(kinds.filter((kind) => kind.startsWith('payment.')),
    ['payment.requested', 'payment.card_fill_allowed', 'payment.submitted']);
  assert.deepEqual((await records(card)).find((record) => record.action === 'payment.submitted')?.metadata,
    { task_id: task, merchant_origin: shop, currency: 'TWD', total: 12_500 });
  // Carol's Bridge (her own, same company) cannot ask about Alice's card.
  assert.equal((await verify(page(card, 'submit'), carolToken)).status, 404);
});

void test('a page at another site or with another total voids the approval for good', async () => {
  for (const [over, reason] of [[{ top_origin: 'https://shop.example.test.evil.test' }, 'origin_mismatch'],
    [{ frame_origin: 'https://pay.evil.test' }, 'origin_mismatch'], [{ total: 12_501 }, 'total_mismatch'],
    [{ currency: 'USD' }, 'total_mismatch'], [{ step: 'submit', total: null }, 'total_mismatch']] as const) {
    const { card } = await paymentCard();
    await call('/approvals/' + card, { decision: 'approve' }, 200);
    assert.deepEqual((await verify({ ...page(card, 'fill_card'), ...over })).body, { ok: false, reason }, JSON.stringify(over));
    assert.ok((await row(card)).consumed_at, 'voided');
    assert.deepEqual((await verify(page(card, 'submit'))).body, { ok: false, reason: 'used' }, 'the right page later is refused');
    const voided = (await records(card)).filter((record) => record.action.startsWith('payment.')).map((record) => record.action);
    assert.deepEqual(voided, ['payment.requested', 'payment.voided'], 'voided, never submitted');
  }
});

void test('verify refuses a card not approved yet, and an expired one', async () => {
  const { task, card } = await paymentCard();
  assert.deepEqual((await verify(page(card, 'fill_card'))).body, { ok: false, reason: 'not_approved' });
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  await sql`alter table approvals disable trigger approvals_expiry`.execute(admin);
  try {
    await sql`update approvals set expires_at = now() - interval '1 second' where id = ${card}`.execute(admin);
  } finally {
    await sql`alter table approvals enable trigger approvals_expiry`.execute(admin);
  }
  assert.deepEqual((await verify(page(card, 'submit'))).body, { ok: false, reason: 'expired' });
  assert.equal((await row(card)).consumed_at, null);
  // The Bridge that asked hears no, and the card is over for good.
  const beat = await bridge('/heartbeat', { accounts: company, running_task_ids: [task] });
  assert.equal(beat.status, 200);
  assert.deepEqual(((await beat.json()) as { approvals: { task_id: string }[] }).approvals.filter((item) => item.task_id === task),
    [{ task_id: task, decision: 'reject', approval_id: card, delivery_refused: true }]);
  assert.deepEqual((await verify(page(card, 'submit'))).body, { ok: false, reason: 'used' });
});

void test('a plain A3 action named payment.checkout opens no card', async () => {
  const task = await runningTask();
  const [result] = await events(task, [{ type: 'action_request', level: 'A3', action: 'payment.checkout', detail: '假資料' }]);
  assert.equal(result.outcome, 'denied');
  assert.equal((await sql`select 1 from approvals where task_id = ${task}`.execute(admin)).rows.length, 0);
});

void test('a schedule or webhook run never pays and never hands a page over', async () => {
  const task = await runningTask('schedule');
  const results = await events(task, [checkout(), { type: 'takeover_request', reason: 'sign_in', site_origin: shop, note: '要登入' }]);
  assert.deepEqual(results.map((result) => [result.outcome, result.reason]), [['denied', 'unattended'], ['denied', 'unattended']]);
  assert.equal((await sql`select 1 from approvals where task_id = ${task}`.execute(admin)).rows.length, 0);
  assert.equal((await sql`select 1 from takeovers where task_id = ${task}`.execute(admin)).rows.length, 0);
});

let postedForA2a: string | undefined;
/**
 * A channel message for an a2a task to point at (agent_tasks_a2a_message_fkey). This file posts no channel message of
 * its own and its company is new, so looking one up finds none on a fresh database; one is written once (admin role).
 * Alice is in the channel: asks at every events batch whether the asker may still ask there (br_a2a_recheck), and
 * a task it refuses fails before the payment rule this test is about.
 */
async function a2aMessage() {
  if (postedForA2a) return postedForA2a;
  const channel = 'ch_speech_' + randomUUID().slice(0, 8);
  const message = 'msg_speech_' + randomUUID().slice(0, 8);
  await sql`insert into channels (id, tenant_id, name, visibility, created_by)
    values (${channel}, ${tenantId}, '付款測試頻道', 'private', ${alice})`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${tenantId}, ${channel}, ${alice}, 'owner') on conflict do nothing`.execute(admin);
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
    values (${message}, ${tenantId}, ${channel}, 1, '空', '另一個 Agent 的請求（假資料）', ${alice}, 'user')`.execute(admin);
  postedForA2a = message;
  return message;
}

async function reorigin(task: string, origin: 'a2a' | 'staff_plan') {
  const a2a = origin === 'a2a';
  const message = a2a ? await a2aMessage() : null;
  await sql`update agent_tasks set origin = ${origin}, a2a_asker_id = ${a2a ? alice : null},
    a2a_message_id = ${message ?? null}, a2a_data_ceiling = ${a2a ? 'internal' : null}
    where tenant_id = ${tenantId} and id = ${task}`.execute(admin);
}

void test('a run another Agent asked for, or a staff plan, never pays and never hands a page over', async () => {
  const asks = () => [checkout(), { type: 'takeover_request', reason: 'sign_in', site_origin: shop, note: '要登入' }];
  const opened = async (id: string) => (await sql`select id from approvals where task_id = ${id}
    union all select id from takeovers where task_id = ${id}`.execute(admin)).rows.length;
  const asked = await runningTask();
  await reorigin(asked, 'a2a');
  const results = await events(asked, asks());
  assert.deepEqual(results.map((result) => [result.outcome, result.reason]), [['denied', 'unattended'], ['denied', 'unattended']]);
  assert.equal(await opened(asked), 0, 'a2a');
  const planned = await runningTask();
  await reorigin(planned, 'staff_plan');
  for (const one of asks()) {
    const refused = await bridge('/tasks/' + planned + '/events', { events: [one] }, token);
    assert.equal(refused.status, 400, await refused.text());
  }
  assert.equal(await opened(planned), 0, 'staff_plan');
  // A card approved while a person ran the task is no use once the run is not a person's (verifyPayment).
  const { task, card } = await paymentCard();
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  await reorigin(task, 'a2a');
  assert.deepEqual((await verify(page(card, 'fill_card'))).body, { ok: false, reason: 'unattended' });
  assert.equal((await row(card)).consumed_at, null, 'refused, not used');
});

async function takeover() {
  const task = await runningTask();
  const [result] = await events(task, [{ type: 'takeover_request', reason: 'verification_code', site_origin: shop, note: '要簡訊驗證碼' }]);
  assert.equal(result.outcome, 'pending', JSON.stringify(result));
  assert.ok(result.takeover_id);
  return { task, id: result.takeover_id };
}
const bridgeState = async (id: string, bearer = token) => {
  const response = await bridge('/takeovers/' + id, undefined, bearer);
  return response.status === 200 ? bridgeTakeoverState.parse(await response.json()).state : response.status;
};

void test('only the asker answers 「請你接手」; the card carries the site and the reason, nothing of the page', async () => {
  const { task, id } = await takeover();
  assert.equal(await bridgeState(id), 'waiting');
  const listed = takeoverList.parse(await (await app.request('/api/takeovers', { headers: { cookie: 'alice' } })).json()).items
    .find((item) => item.id === id);
  assert.deepEqual(listed && { reason: listed.reason, site_origin: listed.site_origin, agent_name: listed.agent_name, task_id: listed.task_id },
    { reason: 'verification_code', site_origin: shop, agent_name: '採購助理', task_id: task });
  const byAgent = await app.request('/api/takeovers/' + id, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ result: 'done' }),
  });
  assert.equal(byAgent.status, 401, 'an Agent (its Bridge token) cannot press it');
  assert.ok([401, 404].includes((await bridge('/takeovers/' + id, { result: 'done' })).status), 'no Bridge route answers it');
  assert.equal((await send('/takeovers/' + id, { result: 'done' }, 'carol')).status, 404, 'another person');
  assert.equal((await send('/takeovers/' + id, { result: 'done' }, 'dave')).status, 404, 'another company');
  assert.equal(await bridgeState(id, carolToken), 404, 'another Bridge');
  const answered = takeoverCard.parse(await call('/takeovers/' + id, { result: 'done' }, 200));
  assert.equal(answered.state, 'done');
  assert.equal(await bridgeState(id), 'done');
  assert.equal((await send('/takeovers/' + id, { result: 'cancel' })).status, 409, 'answered once');
  assert.deepEqual((await records(id)).map((record) => record.action), ['takeover.requested', 'takeover.decided']);
  // Another company sees none of it, through the API or the database.
  const theirs = takeoverList.parse(await (await app.request('/api/takeovers', { headers: { cookie: 'dave' } })).json()).items;
  assert.equal(theirs.length, 0);
  const rows = await withSession(db, { tenantId: otherTenant, userId: dave }, async (tx) => [
    (await sql`select 1 from takeovers`.execute(tx)).rows.length, (await sql`select 1 from payment_bindings`.execute(tx)).rows.length]);
  assert.deepEqual(rows, [0, 0]);
});

void test('a takeover card a Bridge asked for says @Agent for an Agent its reader may not see, in the list and once answered', async () => {
  const hidden = agentDetail.parse(await call('/agents', {
    kind: 'personal', name: '結帳小幫手', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '卡蘿自己的', skills: [], examples: [] },
  }, 201, 'carol')).id;
  const note = (id: string, name: string) => '請先登入，' + id + ' 在等；' + name + '說好了再按';
  const task = await runningTask();
  const [result] = await events(task, [{ type: 'takeover_request', reason: 'sign_in', site_origin: shop, note: note(hidden, '結帳小幫手') }]);
  assert.equal(result.outcome, 'pending', JSON.stringify(result));
  assert.ok(result.takeover_id);
  const listed = takeoverList.parse(await (await app.request('/api/takeovers', { headers: { cookie: 'alice' } })).json()).items
    .find((item) => item.id === result.takeover_id);
  assert.deepEqual(listed && { note: listed.note, agent_name: listed.agent_name }, { note: note('@Agent', '@Agent'), agent_name: '採購助理' });
  const answered = takeoverCard.parse(await call('/takeovers/' + result.takeover_id, { result: 'done' }, 200));
  assert.equal(answered.note, note('@Agent', '@Agent'));
});

void test('an unanswered takeover expires after 15 minutes; the task waits for its owner, who starts it again', async () => {
  const { task, id } = await takeover();
  const span = (await sql<{ seconds: number }>`select extract(epoch from expires_at - created_at)::float8 as seconds
    from takeovers where id = ${id}`.execute(admin)).rows[0]?.seconds;
  assert.equal(span, 15 * 60, 'the database sets 15 minutes');
  await sql`update takeovers set expires_at = clock_timestamp() - interval '1 second' where id = ${id}`.execute(admin);
  assert.equal(await bridgeState(id), 'expired');
  const status = async () => (await sql<{ status: string; claimed_by_bridge: string | null }>`select status, claimed_by_bridge
    from agent_tasks where id = ${task}`.execute(admin)).rows[0];
  assert.equal((await status()).status, 'on_hold', 'waits for its owner; not ended');
  assert.equal((await send('/takeovers/' + id, { result: 'done' })).status, 409, 'too late to answer');
  // The Bridge gives the page back and ends its run: the task stays on_hold, released.
  const done = await bridge('/tasks/' + task + '/complete', {
    status: 'cancelled', text: '假資料草稿', summary: '等你回來', engine: 'claude', account: 'company', model_used: 'sonnet',
  });
  assert.equal(done.status, 204, await done.clone().text());
  assert.deepEqual(await status(), { status: 'on_hold', claimed_by_bridge: null });
  assert.equal((await send('/takeovers/' + id + '/reopen', {}, 'carol')).status, 404, 'another person');
  const reopened = await send('/takeovers/' + id + '/reopen', {});
  assert.equal(reopened.status, 200, await reopened.clone().text());
  assert.ok(['queued', 'waiting_bridge'].includes((await status()).status), 'queued again');
  assert.equal((await send('/takeovers/' + id + '/reopen', {})).status, 409, 'once');
  assert.deepEqual((await records(id)).map((record) => [record.action, record.metadata.outcome ?? null]),
    [['takeover.requested', null], ['takeover.decided', 'expired'], ['takeover.reopened', null]]);
});

void test('a card past its time that nobody swept still cannot be pressed, approved, submitted or completed past', async () => {
  const state = async (id: string) => (await sql<{ state: string }>`select state from takeovers where id = ${id}`.execute(admin)).rows[0]?.state;
  const taskStatus = async (task: string) => (await sql<{ status: string }>`select status from agent_tasks where id = ${task}`
    .execute(admin)).rows[0]?.status;
  const late = (id: string) => sql`update takeovers set expires_at = clock_timestamp() - interval '1 second' where id = ${id}`.execute(admin);

  // 按接手卡: refused by the answer's own WHERE; the refusal then sweeps, so the card shows as expired.
  const first = await takeover();
  await late(first.id);
  assert.equal(await state(first.id), 'waiting', 'still waiting: nobody swept it');
  assert.equal((await send('/takeovers/' + first.id, { result: 'done' })).status, 409, 'past its time');
  assert.equal(await state(first.id), 'expired');
  assert.equal(await taskStatus(first.task), 'on_hold');
  assert.deepEqual((await records(first.id)).map((record) => [record.action, record.metadata.outcome ?? null]),
    [['takeover.requested', null], ['takeover.decided', 'expired']], 'never recorded as done');

  // Bridge /complete: the Bridge did not wait (or never polled): the task waits for its owner, never `succeeded`.
  const second = await takeover();
  await late(second.id);
  assert.equal(await state(second.id), 'waiting');
  const done = await bridge('/tasks/' + second.task + '/complete', {
    status: 'succeeded', text: '假資料：已付款', summary: '完成', engine: 'claude', account: 'company', model_used: 'sonnet',
  });
  assert.equal(done.status, 204, await done.clone().text());
  assert.equal(await state(second.id), 'expired');
  assert.equal(await taskStatus(second.task), 'on_hold', 'not succeeded');

  // 付款核准: a pending payment card past its time is not approved.
  const { card } = await paymentCard();
  await sql`alter table approvals disable trigger approvals_expiry`.execute(admin);
  try {
    await sql`update approvals set expires_at = now() - interval '1 second' where id = ${card}`.execute(admin);
  } finally {
    await sql`alter table approvals enable trigger approvals_expiry`.execute(admin);
  }
  assert.equal((await row(card)).status, 'pending');
  assert.equal((await send('/approvals/' + card, { decision: 'approve' })).status, 409);
  assert.notEqual((await row(card)).status, 'approved');
  // verify submit past its time: the test above ('verify refuses … an expired one').
});

void test('the database answers a takeover once and only in time, whatever the API sends', async () => {
  const { id } = await takeover();
  const asAlice = <T>(fn: (tx: Parameters<Parameters<typeof withSession>[2]>[0]) => Promise<T>) =>
    withSession(db, { tenantId, userId: alice }, fn);
  await assert.rejects(asAlice((tx) => sql`update takeovers set state = 'expired' where id = ${id}`.execute(tx)),
    'not expired before its time');
  await assert.rejects(asAlice((tx) => sql`update takeovers set reopened_at = now() where id = ${id}`.execute(tx)),
    'reopened only after it expired');
  await assert.rejects(asAlice((tx) => sql`update takeovers set expires_at = now() + interval '1 day' where id = ${id}`.execute(tx)),
    'no right on expires_at');
  await asAlice((tx) => sql`update takeovers set state = 'cancelled' where id = ${id}`.execute(tx));
  await assert.rejects(asAlice((tx) => sql`update takeovers set state = 'done' where id = ${id}`.execute(tx)), 'once');
  const [stored] = (await sql<{ resolved_by: string | null }>`select resolved_by from takeovers where id = ${id}`.execute(admin)).rows;
  assert.equal(stored.resolved_by, alice);
});


void test("the same person's second Bridge neither verifies a payment nor reads a takeover", async () => {
  const { task, card } = await paymentCard();
  const { id } = await takeover();
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  const second = bridgePairResult.parse(await call('/bridges', { device_name: 'WO-71a 第二台（假資料）' })).token;
  assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [] }, second)).status, 200);
  assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [task] })).status, 200);
  assert.equal((await verify(page(card, 'fill_card'), second)).status, 404);
  assert.equal((await verify(page(card, 'submit'), second)).status, 404);
  assert.equal((await row(card)).consumed_at, null);
  assert.equal(await bridgeState(id, second), 404);
});

/** A payment card of Carol's (inner), approved by her, whose task her own Bridge is running. */
async function carolsApprovedCard() {
  const { id: agent } = agentDetail.parse(await call('/agents', {
    kind: 'personal', name: '卡蘿採購 ' + randomUUID().slice(0, 4), system_prompt: '假資料。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '買東西', skills: [], examples: [] },
  }, 201, 'carol'));
  const asked = staffRequestResult.parse(await call('/staff/requests', {
    body: '@[卡蘿採購](' + agent + ') 幫我買咖啡豆（假資料） ' + randomUUID().slice(0, 6), action_level: 'A3',
  }, 201, 'carol'));
  const task = asked.tasks[0]?.id;
  assert.ok(task);
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${carolBridgeId},
    lease_until = now() + interval '5 minutes' where tenant_id = ${tenantId} and id = ${task}`.execute(admin);
  const [result] = await events(task, [checkout()], carolToken);
  assert.ok(result.approval_id, JSON.stringify(result));
  await call('/approvals/' + result.approval_id, { decision: 'approve' }, 200, 'carol');
  return { task, card: result.approval_id };
}
async function carolTier(tier: 'inner' | 'outer') {
  const response = await app.request('/api/members/' + carol + '/tier', {
    method: 'PUT', headers: { cookie: 'alice', 'content-type': 'application/json' }, body: JSON.stringify({ tier }),
  });
  assert.ok(response.ok, await response.clone().text());
}

void test('WO-71a r2: a payment approved before its approver was lowered is refused, and nothing is paid', async () => {
  const { task, card } = await carolsApprovedCard();
  assert.deepEqual((await verify(page(card, 'fill_card'), carolToken)).body, { ok: true });
  await carolTier('outer');
  try {
    const still = (await sql<{ status: string }>`select status from agent_tasks where id = ${task}`.execute(admin)).rows[0];
    assert.equal(still.status, 'running', 'the task itself goes on: only the check refuses');
    for (const step of ['fill_card', 'submit'] as const) {
      assert.deepEqual((await verify(page(card, step), carolToken)).body, { ok: false, reason: 'not_approved' });
    }
    assert.equal((await row(card)).consumed_at, null);
    assert.ok(!(await records(card)).some((record) => record.action === 'payment.submitted'));
  } finally {
    await carolTier('inner');
  }
});

void test('WO-71a r2: an approver lowered while the final click waits for a lock is not answered from before', async () => {
  const { task, card } = await carolsApprovedCard();
  let answer: ReturnType<typeof verify> | undefined;
  try {
    await admin.transaction().execute(async (tx) => {
      await sql`select id from agent_tasks where id = ${task} for update`.execute(tx);
      answer = verify(page(card, 'submit'), carolToken);
      // The permission question is asked before any lock: once the click waits for the task, it has its answer.
      const waiting = async () => (await sql<{ waits: boolean }>`select exists (select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query ilike '%agent_tasks%') as waits`
        .execute(admin)).rows[0].waits;
      for (let tries = 0; !await waiting(); tries += 1) {
        assert.ok(tries < 200, 'the click waits for the task');
        await new Promise((resolve) => { setTimeout(resolve, 25); });
      }
      await carolTier('outer');
    });
    assert.ok(answer);
    assert.equal((await answer).status, 503);
    assert.equal((await row(card)).consumed_at, null);
    assert.deepEqual((await verify(page(card, 'submit'), carolToken)).body, { ok: false, reason: 'not_approved' });
  } finally {
    await answer?.catch(() => undefined);
    await carolTier('inner');
  }
});

void test('every payment asks again; an approved card does not carry over to the task\'s next Bridge', async () => {
  const { task, card } = await paymentCard();
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  const paired = bridgePairResult.parse(await call('/bridges', { device_name: 'WO-71a 換手（假資料）' }));
  assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [] }, paired.token)).status, 200);
  await sql`update agent_tasks set claimed_by_bridge = ${paired.bridge.id}, lease_until = now() + interval '30 seconds'
    where id = ${task}`.execute(admin);
  const [result] = await events(task, [checkout()], paired.token);
  assert.equal(result.outcome, 'pending', JSON.stringify(result));
  assert.notEqual(result.approval_id, card);
  assert.equal((await row(card)).consumed_at, null);
});

void test('a kept payment card is never sent again', async () => {
  const { task, card } = await paymentCard();
  await sql`update approvals set status = 'kept', decided_at = now() where id = ${card}`.execute(admin);
  await sql`update agent_tasks set status = 'on_hold', claimed_by_bridge = null where id = ${task}`.execute(admin);
  assert.equal((await send('/approvals/' + card + '/resubmit', {})).status, 409);
  assert.equal((await sql`select 1 from approvals where task_id = ${task}`.execute(admin)).rows.length, 1, 'no new card');
});

void test('verify refuses an approved card once its task is no longer running', async () => {
  const { task, card } = await paymentCard();
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  await sql`update agent_tasks set status = 'on_hold' where id = ${task}`.execute(admin);
  const refused = await verify(page(card, 'fill_card'));
  assert.equal(refused.status, 200);
  assert.equal(refused.body?.ok, false);
  assert.equal((await row(card)).consumed_at, null);
});

const askTakeover = { type: 'takeover_request', reason: 'card_security_code', site_origin: shop, note: '要卡片背面的號碼' };
void test('while the person has the page an approved card neither fills nor pays, and is not used up', async () => {
  const { task, card } = await paymentCard();
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  const [asked] = await events(task, [askTakeover]);
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  for (const step of ['fill_card', 'submit'] as const) {
    assert.deepEqual((await verify(page(card, step))).body, { ok: false, reason: 'takeover_waiting' }, step);
  }
  // A page that changes under the person's hands does not void the card either: nothing is compared yet.
  assert.deepEqual((await verify(page(card, 'fill_card', { total: 1 }))).body, { ok: false, reason: 'takeover_waiting' });
  assert.equal((await row(card)).consumed_at, null, 'not used up');
  assert.deepEqual((await records(card)).map((record) => record.action).filter((kind) => kind.startsWith('payment.')), ['payment.requested']);
  await call('/takeovers/' + (asked.takeover_id ?? ''), { result: 'done' }, 200);
  assert.deepEqual((await verify(page(card, 'submit'))).body, { ok: true }, 'the same approval pays once they are done');
});

void test('a takeover past its time that nobody swept still holds the payment', async () => {
  const { task, card } = await paymentCard();
  await call('/approvals/' + card, { decision: 'approve' }, 200);
  const [asked] = await events(task, [askTakeover]);
  await sql`update takeovers set expires_at = clock_timestamp() - interval '1 second' where id = ${asked.takeover_id ?? ''}`.execute(admin);
  assert.deepEqual((await verify(page(card, 'submit'))).body, { ok: false, reason: 'takeover_waiting' });
  assert.equal((await row(card)).consumed_at, null, 'nothing was paid');
});

void test('no payment is asked for while the person has the page, in the same batch or later', async () => {
  const task = await runningTask();
  const [asked, sameBatch] = await events(task, [askTakeover, checkout()]);
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  const [later] = await events(task, [checkout()]);
  for (const result of [sameBatch, later]) {
    assert.deepEqual([result.outcome, result.reason, result.approval_id], ['denied', 'takeover_waiting', undefined]);
  }
  assert.equal((await sql`select 1 from approvals where task_id = ${task}`.execute(admin)).rows.length, 0, 'no card was opened');
  await call('/takeovers/' + (asked.takeover_id ?? ''), { result: 'done' }, 200);
  const [after] = await events(task, [checkout()]);
  assert.equal(after.outcome, 'pending', JSON.stringify(after));
});

void test('a kept card on the same task blocks starting it again from the takeover', async () => {
  const task = await runningTask();
  const [paid] = await events(task, [checkout()]);
  assert.ok(paid.approval_id, JSON.stringify(paid));
  // The card put the task in awaiting_approval, where no takeover is asked; the Agent goes on later (as after a draft).
  await sql`update agent_tasks set status = 'running' where id = ${task}`.execute(admin);
  const [asked] = await events(task, [{ type: 'takeover_request', reason: 'verification_code', site_origin: shop, note: '假資料' }]);
  assert.ok(asked.takeover_id, JSON.stringify(asked));
  await sql`update takeovers set expires_at = clock_timestamp() - interval '1 second' where id = ${asked.takeover_id}`.execute(admin);
  assert.equal(await bridgeState(asked.takeover_id), 'expired');
  await sql`update approvals set status = 'kept', decided_at = now() where id = ${paid.approval_id}`.execute(admin);
  await sql`update agent_tasks set status = 'on_hold', claimed_by_bridge = null where id = ${task}`.execute(admin);
  assert.equal((await send('/takeovers/' + asked.takeover_id + '/reopen', {})).status, 409, 'kept card first');
  await sql`update approvals set status = 'rejected' where id = ${paid.approval_id}`.execute(admin);
  const reopened = await send('/takeovers/' + asked.takeover_id + '/reopen', {});
  assert.equal(reopened.status, 200, await reopened.clone().text());
});

void test('the database starts a takeover again only once, apart from the API check', async () => {
  const { id } = await takeover();
  await sql`update takeovers set expires_at = clock_timestamp() - interval '1 second' where id = ${id}`.execute(admin);
  assert.equal(await bridgeState(id), 'expired');
  const asAlice = <T>(fn: (tx: Parameters<Parameters<typeof withSession>[2]>[0]) => Promise<T>) =>
    withSession(db, { tenantId, userId: alice }, fn);
  await asAlice((tx) => sql`update takeovers set reopened_at = now() where id = ${id}`.execute(tx));
  await assert.rejects(asAlice((tx) => sql`update takeovers set reopened_at = now() + interval '1 second' where id = ${id}`.execute(tx)),
    'reopened once');
});

void test('one waiting takeover per task, kept by the database', async () => {
  const { id } = await takeover();
  await assert.rejects(sql`insert into takeovers select * from jsonb_populate_record(null::takeovers,
    (select to_jsonb(t) || jsonb_build_object('id', ${id + '_dup'}) from takeovers t where t.id = ${id}))`.execute(admin));
});

void test('the database binds a payment page only to a pending payment card of the same person', async () => {
  const task = await runningTask();
  const [plain] = await events(task, [{ type: 'action_request', level: 'A3', action: 'shop.order', detail: '假資料訂單' }]);
  assert.equal(plain.outcome, 'pending', JSON.stringify(plain));
  // A plain A3 card answers only `pending` to the Bridge; its id is read from the table.
  const card = (await sql<{ id: string }>`select id from approvals where task_id = ${task}`.execute(admin)).rows.at(0);
  assert.ok(card, 'the plain A3 action opened a card');
  await assert.rejects(withSession(db, { tenantId, userId: alice }, (tx) => sql`insert into payment_bindings (tenant_id,
    approval_id, task_id, origin_user_id, merchant_origin, payment_origins, currency, total) values (${tenantId},
    ${card.id}, ${task}, ${alice}, ${shop}, ${[pay]}::text[], 'TWD', 100)`.execute(tx)));
});

void test('in the database, another person of the company neither reads nor answers a takeover', async () => {
  const { id } = await takeover();
  const asCarol = <T>(fn: (tx: Parameters<Parameters<typeof withSession>[2]>[0]) => Promise<T>) =>
    withSession(db, { tenantId, userId: carol }, fn);
  assert.equal((await asCarol((tx) => sql`select 1 from takeovers where id = ${id}`.execute(tx))).rows.length, 0);
  const changed = await asCarol((tx) => sql`update takeovers set state = 'cancelled' where id = ${id}`.execute(tx));
  assert.equal(Number(changed.numAffectedRows ?? 0), 0);
  assert.equal(await bridgeState(id), 'waiting');
});


const takeoverState = async (id: string) => (await sql<{ state: string; resolved_by: string | null }>`select state, resolved_by
  from takeovers where id = ${id}`.execute(admin)).rows[0];
const taskStatusOf = async (task: string) => (await sql<{ status: string }>`select status from agent_tasks where id = ${task}`
  .execute(admin)).rows[0]?.status;
const ended = async (id: string) => (await records(id)).filter((record) => record.action === 'takeover.decided')
  .map((record) => record.metadata);
const listedTakeovers = async (who = 'alice') => takeoverList.parse(await (await app.request('/api/takeovers',
  { headers: { cookie: who } })).json()).items;

/** After its task ended: the card is cancelled, the Bridge gives the page back, and nobody answers it any more. */
async function assertEndedWithTask(id: string, task: string, status: string, reason: string, by = alice, who = 'alice',
  bearer = token) {
  assert.equal(await taskStatusOf(task), status);
  assert.deepEqual(await takeoverState(id), { state: 'cancelled', resolved_by: by }, 'cancelled with its task');
  assert.equal(await bridgeState(id, bearer), 'cancelled', 'the Bridge gives the page back');
  assert.equal((await send('/takeovers/' + id, { result: 'done' }, who)).status, 409, '完成了，繼續 is refused');
  assert.equal((await send('/takeovers/' + id + '/reopen', {}, who)).status, 409, 'not started again');
  assert.equal((await listedTakeovers(who)).find((item) => item.id === id)?.state, 'cancelled');
  assert.deepEqual(await ended(id), [{ task_id: task, outcome: 'cancelled', reason }], 'one record, with the reason');
}

void test('WO-71a r2 M-1: the asker cancels the task; its waiting takeover card ends with it', async () => {
  const { task, id } = await takeover();
  const response = await send('/tasks/' + task + '/cancel', {});
  assert.equal(response.status, 200, await response.clone().text());
  await assertEndedWithTask(id, task, 'cancelled', 'task_ended');
});

void test('WO-71a r2 M-1: the Bridge completes the task while its card waits (in time); the card ends with it', async () => {
  const { task, id } = await takeover();
  const done = await bridge('/tasks/' + task + '/complete', {
    status: 'succeeded', text: '假資料：完成', summary: '完成', engine: 'claude', account: 'company', model_used: 'sonnet',
  });
  assert.equal(done.status, 204, await done.clone().text());
  await assertEndedWithTask(id, task, 'succeeded', 'task_ended');
});

void test('WO-71a r2 M-1: a card past its time that nobody swept still ends with a cancelled task, and the cancel works', async () => {
  const { task, id } = await takeover();
  await sql`update takeovers set expires_at = clock_timestamp() - interval '1 second' where id = ${id}`.execute(admin);
  const response = await send('/tasks/' + task + '/cancel', {});
  assert.equal(response.status, 200, await response.clone().text());
  await assertEndedWithTask(id, task, 'cancelled', 'task_ended');
});

void test('WO-71a r2 M-1: a task ended outside the API: its card is not answered and the Bridge reads cancelled', async () => {
  const waiting = await takeover();
  const answered = await takeover();
  await call('/takeovers/' + answered.id, { result: 'done' }, 200);
  // Ended behind the API's back (as a missed path would): the card still says waiting or done.
  await sql`update agent_tasks set status = 'stopped' where id = any(${[waiting.task, answered.task]}::text[])`.execute(admin);
  assert.equal((await send('/takeovers/' + waiting.id, { result: 'done' })).status, 409, 'no run left to continue');
  assert.equal((await takeoverState(waiting.id)).state, 'waiting');
  assert.equal(await bridgeState(waiting.id), 'cancelled');
  assert.equal(await bridgeState(answered.id), 'cancelled', 'answered done, but the task ended: the run does not go on');
});

void test('WO-71a r2 M-1: an emergency stop (mine) ends my waiting takeover card', async () => {
  const { task, id } = await takeover();
  const response = await send('/stop', { scope: 'mine' });
  assert.equal(response.status, 200, await response.clone().text());
  await assertEndedWithTask(id, task, 'stopped', 'emergency_stop');
});

void test('WO-71a r2 M-1: a core member\'s emergency stop (tenant) ends another person\'s waiting takeover card', async () => {
  const carolAgent = agentDetail.parse(await call('/agents', {
    kind: 'personal', name: '卡蘿採購助理', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '買東西', skills: [], examples: [] },
  }, 201, 'carol')).id;
  const asked = staffRequestResult.parse(await call('/staff/requests', {
    body: '@[卡蘿採購助理](' + carolAgent + ') 幫我買茶葉（假資料）', action_level: 'A3',
  }, 201, 'carol'));
  const task = asked.tasks[0]?.id;
  assert.ok(task, 'the mention started a task');
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${carolBridgeId},
    lease_until = now() + interval '30 seconds' where tenant_id = ${tenantId} and id = ${task}`.execute(admin);
  const [result] = await events(task, [{ type: 'takeover_request', reason: 'sign_in', site_origin: shop, note: '要登入' }],
    carolToken);
  assert.ok(result.takeover_id, JSON.stringify(result));
  const response = await send('/stop', { scope: 'tenant' });
  assert.equal(response.status, 200, await response.clone().text());
  await assertEndedWithTask(result.takeover_id, task, 'stopped', 'emergency_stop', alice, 'carol', carolToken);
});
