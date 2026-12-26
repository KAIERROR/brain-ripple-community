import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { audit as auditLog, verifyAudit } from '@brain-ripple/audit';
import {
  channelRecord, chatApiError, dmMessagePage, dmMessageRecord, dmRecord, messagePage, messageRecord,
} from '@brain-ripple/contracts/chat';
import { decisionDetail } from '@brain-ripple/contracts/decisions';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import { orgUnitDetail } from '@brain-ripple/contracts/org-units';
import type { Tier } from '@brain-ripple/contracts/members';
import {
  promotionDailyLimit, promotionDetail, promotionExpiryDays, promotionList, promotionMade, promotionResult,
} from '@brain-ripple/contracts/promotions';
import { realtimePath, serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { workItemPage } from '@brain-ripple/contracts/work-graph';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import type { Audit } from '../src/audit-port.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { attachRealtime, createPgRealtimeBus } from '../src/realtime.ts';
import {
  channelAuthor, copyTooLongMessage, decidedMessage, declinedAgainMessage, decisionLevelMessage, expiredMessage, levelBelowSourceMessage,
  levelPickMessage, levelUnreadMessage, openableChannelPromotionIds, privateChannelMessage, removedMessageMessage, staleMessage,
  sweepPromotions, unreadWorkItemMessage,
} from '../src/promotions.ts';
import { readableLevels } from '../src/work-claims.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const audit: Audit = { record: async (tx, entry) => {
  if (entry.actorId === null) {
    const user = (await sql<{ id: string | null }>`select br_user() as id`.execute(tx)).rows[0].id;
    assert.equal(user, null, entry.action + ' names nobody while somebody is signed in');
  }
  return auditLog.record(tx, entry);
} };
const syncDb = openDb(syncDatabaseUrl(process.env) ?? 'postgresql://missing');
const sync = new AuthzSync(db, memoryAuthz());
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync));

after(async () => {
  await db.destroy();
  await admin.destroy();
  await syncDb.destroy();
});

async function fixture(tiers: Record<string, Tier>) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5k01_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s5k01_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5k-01 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5k-01 fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name: 'Fake ' + name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  const resolveSession = (request: Request) => {
    const userId = ids[request.headers.get('cookie') ?? ''];
    return Promise.resolve(userId ? { tenantId, userId } : null);
  };
  const app = createApp(db, resolveSession, audit, { authzSync: sync, orchestrator });
  async function call(who: string, resource: string, body?: object, method = body ? 'POST' : 'GET') {
    const response = await app.request('/api' + resource, {
      method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, json: response.status === 204 ? null : await response.json() as unknown };
  }
  async function expectError(promise: ReturnType<typeof call>, status: number, code: string, message?: string) {
    const { status: actual, json } = await promise;
    assert.equal(actual, status, JSON.stringify(json));
    const error = chatApiError.parse(json).error;
    assert.equal(error.code, code);
    if (message) assert.equal(error.message, message);
  }
  async function channel(owner: string, visibility: 'public' | 'private', level: string, members: string[] = []) {
    const { status, json } = await call(owner, '/channels', {
      name: 'room-' + randomUUID().slice(0, 8), visibility, member_ids: members.map((name) => ids[name]),
    });
    assert.equal(status, 201, JSON.stringify(json));
    const made = channelRecord.parse(json);
    await sql`update channels set data_level = ${level} where tenant_id = ${tenantId} and id = ${made.id}`.execute(admin);
    return made;
  }
  async function post(who: string, channelId: string, body: string) {
    const { status, json } = await call(who, '/channels/' + channelId + '/messages', { topic: 'general', body });
    assert.equal(status, 201, JSON.stringify(json));
    return messageRecord.parse(json);
  }
  async function auditRows() {
    const chain = await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId));
    assert.equal(chain.firstBreak, null);
    return (await sql<{ action: string; actor_id: string | null; object_id: string | null; metadata: unknown }>`select action,
      actor_id, object_id, metadata from audit_records where tenant_id = ${tenantId} order by seq`.execute(admin)).rows;
  }
  return { tenantId, ids, app, resolveSession, call, expectError, channel, post, auditRows };
}

const count = async (table: 'work_items' | 'decisions' | 'message_promotions', tenantId: string) =>
  Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(table)} where tenant_id = ${tenantId}`
    .execute(admin)).rows[0]?.n);

// 必測 10: a reader of the channel makes it at once; the work item takes the channel's level and copies only the chosen
// messages, in order, with a line naming the channel. Events and audit records carry ids and kinds only (必測 13).
void test('channel messages become a work item at once, at the channel level, with only the chosen messages copied', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const room = await f.channel('alice', 'public', 'internal');
  const first = await f.post('alice', room.id, 'FAKE first line ' + randomUUID());
  const skipped = await f.post('alice', room.id, 'FAKE skipped line ' + randomUUID());
  const third = await f.post('alice', room.id, 'FAKE third line ' + randomUUID());
  const title = 'FAKE-TITLE-' + randomUUID();

  // bob reads the public channel without being a member; he names the messages out of order.
  const made = await f.call('bob', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [third.id, first.id], target_kind: 'work_item', title,
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const { promotion, object_id: objectId } = promotionMade.parse(made.json);
  assert.match(objectId, /^wi_/);
  assert.deepEqual([promotion.status, promotion.requested_by, promotion.counterpart_id, promotion.message_count,
    promotion.result_object_id, promotion.expires_at], ['accepted', f.ids.bob, null, 2, objectId, null]);

  const item = (await sql<{ title: string; description: string; data_level: string; owner_id: string; status: string }>`select
      title, description, data_level, owner_id, status from work_items where tenant_id = ${f.tenantId} and id = ${objectId}`
    .execute(admin)).rows[0];
  assert.ok(item);
  assert.deepEqual([item.title, item.data_level, item.owner_id, item.status], [title, 'internal', f.ids.bob, 'open']);
  assert.ok(item.description.includes(first.body) && item.description.includes(third.body));
  assert.ok(item.description.indexOf(first.body) < item.description.indexOf(third.body), 'copied in channel order');
  assert.ok(!item.description.includes(skipped.body), 'a message nobody chose is not copied');
  assert.ok(item.description.includes('Fake alice'));
  assert.ok(item.description.endsWith('來自 #' + room.name));
  assert.equal((await f.call('alice', '/work-items/' + objectId)).status, 200);

  const events = (await sql<{ object_type: string; payload: unknown }>`select object_type, payload from events
    where tenant_id = ${f.tenantId} and object_id = ${objectId}`.execute(admin)).rows;
  assert.deepEqual(events, [{ object_type: 'work_item', payload: { promotion_id: promotion.id } }]);
  const records = (await f.auditRows()).filter((row) => row.object_id === objectId || row.object_id === promotion.id);
  assert.deepEqual(records.map((row) => [row.action, row.actor_id]), [['work_item.created', f.ids.bob], ['promotion.accepted', f.ids.bob]]);
  assert.deepEqual(records[1]?.metadata, {
    source_kind: 'channel', target_kind: 'work_item', message_count: 2, result_object_id: objectId,
  });
  const logged = JSON.stringify(await f.auditRows());
  for (const text of [title, first.body, third.body, room.name]) assert.ok(!logged.includes(text), 'the audit log names no text');
});

void test('messages of an archived channel still become a work item and a decision', async () => {
  const f = await fixture({ alice: 'core' });
  const room = await f.channel('alice', 'public', 'public');
  const message = await f.post('alice', room.id, 'FAKE agreed before the archive ' + randomUUID());
  await sql`update channels set archived = true where tenant_id = ${f.tenantId} and id = ${room.id}`.execute(admin);
  await f.expectError(f.call('alice', '/channels/' + room.id + '/messages', { topic: 'general', body: 'FAKE late' }),
    409, 'CHANNEL_ARCHIVED');
  for (const [kind, prefix] of [['work_item', 'wi_'], ['decision', 'dec_']] as const) {
    const made = await f.call('alice', '/promotions', {
      source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: kind, title: 'FAKE ' + kind,
      ...(kind === 'decision' ? { note: 'FAKE we do it' } : {}),
    });
    assert.equal(made.status, 201, kind + ' ' + JSON.stringify(made.json));
    const objectId = promotionMade.parse(made.json).object_id;
    assert.ok(objectId.startsWith(prefix), kind);
    const copied = (await (kind === 'work_item'
      ? sql<{ text: string }>`select description as text from work_items where tenant_id = ${f.tenantId} and id = ${objectId}`
      : sql<{ text: string }>`select context as text from decisions where tenant_id = ${f.tenantId} and id = ${objectId}`)
      .execute(admin)).rows.at(0)?.text;
    assert.ok(copied?.includes(message.body), kind + ' carries the old message');
  }
});

void test('a decision comes from a public or internal channel, confidential unless chosen', async () => {
  const f = await fixture({ alice: 'core' });
  for (const level of ['public', 'internal']) {
    const room = await f.channel('alice', 'public', level);
    const message = await f.post('alice', room.id, 'FAKE we agreed ' + randomUUID());
    const made = await f.call('alice', '/promotions', {
      source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: 'decision',
      title: 'FAKE decision', note: 'FAKE we do it',
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const objectId = promotionMade.parse(made.json).object_id;
    assert.match(objectId, /^dec_/);
    const row = (await sql<{ context: string; decision: string; status: string; decided_by: string; data_level: string }>`select
        context, decision, status, decided_by, data_level from decisions where tenant_id = ${f.tenantId} and id = ${objectId}`
      .execute(admin)).rows[0];
    assert.ok(row);
    assert.ok(row.context.includes(message.body));
    assert.deepEqual([row.decision, row.status, row.decided_by, row.data_level], ['FAKE we do it', 'proposed', f.ids.alice,
      'confidential'], level);
  }
  const decisionsBefore = await count('decisions', f.tenantId);
  for (const level of ['confidential', 'secret']) {
    const room = await f.channel('alice', 'public', level);
    const message = await f.post('alice', room.id, 'FAKE secret plan ' + randomUUID());
    for (const chosen of [{}, { data_level: level }]) {
      await f.expectError(f.call('alice', '/promotions', {
        source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: 'decision', title: 'FAKE', ...chosen,
      }), 409, 'CONFLICT', decisionLevelMessage);
    }
    // A work item keeps the channel's level, so it may.
    const made = await f.call('alice', '/promotions', {
      source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE',
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const objectId = promotionMade.parse(made.json).object_id;
    assert.equal((await sql<{ data_level: string }>`select data_level from work_items where tenant_id = ${f.tenantId}
      and id = ${objectId}`.execute(admin)).rows[0]?.data_level, level);
  }
  assert.equal(await count('decisions', f.tenantId), decisionsBefore);
});

void test('a decision is read by its level only: its outer maker and a guest do not read a confidential one, anywhere', async () => {
  const f = await fixture({ alice: 'core', ivan: 'inner', olive: 'outer', gus: 'guest' });
  const internal = await f.channel('alice', 'public', 'internal');
  const title = 'FAKE-DECISION-' + randomUUID();
  const said = await f.post('alice', internal.id, 'FAKE internal plan ' + randomUUID());
  const made = await f.call('olive', '/promotions', {
    source_kind: 'channel', channel_id: internal.id, message_ids: [said.id], target_kind: 'decision', title, note: 'FAKE we do it',
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const id = promotionMade.parse(made.json).object_id;
  assert.equal((await sql<{ data_level: string; created_by: string }>`select data_level, created_by from decisions
    where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin)).rows[0]?.data_level, 'confidential');
  const listed = z.object({ items: z.array(z.object({ id: z.string() }).loose()) });
  const sees = async (who: string) => {
    const one = (await f.call(who, '/decisions/' + id)).status;
    const view = (await f.call(who, '/decision-views/' + id)).status;
    const list = listed.parse((await f.call(who, '/decisions?limit=100')).json).items.some((row) => row.id === id);
    const views = listed.parse((await f.call(who, '/decision-views?view=history&limit=100')).json).items.some((row) => row.id === id);
    const graph = listed.parse((await f.call(who, '/graph?type=decision&limit=50')).json).items.some((row) => row.id === id);
    const found = listed.parse((await f.call(who, '/refs/search?q=' + encodeURIComponent(title) + '&type=decision')).json).items
      .some((row) => row.id === id);
    return [one, view, list, views, graph, found];
  };
  assert.deepEqual(await sees('alice'), [200, 200, true, true, true, true]);
  assert.deepEqual(await sees('ivan'), [200, 200, true, true, true, true]);
  for (const who of ['olive', 'gus']) assert.deepEqual(await sees(who), [404, 404, false, false, false, false], who);
  // At internal, the outer maker reads it; a guest still does not.
  await sql`update decisions set data_level = 'internal' where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  assert.deepEqual(await sees('olive'), [200, 200, true, true, true, true]);
  assert.deepEqual(await sees('gus'), [404, 404, false, false, false, false]);

  // A chain step the reader cannot read is there, hidden, though RLS shows its maker the row; nobody names an unread one.
  await sql`update decisions set data_level = 'secret' where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  const again = await f.post('alice', internal.id, 'FAKE internal plan ' + randomUUID());
  const newer = promotionMade.parse((await f.call('ivan', '/promotions', {
    source_kind: 'channel', channel_id: internal.id, message_ids: [again.id], target_kind: 'decision', title: 'FAKE newer',
    data_level: 'internal',
  })).json).object_id;
  assert.equal((await f.call('ivan', '/decisions/' + newer + '/status', { status: 'decided' }, 'PATCH')).status, 200);
  assert.equal((await f.call('alice', '/decisions/' + id + '/status', { status: 'decided' }, 'PATCH')).status, 200);
  await f.expectError(f.call('ivan', '/decisions/' + newer + '/status', { status: 'superseded', superseded_by: id }, 'PATCH'),
    409, 'CONFLICT');
  assert.equal((await sql<{ status: string }>`select status from decisions where tenant_id = ${f.tenantId} and id = ${newer}`
    .execute(admin)).rows[0]?.status, 'decided');
  assert.equal((await f.call('alice', '/decisions/' + id + '/status', { status: 'superseded', superseded_by: newer }, 'PATCH')).status,
    200);
  const chain = decisionDetail.parse((await f.call('olive', '/decision-views/' + newer)).json);
  assert.deepEqual(chain.replaced, [{ hidden: true }]);
  assert.ok(!JSON.stringify(chain).includes(title));
  assert.equal(decisionDetail.parse((await f.call('alice', '/decision-views/' + newer)).json).replaced[0]?.hidden, false);
});

void test('a decision named in a message shows by its level only, also to the one who made it or decides it', async () => {
  const f = await fixture({ alice: 'core', olive: 'outer', gus: 'guest' });
  const room = await f.channel('alice', 'private', 'public', ['olive', 'gus']);
  // Confidential (the default): above an outer member and a guest.
  const decision = async (maker: string, decider: string) => {
    const id = 'dec_' + randomUUID();
    await sql`insert into decisions (id, tenant_id, title, context, decision, decided_by, status, created_by)
      values (${id}, ${f.tenantId}, ${'FAKE-NAMED-' + id}, '', '', ${f.ids[decider]}, 'decided', ${f.ids[maker]})`.execute(admin);
    return id;
  };
  const made = await decision('olive', 'alice');
  const forOlive = await decision('alice', 'olive');
  const forGus = await decision('alice', 'gus');
  const all = [made, forOlive, forGus];
  const sent = await f.call('alice', '/channels/' + room.id + '/messages', {
    topic: 'general', body: 'FAKE', refs: all.map((id) => ({ type: 'decision', id })),
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.json));
  // Row security alone gives each of them the rows they made or decide.
  const rowsOf = (who: string) => withSession(db, { tenantId: f.tenantId, userId: f.ids[who] }, async (tx) =>
    (await sql<{ id: string }>`select id from decisions where tenant_id = ${f.tenantId}`.execute(tx)).rows.map((row) => row.id).sort());
  assert.deepEqual(await rowsOf('olive'), [made, forOlive].sort());
  assert.deepEqual(await rowsOf('gus'), [forGus]);
  const refsFor = async (who: string) => {
    const read = await f.call(who, '/channels/' + room.id + '/messages');
    assert.equal(read.status, 200, JSON.stringify(read.json));
    return { refs: messagePage.parse(read.json).items[0]?.refs, text: JSON.stringify(read.json) };
  };
  const shown = all.map((id) => ({ visible: true, type: 'decision', id, title: 'FAKE-NAMED-' + id, status: 'decided' }));
  const hidden = all.map(() => ({ visible: false, type: 'decision', id: null }));
  assert.deepEqual((await refsFor('alice')).refs, shown);
  for (const who of ['olive', 'gus']) {
    const { refs, text } = await refsFor(who);
    assert.deepEqual(refs, hidden, who);
    assert.ok(!text.includes('FAKE-NAMED-') && all.every((id) => !text.includes(id)), who);
  }
  // At internal, the outer member sees all three; the guest still sees none.
  await sql`update decisions set data_level = 'internal' where tenant_id = ${f.tenantId}`.execute(admin);
  assert.deepEqual((await refsFor('olive')).refs, shown);
  assert.deepEqual((await refsFor('gus')).refs, hidden);
});

void test('only core and inner choose a level: never wider than the channel, never one they do not read (nothing made)', async () => {
  const f = await fixture({ alice: 'core', ivan: 'inner', olive: 'outer', gus: 'guest' });
  const internal = await f.channel('alice', 'public', 'internal');
  const said = await f.post('alice', internal.id, 'FAKE internal plan ' + randomUUID());
  const promote = (who: string, target_kind: 'work_item' | 'decision', data_level: string, channel = internal.id, message = said.id) =>
    f.call(who, '/promotions', {
      source_kind: 'channel', channel_id: channel, message_ids: [message], target_kind, title: 'FAKE', data_level,
    });
  const counts = () => Promise.all([count('decisions', f.tenantId), count('work_items', f.tenantId),
    count('message_promotions', f.tenantId)]);
  for (const target of ['work_item', 'decision'] as const) {
    await f.expectError(promote('olive', target, 'confidential'), 403, 'FORBIDDEN', levelPickMessage);
    await f.expectError(promote('ivan', target, 'public'), 409, 'CONFLICT', levelBelowSourceMessage);
    await f.expectError(promote('ivan', target, 'secret'), 403, 'FORBIDDEN', levelUnreadMessage);
  }
  await f.expectError(promote('alice', 'decision', 'nope'), 400, 'BAD_REQUEST');
  assert.deepEqual(await counts(), [0, 0, 0]);

  // Inside the rule: inner keeps an internal decision; core opens a public channel's decision to guests.
  const kept = await promote('ivan', 'decision', 'internal');
  assert.equal(kept.status, 201, JSON.stringify(kept.json));
  assert.equal((await f.call('olive', '/decisions/' + promotionMade.parse(kept.json).object_id)).status, 200);
  const open = await f.channel('alice', 'public', 'public', ['gus']);
  const agreed = await f.post('alice', open.id, 'FAKE public plan ' + randomUUID());
  const opened = await promote('alice', 'decision', 'public', open.id, agreed.id);
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  const seen = await f.call('gus', '/decisions/' + promotionMade.parse(opened.json).object_id);
  assert.equal(seen.status, 200, JSON.stringify(seen.json));
  const item = await promote('ivan', 'work_item', 'confidential');
  assert.equal(item.status, 201, JSON.stringify(item.json));
  assert.equal((await sql<{ data_level: string }>`select data_level from work_items where tenant_id = ${f.tenantId}
    and id = ${promotionMade.parse(item.json).object_id}`.execute(admin)).rows[0]?.data_level, 'confidential');
  assert.deepEqual(await counts(), [2, 1, 3]);
});

// A public channel's work item is internal unless core or inner picks 公開; from an internal or a confidential
// channel it keeps the channel's level (the tests above). A guest not invited to the channel does not read its messages,
// so they do not read the default copy either.
void test('a guest who was not invited does not read a work item promoted from a public channel by default; 公開 is picked', async () => {
  const f = await fixture({ alice: 'core', ivan: 'inner', olive: 'outer', gus: 'guest', gil: 'guest' });
  const open = await f.channel('alice', 'public', 'public', ['gus']);
  const said = await f.post('alice', open.id, 'FAKE public plan ' + randomUUID());
  const promote = async (who: string, level: { data_level?: string } = {}) => {
    const made = await f.call(who, '/promotions', {
      source_kind: 'channel', channel_id: open.id, message_ids: [said.id], target_kind: 'work_item', title: 'FAKE', ...level,
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const id = promotionMade.parse(made.json).object_id;
    const { rows } = await sql<{ data_level: string }>`select data_level from work_items where tenant_id = ${f.tenantId}
      and id = ${id}`.execute(admin);
    return { id, level: rows[0]?.data_level };
  };
  const reads = async (id: string) => Promise.all(['ivan', 'olive', 'gus', 'gil'].map(async (who) => {
    const one = (await f.call(who, '/work-items/' + id)).status;
    const listed = workItemPage.parse((await f.call(who, '/work-items?limit=100')).json).items.some((item) => item.id === id);
    return [one, listed];
  }));

  const usual = await promote('ivan');
  assert.equal(usual.level, 'internal');
  assert.deepEqual(await reads(usual.id), [[200, true], [200, true], [404, false], [404, false]]);

  const opened = await promote('ivan', { data_level: 'public' });
  assert.equal(opened.level, 'public');
  assert.deepEqual(await reads(opened.id), [[200, true], [200, true], [200, true], [200, true]]);
  await f.expectError(f.call('olive', '/promotions', {
    source_kind: 'channel', channel_id: open.id, message_ids: [said.id], target_kind: 'work_item', title: 'FAKE', data_level: 'public',
  }), 403, 'FORBIDDEN', levelPickMessage);

  // A work item that is already public stays public: nothing rewrites existing rows.
  const earlier = 'wi_' + randomUUID().replaceAll('-', '').slice(0, 20);
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
    values (${earlier}, ${f.tenantId}, 'FAKE earlier', 'FAKE', ${f.ids.alice}, 'open', ${f.ids.alice}, 'public')`.execute(admin);
  assert.deepEqual(await reads(earlier), [[200, true], [200, true], [200, true], [200, true]]);
});

void test('a guest cannot promote a public channel message into a decision or a work item they would not read (403, nothing made); an outer member can', async () => {
  const f = await fixture({ alice: 'core', olive: 'outer', gus: 'guest' });
  // A guest reads a public channel only as a member of it (014), so gus is invited.
  const open = await f.channel('alice', 'public', 'public', ['gus']);
  const said = await f.post('alice', open.id, 'FAKE public plan ' + randomUUID());
  const promote = (who: string, target_kind: 'work_item' | 'decision') => f.call(who, '/promotions', {
    source_kind: 'channel', channel_id: open.id, message_ids: [said.id], target_kind, title: 'FAKE',
  });
  const counts = () => Promise.all([count('decisions', f.tenantId), count('message_promotions', f.tenantId)]);
  await f.expectError(promote('gus', 'decision'), 403, 'FORBIDDEN');
  assert.deepEqual(await counts(), [0, 0]);
  assert.equal((await f.auditRows()).filter((row) => row.action === 'promotion.accepted').length, 0);

  // A guest's work item from a public channel would be internal, which a guest does not read: a member promotes it.
  await f.expectError(promote('gus', 'work_item'), 403, 'FORBIDDEN', unreadWorkItemMessage);
  assert.deepEqual(await counts(), [0, 0]);
  assert.equal(await count('work_items', f.tenantId), 0);

  const outer = await promote('olive', 'decision');
  assert.equal(outer.status, 201, JSON.stringify(outer.json));
  const item = await promote('olive', 'work_item');
  assert.equal(item.status, 201, JSON.stringify(item.json));
  assert.deepEqual(await counts(), [1, 2]);
  assert.equal(await count('work_items', f.tenantId), 1);
});

// A channel member reads the channel above their own tier (br_can_read_channel), not the work item it would make.
void test('an outer member of a confidential channel cannot promote a work item they would not read (403, nothing made)', async () => {
  const f = await fixture({ alice: 'core', olive: 'outer' });
  const room = await f.channel('alice', 'public', 'confidential', ['olive']);
  const said = await f.post('alice', room.id, 'FAKE confidential plan ' + randomUUID());
  await f.expectError(f.call('olive', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [said.id], target_kind: 'work_item', title: 'FAKE',
  }), 403, 'FORBIDDEN', unreadWorkItemMessage);
  assert.deepEqual(await Promise.all([count('work_items', f.tenantId), count('message_promotions', f.tenantId)]), [0, 0]);
  assert.equal((await f.auditRows()).filter((row) => row.action === 'promotion.accepted').length, 0);
});

void test('a channel promotion is read by its asker and by readers of its result; others, a guest included, get 404', async () => {
  const f = await fixture({ alice: 'core', olive: 'outer', ivan: 'inner', gus: 'guest' });
  const open = await f.channel('alice', 'public', 'public', ['gus']);
  const said = await f.post('alice', open.id, 'FAKE public plan ' + randomUUID());
  const promote = async (who: string, target_kind: 'work_item' | 'decision', level: { data_level?: string } = {}) => {
    const made = await f.call(who, '/promotions', {
      source_kind: 'channel', channel_id: open.id, message_ids: [said.id], target_kind, title: 'FAKE title',
      note: 'FAKE note that is the decision itself', ...level,
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    return promotionMade.parse(made.json);
  };
  const read = (who: string, id: string) => f.call(who, '/promotions/' + id);

  // A decision is confidential by default (107): the outer asker and an inner member read its promotion; the guest
  // (who reads the channel and the message) and the outer member who did not ask do not.
  const decision = await promote('olive', 'decision');
  for (const who of ['olive', 'ivan', 'alice']) {
    const seen = await read(who, decision.promotion.id);
    assert.equal(seen.status, 200, who + ' ' + JSON.stringify(seen.json));
    assert.equal(promotionDetail.parse(seen.json).note, 'FAKE note that is the decision itself');
  }
  await f.expectError(read('gus', decision.promotion.id), 404, 'NOT_FOUND');
  assert.equal((await f.call('gus', '/decisions/' + decision.object_id)).status, 404);
  // Its outer asker reads the request she made, not the confidential decision itself.
  assert.equal((await f.call('olive', '/decisions/' + decision.object_id)).status, 404);
  const views = z.object({ items: z.array(z.object({ id: z.string() }).loose()) })
    .parse((await f.call('olive', '/decision-views?view=history&limit=100')).json).items;
  assert.ok(!views.some((row) => row.id === decision.object_id), 'not in her decision views either');

  // A public work item (core picked 公開) is the guest's to read, so is its promotion; the rule follows the result's
  // level when it changes.
  const item = await promote('alice', 'work_item', { data_level: 'public' });
  const guestSees = await read('gus', item.promotion.id);
  assert.equal(guestSees.status, 200, JSON.stringify(guestSees.json));
  assert.equal(promotionDetail.parse(guestSees.json).title, 'FAKE title');
  await sql`update work_items set data_level = 'confidential' where tenant_id = ${f.tenantId}
    and id = ${item.object_id}`.execute(admin);
  await f.expectError(read('gus', item.promotion.id), 404, 'NOT_FOUND');
  // Nor when the item is the guest's own: its row is theirs under RLS (107), so here only the level says no.
  await sql`update work_items set owner_id = ${f.ids.gus} where tenant_id = ${f.tenantId}
    and id = ${item.object_id}`.execute(admin);
  await f.expectError(read('gus', item.promotion.id), 404, 'NOT_FOUND');
  assert.equal((await f.call('gus', '/work-items/' + item.object_id)).status, 404);
  assert.equal((await read('ivan', item.promotion.id)).status, 200);

  // A result that is gone leaves the asker alone.
  await sql`delete from work_items where tenant_id = ${f.tenantId} and id = ${item.object_id}`.execute(admin);
  assert.equal((await read('alice', item.promotion.id)).status, 200);
  await f.expectError(read('ivan', item.promotion.id), 404, 'NOT_FOUND');
});

void test('of many requests, a person can open those made in a channel whose own page opens, and none made in a DM', async () => {
  const f = await dmFixture({ olive: 'outer', gus: 'guest' });
  const room = await f.channel('alice', 'public', 'public', ['gus']);
  const said = await f.post('alice', room.id, 'FAKE plan');
  const promote = async (who: string, target_kind: 'work_item' | 'decision', data_level?: string) => {
    const made = await f.call(who, '/promotions', { source_kind: 'channel', channel_id: room.id, message_ids: [said.id], target_kind,
      title: 'FAKE title', note: 'FAKE note', ...(data_level ? { data_level } : {}) });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    return promotionMade.parse(made.json).promotion.id;
  };
  const ids = [await promote('olive', 'decision'), await promote('alice', 'work_item', 'public')];
  const inDm = (await f.ask([(await f.send('bob', 'FAKE text')).id])).id;
  const opens: Record<string, number> = {};
  for (const who of ['alice', 'bob', 'olive', 'gus']) {
    const pages = await Promise.all(ids.map(async (id) => ({ id, status: (await f.call(who, '/promotions/' + id)).status })));
    const session = { tenantId: f.tenantId, userId: f.ids[who] };
    const listed = await withSession(db, session, async (tx) =>
      openableChannelPromotionIds(tx, session, await readableLevels(sync, tx, session), [...ids, inDm, 'prm_absent']));
    assert.deepEqual([...listed].sort(), pages.filter((page) => page.status === 200).map((page) => page.id).sort(), who);
    opens[who] = listed.size;
  }
  assert.deepEqual(opens, { alice: 2, bob: 2, olive: 2, gus: 1 });
  assert.equal((await f.call('bob', '/promotions/' + inDm)).status, 200);
});

void test('channel promotions: outsiders get 404, private channels and removed or foreign messages are refused', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner' });
  const hidden = await f.channel('alice', 'private', 'internal', ['bob']);
  const hiddenMessage = await f.post('alice', hidden.id, 'FAKE private ' + randomUUID());
  const room = await f.channel('alice', 'public', 'internal');
  const other = await f.channel('alice', 'public', 'internal');
  const message = await f.post('alice', room.id, 'FAKE public ' + randomUUID());
  const foreign = await f.post('alice', other.id, 'FAKE other room ' + randomUUID());
  const removed = await f.post('alice', room.id, 'FAKE removed ' + randomUUID());
  await sql`update messages set body = '', deleted_at = clock_timestamp(), deleted_by = 'admin'
    where tenant_id = ${f.tenantId} and id = ${removed.id}`.execute(admin);
  const ask = (who: string, channelId: string, messageIds: string[]) => f.call(who, '/promotions', {
    source_kind: 'channel', channel_id: channelId, message_ids: messageIds, target_kind: 'work_item', title: 'FAKE',
  });

  await f.expectError(ask('carol', hidden.id, [hiddenMessage.id]), 404, 'NOT_FOUND');
  await f.expectError(ask('bob', hidden.id, [hiddenMessage.id]), 409, 'CONFLICT', privateChannelMessage);
  await f.expectError(ask('alice', hidden.id, [hiddenMessage.id]), 409, 'CONFLICT', privateChannelMessage);
  await f.expectError(ask('alice', room.id, [message.id, foreign.id]), 404, 'NOT_FOUND');
  await f.expectError(ask('alice', room.id, ['msg_' + randomUUID()]), 404, 'NOT_FOUND');
  await f.expectError(ask('alice', room.id, [message.id, removed.id]), 409, 'CONFLICT', removedMessageMessage);
  await f.expectError(ask('alice', room.id, [message.id, message.id]), 400, 'BAD_REQUEST');
  await f.expectError(ask('alice', room.id, []), 400, 'BAD_REQUEST');
  await f.expectError(f.call('alice', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE',
    space_id: 'spc_' + randomUUID(),
  }), 404, 'NOT_FOUND');
  const unit = await f.call('alice', '/org-units', { kind: 'department', name: 'dept-' + randomUUID().slice(0, 8),
    description: '', due_on: null, data_level: 'internal', lead_user_id: f.ids.bob, member_ids: [], agent_ids: [] });
  assert.equal(unit.status, 201, JSON.stringify(unit.json));
  const unitChannel = String(orgUnitDetail.parse(unit.json).channel_id);
  const unitMessage = await f.post('bob', unitChannel, 'FAKE department ' + randomUUID());
  await f.expectError(ask('bob', unitChannel, [unitMessage.id]), 409, 'CONFLICT', privateChannelMessage);
  await f.expectError(ask('carol', unitChannel, [unitMessage.id]), 404, 'NOT_FOUND');
  assert.deepEqual(await Promise.all([count('work_items', f.tenantId), count('decisions', f.tenantId),
    count('message_promotions', f.tenantId)]), [0, 0, 0]);
});

// 必測 12: another workspace's channel or messages are 404, and promotions are not on the Bridge routes.
void test('another workspace gets 404, and the Bridge routes have no promotions', async () => {
  const home = await fixture({ alice: 'core' });
  const away = await fixture({ alice: 'core' });
  const room = await home.channel('alice', 'public', 'internal');
  const message = await home.post('alice', room.id, 'FAKE home ' + randomUUID());
  await away.expectError(away.call('alice', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE',
  }), 404, 'NOT_FOUND');
  const awayRoom = await away.channel('alice', 'public', 'internal');
  await away.expectError(away.call('alice', '/promotions', {
    source_kind: 'channel', channel_id: awayRoom.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE',
  }), 404, 'NOT_FOUND');
  const bridge = await home.call('alice', '/bridge/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE',
  });
  assert.ok(bridge.status === 401 || bridge.status === 404, JSON.stringify(bridge));
  assert.deepEqual(await Promise.all([count('work_items', home.tenantId), count('message_promotions', home.tenantId),
    count('message_promotions', away.tenantId)]), [0, 0, 0]);
  // Signed out: 401.
  await home.expectError(home.call('nobody', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE',
  }), 401, 'UNAUTHORIZED');
});


async function dmFixture(more: Record<string, Tier> = {}) {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner', ...more });
  const opened = await f.call('bob', '/dms', { user_id: f.ids.alice });
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  const dm = dmRecord.parse(opened.json);
  const send = async (who: string, body: string) => {
    const sent = await f.call(who, '/dms/' + dm.id + '/messages', { body });
    assert.equal(sent.status, 201, JSON.stringify(sent.json));
    return dmMessageRecord.parse(sent.json);
  };
  const ask = async (messageIds: string[], title = 'FAKE-DM-TITLE-' + randomUUID(), note = 'FAKE note') => {
    const asked = await f.call('bob', '/promotions', {
      source_kind: 'dm', dm_id: dm.id, message_ids: messageIds, target_kind: 'work_item', title, note,
    });
    assert.equal(asked.status, 201, JSON.stringify(asked.json));
    return promotionResult.parse(asked.json).promotion;
  };
  const objects = async () => Promise.all([count('work_items', f.tenantId), count('decisions', f.tenantId)]);
  return { ...f, dm, send, ask, objects };
}

// 必測 1, 6, 3 (level), 13: a request copies nothing until the other person accepts; then only the chosen messages, as a
// confidential work item owned by the asker. Events and audit carry ids and kinds only.
void test('a DM request makes nothing until the other person accepts; then only the chosen messages are copied', async () => {
  const f = await dmFixture();
  const chosen = await f.send('bob', 'FAKE chosen ' + randomUUID());
  const skipped = await f.send('alice', 'FAKE not chosen ' + randomUUID());
  const answer = await f.send('alice', 'FAKE chosen answer ' + randomUUID());
  const title = 'FAKE-DM-TITLE-' + randomUUID();
  const request = await f.ask([answer.id, chosen.id], title);
  assert.deepEqual([request.status, request.requested_by, request.counterpart_id, request.result_object_id],
    ['pending', f.ids.bob, f.ids.alice, null]);
  assert.ok(request.expires_at && Date.parse(request.expires_at) - Date.parse(request.created_at) === promotionExpiryDays * 86400000);
  assert.deepEqual(await f.objects(), [0, 0]);

  // Both people see it; to_me and by_me split it; the detail gives the ids while it waits, never the text.
  const toMe = promotionList.parse((await f.call('alice', '/promotions?role=to_me')).json).items;
  assert.deepEqual(toMe.map((item) => item.id), [request.id]);
  assert.deepEqual(promotionList.parse((await f.call('bob', '/promotions?role=to_me')).json).items, []);
  assert.deepEqual(promotionList.parse((await f.call('bob', '/promotions?role=by_me&status=pending')).json).items.map((item) => item.id), [request.id]);
  const detail = promotionDetail.parse((await f.call('alice', '/promotions/' + request.id)).json);
  assert.deepEqual([...(detail.message_ids ?? [])].sort(), [answer.id, chosen.id].sort());
  assert.ok(!JSON.stringify(detail).includes(chosen.body));

  const accepted = await f.call('alice', '/promotions/' + request.id + '/accept', {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  const made = promotionMade.parse(accepted.json);
  assert.equal(made.promotion.status, 'accepted');
  const item = (await sql<{ title: string; description: string; data_level: string; owner_id: string; created_by: string }>`select
      title, description, data_level, owner_id, created_by from work_items where tenant_id = ${f.tenantId} and id = ${made.object_id}`
    .execute(admin)).rows[0];
  assert.ok(item);
  assert.deepEqual([item.title, item.data_level, item.owner_id, item.created_by], [title, 'confidential', f.ids.bob, f.ids.alice]);
  assert.ok(item.description.includes(chosen.body) && item.description.includes(answer.body));
  assert.ok(item.description.indexOf(chosen.body) < item.description.indexOf(answer.body), 'copied in DM order');
  assert.ok(!item.description.includes(skipped.body), 'a message nobody chose is not copied');
  assert.ok(item.description.endsWith('來自私訊（雙方同意）'));
  assert.deepEqual(await f.objects(), [1, 0]);
  // Decided: no ids any more; a second answer is refused.
  assert.equal(promotionDetail.parse((await f.call('bob', '/promotions/' + request.id)).json).message_ids, null);
  await f.expectError(f.call('alice', '/promotions/' + request.id + '/decline', {}), 409, 'CONFLICT');

  const records = (await f.auditRows()).filter((row) => row.action.startsWith('promotion.'));
  assert.deepEqual(records.map((row) => [row.action, row.actor_id, row.object_id]),
    [['promotion.requested', f.ids.bob, request.id], ['promotion.accepted', f.ids.alice, request.id]]);
  const logged = JSON.stringify(await f.auditRows()) + JSON.stringify((await sql`select payload from events
    where tenant_id = ${f.tenantId}`.execute(admin)).rows);
  for (const text of [title, chosen.body, answer.body, skipped.body]) assert.ok(!logged.includes(text), 'no text in audit or events');
});

void test('the DM read route gives only the named messages of that DM, oldest first, to its two people', async () => {
  const f = await dmFixture();
  const first = await f.send('bob', 'FAKE first ' + randomUUID());
  const other = await f.send('alice', 'FAKE not named ' + randomUUID());
  const last = await f.send('alice', 'FAKE last ' + randomUUID());
  const withCarol = dmRecord.parse((await f.call('alice', '/dms', { user_id: f.ids.carol })).json);
  const elsewhere = dmMessageRecord.parse((await f.call('alice', '/dms/' + withCarol.id + '/messages', { body: 'FAKE elsewhere ' + randomUUID() })).json);
  const read = async (who: string, named: string[], extra = '') =>
    f.call(who, '/dms/' + f.dm.id + '/messages?ids=' + named.join(',') + extra);

  const page = dmMessagePage.parse((await read('alice', [last.id, first.id, elsewhere.id])).json);
  assert.deepEqual(page.items.map((item) => item.body), [first.body, last.body]);
  assert.equal(page.has_more, false);
  await f.expectError(read('carol', [first.id]), 404, 'NOT_FOUND');
  assert.equal((await f.call('bob', '/dm-messages/' + first.id, undefined, 'DELETE')).status, 200);
  const removed = dmMessagePage.parse((await read('alice', [first.id])).json).items[0];
  assert.ok(removed.deleted_at);
  assert.ok(!JSON.stringify(removed).includes(first.body));

  await f.expectError(read('alice', [first.id], '&before=' + other.id), 400, 'BAD_REQUEST');
  await f.expectError(read('alice', []), 400, 'BAD_REQUEST');
  await f.expectError(read('alice', Array.from({ length: 21 }, (_, index) => 'dmm_' + String(index))), 400, 'BAD_REQUEST');
});

void test('an accepted DM copy is read by core and inner members only; outer members and guests get 404 and do not list it', async () => {
  const f = await dmFixture({ olive: 'outer', gus: 'guest' });
  const secret = 'FAKE-DM-SECRET-' + randomUUID();
  const request = await f.ask([(await f.send('bob', secret)).id]);
  const accepted = await f.call('alice', '/promotions/' + request.id + '/accept', {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  const objectId = promotionMade.parse(accepted.json).object_id;
  for (const who of ['alice', 'bob', 'carol']) {
    const one = await f.call(who, '/work-items/' + objectId);
    assert.equal(one.status, 200, who + ' ' + JSON.stringify(one.json));
    assert.ok(JSON.stringify(one.json).includes(secret), who);
    const list = await f.call(who, '/work-items?limit=100');
    assert.equal(list.status, 200);
    assert.deepEqual(workItemPage.parse(list.json).items.map((item) => item.id), [objectId], who);
  }
  for (const who of ['olive', 'gus']) {
    await f.expectError(f.call(who, '/work-items/' + objectId), 404, 'NOT_FOUND');
    const list = await f.call(who, '/work-items?limit=100');
    assert.equal(list.status, 200);
    assert.deepEqual(workItemPage.parse(list.json).items, [], who);
    assert.ok(!JSON.stringify(list.json).includes(secret), who);
  }
});

void test('a guest cannot accept a DM request into a space they do not see (403, nothing made, still pending); an inner member can', async () => {
  const f = await dmFixture({ gus: 'guest' });
  const made = await f.call('alice', '/spaces', { name: 'FAKE space ' + randomUUID(), description: '' });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const spaceId = (made.json as { id: string }).id;
  const ask = async (who: 'gus' | 'carol') => {
    const opened = await f.call('alice', '/dms', { user_id: f.ids[who] });
    assert.equal(opened.status, 201, JSON.stringify(opened.json));
    const dmId = dmRecord.parse(opened.json).id;
    const sent = await f.call('alice', '/dms/' + dmId + '/messages', { body: 'FAKE ' + randomUUID() });
    assert.equal(sent.status, 201, JSON.stringify(sent.json));
    const asked = await f.call('alice', '/promotions', { source_kind: 'dm', dm_id: dmId,
      message_ids: [dmMessageRecord.parse(sent.json).id], target_kind: 'work_item', title: 'FAKE', space_id: spaceId });
    assert.equal(asked.status, 201, JSON.stringify(asked.json));
    return promotionResult.parse(asked.json).promotion.id;
  };
  const toGuest = await ask('gus');
  await f.expectError(f.call('gus', '/promotions/' + toGuest + '/accept', {}), 403, 'FORBIDDEN');
  assert.deepEqual(await f.objects(), [0, 0]);
  assert.equal(promotionDetail.parse((await f.call('gus', '/promotions/' + toGuest)).json).status, 'pending');
  assert.equal((await f.auditRows()).filter((row) => row.action === 'promotion.accepted').length, 0);
  assert.equal((await f.call('gus', '/promotions/' + toGuest + '/decline', {})).status, 200);

  const toInner = await ask('carol');
  const accepted = await f.call('carol', '/promotions/' + toInner + '/accept', {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  const item = (await sql<{ space_id: string | null }>`select space_id from work_items where tenant_id = ${f.tenantId}
    and id = ${promotionMade.parse(accepted.json).object_id}`.execute(admin)).rows[0];
  assert.equal(item.space_id, spaceId);
});

// 必測 2: declined, withdrawn or expired, nothing is made; each leaves one audit record. Asking again for a batch the
// other person declined waits 24 hours.
void test('declined, withdrawn or expired requests make nothing, each audited once', async () => {
  const f = await dmFixture();
  const message = await f.send('bob', 'FAKE line ' + randomUUID());
  const declined = await f.ask([message.id]);
  // Only the other person declines or accepts; only the asker withdraws. Anyone else: 404.
  await f.expectError(f.call('bob', '/promotions/' + declined.id + '/decline', {}), 404, 'NOT_FOUND');
  await f.expectError(f.call('alice', '/promotions/' + declined.id + '/withdraw', {}), 404, 'NOT_FOUND');
  assert.equal((await f.call('alice', '/promotions/' + declined.id + '/decline', {})).status, 200);
  await f.expectError(f.call('bob', '/promotions', {
    source_kind: 'dm', dm_id: f.dm.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE again',
  }), 409, 'CONFLICT', declinedAgainMessage);

  const other = await f.send('alice', 'FAKE other ' + randomUUID());
  const withdrawn = await f.ask([other.id]);
  const withdrew = await f.call('bob', '/promotions/' + withdrawn.id + '/withdraw', {});
  assert.equal(promotionResult.parse(withdrew.json).promotion.status, 'withdrawn');
  await f.expectError(f.call('alice', '/promotions/' + withdrawn.id + '/accept', {}), 409, 'CONFLICT', decidedMessage);

  // 必測 9: past its 7 days (moved by the owner, no sleeping), accept is refused and it is expired.
  const late = await f.ask([other.id, message.id]);
  await sql`update message_promotions set expires_at = clock_timestamp() - interval '1 minute'
    where tenant_id = ${f.tenantId} and id = ${late.id}`.execute(admin);
  await f.expectError(f.call('alice', '/promotions/' + late.id + '/accept', {}), 409, 'CONFLICT', expiredMessage);
  assert.equal(promotionDetail.parse((await f.call('bob', '/promotions/' + late.id)).json).status, 'expired');

  assert.deepEqual(await f.objects(), [0, 0]);
  const actions = (await f.auditRows()).filter((row) => row.action.startsWith('promotion.')).map((row) => [row.action, row.object_id]);
  assert.deepEqual(actions, [
    ['promotion.requested', declined.id], ['promotion.declined', declined.id],
    ['promotion.requested', withdrawn.id], ['promotion.withdrawn', withdrawn.id],
    ['promotion.requested', late.id], ['promotion.expired', late.id],
  ]);
});

// 必測 4, 5, 12: a third person of the workspace, another workspace and the asker cannot read or answer it.
void test('only the two people see a DM request; the asker cannot accept it; nobody else can answer', async () => {
  const f = await dmFixture();
  const message = await f.send('alice', 'FAKE line ' + randomUUID());
  const request = await f.ask([message.id]);
  for (const path of ['', '/accept', '/decline', '/withdraw']) {
    await f.expectError(f.call('carol', '/promotions/' + request.id + path, path ? {} : undefined), 404, 'NOT_FOUND');
  }
  assert.deepEqual(promotionList.parse((await f.call('carol', '/promotions?role=to_me')).json).items, []);
  await f.expectError(f.call('bob', '/promotions/' + request.id + '/accept', {}), 404, 'NOT_FOUND');
  // A DM of other people, or messages of another DM: 404.
  await f.expectError(f.call('carol', '/promotions', {
    source_kind: 'dm', dm_id: f.dm.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE',
  }), 404, 'NOT_FOUND');
  const away = await fixture({ alice: 'core' });
  await away.expectError(away.call('alice', '/promotions/' + request.id), 404, 'NOT_FOUND');
  await away.expectError(away.call('alice', '/promotions/' + request.id + '/accept', {}), 404, 'NOT_FOUND');
  await f.expectError(f.call('bob', '/promotions', {
    source_kind: 'dm', dm_id: f.dm.id, message_ids: [message.id], target_kind: 'decision', title: 'FAKE',
  }), 400, 'BAD_REQUEST');
  assert.equal(promotionDetail.parse((await f.call('alice', '/promotions/' + request.id)).json).status, 'pending');
  assert.deepEqual(await f.objects(), [0, 0]);
});

// Spec 第 3 節 (新風險 2): at most promotionDailyLimit (50) DM requests a person a day; the next one answers 429
// RATE_LIMITED and writes nothing. The first 49 are written by the owner, to stay clear of the route's per-minute limiter.
void test('the 51st DM request of one day answers 429 and makes no request', async () => {
  const f = await dmFixture();
  const message = await f.send('bob', 'FAKE limit ' + randomUUID());
  const first = await f.ask([message.id]);
  await sql`insert into message_promotions select (jsonb_populate_record(null::message_promotions, to_jsonb(p)
      || jsonb_build_object('id', 'prm_' || gen_random_uuid(), 'status', 'withdrawn', 'decided_at', clock_timestamp()))).*
    from message_promotions p, generate_series(1, ${promotionDailyLimit - 2}::int) where p.tenant_id = ${f.tenantId}
      and p.id = ${first.id}`.execute(admin);
  await f.ask([message.id]);
  assert.equal(await count('message_promotions', f.tenantId), promotionDailyLimit);
  await f.expectError(f.call('bob', '/promotions', {
    source_kind: 'dm', dm_id: f.dm.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE one too many',
  }), 429, 'RATE_LIMITED');
  assert.equal(await count('message_promotions', f.tenantId), promotionDailyLimit);
  // The limit is per person: the other one of the DM still asks.
  const asked = await f.call('alice', '/promotions', {
    source_kind: 'dm', dm_id: f.dm.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE other asker',
  });
  assert.equal(asked.status, 201, JSON.stringify(asked.json));
});

void test('a message changed after the request expires it; a departed asker leaves DM_PEER_LEFT', async () => {
  const f = await dmFixture();
  const edited = await f.send('bob', 'FAKE before ' + randomUUID());
  const request = await f.ask([edited.id]);
  assert.equal((await f.call('bob', '/dm-messages/' + edited.id, { body: 'FAKE after ' + randomUUID() }, 'PATCH')).status, 200);
  await f.expectError(f.call('alice', '/promotions/' + request.id + '/accept', {}), 409, 'CONFLICT', staleMessage);
  assert.equal(promotionDetail.parse((await f.call('alice', '/promotions/' + request.id)).json).status, 'expired');

  const deleted = await f.send('alice', 'FAKE soon gone ' + randomUUID());
  const second = await f.ask([deleted.id]);
  assert.equal((await f.call('alice', '/dm-messages/' + deleted.id, undefined, 'DELETE')).status, 200);
  await f.expectError(f.call('alice', '/promotions/' + second.id + '/accept', {}), 409, 'CONFLICT', staleMessage);

  const kept = await f.send('alice', 'FAKE kept ' + randomUUID());
  const third = await f.ask([kept.id]);
  assert.equal((await f.call('bob', workspaceApiPaths.leave.slice('/api'.length), {})).status, 204);
  await f.expectError(f.call('alice', '/promotions/' + third.id + '/accept', {}), 409, 'DM_PEER_LEFT');
  assert.deepEqual(await f.objects(), [0, 0]);
});

// 必測 4 (realtime): the other person hears the request, the asker hears the answer, each with ids only; a third person
// of the workspace hears nothing about it.
void test('realtime: the request reaches the other person, the answer the asker, and a third person nothing', async () => {
  const f = await dmFixture();
  const origin = 'http://localhost:5189';
  const bus = createPgRealtimeBus(url, () => undefined);
  const server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: f.app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  const gateway = attachRealtime(server, { db, bus, resolveSession: f.resolveSession, trustedOrigins: new Set([origin]) });
  const sockets: WebSocket[] = [];
  try {
    await bus.ready();
    const base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
    const online = async (who: string) => {
      const socket = new WebSocket('ws://' + base + realtimePath, { headers: { origin, cookie: who } });
      sockets.push(socket);
      const frames: ServerEvent[] = [];
      socket.on('message', (data: Buffer) => { frames.push(serverEvent.parse(JSON.parse(data.toString('utf8')))); });
      socket.on('error', () => undefined);
      const until = async (found: () => boolean, what: string) => {
        for (const started = Date.now(); !found();) {
          if (Date.now() - started > 3000) throw new Error(who + ' timed out waiting for ' + what);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      await until(() => frames.some((frame) => frame.type === 'hello'), 'hello');
      const promotions = () => frames.filter((frame) => frame.type.startsWith('promotion.'));
      return { promotions, until };
    };
    const [asker, other, third] = [await online('bob'), await online('alice'), await online('carol')];
    const secret = 'FAKE realtime ' + randomUUID();
    const request = await f.ask([(await f.send('bob', secret)).id]);
    await other.until(() => other.promotions().length > 0, 'promotion.requested');
    assert.equal((await f.call('alice', '/promotions/' + request.id + '/decline', {})).status, 200);
    await asker.until(() => asker.promotions().length > 0, 'promotion.decided');
    // Give a stray event to the third person time to arrive before saying none came.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(other.promotions(), [{ type: 'promotion.requested', promotion_id: request.id }]);
    assert.deepEqual(asker.promotions(), [{ type: 'promotion.decided', promotion_id: request.id, status: 'declined' }]);
    assert.deepEqual(third.promotions(), []);
    assert.ok(!JSON.stringify([other.promotions(), asker.promotions()]).includes(secret));
  } finally {
    for (const socket of sockets) socket.close();
    await gateway.close();
    await new Promise((resolve) => { server.close(resolve); });
    await bus.close();
  }
});

// 必測 11: two accepts at once make one object.
void test('two accepts at once make one work item', async () => {
  const f = await dmFixture();
  const message = await f.send('bob', 'FAKE race ' + randomUUID());
  const request = await f.ask([message.id]);
  const answers = await Promise.all([1, 2].map(() => f.call('alice', '/promotions/' + request.id + '/accept', {})));
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409]);
  assert.deepEqual(await f.objects(), [1, 0]);
});

void test('the daily sweep expires only past-due requests', async () => {
  const f = await dmFixture();
  const message = await f.send('bob', 'FAKE sweep ' + randomUUID());
  const due = await f.ask([message.id]);
  const waiting = await f.ask([message.id]);
  await sql`update message_promotions set expires_at = clock_timestamp() - interval '1 minute'
    where tenant_id = ${f.tenantId} and id = ${due.id}`.execute(admin);
  // Only the sync role lists the workspaces; the app role is refused.
  await assert.rejects(sql`select br_promotion_sweep_tenants()`.execute(db), { code: '42501' });
  const swept = await sweepPromotions(db, syncDb, audit, () => undefined);
  assert.ok(swept.expired >= 1);
  const statuses = (await sql<{ id: string; status: string }>`select id, status from message_promotions
    where tenant_id = ${f.tenantId} order by created_at`.execute(admin)).rows;
  assert.deepEqual(statuses, [{ id: due.id, status: 'expired' }, { id: waiting.id, status: 'pending' }]);
  const expired = (await f.auditRows()).filter((row) => row.action === 'promotion.expired');
  assert.deepEqual(expired.map((row) => [row.object_id, row.actor_id]), [[due.id, null]]);
});

// The promotion routes are for signed-in people: never on the Bridge (token) or webhook routes.
void test('promotions are mounted for signed-in people only, never on the Bridge or webhook routes', () => {
  const app = createApp(db, () => Promise.resolve(null), audit, { authzSync: sync, orchestrator });
  const paths = [...new Set(app.routes.filter((route) => route.path.includes('promotions')).map((route) => route.path))].sort();
  assert.deepEqual(paths, ['/api/promotions', '/api/promotions/:id', '/api/promotions/:id/accept',
    '/api/promotions/:id/decline', '/api/promotions/:id/withdraw']);
});

const attachFile = (table: 'channel_files' | 'dm_files', at: { tenantId: string; conversationId: string; ownerId: string; messageId: string }) => {
  const id = 'att_s5k01h_' + randomUUID();
  const values = sql`values (${id}, ${at.tenantId}, ${at.conversationId}, ${at.ownerId}, ${'FAKE-hidden-name-' + randomUUID() + '.txt'},
    'text/plain', 4, ${Buffer.from('FAKE')}, ${at.messageId})`;
  return table === 'channel_files'
    ? sql`insert into channel_files (id, tenant_id, channel_id, owner_id, name, mime_type, size, content, message_id) ${values}`.execute(admin)
    : sql`insert into dm_files (id, tenant_id, dm_id, owner_id, name, mime_type, size, content, message_id) ${values}`.execute(admin);
};
/** A message's text the way a copy shows it: a mark before every line. */
const quoted = (body: string) => body.split('\n').map((line) => '> ' + line).join('\n');
/** The text of each copied block (the lines after "author · time"), in order. */
const copiedBodies = (description: string) => description.split('\n\n').filter((block) => / · \d{4}-/.test(block))
  .map((block) => block.slice(block.indexOf('\n') + 1));

void test('a channel message with files is copied with a note and no file; files only is just the note', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const room = await f.channel('alice', 'public', 'internal');
  const withText = await f.post('alice', room.id, 'FAKE text and a file ' + randomUUID());
  const filesOnly = await f.post('alice', room.id, 'FAKE files only soon ' + randomUUID());
  const plain = await f.post('alice', room.id, 'FAKE no file ' + randomUUID());
  const at = { tenantId: f.tenantId, conversationId: room.id, ownerId: f.ids.alice };
  await attachFile('channel_files', { ...at, messageId: withText.id });
  // Two files on one message: still one note, no count.
  await attachFile('channel_files', { ...at, messageId: filesOnly.id });
  await attachFile('channel_files', { ...at, messageId: filesOnly.id });
  await sql`update messages set body = '' where tenant_id = ${f.tenantId} and id = ${filesOnly.id}`.execute(admin);

  // bob reads the public channel without being a member: he sees its files' existence through RLS (110).
  const made = await f.call('bob', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [withText.id, filesOnly.id, plain.id], target_kind: 'work_item',
    title: 'FAKE-TITLE-' + randomUUID(),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const { object_id: objectId } = promotionMade.parse(made.json);
  const description = (await sql<{ description: string }>`select description from work_items
    where tenant_id = ${f.tenantId} and id = ${objectId}`.execute(admin)).rows[0]?.description ?? '';
  assert.deepEqual(copiedBodies(description), [quoted(withText.body) + '\n（附件未複製）', '（附件未複製）', quoted(plain.body)]);
  assert.ok(description.endsWith('\n\n來自 #' + room.name));
  assert.ok(!description.includes('FAKE-hidden-name') && !description.includes('att_s5k01h_'), 'no file name or id');
});

void test('a DM message of files only is copied as just the note, with no empty line before it', async () => {
  const f = await dmFixture();
  const withText = await f.send('bob', 'FAKE DM text and a file ' + randomUUID());
  const filesOnly = await f.send('alice', 'FAKE DM files only soon ' + randomUUID());
  await attachFile('dm_files', { tenantId: f.tenantId, conversationId: f.dm.id, ownerId: f.ids.bob, messageId: withText.id });
  await attachFile('dm_files', { tenantId: f.tenantId, conversationId: f.dm.id, ownerId: f.ids.alice, messageId: filesOnly.id });
  await sql`update dm_messages set body = '' where tenant_id = ${f.tenantId} and id = ${filesOnly.id}`.execute(admin);

  const request = await f.ask([withText.id, filesOnly.id]);
  const accepted = await f.call('alice', '/promotions/' + request.id + '/accept', {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  const { object_id: objectId } = promotionMade.parse(accepted.json);
  const description = (await sql<{ description: string }>`select description from work_items
    where tenant_id = ${f.tenantId} and id = ${objectId}`.execute(admin)).rows[0]?.description ?? '';
  assert.deepEqual(copiedBodies(description), [quoted(withText.body) + '\n（附件未複製）', '（附件未複製）']);
  assert.ok(!description.includes('FAKE-hidden-name') && !description.includes('att_s5k01h_'), 'no file name or id');
});

/** What an Agent posted in a channel for `asker`, written by the admin role: the app role cannot insert one (119). */
async function agentPost(at: { tenantId: string; channelId: string; asker: string; owner: string; name: string; body: string }) {
  const part = randomUUID();
  const [agentId, handoffId, taskId, id] = ['agt_', 'hnd_', 'tsk_', 'msg_'].map((prefix) => prefix + 's5k01_' + part);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${agentId}, ${at.tenantId}, 'personal', ${at.name}, ${at.owner}, 'FAKE', 'bridge',
        ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
        ${JSON.stringify({ summary: 'FAKE', skills: [], examples: [] })})`.execute(tx);
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${handoffId}, ${at.tenantId}, ${at.asker}, ${agentId}, 1, '{}'::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        request_id, finished_at)
      values (${taskId}, ${at.tenantId}, ${handoffId}, ${agentId}, ${at.asker}, 'succeeded', 'bridge', 'public',
        ${'req_' + part}, now())`.execute(tx);
    await sql`with numbered as (update channels set last_seq = last_seq + 1
        where tenant_id = ${at.tenantId} and id = ${at.channelId} returning last_seq)
      insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, task_id, expects_reply, depth)
      select ${id}, ${at.tenantId}, ${at.channelId}, last_seq, 'general', ${at.body}, ${at.asker}, 'agent_message', ${agentId},
        ${taskId}, false, 1 from numbered`.execute(tx);
  });
  return { id, agentId };
}

/** The author of each copied block (the line above the text, before the time), in order. */
const copiedAuthors = (copy: string) => copy.split('\n\n').map((block) => / · \d{4}-/.exec(block))
  .filter((found) => found !== null).map((found) => found.input.slice(0, found.index));

void test('the copy says an Agent wrote what an Agent wrote, and who asked it; people keep their own lines', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'inner' });
  const room = await f.channel('alice', 'public', 'public', ['carol']);
  const at = { tenantId: f.tenantId, channelId: room.id, asker: f.ids.alice, owner: f.ids.alice };
  const before = await f.post('alice', room.id, 'FAKE by alice ' + randomUUID());
  const spoken = 'FAKE by the Agent ' + randomUUID();
  const agent = await agentPost({ ...at, name: 'FAKE 小研', body: spoken });
  const later = await f.post('carol', room.id, 'FAKE by carol ' + randomUUID());
  // A held message: its row stores the fixed sentence of the server and never the draft, so that is all there is to copy.
  const fixed = '這題涉及金額，我不能自動回。已請負責人確認';
  const held = await agentPost({ ...at, name: 'FAKE 小帳', body: fixed });

  // bob cannot read alice's own Agent, and still gets its name.
  assert.equal((await f.call('bob', '/agents/' + agent.agentId)).status, 404);
  const authors = ['Fake alice', 'FAKE 小研（Agent，Fake alice 交辦）', 'Fake carol', 'FAKE 小帳（Agent，Fake alice 交辦）'];
  for (const [target, table, text] of [['work_item', 'work_items', 'description'], ['decision', 'decisions', 'context']] as const) {
    const made = await f.call('bob', '/promotions', {
      source_kind: 'channel', channel_id: room.id, message_ids: [before.id, agent.id, later.id, held.id], target_kind: target,
      title: 'FAKE-TITLE-' + randomUUID(),
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const copy = (await sql<{ copy: string }>`select ${sql.ref(text)} as copy from ${sql.table(table)}
      where tenant_id = ${f.tenantId} and id = ${promotionMade.parse(made.json).object_id}`.execute(admin)).rows[0]?.copy ?? '';
    assert.deepEqual(copiedAuthors(copy), authors, target);
    assert.deepEqual(copiedBodies(copy), [before.body, spoken, later.body, fixed].map(quoted), target);
  }
});

void test('an Agent whose name is not found is still called an Agent, never the person who asked', () => {
  const line = (kind: string, author: string | null, name: string | null) =>
    channelAuthor({ kind, origin: null, author, agent_name: name });
  assert.equal(line('agent_message', 'Fake alice', null), 'Agent（Fake alice 交辦）');
  assert.equal(line('agent_message', null, null), 'Agent（不明的人 交辦）');
  assert.equal(line('user', 'Fake alice', null), 'Fake alice');
  assert.equal(line('user', null, null), null);
});

const nextLine = 'FAKE next line';
/** A text with every kind of line end, each before another line. */
const manyEnds = (marker: string) => ['\n', '\n\n', '\r\n', '\r', '\v', '\f', '\u0085', '\u2028', '\u2029']
  .reduce((text, end) => text + end + nextLine, 'FAKE ' + marker) + '\nFAKE last';
/** The same text in the copy: every line has the mark, the empty one too. */
const manyEndsCopied = (marker: string) => ['FAKE ' + marker, nextLine, '', ...Array<string>(8).fill(nextLine), 'FAKE last']
  .map((line) => '> ' + line).join('\n');
const copyOf = async (tenantId: string, objectId: string) => (await sql<{ description: string }>`select description from work_items
  where tenant_id = ${tenantId} and id = ${objectId}`.execute(admin)).rows[0]?.description ?? '';
const sentAt = (message: { created_at: string }) => ' · ' + new Date(message.created_at).toISOString();

void test('a channel text is quoted line by line, whatever ends its lines', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const room = await f.channel('alice', 'public', 'internal', ['bob']);
  const marker = randomUUID();
  const message = await f.post('bob', room.id, manyEnds(marker));
  const made = await f.call('bob', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE',
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(await copyOf(f.tenantId, promotionMade.parse(made.json).object_id),
    'Fake bob' + sentAt(message) + '\n' + manyEndsCopied(marker) + '\n\n來自 #' + room.name);
});

void test('a DM text is quoted line by line, whatever ends its lines', async () => {
  const f = await dmFixture();
  const marker = randomUUID();
  const message = await f.send('bob', manyEnds(marker));
  const request = await f.ask([message.id]);
  const accepted = await f.call('alice', '/promotions/' + request.id + '/accept', {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(await copyOf(f.tenantId, promotionMade.parse(accepted.json).object_id),
    '備註：\n> FAKE note\n\nFake bob' + sentAt(message) + '\n' + manyEndsCopied(marker) + '\n\n來自私訊（雙方同意）');
});

void test('a note is quoted line by line, in a channel and in a DM', async () => {
  const f = await dmFixture();
  const room = await f.channel('alice', 'public', 'internal', ['bob']);
  const posted = await f.post('bob', room.id, 'FAKE text');
  const inChannel = randomUUID();
  const made = await f.call('bob', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [posted.id], target_kind: 'work_item', title: 'FAKE', note: manyEnds(inChannel),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(await copyOf(f.tenantId, promotionMade.parse(made.json).object_id),
    '備註：\n' + manyEndsCopied(inChannel) + '\n\nFake bob' + sentAt(posted) + '\n> FAKE text\n\n來自 #' + room.name);

  const sent = await f.send('bob', 'FAKE text');
  const inDm = randomUUID();
  const request = await f.ask([sent.id], 'FAKE', manyEnds(inDm));
  const accepted = await f.call('alice', '/promotions/' + request.id + '/accept', {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(await copyOf(f.tenantId, promotionMade.parse(accepted.json).object_id),
    '備註：\n' + manyEndsCopied(inDm) + '\n\nFake bob' + sentAt(sent) + '\n> FAKE text\n\n來自私訊（雙方同意）');
});

void test('a name in the copy stays on one line and reads in its direction', async () => {
  const f = await dmFixture();
  const room = await f.channel('alice', 'public', 'public');
  const odd = (name: string) => name + '\u2028\u2029\u0085\v\f\u061c\u200e\u200f\u202a\u202e\u2066\u2069  end';
  const plain = (name: string) => name + ' end';
  await sql`update "user" set name = ${odd('FAKE bob')} where id = ${f.ids.bob}`.execute(admin);
  await sql`update channels set name = ${odd(room.name)} where tenant_id = ${f.tenantId} and id = ${room.id}`.execute(admin);

  // An Agent's name holds none of those (212), but any kind of space. The names of the person and the channel have the rest.
  const agent = await agentPost({ tenantId: f.tenantId, channelId: room.id, asker: f.ids.bob, owner: f.ids.bob,
    name: 'FAKE 小研\u00a0\u3000  end', body: 'FAKE by the Agent' });
  const made = await f.call('bob', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [agent.id], target_kind: 'work_item', title: 'FAKE',
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const [author, text, blank, source, ...more] = (await copyOf(f.tenantId, promotionMade.parse(made.json).object_id)).split('\n');
  assert.ok(author.startsWith(plain('FAKE 小研') + '（Agent，' + plain('FAKE bob') + ' 交辦） · '), JSON.stringify(author));
  assert.deepEqual([text, blank, source, more], ['> FAKE by the Agent', '', '來自 #' + plain(room.name), []]);

  const message = await f.send('bob', 'FAKE by bob');
  const request = await f.ask([message.id]);
  const accepted = await f.call('alice', '/promotions/' + request.id + '/accept', {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(await copyOf(f.tenantId, promotionMade.parse(accepted.json).object_id),
    '備註：\n> FAKE note\n\n' + plain('FAKE bob') + sentAt(message) + '\n> FAKE by bob\n\n來自私訊（雙方同意）');
});

void test('a copied summary says whose 幕僚 or whose direct request it was, the way the channel says it', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  const room = await f.channel('alice', 'public', 'internal');
  const summary = async (origin: 'staff' | 'direct' | null) => {
    const id = 'msg_' + randomUUID();
    await sql`with numbered as (update channels set last_seq = last_seq + 1
        where tenant_id = ${f.tenantId} and id = ${room.id} returning last_seq)
      insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, origin)
      select ${id}, ${f.tenantId}, ${room.id}, last_seq, 'general', 'FAKE summary', ${f.ids.alice}, 'agent_summary', ${origin}
      from numbered`.execute(admin);
    return id;
  };
  const ids = [await summary('staff'), await summary('direct'), await summary(null)];
  const made = await f.call('bob', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: ids, target_kind: 'work_item', title: 'FAKE',
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.deepEqual(copiedAuthors(await copyOf(f.tenantId, promotionMade.parse(made.json).object_id)),
    ['Fake alice 的幕僚', 'Fake alice 直接交辦', 'Fake alice 的幕僚']);
});

void test('the marks count: a text that fits only without them is refused, in a channel and in a DM', async () => {
  const f = await dmFixture();
  const room = await f.channel('alice', 'public', 'internal', ['bob']);
  // 9,999 characters in 5,000 lines: 19,999 with the marks, over the 16,000 a work item takes.
  const body = Array<string>(5000).fill('F').join('\n');
  const message = await f.post('bob', room.id, body);
  await f.expectError(f.call('bob', '/promotions', {
    source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE',
  }), 400, 'BAD_REQUEST', copyTooLongMessage);
  const sent = await f.send('bob', body);
  await f.expectError(f.call('bob', '/promotions', {
    source_kind: 'dm', dm_id: f.dm.id, message_ids: [sent.id], target_kind: 'work_item', title: 'FAKE',
  }), 400, 'BAD_REQUEST', copyTooLongMessage);
  assert.deepEqual(await f.objects(), [0, 0]);
});
