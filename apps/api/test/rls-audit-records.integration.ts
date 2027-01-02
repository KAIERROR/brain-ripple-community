import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { auditRecordPage } from '@brain-ripple/contracts/audit-records';
import type { AuditRecordPage, AuditRecordView } from '@brain-ripple/contracts/audit-records';
import { AgentAccess } from '../src/agents.ts';
import { auditRefusal } from '../src/audit-refusal.ts';
import { auditRecordRoutes } from '../src/audit-routes.ts';
import type { AuditRecordOptions } from '../src/audit-routes.ts';
import type { AuthzSync } from '../src/authz-sync.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbSession, DbTransaction } from '../src/db.ts';
import { ApiError, errorBodyOf, errors } from '../src/http.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { startWorld } from './s6p-08-world.ts';

const world = await startWorld('audit-records');
after(world.close);

const company = () => world.tenant({ ana: 'core', ben: 'core', cora: 'inner' });
type Company = Awaited<ReturnType<typeof company>>;
type Who = 'ana' | 'ben' | 'cora';

interface Entry { action: string; actor?: string | null; object?: string | null; metadata?: object; at?: string }

/** Writes records as they are, oldest first, without the checks of the audit writer. Gives their ids. */
async function put(tenantId: string, entries: readonly Entry[]) {
  const rows = entries.map((entry, index) => ({
    id: 'aud_' + randomUUID(), n: index + 1, action: entry.action, actor_id: entry.actor ?? null, object_id: entry.object ?? null,
    metadata: entry.metadata ?? {}, recorded_at: entry.at ?? new Date().toISOString(),
  }));
  await sql`insert into audit_records (id, tenant_id, seq, actor_id, action, object_id, metadata, recorded_at, prev_hash, hash)
    select e.id, ${tenantId}, coalesce((select max(seq) from audit_records where tenant_id = ${tenantId}), 0) + e.n,
      e.actor_id, e.action, e.object_id, e.metadata, e.recorded_at, repeat('0', 64), repeat('0', 64)
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      as e(id text, n int, actor_id text, action text, object_id text, metadata jsonb, recorded_at timestamptz)`.execute(world.admin);
  return rows.map((row) => row.id);
}

/** The route by itself, for one signed-in person. */
function routeFor(session: DbSession, options: Partial<AuditRecordOptions> = {}, db = world.db) {
  const app = new Hono<{ Variables: { session: DbSession } }>();
  app.onError((error, c) => {
    const code = error instanceof ApiError ? error.code : 'INTERNAL';
    return c.json(errorBodyOf(code, error), errors[code][0]);
  });
  app.use('*', async (c, next) => {
    c.set('session', session);
    await next();
  });
  app.route('/api', auditRecordRoutes(db, {
    sync: world.sync, agents: new AgentAccess(world.sync), limiter: slidingWindowLimiter(10_000, 60_000), ...options,
  }));
  return async (query = '') => {
    const response = await app.request('/api/audit-records' + query);
    return { status: response.status, text: await response.text(), cache: response.headers.get('cache-control') };
  };
}
type Read = ReturnType<typeof routeFor>;

async function pageOf(read: Read, query = ''): Promise<AuditRecordPage> {
  const answer = await read(query);
  assert.equal(answer.status, 200, answer.text);
  return auditRecordPage.parse(JSON.parse(answer.text));
}

/** Every page in turn. */
async function pagesOf(read: Read, filters = '') {
  const pages: AuditRecordPage[] = [];
  let cursor: string | null = null;
  do {
    assert.ok(pages.length < 200, 'the pages come to an end');
    const page: AuditRecordPage = await pageOf(read, '?' + filters + (cursor === null ? '' : '&cursor=' + cursor));
    pages.push(page);
    cursor = page.next_cursor;
  } while (cursor !== null);
  return pages;
}
const idsOf = (items: readonly AuditRecordView[]) => items.map((item) => item.id);

const madeId = async (company: Company, who: Who, path: string, body: object) =>
  (await company.ok(company.call(who, path, body), 201) as { id: string }).id;

async function fileIn(company: Company, who: Who, channelId: string) {
  const form = new FormData();
  form.append('file', new File(['FAKE'], 'note.txt', { type: 'text/plain' }));
  const response = await fetch('http://' + world.base + '/api/channels/' + channelId + '/files',
    { method: 'POST', headers: { cookie: 's6p08=' + company.ids[who], origin: world.origin }, body: form });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  return (JSON.parse(text) as { id: string }).id;
}

void test('audit records: another core member gets the same 403 whether or not the query is well formed', async () => {
  const f = await company();
  const [mine = ''] = await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }]);
  const answers = await Promise.all(['', '?limit=0', '?unknown=1', '?cursor=x', '?cursor=' + mine, '?action=dm.created']
    .map((query) => f.call('ben', '/audit-records' + query)));
  for (const answer of answers) assert.deepEqual([answer.status, answer.text], [403, answers[0].text]);
  assert.equal((await f.call('ana', '/audit-records?limit=0')).status, 400);
  assert.equal((await f.call('ana', '/audit-records?cursor=' + mine)).status, 200);
});

void test('audit records: the permission service must agree too, and no record is given while it cannot answer', async () => {
  const f = await company();
  const [mine = ''] = await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }]);
  assert.ok((await f.call('ana', '/audit-records')).text.includes(mine));
  world.refused.add('manage_tiers');
  try {
    const answer = await f.call('ana', '/audit-records');
    assert.equal(answer.status, 403, answer.text);
  } finally {
    world.refused.delete('manage_tiers');
  }
  world.failing.add('checkTenant');
  try {
    const answer = await f.call('ana', '/audit-records');
    assert.equal(answer.status, 503, answer.text);
    assert.ok(!answer.text.includes(mine));
  } finally {
    world.failing.delete('checkTenant');
  }
});

void test('audit records: an admin replaced while the records are read gets none of them', async () => {
  const f = await company();
  const [mine = ''] = await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }]);
  let scanned = 0;
  const read = routeFor(f.sessionOf('ana'), { onScanned: async () => {
    scanned += 1;
    await sql`update tenant_settings set admin_user_id = ${f.ids.ben} where tenant_id = ${f.tenantId}`.execute(world.admin);
  } });
  const answer = await read();
  assert.equal(scanned, 1);
  assert.equal(answer.status, 403, answer.text);
  assert.ok(!answer.text.includes(mine));
});

void test('audit records: an admin replaced during the read gets none of them, also when the database has a stricter default', async () => {
  const f = await company();
  const [mine = ''] = await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }]);
  const address = new URL(process.env.DATABASE_URL ?? '');
  address.searchParams.set('options', '-c default_transaction_isolation=serializable');
  const db = openDb(address.href);
  try {
    const usual = await sql<{ level: string }>`select current_setting('transaction_isolation') as level`.execute(db);
    assert.equal(usual.rows[0]?.level, 'serializable');
    const answer = await routeFor(f.sessionOf('ana'), { onScanned: async () => {
      await sql`update tenant_settings set admin_user_id = ${f.ids.ben} where tenant_id = ${f.tenantId}`.execute(world.admin);
    } }, db)();
    assert.equal(answer.status, 403, answer.text);
    assert.ok(!answer.text.includes(mine));
  } finally {
    await db.destroy();
  }
});

void test('audit records: they are read in a transaction in which the database refuses every write', async () => {
  const f = await company();
  const setting = sql<{ mode: string }>`select current_setting('transaction_read_only') as mode`;
  assert.equal((await setting.execute(world.db)).rows[0]?.mode, 'off');
  const modes: (string | undefined)[] = [];
  const asked = Object.create(world.sync, { require: { value: async (tx: DbTransaction, session: DbSession, permission: 'manage_tiers') => {
    modes.push((await setting.execute(tx)).rows[0]?.mode);
    await world.sync.require(tx, session, permission);
  } } }) as AuthzSync;
  await pageOf(routeFor(f.sessionOf('ana'), { sync: asked }));
  assert.deepEqual(modes, ['on']);
});

void test('audit records: only those of the own company; a cursor of another company is as wrong as one that does not exist', async () => {
  const ours = await company();
  const theirs = await company();
  const [mine = ''] = await put(ours.tenantId, [{ action: 'auth.logout', actor: ours.ids.ana }]);
  const [other = ''] = await put(theirs.tenantId, [{ action: 'auth.logout', actor: theirs.ids.ana }]);
  const read = routeFor(ours.sessionOf('ana'));
  const text = (await pagesOf(read)).map((page) => JSON.stringify(page)).join('\n');
  assert.ok(text.includes(mine));
  for (const foreign of [other, theirs.tenantId, ...Object.values(theirs.ids)]) assert.ok(!text.includes(foreign), foreign);
  assert.deepEqual((await pageOf(read, '?actor_id=' + theirs.ids.ana)).items, []);
  const [foreign, absent] = [await read('?cursor=' + other), await read('?cursor=aud_absent')];
  assert.equal(foreign.status, 400, foreign.text);
  assert.deepEqual(foreign, absent);
  assert.equal((await read('?cursor=not-a-cursor')).status, 400);
});

void test('audit records: a workspace admin sees the structured search refusal for their workspace', async () => {
  const ours = await company();
  const theirs = await company();
  const action = 'task.external_service_refused';
  const taskId = 'tsk_fake_search';
  const recordedAt = new Date().toISOString();
  const [id = ''] = await put(ours.tenantId, [{
    action, actor: ours.ids.ana, object: taskId, at: recordedAt,
    metadata: { service: 'web_search', refused: 'memory', engine: 'claude', query: 'FAKE search words' },
  }]);
  const filter = '?action=' + action + '&object_id=' + taskId;
  const answer = await routeFor(ours.sessionOf('ana'))(filter);
  assert.equal(answer.status, 200, answer.text);
  const { items } = JSON.parse(answer.text) as AuditRecordPage;
  assert.deepEqual(items, [{
    id, recorded_at: recordedAt, action, actor_id: ours.ids.ana, object: { kind: 'task', id: taskId },
    agent_id: null, conversation_id: null, result: 'blocked', reason: 'memory', details: { service: 'web_search' },
  }]);
  assert.ok(!answer.text.includes('FAKE search words'));

  const denied = await routeFor(ours.sessionOf('ben'))(filter);
  assert.equal(denied.status, 403, denied.text);
  assert.ok(!denied.text.includes(id));
  assert.deepEqual((await pageOf(routeFor(theirs.sessionOf('ana')), filter)).items, []);
});

void test('audit records: no record of a direct message itself or its file, and a filter for one answers as for an unknown name', async () => {
  const f = await company();
  const hidden = await put(f.tenantId, [
    ...['dm.created', 'dm_message.created', 'dm_message.edited', 'dm_message.deleted', 'dm_file.uploaded', 'dm_file.deleted',
      'dm_file.downloaded'].map((action) => ({ action, actor: f.ids.ben, object: 'dmc_fake_hidden',
      metadata: { conversation_id: 'dmc_fake_hidden' } })),
    { action: 'access.denied', actor: f.ids.ben, object: 'att_fake_hidden',
      metadata: { kind: 'dm_file', conversation_id: 'dmc_fake_hidden' } },
    { action: 'fixture.not_known', actor: f.ids.ben, object: 'dmc_fake_hidden' },
  ]);
  const [last = ''] = await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }]);
  const read = routeFor(f.sessionOf('ana'));
  const text = (await pagesOf(read)).map((page) => JSON.stringify(page)).join('\n');
  assert.ok(text.includes(last));
  for (const id of [...hidden, 'fake_hidden']) assert.ok(!text.includes(id), id);
  const unknown = await read('?action=fixture.not_known');
  assert.equal(unknown.status, 400);
  for (const query of ['?action=dm.created', '?exclude_action=dm.created', '?action=auth.logout&action=dm_message.created']) {
    assert.deepEqual(await read(query), unknown, query);
  }
});

void test('audit records: only the named fields, never the name of an MCP tool, an email address or the place in the chain', async () => {
  const f = await company();
  const extra = { tool: 'fixture-tool-name', email: 'someone@example.test', title: 'FAKE title', note: 'FAKE note' };
  const mcp = ['mcp.call_voided', 'mcp.call_allowed', 'mcp.grant_made', 'mcp.call_allowed_by_mark', 'mcp.tool_marked'];
  const ids = await put(f.tenantId, [
    { action: 'auth.login_failed', metadata: { stage: 'callback', ...extra } },
    ...mcp.map((action) => ({ action, actor: f.ids.ben, object: 'tsk_fake_mcp', metadata: { via: 'web', ...extra } })),
  ]);
  const read = routeFor(f.sessionOf('ana'));
  const answer = await read();
  assert.equal(answer.status, 200, answer.text);
  const page = JSON.parse(answer.text) as { items: (AuditRecordView & Record<string, unknown>)[] };
  assert.deepEqual(Object.keys(page).sort(), ['agents', 'items', 'next_cursor', 'people', 'scan_stopped']);
  const shown = page.items.filter((item) => ids.includes(item.id));
  assert.deepEqual(shown.map((item) => item.action).reverse(), ['auth.login_failed', ...mcp]);
  for (const item of page.items) {
    assert.deepEqual(Object.keys(item).sort(),
      ['action', 'actor_id', 'agent_id', 'conversation_id', 'details', 'id', 'object', 'reason', 'recorded_at', 'result']);
  }
  assert.deepEqual(shown.at(-1)?.details, { stage: 'callback' });
  for (const word of ['fixture-tool-name', '@example.test', 'FAKE']) assert.ok(!answer.text.includes(word), word);
  assert.equal((await read('?tool=fixture-tool-name')).status, 400);
});

void test('audit records: one about a thing the admin cannot open is left out', async () => {
  const f = await company();
  const open = await f.channel('ben', 'private', ['ana']);
  const closed = await f.channel('ben', 'private', ['cora']);
  const say = (channelId: string) => madeId(f, 'ben', '/channels/' + channelId + '/messages', { topic: 't', body: 'FAKE' });
  const [openMessage, closedMessage] = [await say(open.id), await say(closed.id)];
  const [openFile, closedFile] = [await fileIn(f, 'ana', open.id), await fileIn(f, 'ben', closed.id)];
  const table = (who: Who, scope: string) => madeId(f, who, '/tables', { name: 'FAKE ' + randomUUID().slice(0, 6),
    data_level: 'internal', scope, columns: [{ name: 'FAKE', kind: 'text', position: 0 }] });
  const [sharedTable, bensTable] = [await table('ben', 'tenant'), await table('ben', 'personal')];
  const archivedTable = await table('ana', 'tenant');
  await f.ok(f.call('ana', '/tables/' + archivedTable, { archived: true }, 'PATCH'), 200);
  const [anasAgent, bensAgent] = [(await f.personal('ana')).id, (await f.personal('ben')).id];
  const schedule = (who: Who, agentId: string) => madeId(f, who, '/schedules', { agent_id: agentId, title: 'FAKE',
    instructions: 'FAKE', trigger: { kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' } });
  const [anasSchedule, bensSchedule] = [await schedule('ana', anasAgent), await schedule('ben', bensAgent)];
  const dm = await f.openDm('ana', 'ben');
  const inMessage = (id: string, channelId: string) =>
    ({ action: 'message.edited', actor: f.ids.ben, object: id, metadata: { conversation_id: channelId, mention_count: 0 } });
  const inFile = (action: string, id: string, channelId: string) =>
    ({ action, actor: f.ids.ben, object: id, metadata: { kind: 'channel_file', conversation_id: channelId } });
  const seen = await put(f.tenantId, [
    inMessage(openMessage, open.id), inFile('channel_file.downloaded', openFile, open.id), inFile('access.denied', openFile, open.id),
    { action: 'table.renamed', object: sharedTable }, { action: 'agent.updated', object: anasAgent },
    { action: 'schedule.updated', object: anasSchedule },
  ]);
  const unseen = await put(f.tenantId, [
    inMessage(closedMessage, closed.id), inFile('channel_file.downloaded', closedFile, closed.id),
    inFile('access.denied', closedFile, closed.id),
    // The record does not name the channel that holds the message or the file, or names a direct message.
    inMessage(openMessage, closed.id), inFile('access.denied', openFile, closed.id), inMessage(openMessage, dm.id),
    { action: 'table.renamed', object: bensTable }, { action: 'table.renamed', object: archivedTable },
    { action: 'agent.updated', object: bensAgent },
    { action: 'schedule.updated', object: bensSchedule },
    { action: 'goal.status_changed', object: 'goal_fake_absent' }, { action: 'dispatch.reviewed' },
  ]);
  const found = (await pagesOf(routeFor(f.sessionOf('ana')))).flatMap((page) => idsOf(page.items));
  assert.deepEqual(seen.filter((id) => !found.includes(id)), []);
  assert.deepEqual(unseen.filter((id) => found.includes(id)), []);
});

void test('audit records: one about a thing above the levels the permission service allows is left out', async () => {
  const f = await company();
  const item = (level: string) => madeId(f, 'ana', '/work-items',
    { title: 'FAKE', description: '', owner_id: f.ids.ana, data_level: level });
  const [low, high] = [await item('internal'), await item('confidential')];
  const card = async (workItem: string, level: string) => {
    const id = 'dsp_' + randomUUID().slice(0, 12);
    await withSession(world.db, f.sessionOf('ana'), (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind,
        dispatcher_id, assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
      values (${id}, ${f.tenantId}, ${workItem}, 'user', ${f.ids.ana}, 'user', ${f.ids.ben}, ${f.ids.ana}, ${level}, 'FAKE', 'FAKE',
        'pending', ${sql`array[${'user:' + f.ids.ben}]`}, false)`.execute(tx));
    return id;
  };
  const room = await f.channel('ben', 'private', ['ana']);
  const promotion = async (workItem: string) => {
    const id = 'prm_' + randomUUID().slice(0, 12);
    await sql`insert into message_promotions (id, tenant_id, source_kind, channel_id, message_ids, target_kind, title,
        requested_by, status, decided_at, result_object_id)
      values (${id}, ${f.tenantId}, 'channel', ${room.id}, array['msg_fake'], 'work_item', 'FAKE', ${f.ids.ben}, 'accepted', now(),
        ${workItem})`.execute(world.admin);
    return id;
  };
  const about = async (workItem: string, level: string) => [
    { action: 'work_item.claimed', object: workItem }, { action: 'dispatch.confirmed', object: await card(workItem, level) },
    { action: 'promotion.accepted', object: await promotion(workItem), metadata: { source_kind: 'channel' } },
  ];
  const lower = await put(f.tenantId, await about(low, 'internal'));
  const higher = await put(f.tenantId, await about(high, 'confidential'));
  const read = routeFor(f.sessionOf('ana'));
  const found = async () => {
    const ids = (await pagesOf(read)).flatMap((page) => idsOf(page.items));
    return { lower: lower.filter((id) => ids.includes(id)), higher: higher.filter((id) => ids.includes(id)) };
  };
  assert.deepEqual(await found(), { lower, higher });
  world.refused.add('read_confidential');
  try {
    assert.deepEqual(await found(), { lower, higher: [] });
  } finally {
    world.refused.delete('read_confidential');
  }
});

void test('audit records: a request made in a direct message is left out, whatever its record says', async () => {
  const f = await company();
  const dm = await f.openDm('ana', 'ben');
  const id = 'prm_' + randomUUID().slice(0, 12);
  await sql`insert into message_promotions (id, tenant_id, source_kind, dm_id, message_ids, target_kind, title,
      requested_by, counterpart_id, status, expires_at)
    values (${id}, ${f.tenantId}, 'dm', ${dm.id}, array['dmm_fake'], 'work_item', 'FAKE', ${f.ids.ana}, ${f.ids.ben}, 'pending',
      now() + interval '1 day')`.execute(world.admin);
  await put(f.tenantId, ['dm', 'channel'].map((source_kind) => ({ action: 'promotion.requested', object: id, metadata: { source_kind } })));
  const answer = await routeFor(f.sessionOf('ana'))();
  assert.equal(answer.status, 200, answer.text);
  assert.ok(!answer.text.includes(id));
});

void test('audit records: an Agent the admin cannot see has no id anywhere, and a filter for it finds nothing', async () => {
  const f = await company();
  const [mine, hidden] = [(await f.personal('ana')).id, (await f.personal('ben')).id];
  const about = (agentId: string) => [
    { action: 'authz.agent_refused', object: agentId, metadata: { agent_id: agentId, stage: 'claim', reason: 'permission' } },
    { action: 'channel.member_added', object: 'chn_fake', metadata: { conversation_id: 'chn_fake', member_id: agentId } },
  ];
  const [refused = '', added = ''] = await put(f.tenantId, about(hidden));
  const [seen = ''] = await put(f.tenantId, about(mine));
  const read = routeFor(f.sessionOf('ana'));
  const answer = await read();
  assert.equal(answer.status, 200, answer.text);
  assert.ok(!answer.text.includes(hidden));
  const page = auditRecordPage.parse(JSON.parse(answer.text));
  const of = (id: string) => page.items.find((item) => item.id === id);
  assert.deepEqual([of(refused)?.object, of(refused)?.agent_id, of(added)?.details.member_id],
    [{ kind: 'agent', id: 'agt_hidden' }, 'agt_hidden', 'agt_hidden']);
  assert.deepEqual([of(seen)?.object?.id, page.agents.some((agent) => agent.id === mine)], [mine, true]);
  const absent = await read('?object_id=agt_absent');
  assert.deepEqual(await read('?object_id=' + hidden), absent);
  assert.deepEqual(auditRecordPage.parse(JSON.parse(absent.text)).items, []);
  assert.ok(idsOf((await pageOf(read, '?object_id=' + mine)).items).includes(seen));
});

void test('audit records: an actor that is not the id of a person is left empty, and the page is still given', async () => {
  const f = await company();
  const agent = (await f.personal('ana')).id;
  const actors = [agent, 'FAKE actor', 'usr_fake actor', 'usr_' + 'x'.repeat(65)];
  const odd = await put(f.tenantId, actors.map((actor) => ({ action: 'auth.logout', actor })));
  const [mine = ''] = await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }]);
  const answer = await routeFor(f.sessionOf('ana'))('?action=auth.logout');
  assert.equal(answer.status, 200, answer.text);
  const { items } = auditRecordPage.parse(JSON.parse(answer.text));
  assert.deepEqual(items.map((item) => [item.id, item.actor_id]), [[mine, f.ids.ana], ...odd.toReversed().map((id) => [id, null])]);
  for (const actor of actors) assert.ok(!answer.text.includes(actor), actor);
});

void test('audit records: the server is told which records had their actor left empty, and not what was recorded there', async () => {
  const f = await company();
  const actors = ['FAKE actor', 'usr_fake actor'];
  const odd = await put(f.tenantId, actors.map((actor) => ({ action: 'auth.logout', actor })));
  await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }, { action: 'auth.login_failed', metadata: { stage: 'callback' } }]);
  const lines: string[] = [];
  const read = routeFor(f.sessionOf('ana'), { log: (line) => { lines.push(line); } });
  assert.equal((await pageOf(read, '?action=auth.logout&action=auth.login_failed')).items.length, 4);
  for (const actor of actors) assert.ok(!lines.join('\n').includes(actor), actor);
  assert.deepEqual(lines, ['[audit] the actor of these records is not the id of a person: ' + odd.toReversed().join(', ')]);
  await pageOf(read, '?action=auth.login_failed');
  assert.equal(lines.length, 1);
});

void test('audit records: a conversation that is not a channel is left empty', async () => {
  const f = await company();
  const about = (id: string) => [
    { action: 'agent.paused', object: 'apz_fake', metadata: { pause_scope: 'channel', agent_id: null, channel_id: id } },
    { action: 'channel.member_added', object: 'chn_fake', metadata: { conversation_id: id, member_id: f.ids.cora } },
    { action: 'message.removed', object: 'msg_fake', metadata: { conversation_id: id, reason: 'other' } },
  ];
  const others = await put(f.tenantId, [...about('dmc_fake_talk'), ...about('tsk_fake_talk')]);
  const channels = await put(f.tenantId, about('chn_fake_talk'));
  const answer = await routeFor(f.sessionOf('ana'))();
  assert.equal(answer.status, 200, answer.text);
  const { items } = auditRecordPage.parse(JSON.parse(answer.text));
  const conversations = (ids: string[]) => items.filter((item) => ids.includes(item.id)).map((item) => item.conversation_id);
  assert.deepEqual(conversations(others), others.map(() => null));
  assert.deepEqual(conversations(channels), channels.map(() => 'chn_fake_talk'));
  for (const id of ['dmc_fake_talk', 'tsk_fake_talk']) assert.ok(!answer.text.includes(id), id);
});

void test('audit records: result=blocked gives every blocked record the admin can see and no other', async () => {
  const f = await company();
  const room = await f.channel('ben', 'private', ['cora']);
  const file = await fileIn(f, 'ben', room.id);
  const visible = [
    { action: 'auth.login_failed', metadata: { stage: 'callback' } },
    { action: 'approval.decided', object: 'apr_fake', metadata: { from: 'pending', to: 'rejected' } },
    { action: 'task.local_refused', object: 'tsk_fake', metadata: { reason: 'permission' } },
    { action: 'a2a.dispatched', object: 'tsk_fake', metadata: { decision: 'refused', reason: 'limited_source' } },
    { action: 'payment.voided', object: 'pay_fake', metadata: { task_id: 'tsk_fake', reason: 'expired' } },
  ];
  const others = [
    { action: 'approval.decided', object: 'apr_fake', metadata: { from: 'pending', to: 'approved' } },
    { action: 'a2a.dispatched', object: 'tsk_fake', metadata: { decision: 'allowed', reason: null } },
    { action: 'auth.logout', actor: f.ids.ana },
  ];
  const unseen = [
    { action: 'access.denied', object: file, metadata: { kind: 'channel_file', conversation_id: room.id } },
    { action: 'access.denied', object: 'att_fake', metadata: { kind: 'dm_file', conversation_id: 'dmc_fake' } },
  ];
  const blocked: string[] = [];
  for (let round = 0; round < 3; round++) {
    blocked.push(...await put(f.tenantId, visible));
    await put(f.tenantId, [...others, ...unseen]);
  }
  const read = routeFor(f.sessionOf('ana'), { scan: { rows: 4, batches: 2 } });
  const filtered = (await pagesOf(read, 'result=blocked&limit=2')).flatMap((page) => page.items);
  assert.ok(filtered.every((item) => item.result === 'blocked'));
  assert.deepEqual(idsOf(filtered), blocked.toReversed());
  const all = (await pagesOf(read)).flatMap((page) => page.items);
  assert.deepEqual(idsOf(all.filter((item) => item.result === 'blocked')), idsOf(filtered));
  for (const value of ['other', 'all', '', 'BLOCKED']) assert.equal((await read('?result=' + value)).status, 400, value);
  assert.equal((await read('?result=blocked&result=blocked')).status, 400);
});

void test('audit records: a scan that stops early says so, and the pages after it miss and repeat nothing', async () => {
  const f = await company();
  const hidden = Array.from({ length: 9 }, () => ({ action: 'dm_message.created', object: 'dmm_fake' }));
  const [older = ''] = await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }, ...hidden]);
  const [newer = ''] = await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }]);
  const read = routeFor(f.sessionOf('ana'), { scan: { rows: 2, batches: 2 } });
  const first = await pageOf(read);
  assert.deepEqual([idsOf(first.items), first.scan_stopped, first.next_cursor === null], [[newer], true, false]);
  const small = (await pagesOf(read)).flatMap((page) => idsOf(page.items));
  assert.deepEqual(small.slice(0, 2), [newer, older]);
  const whole = await pageOf(routeFor(f.sessionOf('ana')), '?limit=100');
  assert.deepEqual([whole.scan_stopped, whole.next_cursor], [false, null]);
  assert.deepEqual(small, idsOf(whole.items));
  const single = (await pagesOf(routeFor(f.sessionOf('ana')), 'limit=1')).flatMap((page) => idsOf(page.items));
  assert.deepEqual(single, small);
});

void test('audit records: with no time left to look for the end of the period, the pages still give each record once', async () => {
  const f = await company();
  // Later than what making the company recorded: record times follow the order of the records.
  const at = (hour: number) => new Date(Date.parse('2099-01-01T00:00:00Z') + hour * 3_600_000).toISOString();
  const ids = await put(f.tenantId, Array.from({ length: 12 }, (_, hour) => ({ action: 'auth.logout', actor: f.ids.ana, at: at(hour) })));
  const pages = await pagesOf(routeFor(f.sessionOf('ana'), { scan: { rows: 3, budgetMs: 0 } }), 'from=' + at(2) + '&to=' + at(5));
  assert.deepEqual(pages.map((page) => [idsOf(page.items).map((id) => ids.indexOf(id)), page.scan_stopped]),
    [[[], true], [[], true], [[4, 3], true], [[2], false]]);
});

void test('audit records: with time for only a part of that search, the pages go on from the place found and miss nothing', async () => {
  const f = await company();
  const before = await f.count(sql`select coalesce(max(seq), 0) as n from audit_records where tenant_id = ${f.tenantId}`);
  // Later than what making the company recorded: record times follow the order of the records.
  const at = (hour: number) => new Date(Date.parse('2099-01-01T00:00:00Z') + hour * 3_600_000).toISOString();
  const ids = await put(f.tenantId, Array.from({ length: 100 }, (_, hour) => ({ action: 'auth.logout', actor: f.ids.ana, at: at(hour) })));
  // Between a quarter and a half of all the records: the first step of the search moves its upper end, the second its lower end.
  const wanted = Math.floor((before + 100) * 3 / 8) - before;
  assert.ok(wanted > 0, 'the company began with too many records: ' + String(before));
  // Each look at this clock is a second later, so the budget ends after two steps.
  let time = 0;
  const now = () => {
    time += 1000;
    return time;
  };
  const read = routeFor(f.sessionOf('ana'), { scan: { rows: 4, budgetMs: 6000, now } });
  const pages = await pagesOf(read, 'from=' + at(wanted) + '&to=' + at(wanted + 3));
  const place = ids.indexOf(pages[0]?.next_cursor ?? '');
  assert.deepEqual([pages[0]?.items, pages[0]?.scan_stopped], [[], true]);
  assert.ok(place > wanted + 3 && place < ids.length - 4, 'the search began and did not end: ' + String(place));
  assert.deepEqual(pages.flatMap((page) => idsOf(page.items)).map((id) => ids.indexOf(id)), [wanted + 2, wanted + 1, wanted]);
});

void test('audit records: a scan the database ends for time answers 503, to be tried again, with no records', async () => {
  const f = await company();
  const item = await madeId(f, 'ana', '/work-items', { title: 'FAKE', description: '', owner_id: f.ids.ana });
  const [mine = ''] = await put(f.tenantId, [{ action: 'work_item.claimed', object: item }]);
  const slow = Object.create(world.sync, { check: { value: async (tx: DbTransaction, session: DbSession, permission: 'read_public') => {
    if (permission.startsWith('read_')) await sql`select pg_sleep(20)`.execute(tx);
    return world.sync.check(tx, session, permission);
  } } }) as AuthzSync;
  const answer = await routeFor(f.sessionOf('ana'), { sync: slow, scan: { budgetMs: 300 } })();
  assert.equal(answer.status, 503, answer.text);
  assert.equal((JSON.parse(answer.text) as { error: { retryable: boolean } }).error.retryable, true);
  assert.ok(!answer.text.includes(mine));
});

void test('audit records: too many requests of one person answer 429 and do not count for another', async () => {
  const f = await company();
  const limiter = slidingWindowLimiter(2, 60_000);
  const [ana, ben] = [routeFor(f.sessionOf('ana'), { limiter }), routeFor(f.sessionOf('ben'), { limiter })];
  assert.deepEqual([(await ana()).status, (await ana()).status, (await ana()).status], [200, 200, 429]);
  assert.equal((await ben()).status, 403);
});

void test('audit records: the answer is not stored by a cache, and reading leaves no record', async () => {
  const f = await company();
  const count = () => f.count(sql`select count(*) as n from audit_records where tenant_id = ${f.tenantId}`);
  const before = await count();
  const answer = await routeFor(f.sessionOf('ana'))();
  assert.deepEqual([answer.status, answer.cache], [200, 'no-store']);
  assert.equal(await count(), before);
});

void test('audit records: the filters by action, person, object and time, and the names of the people', async () => {
  const f = await company();
  // Later than what making the company recorded: record times follow the order of the records.
  const at = (hour: number) => new Date(Date.parse('2099-01-01T00:00:00Z') + hour * 3_600_000).toISOString();
  const entries = Array.from({ length: 12 }, (_, hour) => ({
    action: hour % 2 === 0 ? 'auth.logout' : 'group.created', actor: hour < 6 ? f.ids.ben : f.ids.cora,
    object: hour % 2 === 0 ? null : 'grp_fake_' + String(hour), at: at(hour),
  }));
  const ids = await put(f.tenantId, entries);
  const read = routeFor(f.sessionOf('ana'), { scan: { rows: 3, batches: 50 } });
  const hours = async (query: string) => (await pagesOf(read, query)).flatMap((page) => idsOf(page.items))
    .filter((id) => ids.includes(id)).map((id) => ids.indexOf(id));
  assert.deepEqual(await hours('from=' + at(3) + '&to=' + at(6)), [5, 4, 3]);
  assert.deepEqual(await hours('to=' + at(2)), [1, 0]);
  assert.deepEqual(await hours('from=' + at(10)), [11, 10]);
  assert.deepEqual(await hours('actor_id=' + f.ids.ben + '&action=auth.logout'), [4, 2, 0]);
  assert.deepEqual(await hours('actor_id=' + f.ids.cora + '&exclude_action=auth.logout'), [11, 9, 7]);
  assert.deepEqual(await hours('object_id=grp_fake_5'), [5]);
  await sql`delete from "member" where "organizationId" = ${f.tenantId} and "userId" = ${f.ids.cora}`.execute(world.admin);
  const { people } = await pageOf(read, '?limit=100&action=auth.logout&action=group.created');
  const state = (id: string) => people.filter((person) => person.id === id).map((person) => [person.name?.slice(0, 4), person.state]);
  assert.deepEqual([state(f.ids.ben)[0]?.[1], state(f.ids.cora)], ['member', [['cora', 'left']]]);
});

void test('audit records: the kind of the object fits the id that the program recorded, for the records made here', async () => {
  const f = await company();
  const name = 'FAKE ' + randomUUID().slice(0, 6);
  const room = await f.channel('ana', 'private', ['ben']);
  await madeId(f, 'ana', '/channels/' + room.id + '/messages', { topic: 't', body: 'FAKE' });
  await fileIn(f, 'ana', room.id);
  await madeId(f, 'ana', '/tables', { name, data_level: 'internal', scope: 'tenant', columns: [{ name: 'FAKE', kind: 'text', position: 0 }] });
  await madeId(f, 'ana', '/work-items', { title: 'FAKE', description: '', owner_id: f.ids.ana });
  await madeId(f, 'ana', '/groups', { name });
  await madeId(f, 'ana', '/org-units', { kind: 'project', name });
  await madeId(f, 'ana', '/schedules', { agent_id: (await f.personal('ana')).id, title: 'FAKE', instructions: 'FAKE',
    trigger: { kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' } });
  const first = await pageOf(routeFor(f.sessionOf('ana')), '?limit=100');
  await f.ok(f.call('ana', '/workspace/admin', { user_id: f.ids.ben }), 200);
  const next = await pageOf(routeFor(f.sessionOf('ben')), '?limit=100');
  const kinds = [...first.items, ...next.items].flatMap(({ object }) => object ? [object.kind + ' ' + object.id.replace(/_.*$/u, '')] : []);
  assert.deepEqual([...new Set(kinds)].sort(), ['agent agt', 'channel chn', 'channel_file att', 'group grp', 'message msg',
    'org_unit ou', 'schedule sch', 'table dt', 'tenant tnt', 'work_item wi']);
});

/** The newest `count` records as the database function gives them to the admin, when the caller names `actions` itself. */
const rowsOf = (f: Company, actions: readonly string[], count: number) => withSession(world.db, f.sessionOf('ana'), async (tx) =>
  (await sql<{ id: string; matches: boolean; recorded_at: Date | null; action: string | null; actor_id: string | null;
    object_id: string | null; metadata: unknown }>`select id, matches, recorded_at, action, actor_id, object_id, metadata
    from br_audit_records_page(${[...actions]}::text[], null, null, null, null, null, null, ${count}::int)`.execute(tx)).rows);
const withoutContent = (id: string) =>
  ({ id, matches: false, recorded_at: null, action: null, actor_id: null, object_id: null, metadata: null });

void test('br_audit_records_page gives no content of a record about a direct message, also when its action is asked for', async () => {
  const f = await company();
  const actions = ['dm.created', 'dm_message.created', 'dm_message.edited', 'dm_message.deleted', 'dm_file.uploaded', 'dm_file.deleted',
    'dm_file.downloaded'];
  const ids = await put(f.tenantId, [...actions, 'auth.logout'].map((action) =>
    ({ action, actor: f.ids.ben, object: 'dmc_fake_hidden', metadata: { conversation_id: 'dmc_fake_hidden' } })));
  const [shown, ...others] = await rowsOf(f, [...actions, 'auth.logout'], ids.length);
  assert.deepEqual([shown.id, shown.matches, shown.action, shown.actor_id], [ids.at(-1), true, 'auth.logout', f.ids.ben]);
  assert.deepEqual(others, ids.slice(0, -1).reverse().map(withoutContent));
});

void test('br_audit_records_page gives no content of a record whose action is not shown yet, also when it is asked for', async () => {
  const f = await company();
  const [id = ''] = await put(f.tenantId, [{ action: 'kb.doc_opened', actor: f.ids.ben, object: 'doc_fake', metadata: { doc_id: 'doc_fake' } }]);
  assert.deepEqual(await rowsOf(f, ['kb.doc_opened'], 1), [withoutContent(id)]);
});

void test('br_audit_records_page gives 500 records at a time and refuses more; the pages go on to the 501st', async () => {
  const f = await company();
  const ids = await put(f.tenantId, Array.from({ length: 501 }, () => ({ action: 'auth.logout', actor: f.ids.ben })));
  const rows = await rowsOf(f, ['auth.logout'], 500);
  assert.deepEqual(rows.map((row) => row.id), ids.slice(1).reverse());
  assert.ok(rows.every((row) => row.matches));
  for (const count of [501, 0]) {
    await assert.rejects(rowsOf(f, ['auth.logout'], count),
      { code: '22023', message: 'from 1 to 500 records at a time' }, String(count));
  }
  const pages = await pagesOf(routeFor(f.sessionOf('ana')), 'limit=100&action=auth.logout');
  assert.deepEqual(pages.flatMap((page) => idsOf(page.items)), [...ids].reverse());
});

void test('audit records: an admin replaced after the first check gets the usual 403 from the read itself', async () => {
  const f = await company();
  const [mine = ''] = await put(f.tenantId, [{ action: 'auth.logout', actor: f.ids.ana }]);
  let asked = 0;
  const sync = Object.create(world.sync, { require: { value: async (tx: DbTransaction, session: DbSession, permission: 'manage_tiers') => {
    await world.sync.require(tx, session, permission);
    asked += 1;
    await sql`update tenant_settings set admin_user_id = ${f.ids.ben} where tenant_id = ${f.tenantId}`.execute(world.admin);
  } } }) as AuthzSync;
  let scanned = 0;
  const answer = await routeFor(f.sessionOf('ana'), { sync, onScanned: () => { scanned += 1; return Promise.resolve(); } })();
  assert.equal(asked, 1);
  assert.equal(scanned, 0, 'refused while reading, before the check after it');
  assert.equal(answer.status, 403, answer.text);
  assert.ok(!answer.text.includes(mine));
  assert.deepEqual(answer, await routeFor(f.sessionOf('cora'))());
});

void test('audit records: a permission that the database itself denies is an error of the server, not a 403', async () => {
  const f = await company();
  const sync = Object.create(world.sync, { require: { value: (tx: DbTransaction) =>
    sql`select hash from audit_records`.execute(tx) } }) as AuthzSync;
  const answer = await routeFor(f.sessionOf('ana'), { sync })();
  assert.equal(answer.status, 500, answer.text);
});

void test('only the two refusals of the audit functions become 403; any other error stays as it was', () => {
  const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
  for (const sentence of ['workspace admin only', 'core tier only']) {
    assert.throws(() => auditRefusal(coded(sentence, '42501')), (error) => error instanceof ApiError && error.code === 'FORBIDDEN');
    const other = coded(sentence, '22023');
    assert.throws(() => auditRefusal(other), (error) => error === other);
  }
  for (const other of [coded('permission denied for table audit_records', '42501'), coded('tenant required', '42501'), new Error('FAKE')]) {
    assert.throws(() => auditRefusal(other), (error) => error === other, other.message);
  }
});
