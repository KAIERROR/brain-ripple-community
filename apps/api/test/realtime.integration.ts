import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { WebSocket } from 'ws';
import { audit } from '@brain-ripple/audit';
import {
  channelRecord, dmMessagePage, dmMessageRecord, dmRecord, messagePage, messageRecord, messageRemovalRecord, unreadEntry,
} from '@brain-ripple/contracts/chat';
import { closeCodes, realtimePath, serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { createApp } from '../src/app.ts';
import { createAuthenticated } from '../src/auth.ts';
import { openDb, withSystemTenant } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { attachRealtime, createPgRealtimeBus } from '../src/realtime.ts';
import type { GatewayOptions } from '../src/realtime.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { hasSessionCookie } from '../src/session-cookie.ts';
import { upgradeSlots } from '../src/source-limit.ts';
import { notify } from '../src/chat.ts';
import { joinAsFixture } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to test LISTEN reconnects');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
const origin = 'http://localhost:5187';
const run = randomUUID().slice(0, 8);
const users = Object.fromEntries(['a', 'b', 'c', 'd'].map((key) => [key, 'usr_rt_' + key + '_' + run])) as Record<'a' | 'b' | 'c' | 'd', string>;
type Who = keyof typeof users;
const warnings: string[] = [];

// Test identity: a plain cookie naming one of the fixture users stands in for the better-auth session.
const resolveSession = (request: Request): Promise<DbSession | null> => {
  const userId = /(?:^|;\s*)rt_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(userId && Object.values(users).includes(userId) ? { tenantId, userId } : null);
};
const authzSync = new AuthzSync(db, memoryAuthz());
// Only a core member may make channels here (outer may not), so a makes every channel and direct message in this file:
// more than the 10 a minute one person may. Only that limit is widened for this file; the others stay as in production.
const app = createApp(db, resolveSession, audit, { authzSync, rateLimits: { create: slidingWindowLimiter(100, 60_000) } });
const bus = createPgRealtimeBus(url, (message) => warnings.push(message));
let server: Server;
let gateway: ReturnType<typeof attachRealtime>;
let base = '';

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const id of Object.values(users)) {
      await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, id, id === users.a ? 'core' : 'outer');
    }
  });
  assert.ok(await authzSync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  gateway = attachRealtime(server, { db, bus, resolveSession, trustedOrigins: new Set([origin]) });
  await bus.ready();
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
});

after(async () => {
  await gateway.close();
  await new Promise((resolve) => { server.close(resolve); });
  await bus.close();
  await db.destroy();
  await admin.destroy();
});

async function rest(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch('http://' + base + '/api' + path, {
    method,
    headers: { cookie: 'rt_user=' + users[who], ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.ok(response.ok, path + ' ' + String(response.status));
  return response.json() as Promise<unknown>;
}

interface Client {
  socket: WebSocket;
  frames: ServerEvent[];
  closed: Promise<number>;
  next(type: ServerEvent['type'], timeoutMs?: number): Promise<{ event: ServerEvent; ms: number }>;
}

function connect(who: Who | null, headers: Record<string, string> = { origin }): Client {
  const socket = new WebSocket('ws://' + base + realtimePath, {
    headers: { ...headers, ...(who ? { cookie: 'rt_user=' + users[who] } : {}) }, autoPong: false,
  });
  const frames: ServerEvent[] = [];
  const waiters: (() => void)[] = [];
  socket.on('message', (data: Buffer) => {
    frames.push(serverEvent.parse(JSON.parse(data.toString('utf8'))));
    for (const wake of waiters.splice(0)) wake();
  });
  socket.on('error', () => undefined);
  const closed = new Promise<number>((resolve) => { socket.on('close', (code) => { resolve(code); }); });
  return {
    socket, frames, closed,
    async next(type, timeoutMs = 10_000) {
      const started = performance.now();
      const seen = new Set<ServerEvent>();
      while (performance.now() - started < timeoutMs) {
        const found = frames.find((frame) => frame.type === type && !seen.has(frame));
        if (found) {
          frames.splice(frames.indexOf(found), 1);
          return { event: found, ms: performance.now() - started };
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 20);
        });
      }
      throw new Error('Timed out waiting for ' + type + ': it never arrived in ' + String(timeoutMs) + ' ms; arrived: '
        + (frames.map((frame) => frame.type).join() || 'nothing'));
    },
  };
}

/** Lost and late are two failures. next() waits long enough for a busy machine and says when an event never arrived;
 *  this holds an event that did arrive to the one second a push may take. */
function withinASecond({ event, ms }: { event: ServerEvent; ms: number }) {
  assert.ok(ms < 1000, event.type + ' arrived, but late: ' + ms.toFixed(0) + ' ms (at most 1000)');
}

async function online(who: Who) {
  const client = connect(who);
  const hello = (await client.next('hello')).event;
  assert.deepEqual(hello.type === 'hello' && hello.user_id, users[who]);
  return client;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

void test('rejects missing sessions, foreign origins and extra sockets', async () => {
  assert.equal(await connect(null).closed, closeCodes.unauthorized);
  assert.equal(await connect('a', { origin: 'https://evil.example' }).closed, closeCodes.originRejected);
  assert.equal(await connect('a', {}).closed, closeCodes.originRejected);
  const five = await Promise.all([1, 2, 3, 4, 5].map(() => online('d')));
  assert.equal(await connect('d').closed, closeCodes.tooManyConnections);
  for (const client of five) client.socket.close();
  await Promise.all(five.map((client) => client.closed));
  const again = await online('d');
  again.socket.close();
  await again.closed;
});

void test('channel messages reach readable members within a second and nobody else', async (t) => {
  const [a, b, c] = [await online('a'), await online('b'), await online('c')];
  // Public channel: C could read it over REST but is not a member, so it gets no pushes.
  const channel = channelRecord.parse(await rest('a', '/channels', { name: 'rt-' + run, member_ids: [users.b] }));
  const joined = await b.next('channel.joined');
  assert.equal(joined.event.type === 'channel.joined' && joined.event.channel.id, channel.id);
  const posted = messageRecord.parse(await rest('a', '/channels/' + channel.id + '/messages', { topic: 'live', body: 'hello ' + run }));

  const created = await b.next('message.created');
  withinASecond(created);
  t.diagnostic('channel push latency ms ' + created.ms.toFixed(1));
  const unread = await b.next('unread.changed');
  const fromRest = messagePage.parse(await rest('b', '/channels/' + channel.id + '/messages')).items.at(-1);
  assert.deepEqual(created.event.type === 'message.created' && created.event.message, fromRest);
  assert.deepEqual(fromRest?.id, posted.id);
  assert.deepEqual(unread.event.type === 'unread.changed' && [unread.event.entry.conversation_id, unread.event.entry.unread_count],
    [channel.id, 1]);
  assert.equal((await a.next('message.created')).event.type, 'message.created');

  await sleep(2000);
  assert.deepEqual(c.frames, []);
  for (const client of [a, b, c]) client.socket.close();
  await Promise.all([a, b, c].map((client) => client.closed));
});

void test('automatic speech notifies current channel members only', async () => {
  const channel = channelRecord.parse(await rest('a', '/channels', {
    name: 'rt-auto-speak-' + run, visibility: 'public', member_ids: [users.b],
  }));
  const [owner, member, outsider] = await Promise.all([online('a'), online('b'), online('c')]);
  try {
    const updated = channelRecord.parse(await rest('a', '/channels/' + channel.id + '/agent-auto-speak', { enabled: true }, 'PATCH'));
    assert.equal(updated.agent_auto_speak, true);
    const expected = { type: 'channel.agent_auto_speak_changed', channel_id: channel.id, enabled: true };
    const notices = await Promise.all([owner, member].map((client) => client.next('channel.agent_auto_speak_changed')));
    assert.deepEqual(notices.map(({ event }) => event), [expected, expected]);
    await assert.rejects(outsider.next('channel.agent_auto_speak_changed', 300), /Timed out/);
  } finally {
    for (const client of [owner, member, outsider]) client.socket.close();
    await Promise.all([owner, member, outsider].map((client) => client.closed));
  }
});

void test('a removal pushes the tombstone (no text) to channel members and nobody else', async () => {
  // d becomes a second core member for this test, so a's request needs d's confirmation.
  await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${users.d}`.execute(admin);
  await authzSync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.ok(await authzSync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  try {
    const channel = channelRecord.parse(await rest('a', '/channels', { name: 'rt-rm-' + run, visibility: 'private', member_ids: [users.b] }));
    const leaked = 'FAKE-TOKEN-rt-' + run;
    const oldTopic = 'oops ' + leaked;
    const [a, b, c, d] = [await online('a'), await online('b'), await online('c'), await online('d')];
    const message = messageRecord.parse(await rest('b', '/channels/' + channel.id + '/messages', { topic: oldTopic, body: leaked }));
    for (const client of [a, b]) {
      const created = (await client.next('message.created', 10_000)).event;
      assert.ok(created.type === 'message.created' && created.message.id === message.id);
    }
    const request = messageRemovalRecord.parse(await rest('a', '/messages/' + message.id + '/removal', { reason: 'credential' }));
    assert.equal(request.status, 'pending');
    const decided = messageRemovalRecord.parse(await rest('d', '/message-removals/' + request.id + '/decision', { decision: 'confirm' }));
    assert.equal(decided.status, 'removed');
    for (const client of [a, b]) {
      for (let i = 0; i < 100 && !client.frames.some((frame) => frame.type === 'message.deleted'); i++) await sleep(20);
      const types = client.frames.map((frame) => frame.type);
      assert.ok(types.includes('topic.renamed') && types.indexOf('topic.renamed') < types.indexOf('message.deleted'), types.join());
      const removed = await client.next('message.deleted');
      withinASecond(removed);
      assert.ok(removed.event.type === 'message.deleted');
      assert.deepEqual([removed.event.message.id, removed.event.message.body, removed.event.message.deleted_by], [message.id, '', 'admin']);
      const renamed = '已由管理員移除 · ' + createHash('sha256').update(message.id).digest('hex').slice(0, 6);
      assert.deepEqual(client.frames.find((frame) => frame.type === 'topic.renamed'),
        { type: 'topic.renamed', channel_id: channel.id, message_id: message.id, topic: renamed });
      assert.equal(removed.event.message.topic, renamed);
      assert.ok(!JSON.stringify(client.frames).includes(leaked));
    }
    await sleep(1500);
    // c is outside; d is core but not in the private channel: neither gets the event.
    assert.ok(!c.frames.some((frame) => frame.type === 'message.deleted' || frame.type === 'topic.renamed'));
    assert.ok(!d.frames.some((frame) => frame.type === 'message.deleted' || frame.type === 'topic.renamed'));
    for (const client of [a, b, c, d]) client.socket.close();
    await Promise.all([a, b, c, d].map((client) => client.closed));
  } finally {
    await sql`update member_tiers set tier = 'outer' where tenant_id = ${tenantId} and user_id = ${users.d}`.execute(admin);
    await authzSync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
    assert.ok(await authzSync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  }
});

void test('direct messages reach only the two participants', async (t) => {
  const [a, b, c] = [await online('a'), await online('b'), await online('c')];
  const dm = dmRecord.parse(await rest('a', '/dms', { user_id: users.b }));
  const opened = await b.next('dm.created');
  assert.equal(opened.event.type === 'dm.created' && opened.event.dm.id, dm.id);
  await rest('a', '/dms/' + dm.id + '/messages', { body: 'private ' + run });
  const received = await b.next('dm_message.created');
  withinASecond(received);
  t.diagnostic('dm push latency ms ' + received.ms.toFixed(1));
  const fromRest = dmMessagePage.parse(await rest('b', '/dms/' + dm.id + '/messages')).items.at(-1);
  assert.deepEqual(received.event.type === 'dm_message.created' && received.event.message, fromRest);
  const unread = await b.next('unread.changed');
  assert.deepEqual(unread.event.type === 'unread.changed' && unread.event.entry.unread_count, 1);

  const id = fromRest?.id ?? assert.fail('no message');
  await a.next('dm_message.created');
  await rest('a', '/dm-messages/' + id, { body: 'edited ' + run }, 'PATCH');
  for (const client of [a, b]) {
    const edited = (await client.next('dm_message.edited')).event;
    assert.deepEqual(edited.type === 'dm_message.edited' && [edited.message.id, edited.message.body], [id, 'edited ' + run]);
  }
  await rest('a', '/dm-messages/' + id, undefined, 'DELETE');
  for (const client of [a, b]) {
    const deleted = (await client.next('dm_message.deleted')).event;
    assert.deepEqual(deleted.type === 'dm_message.deleted' && [deleted.message.id, deleted.message.body, deleted.message.deleted_by],
      [id, '', 'author']);
  }
  const after = await b.next('unread.changed');
  assert.deepEqual(after.event.type === 'unread.changed' && after.event.entry.unread_count, 0);
  await sleep(2000);
  assert.deepEqual(c.frames, []);
  for (const client of [a, b, c]) client.socket.close();
  await Promise.all([a, b, c].map((client) => client.closed));
});

void test('group direct messages reach only the group\'s people', async () => {
  const [a, b, c, d] = [await online('a'), await online('b'), await online('c'), await online('d')];
  const group = dmRecord.parse(await rest('a', '/dms', { user_ids: [users.b, users.d] }));
  assert.equal(group.kind, 'group');
  for (const client of [b, d]) {
    const opened = (await client.next('dm.created')).event;
    assert.equal(opened.type === 'dm.created' && opened.dm.id, group.id);
  }
  await rest('b', '/dms/' + group.id + '/messages', { body: 'group ' + run });
  for (const client of [a, b, d]) {
    const received = (await client.next('dm_message.created')).event;
    assert.equal(received.type === 'dm_message.created' && received.message.body, 'group ' + run);
  }
  await sleep(2000);
  assert.deepEqual(c.frames, []);
  for (const client of [a, b, c, d]) client.socket.close();
  await Promise.all([a, b, c, d].map((client) => client.closed));
});

void test('marking read pushes unread.changed to all of the reader\'s sockets and nobody else', async () => {
  const [a1, a2, b] = [await online('a'), await online('a'), await online('b')];
  const channel = channelRecord.parse(await rest('a', '/channels', { name: 'rt-read-' + run, visibility: 'private', member_ids: [users.b] }));
  const message = messageRecord.parse(await rest('b', '/channels/' + channel.id + '/messages', { topic: 'sync', body: 'read me' }));
  for (const client of [a1, a2]) {
    await client.next('message.created');
    const pushed = await client.next('unread.changed');
    assert.equal(pushed.event.type === 'unread.changed' && pushed.event.entry.unread_count, 1);
  }
  await b.next('message.created');
  // Drain the author's channel unread update before waiting for the DM update.
  const authorChannelUnread = (await b.next('unread.changed')).event;
  assert.ok(authorChannelUnread.type === 'unread.changed');
  assert.equal(authorChannelUnread.entry.conversation_id, channel.id);
  b.frames.length = 0;

  const marked = unreadEntry.parse(await rest('a', '/channels/' + channel.id + '/read', { last_read_message_id: message.id }));
  assert.equal(marked.unread_count, 0);
  for (const client of [a1, a2]) {
    const pushed = await client.next('unread.changed');
    assert.deepEqual(pushed.event.type === 'unread.changed' && pushed.event.entry, marked);
  }

  const dm = dmRecord.parse(await rest('b', '/dms', { user_id: users.a }));
  const dmMessage = dmMessageRecord.parse(await rest('b', '/dms/' + dm.id + '/messages', { body: 'dm read me' }));
  for (const client of [a1, a2]) {
    await client.next('dm_message.created');
    await client.next('unread.changed');
  }
  // The author's own socket also gets its message; drain it before checking that b receives nothing more.
  await b.next('dm_message.created');
  const authorDmUnread = (await b.next('unread.changed')).event;
  assert.ok(authorDmUnread.type === 'unread.changed');
  assert.equal(authorDmUnread.entry.conversation_id, dm.id);
  b.frames.length = 0;
  const dmMarked = unreadEntry.parse(await rest('a', '/dms/' + dm.id + '/read', { last_read_message_id: dmMessage.id }));
  for (const client of [a1, a2]) {
    const pushed = await client.next('unread.changed');
    assert.deepEqual(pushed.event.type === 'unread.changed' && pushed.event.entry, dmMarked);
  }

  await sleep(1000);
  assert.deepEqual(b.frames.filter((frame) => frame.type !== 'ping'), []);
  for (const client of [a1, a2, b]) client.socket.close();
  await Promise.all([a1, a2, b].map((client) => client.closed));
});

void test('private channel members hear when the member list changes; public channels and outsiders do not', async () => {
  const [a, b, c] = [await online('a'), await online('b'), await online('c')];
  const room = channelRecord.parse(await rest('a', '/channels', { name: 'rt-members-' + run, visibility: 'private', member_ids: [users.b] }));
  for (const client of [a, b]) {
    const event = (await client.next('channel.members_changed')).event;
    assert.deepEqual(event, { type: 'channel.members_changed', channel_id: room.id });
  }
  await rest('a', '/channels/' + room.id + '/members', { user_id: users.d });
  for (const client of [a, b]) assert.equal((await client.next('channel.members_changed')).event.type, 'channel.members_changed');
  // The admin removes d from the workspace: d leaves the channel, the others' member lists refresh.
  const removed = await fetch('http://' + base + '/api/members/' + users.d, { method: 'DELETE', headers: { cookie: 'rt_user=' + users.a } });
  assert.equal(removed.status, 204);
  for (const client of [a, b]) assert.equal((await client.next('channel.members_changed', 2000)).event.type, 'channel.members_changed');
  // A public channel's member list is not pushed.
  channelRecord.parse(await rest('a', '/channels', { name: 'rt-public-' + run, visibility: 'public', member_ids: [users.b] }));
  await b.next('channel.joined');
  await sleep(500);
  assert.equal(b.frames.some((frame) => frame.type === 'channel.members_changed'), false);
  assert.equal(c.frames.some((frame) => frame.type === 'channel.members_changed'), false);
  for (const client of [a, b, c]) client.socket.close();
  await Promise.all([a, b, c].map((client) => client.closed));
});

void test('leaving the workspace refreshes the private channel member lists, like a removal', async () => {
  const [a, b] = [await online('a'), await online('b')];
  const room = channelRecord.parse(await rest('a', '/channels', { name: 'rt-leave-' + run, visibility: 'private', member_ids: [users.b, users.c] }));
  for (const client of [a, b]) assert.deepEqual((await client.next('channel.members_changed')).event, { type: 'channel.members_changed', channel_id: room.id });
  // Creating the channel notifies once per member added. A message sent after it arrives after all of them (one
  // notification channel, commit order), so once both have it, every earlier list change is in and can be dropped.
  await rest('a', '/channels/' + room.id + '/messages', { body: 'barrier-' + run, topic: 't' });
  for (const client of [a, b]) {
    await client.next('message.created');
    client.frames.splice(0, client.frames.length, ...client.frames.filter((frame) => frame.type !== 'channel.members_changed'));
  }
  const left = await fetch('http://' + base + '/api/workspace/leave', { method: 'POST', headers: { 'cookie': 'rt_user=' + users.c, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(left.status, 204);
  for (const client of [a, b]) assert.deepEqual((await client.next('channel.members_changed', 2000)).event, { type: 'channel.members_changed', channel_id: room.id });
  for (const client of [a, b]) client.socket.close();
  await Promise.all([a, b].map((client) => client.closed));
});

void test('a person taken out of a private channel gets it removed from the sidebar and none of its messages after', async () => {
  const [a, b] = [await online('a'), await online('b')];
  const room = channelRecord.parse(await rest('a', '/channels', { name: 'rt-out-' + run, visibility: 'private', member_ids: [users.b] }));
  const still = channelRecord.parse(await rest('a', '/channels', { name: 'rt-still-' + run, visibility: 'private', member_ids: [users.b] }));
  await rest('a', '/channels/' + room.id + '/messages', { body: 'before-' + run, topic: 't' });
  const before = (await b.next('message.created')).event;
  assert.equal(before.type === 'message.created' && before.message.channel_id, room.id);
  // A message in the other channel arrives after everything sent before it (one notification channel, commit order):
  // once b has it, the earlier frames can be dropped.
  await rest('a', '/channels/' + still.id + '/messages', { body: 'barrier-' + run, topic: 't' });
  const first = (await b.next('message.created')).event;
  assert.equal(first.type === 'message.created' && first.message.channel_id, still.id);
  b.frames.splice(0, b.frames.length);
  const out = await fetch('http://' + base + '/api/channels/' + room.id + '/members/' + users.b,
    { method: 'DELETE', headers: { cookie: 'rt_user=' + users.a, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(out.status, 204);
  await rest('a', '/channels/' + room.id + '/messages', { body: 'after-' + run, topic: 't' });
  await rest('a', '/channels/' + still.id + '/messages', { body: 'barrier-again-' + run, topic: 't' });
  const next = (await b.next('message.created')).event;
  assert.equal(next.type === 'message.created' && next.message.channel_id, still.id, 'nothing of the channel after the removal');
  assert.deepEqual(b.frames.filter((frame) => frame.type === 'channel.left'), [{ type: 'channel.left', channel_id: room.id }]);
  assert.equal(b.frames.some((frame) => frame.type === 'channel.joined'
    || (frame.type === 'unread.changed' && frame.entry.conversation_id === room.id)), false);
  for (const client of [a, b]) client.socket.close();
  await Promise.all([a, b].map((client) => client.closed));
});

void test('a person taken out of a public channel keeps it in the sidebar as one they are not in', async () => {
  const [a, b] = [await online('a'), await online('b')];
  const room = channelRecord.parse(await rest('a', '/channels', { name: 'rt-open-' + run, visibility: 'public', member_ids: [users.b] }));
  const still = channelRecord.parse(await rest('a', '/channels', { name: 'rt-open-still-' + run, visibility: 'private', member_ids: [users.b] }));
  await rest('a', '/channels/' + still.id + '/messages', { body: 'open-barrier-' + run, topic: 't' });
  const first = (await b.next('message.created')).event;
  assert.equal(first.type === 'message.created' && first.message.channel_id, still.id);
  b.frames.splice(0, b.frames.length);
  const out = await fetch('http://' + base + '/api/channels/' + room.id + '/members/' + users.b,
    { method: 'DELETE', headers: { cookie: 'rt_user=' + users.a, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(out.status, 204);
  // The notices go out in commit order, so once the later message arrives, what the removal sent is in the frames.
  await rest('a', '/channels/' + still.id + '/messages', { body: 'open-barrier-again-' + run, topic: 't' });
  const next = (await b.next('message.created')).event;
  assert.equal(next.type === 'message.created' && next.message.channel_id, still.id);
  const sidebar = b.frames.filter((frame) => frame.type === 'channel.joined' || frame.type === 'channel.left')
    .map((frame) => frame.type === 'channel.joined' ? [frame.type, frame.channel.id, frame.channel.my_role] : [frame.type, frame.channel_id]);
  assert.deepEqual(sidebar, [['channel.joined', room.id, null]], 'still readable, no longer in it');
  for (const client of [a, b]) client.socket.close();
  await Promise.all([a, b].map((client) => client.closed));
});

void test('clients may only send pong; anything else closes with 1008', async () => {
  const pong = await online('a');
  pong.socket.send(JSON.stringify({ type: 'pong' }));
  await sleep(200);
  assert.equal(pong.socket.readyState, WebSocket.OPEN);
  pong.socket.close();
  await pong.closed;
  const subscribe = await online('a');
  subscribe.socket.send(JSON.stringify({ type: 'subscribe', conversation_id: 'chn_x' }));
  assert.equal(await subscribe.closed, closeCodes.policyViolation);
  const binary = await online('a');
  binary.socket.send(Buffer.from([1, 2, 3]));
  assert.equal(await binary.closed, closeCodes.policyViolation);
  const garbage = await online('a');
  garbage.socket.send('not json');
  assert.equal(await garbage.closed, closeCodes.policyViolation);
  const large = await online('a');
  large.socket.send(JSON.stringify({ type: 'pong', padding: 'x'.repeat(2048) }));
  assert.equal(await large.closed, 1009);
});

void test('heartbeat pings, keeps answering clients and drops silent ones', async () => {
  const fast = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  const quietBus = { publish: () => Promise.resolve(), subscribe: () => () => undefined, onReconnect: () => () => undefined, ready: () => Promise.resolve(), close: () => Promise.resolve() };
  const fastGateway = attachRealtime(fast, { db, bus: quietBus, resolveSession, trustedOrigins: new Set([origin]), heartbeatMs: 100, pongTimeoutMs: 350 });
  const fastBase = '127.0.0.1:' + String((fast.address() as AddressInfo).port);
  const open = (who: Who) => new WebSocket('ws://' + fastBase + realtimePath, { headers: { origin, cookie: 'rt_user=' + users[who] } });
  const answering = open('a');
  let pings = 0;
  answering.on('message', (data: Buffer) => {
    if (serverEvent.parse(JSON.parse(data.toString('utf8'))).type === 'ping') {
      pings++;
      answering.send(JSON.stringify({ type: 'pong' }));
    }
  });
  const silent = open('b');
  const silentClosed = new Promise((resolve) => { silent.on('close', resolve); });
  await silentClosed;
  await sleep(300);
  assert.equal(answering.readyState, WebSocket.OPEN);
  assert.ok(pings >= 3);
  answering.close();
  await fastGateway.close();
  await new Promise((resolve) => { fast.close(resolve); });
});

void test('after LISTEN reconnects, every socket closes with 1012 and fresh sockets get pushes again', async () => {
  const [before1, before2] = [await online('a'), await online('b')];
  const listeners = await sql<{ pid: number }>`select pid from pg_stat_activity
    where application_name = 'brain-ripple-realtime-listen' and datname = current_database()`.execute(admin);
  assert.ok(listeners.rows.length >= 1);
  for (const { pid } of listeners.rows) await sql`select pg_terminate_backend(${pid})`.execute(admin);
  assert.deepEqual(await Promise.all([before1.closed, before2.closed]), [1012, 1012]);
  await bus.ready();
  assert.ok(warnings.some((warning) => warning.includes('reconnecting')));
  assert.ok(!warnings.join('\n').includes(run));

  const [a, b] = [await online('a'), await online('b')];
  const channel = channelRecord.parse(await rest('a', '/channels', { name: 'rt-reconnect-' + run, visibility: 'private', member_ids: [users.b] }));
  await rest('a', '/channels/' + channel.id + '/messages', { topic: 'after', body: 'still live' });
  assert.equal((await b.next('message.created', 3000)).event.type, 'message.created');
  for (const client of [a, b]) client.socket.close();
  await Promise.all([a, b].map((client) => client.closed));
});

void test('task.updated and approval.requested for an Agent the asker cannot use now arrive masked', async () => {
  // Bob's personal Agent did a hop of Alice's work; Alice cannot use it (now).
  const hidden = 'agt_rt_hidden_' + run;
  const taskId = 'tsk_rt_' + randomUUID();
  const handoffId = 'hnd_rt_' + randomUUID();
  const approvalId = 'apr_rt_' + randomUUID().slice(0, 8);
  const requestId = 'req_' + randomUUID();
  const at = new Date();
  await withSystemTenant(admin, tenantId, async (tx) => {
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${hidden}, ${tenantId}, 'personal', '機密助理 RT', ${users.b}, '測試', 'cloud', '{"engine":"claude","model":""}'::jsonb,
        '{}'::jsonb, '{"summary":"測試"}'::jsonb)`.execute(tx);
    const body = { version: 1, id: handoffId, tenant_id: tenantId, origin_user_id: users.a,
      // Hop 2: what Alice's own Agent wrote to Bob's (hop 1 is Alice's own words and stays).
      chain: [{ kind: 'user', id: users.a }, { kind: 'agent', id: 'agt_rt_mine_' + run }, { kind: 'agent', id: hidden }], hop: 2,
      to_agent_id: hidden, action_level: 'A0',
      data_level: 'internal', task: { title: '請機密助理 RT 查帳', instructions: '機密指示內容', expected_output: '' },
      context: { message_ids: [], source_ids: [] }, parent_task_id: null, request_id: requestId, created_at: at.toISOString() };
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body, created_at)
      values (${handoffId}, ${tenantId}, ${users.a}, ${hidden}, 2, null, ${JSON.stringify(body)}::jsonb, ${at})`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        summary, result, created_at, request_id)
      values (${taskId}, ${tenantId}, ${handoffId}, ${hidden}, ${users.a}, 'queued', 'cloud', 'internal', '機密摘要內容',
        '機密結果內容', ${at}, ${requestId})`.execute(tx);
    await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail)
      values (${approvalId}, ${tenantId}, ${taskId}, ${hidden}, ${users.a}, '寄信給機密助理 RT 的客戶', '機密細節內容')`.execute(tx);
  });
  const alice = await online('a');
  await withSystemTenant(admin, tenantId, async (tx) => {
    await sql`update agent_tasks set status = 'running' where tenant_id = ${tenantId} and id = ${taskId}`.execute(tx);
    await notify(tx, { tenant_id: tenantId, scope: 'agent', conversation_id: taskId, kind: 'task.updated', user_id: users.a });
    await notify(tx, { tenant_id: tenantId, scope: 'agent', conversation_id: approvalId, kind: 'approval.requested', user_id: users.a });
  });
  const updated = (await alice.next('task.updated', 3000)).event;
  const requested = (await alice.next('approval.requested', 3000)).event;
  assert.ok(updated.type === 'task.updated' && updated.task.hidden === true && updated.task.status === 'running');
  assert.ok(requested.type === 'approval.requested' && requested.approval.hidden === true);
  const text = JSON.stringify([updated, requested]);
  for (const leak of [hidden, '機密助理', '機密摘要', '機密結果', '機密指示', '機密細節']) assert.equal(text.includes(leak), false, leak);
  alice.socket.close();
  await alice.closed;
});

void test('staff_plan.updated reaches only the plan\'s owner, with an Agent they cannot use now hidden', async () => {
  // Alice's confirmation card names Bob's personal Agent, which she cannot use (now).
  const hidden = 'agt_rt_plan_' + run;
  const planId = 'spl_rt_' + run;
  await withSystemTenant(admin, tenantId, async (tx) => {
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${hidden}, ${tenantId}, 'personal', '機密企劃 RT', ${users.b}, '測試', 'cloud', '{"engine":"claude","model":""}'::jsonb,
        '{}'::jsonb, '{"summary":"測試"}'::jsonb)`.execute(tx);
    await sql`insert into staff_plans (id, tenant_id, owner_id, request_id, status, input, candidate_ids, items, level, expires_at)
      values (${planId}, ${tenantId}, ${users.a}, ${'req_' + randomUUID()}, 'proposed',
        '{"action_level":null,"data_level":null,"context":{},"channel":false}'::jsonb, ${[hidden]},
        ${JSON.stringify([{ agent_id: hidden, instructions: '機密交辦內容', level: 'A2' }])}::jsonb, 'A2', now() + interval '1 day')`.execute(tx);
  });
  const alice = await online('a');
  const bob = await online('b');
  await withSystemTenant(admin, tenantId, async (tx) => {
    for (const userId of [users.a, users.b]) {
      await notify(tx, { tenant_id: tenantId, scope: 'agent', conversation_id: planId, kind: 'staff_plan.updated', user_id: userId });
    }
    // Sent after it to Bob, so once it arrives the plan's event would have come too.
    await notify(tx, { tenant_id: tenantId, scope: 'agent', conversation_id: hidden, kind: 'agent.status', user_id: users.b });
  });
  const { event } = await alice.next('staff_plan.updated', 10_000);
  assert.ok(event.type === 'staff_plan.updated');
  assert.equal(event.plan.id, planId);
  assert.deepEqual(event.plan.items.map((item) => [item.agent_id, item.hidden, item.level]), [['agt_hidden', true, 'A2']]);
  for (const leak of [hidden, '機密企劃', '機密交辦']) assert.equal(JSON.stringify(event).includes(leak), false, leak);
  await bob.next('agent.status', 10_000);
  assert.ok(!bob.frames.some((frame) => frame.type === 'staff_plan.updated'), 'never another person, even if the server names them');
  for (const socket of [alice, bob]) {
    socket.socket.close();
    await socket.closed;
  }
});

/** The test identity's own check: any rt_user cookie counts, whether or not it names a fixture user. */
const hasTestCookie = (headers: Headers) => /(?:^|;\s*)rt_user=/.test(headers.get('cookie') ?? '');
/** Headers of an upgrade that signs in as `who`, of one whose cookie signs nobody in, and of one without a cookie. */
const signedIn = (who: Who): Record<string, string> => ({ origin, cookie: 'rt_user=' + users[who] });
const signsNobodyIn: Record<string, string> = { origin, cookie: 'rt_user=nobody' };
const noCookie: Record<string, string> = { origin };

/**
 * A gateway of its own with `limit` upgrades a minute per bucket (undefined: the default). Sockets come from one source
 * unless their headers say otherwise (cameFrom). `asked` counts the session lookups.
 */
async function limitedGateway(limit: number | undefined, options: Partial<GatewayOptions> = { hasSessionCookie: hasTestCookie }) {
  const limited = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  const quietBus = { publish: () => Promise.resolve(), subscribe: () => () => undefined, onReconnect: () => () => undefined, ready: () => Promise.resolve(), close: () => Promise.resolve() };
  const lookup = options.resolveSession ?? resolveSession;
  const asked = { count: 0 };
  const limitedGateway = attachRealtime(limited, { db, bus: quietBus, trustedOrigins: new Set([origin]),
    ...(limit === undefined ? {} : { upgradeLimit: upgradeSlots(limit) }), ...options,
    resolveSession: (request) => { asked.count += 1; return lookup(request); } });
  return {
    base: '127.0.0.1:' + String((limited.address() as AddressInfo).port),
    asked,
    async close() {
      await limitedGateway.close();
      await new Promise((resolve) => { limited.close(resolve); });
    },
  };
}

/** The headers as the proxy in front of the API passes them on for a client at `address`. */
const cameFrom = (address: string, headers: Record<string, string>) => ({ ...headers, 'x-forwarded-for': address });

/** How an attempt ended: the close code after a handshake, 'hello' when signed in, or the HTTP status without one. */
function attempt(at: string, headers: Record<string, string>): Promise<number | 'hello'> {
  const socket = new WebSocket('ws://' + at + realtimePath, { headers });
  return new Promise((resolve) => {
    socket.on('unexpected-response', (_request, response) => { resolve(response.statusCode ?? 0); socket.terminate(); });
    socket.on('message', () => { resolve('hello'); socket.close(); });
    socket.on('close', (code) => { resolve(code); });
    socket.on('error', () => undefined);
  });
}

/** The outcomes of `times` attempts, one after the other. */
async function attempts(at: string, headers: Record<string, string>, times: number) {
  const outcomes: (number | 'hello')[] = [];
  for (let n = 0; n < times; n += 1) outcomes.push(await attempt(at, headers));
  return outcomes;
}

void test('upgrades that do not end signed in are limited per source before the handshake', async () => {
  const limited = await limitedGateway(3);
  try {
    const outcomes = [];
    const tries: Record<string, string>[] = [{ origin }, { origin: 'https://other.example' }, {}, { origin }];
    for (const headers of tries) outcomes.push(await attempt(limited.base, headers));
    assert.deepEqual(outcomes, [closeCodes.unauthorized, closeCodes.originRejected, closeCodes.originRejected, 429]);
  } finally {
    await limited.close();
  }
});

void test('a signed-in person still connects when upgrades without a cookie from the same source used up their slots', async () => {
  const limited = await limitedGateway(2);
  try {
    assert.deepEqual(await attempts(limited.base, noCookie, 3), [closeCodes.unauthorized, closeCodes.unauthorized, 429]);
    assert.deepEqual(await attempts(limited.base, signedIn('a'), 3), ['hello', 'hello', 'hello']);
  } finally {
    await limited.close();
  }
});

void test('upgrades that end signed in give their slot back', async () => {
  const limited = await limitedGateway(2);
  try {
    for (const who of ['a', 'b', 'c', 'd', 'a'] as const) assert.equal(await attempt(limited.base, signedIn(who)), 'hello', who);
    assert.deepEqual(await attempts(limited.base, noCookie, 3), [closeCodes.unauthorized, closeCodes.unauthorized, 429]);
  } finally {
    await limited.close();
  }
});

void test('an upgrade whose cookie signs nobody in counts with the upgrades without a cookie', async () => {
  const limited = await limitedGateway(2);
  try {
    assert.deepEqual(await attempts(limited.base, signsNobodyIn, 2), [closeCodes.unauthorized, closeCodes.unauthorized]);
    assert.equal(await attempt(limited.base, noCookie), 429, 'both slots without a cookie are taken');
    assert.equal(await attempt(limited.base, signedIn('a')), 'hello', 'and none with one');
  } finally {
    await limited.close();
  }
});

void test('with no slot left without a cookie, cookies that sign nobody in are refused before the handshake too', async () => {
  const limited = await limitedGateway(2);
  try {
    assert.deepEqual(await attempts(limited.base, noCookie, 3), [closeCodes.unauthorized, closeCodes.unauthorized, 429]);
    assert.deepEqual(await attempts(limited.base, signsNobodyIn, 5), [closeCodes.unauthorized, closeCodes.unauthorized, 429, 429, 429]);
    assert.equal(limited.asked.count, 4, 'a refused upgrade looks up no session');
  } finally {
    await limited.close();
  }
});

void test('a source that used up its slots takes none from another source, with or without a cookie', async () => {
  const limited = await limitedGateway(2);
  const [one, other] = ['192.0.2.1', '198.51.100.1'];
  try {
    assert.deepEqual(await attempts(limited.base, cameFrom(one, noCookie), 3), [closeCodes.unauthorized, closeCodes.unauthorized, 429]);
    assert.deepEqual(await attempts(limited.base, cameFrom(one, signsNobodyIn), 3), [closeCodes.unauthorized, closeCodes.unauthorized, 429]);
    assert.equal(await attempt(limited.base, cameFrom(other, signedIn('a'))), 'hello');
    assert.deepEqual(await attempts(limited.base, cameFrom(other, noCookie), 3), [closeCodes.unauthorized, closeCodes.unauthorized, 429]);
  } finally {
    await limited.close();
  }
});

void test('an upgrade whose cookie signs nobody in moves to the bucket without a cookie of its own source', async () => {
  const limited = await limitedGateway(2);
  const [one, other] = ['192.0.2.1', '198.51.100.1'];
  try {
    assert.deepEqual(await attempts(limited.base, cameFrom(one, noCookie), 3), [closeCodes.unauthorized, closeCodes.unauthorized, 429]);
    assert.deepEqual(await attempts(limited.base, cameFrom(other, signsNobodyIn), 2), [closeCodes.unauthorized, closeCodes.unauthorized]);
    assert.equal(await attempt(limited.base, cameFrom(other, noCookie)), 429, 'both moved to the slots of their own source');
    assert.equal(await attempt(limited.base, cameFrom(other, signedIn('a'))), 'hello', 'and left none behind');
  } finally {
    await limited.close();
  }
});

void test('by default a source has at most 120 upgrades a minute that do not end signed in, with or without a cookie', async () => {
  const orders = [[signsNobodyIn, noCookie], [noCookie, signsNobodyIn]] as const;
  for (const [first, second] of orders) {
    const limited = await limitedGateway(undefined);
    try {
      const outcomes = [...await attempts(limited.base, first, 125), ...await attempts(limited.base, second, 125)];
      assert.equal(outcomes.filter((outcome) => outcome === closeCodes.unauthorized).length, 120);
      assert.equal(outcomes.filter((outcome) => outcome === 429).length, 130);
      assert.equal(limited.asked.count, 120);
    } finally {
      await limited.close();
    }
  }
});

void test('an expired session counts with the upgrades without a cookie; a valid one connects', async () => {
  const secret = randomUUID() + randomUUID();
  const real = createAuthenticated(db, { baseURL: 'http://localhost:4310', webOrigin: origin, secret }, audit, { authz: memoryAuthz() });
  const cookieOf = async (expires: string) => {
    const token = randomBytes(24).toString('base64url');
    await sql`insert into "session" (id, token, "userId", "expiresAt", "createdAt", "updatedAt", "activeOrganizationId")
      values (${'ses_' + randomUUID()}, ${token}, ${users.a}, now() + ${expires}::interval, now() - interval '8 days',
        now() - interval '8 days', ${tenantId})`.execute(admin);
    const signed = token + '.' + createHmac('sha256', secret).update(token).digest('base64');
    return { origin, cookie: 'better-auth.session_token=' + encodeURIComponent(signed) };
  };
  const limited = await limitedGateway(2, { resolveSession: real.resolveSession, hasSessionCookie });
  try {
    for (let n = 0; n < 2; n += 1) assert.equal(await attempt(limited.base, await cookieOf('-1 minute')), closeCodes.unauthorized);
    assert.equal(await attempt(limited.base, noCookie), 429, 'both slots without a cookie are taken');
    const valid = await cookieOf('1 day');
    assert.deepEqual(await attempts(limited.base, valid, 3), ['hello', 'hello', 'hello']);
  } finally {
    await limited.close();
  }
});

void test('an upgrade keeps its slot when the session lookup fails', async () => {
  const limited = await limitedGateway(2, { hasSessionCookie: hasTestCookie, resolveSession: () => Promise.reject(new Error('no database')) });
  try {
    for (const headers of [signedIn('a'), noCookie]) assert.deepEqual(await attempts(limited.base, headers, 3), [1011, 1011, 429]);
  } finally {
    await limited.close();
  }
});

void test('an upgrade from another origin keeps its slot, with or without a cookie', async () => {
  const limited = await limitedGateway(2);
  try {
    for (const headers of [signedIn('a'), noCookie]) {
      assert.deepEqual(await attempts(limited.base, { ...headers, origin: 'https://other.example' }, 3),
        [closeCodes.originRejected, closeCodes.originRejected, 429]);
    }
    assert.equal(limited.asked.count, 0);
  } finally {
    await limited.close();
  }
});

void test('an upgrade keeps its slot when the socket closes before the session is known', async () => {
  const waiting: (() => void)[] = [];
  const limited = await limitedGateway(1, { hasSessionCookie: hasTestCookie, resolveSession: async (request) => {
    if (waiting.length === 0) await new Promise<void>((resolve) => { waiting.push(resolve); });
    return resolveSession(request);
  } });
  try {
    const socket = new WebSocket('ws://' + limited.base + realtimePath, { headers: signedIn('a') });
    const closed = new Promise((resolve) => { socket.on('close', resolve); });
    await new Promise((resolve) => { socket.on('open', resolve); });
    // The close event comes after the gateway answered the close, so its side is no longer open either.
    socket.close();
    await closed;
    assert.equal(limited.asked.count, 1);
    for (const answer of waiting) answer();
    assert.equal(await attempt(limited.base, signedIn('a')), 429);
  } finally {
    await limited.close();
  }
});

void test('an upgrade over the connection limit of its person keeps its slot', async () => {
  const limited = await limitedGateway(2, { hasSessionCookie: hasTestCookie, maxConnectionsPerUser: 1 });
  const open = new WebSocket('ws://' + limited.base + realtimePath, { headers: signedIn('a') });
  try {
    await new Promise((resolve) => { open.on('message', resolve); });
    assert.deepEqual(await attempts(limited.base, signedIn('a'), 3), [closeCodes.tooManyConnections, closeCodes.tooManyConnections, 429]);
  } finally {
    open.terminate();
    await limited.close();
  }
});

void test('a gateway that is not told how to see a session cookie counts every upgrade as one without', async () => {
  const limited = await limitedGateway(2, {});
  try {
    assert.deepEqual(await attempts(limited.base, noCookie, 2), [closeCodes.unauthorized, closeCodes.unauthorized]);
    assert.equal(await attempt(limited.base, signedIn('a')), 429);
  } finally {
    await limited.close();
  }
});

void test('the server tells its gateway how to see a session cookie', () => {
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(server, /^import \{ hasSessionCookie \} from '\.\/session-cookie\.ts';$/m);
  assert.match(server, /^const gateway = attachRealtime\(server, \{[^}]*\bresolveSession, hasSessionCookie,[^}]*\}\);$/m);
});

void test('a session cookie is seen under its plain name and under the name that https uses', () => {
  for (const cookie of ['better-auth.session_token=x.y', '__Secure-better-auth.session_token=x.y', 'theme=dark; __Secure-better-auth.session_token=x.y']) {
    assert.equal(hasSessionCookie(new Headers({ cookie })), true, cookie);
  }
});

void test('other cookies, an empty session cookie and no cookie are not a session cookie', () => {
  for (const cookie of ['theme=dark', 'better-auth.state=x.y', 'session_token=x.y', 'better-auth.session_token=']) {
    assert.equal(hasSessionCookie(new Headers({ cookie })), false, cookie);
  }
  assert.equal(hasSessionCookie(new Headers()), false);
});

void test('by default a bucket has 60 slots a minute, and a slot given back is free again', () => {
  let time = 0;
  const slots = upgradeSlots(undefined, undefined, () => time);
  const first = slots.take('192.0.2.1');
  assert.ok(first);
  for (let taken = 1; taken < 60; taken += 1) assert.ok(slots.take('192.0.2.1'), String(taken));
  assert.equal(slots.take('192.0.2.1'), null);
  assert.ok(slots.take('192.0.2.2'), 'another bucket has its own slots');
  assert.equal(first.giveBack(), true);
  assert.ok(slots.take('192.0.2.1'));
  assert.equal(slots.take('192.0.2.1'), null);
  time = 59_999;
  assert.equal(slots.take('192.0.2.1'), null);
  time = 60_000;
  assert.ok(slots.take('192.0.2.1'), 'a minute later they are free');
});

void test('a slot is given back once; doing it again frees no other slot', () => {
  const slots = upgradeSlots(3, 60_000, () => 0);
  const [first] = [slots.take('one'), slots.take('one'), slots.take('one')];
  assert.ok(first);
  assert.deepEqual([first.giveBack(), first.giveBack()], [true, false]);
  assert.ok(slots.take('one'));
  assert.equal(slots.take('one'), null);
});

void test('giving a slot back frees that slot, not a newer one', () => {
  let time = 0;
  const slots = upgradeSlots(2, 60_000, () => time);
  const older = slots.take('one');
  time = 30_000;
  assert.ok(older && slots.take('one'));
  assert.equal(older.giveBack(), true);
  assert.ok(slots.take('one'));
  time = 60_000;
  assert.equal(slots.take('one'), null, 'both slots left are half a minute old');
  time = 90_000;
  assert.ok(slots.take('one'));
});

void test('a slot older than the window is not given back, and the others stay', () => {
  let time = 0;
  const slots = upgradeSlots(2, 60_000, () => time);
  const older = slots.take('one');
  time = 30_000;
  assert.ok(older && slots.take('one'));
  time = 60_000;
  assert.equal(older.giveBack(), false);
  assert.ok(slots.take('one'));
  assert.equal(older.giveBack(), false);
  assert.equal(slots.take('one'), null);
});

/** 10,000 buckets with a slot from time 0 and one ('kept') with a slot from half a minute later; one slot each. */
function manyBuckets() {
  const clock = { time: 0 };
  const held = new Map<string, { at: number }[]>();
  const slots = upgradeSlots(1, 60_000, () => clock.time, held);
  for (let n = 0; n < 10_000; n += 1) assert.ok(slots.take('old ' + String(n)));
  clock.time = 30_000;
  assert.ok(slots.take('kept'));
  return { clock, held, slots };
}

void test('with more than 10,000 buckets, those with only slots older than the window are dropped', () => {
  const { clock, held, slots } = manyBuckets();
  clock.time = 60_000;
  assert.ok(slots.take('new'));
  assert.equal([...held.keys()].filter((bucket) => bucket.startsWith('old ')).length, 0);
});

void test('dropping old buckets leaves a bucket with a slot inside the window as full as it was', () => {
  const { clock, held, slots } = manyBuckets();
  clock.time = 60_000;
  assert.ok(slots.take('new'));
  assert.ok(held.size < 10_000, 'old buckets were dropped');
  assert.equal(slots.take('kept'), null);
  assert.equal(slots.take('new'), null);
});

void test('removing an Agent message pushes a tombstone that is still an Agent message and has none of its Agent fields', async () => {
  const names = ['agent_id', 'agent_owner_id', 'expects_reply', 'reply_to', 'depth', 'agent_name', 'agent_kind', 'locked',
    'ask_summary', 'work_item_fact'] as const;
  type Pushed = Extract<ServerEvent, { type: 'message.deleted' }>['message'];
  /** The Agent fields a pushed message has, whatever their value. */
  const agentFields = (message: Pushed) =>
    Object.fromEntries(names.filter((name) => name in message).map((name) => [name, message[name]] as const));

  const room = channelRecord.parse(await rest('a', '/channels', { name: 'rt-agent-rm-' + run, visibility: 'private', member_ids: [users.b] }));
  const question = 'msg_' + randomUUID();
  const answer = 'msg_' + randomUUID();
  const agent = (who: Who) => ({ id: 'agt_rt_rm_' + who + '_' + run, name: 'RT ' + who + ' ' + run, taskId: 'tsk_' + randomUUID() });
  const [asker, answerer] = [agent('a'), agent('b')];
  // The API role cannot insert an Agent message, so the admin role writes the rows: a's Agent asks, and b's Agent has a
  // held answer, which has a lock and a reply_to.
  await withSystemTenant(admin, tenantId, async (tx) => {
    for (const [who, { id, name, taskId }] of [['a', asker], ['b', answerer]] as const) {
      const handoffId = 'hnd_' + randomUUID();
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${id}, ${tenantId}, 'personal', ${name}, ${users[who]}, 'test', 'bridge', '{"engine":"claude","model":""}'::jsonb,
          '{}'::jsonb, '{"summary":"test"}'::jsonb)`.execute(tx);
      await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
        values (${handoffId}, ${tenantId}, ${users[who]}, ${id}, 1, '{"hop":1,"context":{}}'::jsonb)`.execute(tx);
      await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
          request_id, finished_at)
        values (${taskId}, ${tenantId}, ${handoffId}, ${id}, ${users[who]}, 'succeeded', 'bridge', 'public',
          ${'req_' + randomUUID()}, now())`.execute(tx);
    }
    await sql`with place as (update channels set last_seq = last_seq + 1 where tenant_id = ${tenantId} and id = ${room.id}
        returning last_seq)
      insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, agent_owner_id, task_id,
        expects_reply, depth)
      select ${question}, ${tenantId}, ${room.id}, last_seq, 'agents', 'a question', ${users.a}, 'agent_message', ${asker.id},
        ${users.a}, ${asker.taskId}, true, 1 from place`.execute(tx);
    await sql`with place as (update channels set last_seq = last_seq + 1 where tenant_id = ${tenantId} and id = ${room.id}
        returning last_seq)
      insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, agent_owner_id, task_id,
        expects_reply, reply_to, depth, agent_lock)
      select ${answer}, ${tenantId}, ${room.id}, last_seq, 'agents', 'an answer', ${users.b}, 'agent_message', ${answerer.id},
        ${users.b}, ${answerer.taskId}, false, ${question}, 2, 'money' from place`.execute(tx);
  });

  const clients = [await online('a'), await online('b')];
  const pushed = async (client: Client, type: 'message.created' | 'message.deleted') => {
    for (;;) {
      const { event } = await client.next(type);
      if ((event.type === 'message.created' || event.type === 'message.deleted') && event.message.id === answer) return event.message;
    }
  };
  try {
    await withSystemTenant(admin, tenantId, (tx) =>
      notify(tx, { tenant_id: tenantId, scope: 'channel', conversation_id: room.id, kind: 'message.created', message_id: answer }));
    for (const client of clients) {
      const created = await pushed(client, 'message.created');
      assert.equal(created.kind, 'agent_message');
      assert.deepEqual(agentFields(created), { agent_id: answerer.id, agent_owner_id: users.b, expects_reply: false,
        reply_to: question, depth: 2, agent_name: answerer.name, agent_kind: 'personal', locked: 'money' });
    }
    // a is the only core member here, so the removal takes effect at once.
    const removal = messageRemovalRecord.parse(await rest('a', '/messages/' + answer + '/removal', { reason: 'other' }));
    assert.deepEqual([removal.status, removal.sole_core], ['removed', true]);
    for (const client of clients) {
      const deleted = await pushed(client, 'message.deleted');
      assert.equal(deleted.kind, 'agent_message', 'a tombstone keeps its kind');
      assert.deepEqual(agentFields(deleted), {}, 'a tombstone has no Agent fields');
      assert.deepEqual([deleted.body, deleted.deleted_by], ['', 'admin']);
    }
  } finally {
    for (const client of clients) client.socket.close();
    await Promise.all(clients.map((client) => client.closed));
  }
});
