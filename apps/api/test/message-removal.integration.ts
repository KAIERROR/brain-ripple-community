import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import {
  channelRecord, chatApiError, dmMessageRecord, dmRecord, mentionToken, messagePage, messageRecord, messageRemovalList,
  messageRemovalRecord,
} from '@brain-ripple/contracts/chat';
import type { Tier } from '@brain-ripple/contracts/members';
import { promotionMade, promotionResult } from '@brain-ripple/contracts/promotions';
import { messageSearchResult } from '@brain-ripple/contracts/search';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import { insertChannelMessage } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { Orchestrator, readTaskRow } from '../src/orchestration.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new AuthzSync(db, memoryAuthz());
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync));

after(async () => {
  await db.destroy();
  await admin.destroy();
});

// A fake secret that looks like nothing real.
const secret = (label: string) => 'FAKE-TOKEN-' + label + '-' + randomUUID().slice(0, 8);

const tablesByCopy = {
  cleared: ['agent_memories', 'agent_summary_details', 'decisions', 'handoffs', 'kb_unanswered_questions',
    'message_edits', 'messages', 'staff_messages', 'topic_read_positions', 'work_items'],
  // Copies the removal would leave. The test shows each still holds the text
  // and fails once the removal clears it: then move it to cleared. None today.
  left: [] as string[],
  agentWrites: ['agent_tasks', 'approvals', 'decision_cards', 'level_raises', 'run_records', 'staff_plans', 'takeovers', 'task_events'],
  none: ['account', 'agent_ask_groups', 'agent_auto_pauses', 'agent_exclusions', 'agent_folder_items',
    'agent_folders', 'agent_grants', 'agent_limit_hits', 'agent_message_targets', 'agent_read_positions',
    'agent_skills', 'agent_usage_counters', 'agents', 'attachments', 'audit_daily_digests', 'audit_records',
    'authz_sync', 'bridge_next_tokens', 'bridge_pair_requests', 'bridges',
    'channel_files', 'channel_members', 'channels', 'computer_use_grants',
    'core_tier_changes', 'd1_review', 'data_table_columns', 'data_table_rows', 'data_tables',
    'dispatch_card_events', 'dispatch_cards', 'dispatch_results', 'dispatch_rollups', 'dispatch_transfer_requests',
    'dm_conversations', 'dm_files', 'dm_members', 'dm_messages', 'events', 'goals', 'group_members', 'groups',
    'invitation', 'kb_chunks', 'kb_doc_shares', 'kb_doc_source_acls', 'kb_docs', 'kb_folders', 'kb_import_previews',
    'kb_links', 'kb_revisions', 'kb_source_acls', 'kb_sources',
    'kb_spaces', 'kb_sync_batches', 'kb_sync_runs', 'mcp_changes', 'mcp_servers', 'mcp_tool_marks', 'mcp_tools_accepted',
    'member', 'member_change_comments', 'member_change_requests', 'member_change_snoozes', 'member_tiers',
    'message_mentions',
    'message_object_refs', 'message_promotions', 'message_removals', 'notice_acceptances', 'notifications',
    'org_unit_members', 'org_units', 'organization', 'payment_bindings', 'read_positions', 'schedule_runs',
    'schedules', 'session', 'sidebar_prefs', 'skill_versions', 'skills', 'sources', 'spaces', 'staff_ai_usage', 'staff_change_drafts', 'task_instructions',
    'task_wait_entries',
    'tenant_external_services', 'tenant_settings', 'tenants', 'user', 'verification', 'waits'],
};

async function fixture(tiers: Record<string, Tier>) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p07_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s6p07_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-07 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-07 fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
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
  const app = createApp(db, (request) => {
    const userId = ids[request.headers.get('cookie') ?? ''];
    return Promise.resolve(userId ? { tenantId, userId } : null);
  }, audit, { authzSync: sync, orchestrator });
  async function call(who: string, resource: string, body?: object, method = body ? 'POST' : 'GET') {
    const response = await app.request('/api' + resource, {
      method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, json: response.status === 204 ? null : await response.json() as unknown };
  }
  async function expectError(promise: ReturnType<typeof call>, status: number, code: string) {
    const { status: actual, json } = await promise;
    assert.equal(actual, status, JSON.stringify(json));
    assert.equal(chatApiError.parse(json).error.code, code);
  }
  async function channel(owner: string, visibility: 'public' | 'private', members: string[] = []) {
    const { status, json } = await call(owner, '/channels', {
      name: 'room-' + randomUUID().slice(0, 8), visibility, member_ids: members.map((name) => ids[name]),
    });
    assert.equal(status, 201, JSON.stringify(json));
    return channelRecord.parse(json);
  }
  async function post(who: string, channelId: string, body: string, topic = 'general') {
    const { status, json } = await call(who, '/channels/' + channelId + '/messages', { topic, body });
    assert.equal(status, 201, JSON.stringify(json));
    return messageRecord.parse(json);
  }
  async function page(who: string, channelId: string) {
    const { status, json } = await call(who, '/channels/' + channelId + '/messages');
    assert.equal(status, 200, JSON.stringify(json));
    return messagePage.parse(json).items;
  }
  async function auditRows() {
    const chain = await withSystemTenant(db, tenantId, (tx) => verifyAudit(tx, tenantId));
    assert.equal(chain.firstBreak, null);
    return (await sql<{ action: string; actor_id: string | null; object_id: string | null; metadata: unknown }>`select action,
      actor_id, object_id, metadata from audit_records where tenant_id = ${tenantId} order by seq`.execute(admin)).rows;
  }
  return { tenantId, ids, call, expectError, channel, post, page, auditRows };
}

const rowsFor = async (table: 'message_edits' | 'message_mentions', messageId: string) =>
  Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(table)} where message_id = ${messageId}`
    .execute(admin)).rows[0]?.n);

void test('a second core member confirms: the message is a tombstone on every read path, its old texts go, audit has no text', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner' });
  const room = await f.channel('alice', 'public', ['bob', 'carol']);
  const first = secret('first');
  const leaked = await f.post('carol', room.id, 'deploy key ' + first + ' ' + mentionToken({ id: f.ids.bob, name: 'bob' }));
  // The edit keeps the first text in message_edits; removal must clear it too.
  const second = secret('second');
  assert.equal((await f.call('carol', '/messages/' + leaked.id, { body: 'oops ' + second }, 'PATCH')).status, 200);
  const kept = await f.post('carol', room.id, 'nothing secret here');
  assert.equal(await rowsFor('message_edits', leaked.id), 1);
  assert.equal(await rowsFor('message_mentions', leaked.id), 1);

  // Not core: no request, no list.
  await f.expectError(f.call('carol', '/messages/' + leaked.id + '/removal', { reason: 'credential' }), 403, 'FORBIDDEN');
  await f.expectError(f.call('carol', '/message-removals'), 403, 'FORBIDDEN');
  await f.expectError(f.call('alice', '/messages/' + leaked.id + '/removal', { reason: 'because' }), 400, 'BAD_REQUEST');

  const asked = await f.call('alice', '/messages/' + leaked.id + '/removal', { reason: 'credential' });
  assert.equal(asked.status, 201, JSON.stringify(asked.json));
  const request = messageRemovalRecord.parse(asked.json);
  assert.equal(request.status, 'pending');
  assert.equal(request.sole_core, false);
  assert.deepEqual([request.message_id, request.channel_id, request.author_id, request.requested_by],
    [leaked.id, room.id, f.ids.carol, f.ids.alice]);
  assert.ok(!JSON.stringify(asked.json).includes(second));
  // Pending: still readable; one open request per message; the requester cannot confirm or reject alone.
  assert.equal((await f.page('carol', room.id)).find((m) => m.id === leaked.id)?.body, 'oops ' + second);
  await f.expectError(f.call('bob', '/messages/' + leaked.id + '/removal', { reason: 'other' }), 409, 'CONFLICT');
  await f.expectError(f.call('alice', '/message-removals/' + request.id + '/decision', { decision: 'confirm' }), 403, 'FORBIDDEN');
  await f.expectError(f.call('alice', '/message-removals/' + request.id + '/decision', { decision: 'reject' }), 403, 'FORBIDDEN');
  await f.expectError(f.call('bob', '/message-removals/' + request.id + '/decision', { decision: 'withdraw' }), 403, 'FORBIDDEN');
  assert.deepEqual(messageRemovalList.parse((await f.call('bob', '/message-removals')).json).items.map((r) => r.id), [request.id]);
  // The other core member was told, without the text.
  const notices = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${f.tenantId}
    and owner_id = ${f.ids.bob} and body like ${'%' + request.id + '%'}`.execute(admin)).rows;
  assert.equal(notices.length, 1);
  assert.ok(notices[0]?.body.includes('金鑰、密碼或權杖') && !notices[0]?.body.includes(second));

  const confirmed = await f.call('bob', '/message-removals/' + request.id + '/decision', { decision: 'confirm' });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  assert.equal(messageRemovalRecord.parse(confirmed.json).status, 'removed');
  assert.equal(messageRemovalRecord.parse(confirmed.json).decided_by, f.ids.bob);
  await f.expectError(f.call('bob', '/message-removals/' + request.id + '/decision', { decision: 'confirm' }), 409, 'CONFLICT');

  // REST: the tombstone keeps its place; the neighbour is untouched.
  for (const who of ['carol', 'alice', 'bob']) {
    const items = await f.page(who, room.id);
    const tombstone = items.find((m) => m.id === leaked.id);
    assert.deepEqual([tombstone?.body, tombstone?.deleted_by, tombstone?.mentions], ['', 'admin', []]);
    assert.ok(tombstone?.deleted_at);
    assert.equal(items.find((m) => m.id === kept.id)?.body, 'nothing secret here');
    assert.ok(!JSON.stringify(items).includes(first) && !JSON.stringify(items).includes(second));
  }
  // Old texts and mentions are gone from the tables; nothing in the database the app reads holds either secret.
  assert.equal(await rowsFor('message_edits', leaked.id), 0);
  assert.equal(await rowsFor('message_mentions', leaked.id), 0);
  const stored = (await sql<{ body: string }>`select body from messages where id = ${leaked.id}`.execute(admin)).rows.at(0);
  assert.equal(stored?.body, '');
  assert.deepEqual({ ...await copiesOf(first), ...await copiesOf(second) }, {});
  await assert.rejects(admin.transaction().execute(async (tx) => {
    await sql`set local role brain_ripple_knowledge`.execute(tx);
    await sql`select set_config('app.tenant_id', ${f.tenantId}, true)`.execute(tx);
    await sql`select id from messages where channel_id = ${room.id}`.execute(tx);
  }), { code: '42501' });
  // Agent context: neither by id nor as recent channel history.
  const context = await withSession(db, { tenantId: f.tenantId, userId: f.ids.carol }, async (tx) => ({
    byId: await orchestrator.assembleContext(tx, { tenantId: f.tenantId, userId: f.ids.carol }, { message_ids: [leaked.id], source_ids: [] }),
    recent: await orchestrator.assembleContext(tx, { tenantId: f.tenantId, userId: f.ids.carol }, { channel_id: room.id, message_ids: [], source_ids: [] }),
  }));
  assert.deepEqual(context.byId, []);
  assert.deepEqual(context.recent.map((item) => item.ref), ['message:' + kept.id]);
  // A tombstone is final: the API refuses an edit, and the database refuses one too.
  await f.expectError(f.call('carol', '/messages/' + leaked.id, { body: 'back again' }, 'PATCH'), 409, 'CONFLICT');
  await assert.rejects(withSession(db, { tenantId: f.tenantId, userId: f.ids.carol }, (tx) =>
    sql`update messages set body = 'back again', edited_at = now() where id = ${leaked.id}`.execute(tx)), /cannot change/);

  const rows = await f.auditRows();
  const removal = rows.filter((row) => row.action.startsWith('message.remov'));
  assert.deepEqual(removal.map((row) => [row.action, row.actor_id, row.object_id]), [
    ['message.removal_requested', f.ids.alice, leaked.id],
    ['message.removed', f.ids.bob, leaked.id],
  ]);
  assert.deepEqual(removal[1]?.metadata, { conversation_id: room.id, request_id: request.id, reason: 'credential', task_count: 0, sent_task_count: 0, summary_count: 0, unlinked_summary_count: 0,
    topic_message_count: 2, promoted_object_count: 0, memory_count: 0 });
  assert.ok(!JSON.stringify(rows).includes(first) && !JSON.stringify(rows).includes(second));
});

void test('only the database path removes: no decided request, no tombstone; sole_core needs a single core member', async () => {
  const f = await fixture({ alice: 'core', bob: 'core' });
  const room = await f.channel('alice', 'public', ['bob']);
  const message = await f.post('bob', room.id, secret('db'));
  const alice = { tenantId: f.tenantId, userId: f.ids.alice };
  await assert.rejects(withSession(db, alice, (tx) => sql`select br_remove_message('mrm_' || repeat('0', 32))`.execute(tx)),
    /no removal decided/);
  const asked = messageRemovalRecord.parse((await f.call('alice', '/messages/' + message.id + '/removal', { reason: 'other' })).json);
  // Even the requester, deciding directly in the database: refused (not sole core) by the table's check.
  await assert.rejects(withSession(db, alice, (tx) => sql`update message_removals set status = 'removed',
    decided_by = ${f.ids.alice}, decided_at = now() where id = ${asked.id}`.execute(tx)), /check constraint/);
  // A request that claims sole_core while two core members exist is refused by RLS.
  const other = await f.post('bob', room.id, secret('db2'));
  await assert.rejects(withSession(db, alice, (tx) => sql`insert into message_removals (id, tenant_id, message_id,
      channel_id, author_id, requested_by, reason, status, sole_core, expires_at)
    values (${'mrm_' + randomUUID().replaceAll('-', '')}, ${f.tenantId}, ${other.id}, ${room.id}, ${f.ids.bob}, ${f.ids.alice},
      'other', 'pending', true, now() + interval '1 day')`.execute(tx)), /row-level security/);
  await assert.rejects(withSession(db, alice, (tx) => sql`update message_removals set status = 'removed', sole_core = true,
    decided_by = ${f.ids.alice}, decided_at = now() where id = ${asked.id}`.execute(tx)), /row-level security/);
  assert.equal((await f.page('bob', room.id)).find((m) => m.id === message.id)?.deleted_at, null);
});

void test('reject and withdraw leave the message; an expired request closes; a private channel is reachable by id only', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner' });
  const hidden = await f.channel('alice', 'private', ['carol']);
  const message = await f.post('carol', hidden.id, 'private ' + secret('private'));
  // Bob is core but not in the private channel: he cannot read it, yet can name the message by id.
  await f.expectError(f.call('bob', '/channels/' + hidden.id + '/messages'), 404, 'NOT_FOUND');
  const asked = await f.call('bob', '/messages/' + message.id + '/removal', { reason: 'personal_data' });
  assert.equal(asked.status, 201);
  const first = messageRemovalRecord.parse(asked.json);
  assert.ok(!JSON.stringify(asked.json).includes('private '));
  const rejected = await f.call('alice', '/message-removals/' + first.id + '/decision', { decision: 'reject' });
  assert.equal(messageRemovalRecord.parse(rejected.json).status, 'rejected');

  const again = messageRemovalRecord.parse((await f.call('alice', '/messages/' + message.id + '/removal', { reason: 'other' })).json);
  const withdrawn = await f.call('alice', '/message-removals/' + again.id + '/decision', { decision: 'withdraw' });
  assert.equal(messageRemovalRecord.parse(withdrawn.json).status, 'withdrawn');

  const late = messageRemovalRecord.parse((await f.call('alice', '/messages/' + message.id + '/removal', { reason: 'other' })).json);
  await sql`update message_removals set expires_at = now() - interval '1 minute' where id = ${late.id}`.execute(admin);
  await f.expectError(f.call('bob', '/message-removals/' + late.id + '/decision', { decision: 'confirm' }), 409, 'CONFLICT');
  assert.equal((await sql<{ status: string }>`select status from message_removals where id = ${late.id}`.execute(admin)).rows[0]?.status, 'expired');
  assert.deepEqual(messageRemovalList.parse((await f.call('alice', '/message-removals')).json).items, []);

  assert.ok((await f.page('carol', hidden.id)).find((m) => m.id === message.id)?.body.startsWith('private '));
  assert.deepEqual((await f.auditRows()).filter((row) => row.action.startsWith('message.remov')).map((row) => row.action), [
    'message.removal_requested', 'message.removal_rejected', 'message.removal_requested', 'message.removal_withdrawn',
    'message.removal_requested', 'message.removal_expired',
  ]);
  // Unknown and other-tenant messages: 404.
  await f.expectError(f.call('alice', '/messages/msg_' + randomUUID() + '/removal', { reason: 'other' }), 404, 'NOT_FOUND');
  const stranger = await fixture({ mallory: 'core' });
  await f.expectError(stranger.call('mallory', '/messages/' + message.id + '/removal', { reason: 'other' }), 404, 'NOT_FOUND');
});

void test('a single core member removes at once (sole_core), and an agent summary loses its detail', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner' });
  const room = await f.channel('solo', 'public', ['dan']);
  const message = await f.post('dan', room.id, 'password ' + secret('solo'));
  const removed = await f.call('solo', '/messages/' + message.id + '/removal', { reason: 'credential' });
  assert.equal(removed.status, 201, JSON.stringify(removed.json));
  const record = messageRemovalRecord.parse(removed.json);
  assert.deepEqual([record.status, record.sole_core, record.decided_by], ['removed', true, f.ids.solo]);
  assert.equal((await f.page('dan', room.id)).find((m) => m.id === message.id)?.deleted_by, 'admin');
  await f.expectError(f.call('solo', '/messages/' + message.id + '/removal', { reason: 'credential' }), 409, 'CONFLICT');
  const last = (await f.auditRows()).filter((row) => row.action === 'message.removed');
  assert.deepEqual(last.map((row) => row.metadata), [{ conversation_id: room.id, request_id: record.id, reason: 'credential', sole_core: true, task_count: 0, sent_task_count: 0, summary_count: 0, unlinked_summary_count: 0, topic_message_count: 1, promoted_object_count: 0, memory_count: 0 }]);

  // An agent_summary message's detail body is deleted with it.
  const summaryId = 'msg_' + randomUUID();
  await admin.transaction().execute(async (tx) => {
    await sql`update channels set last_seq = last_seq + 1 where id = ${room.id}`.execute(tx);
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
      select ${summaryId}, ${f.tenantId}, ${room.id}, last_seq, 'general', 'summary', ${f.ids.dan}, 'agent_summary'
      from channels where id = ${room.id}`.execute(tx);
    const staff = (await sql<{ id: string }>`select id from agents where tenant_id = ${f.tenantId} and owner_id = ${f.ids.dan}
      and kind = 'staff'`.execute(tx)).rows.at(0);
    await sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body)
      values (${f.tenantId}, ${summaryId}, ${staff?.id ?? null}, ${'detail ' + secret('summary')})`.execute(tx);
  });
  assert.equal((await f.call('solo', '/messages/' + summaryId + '/removal', { reason: 'confidential' })).status, 201);
  assert.equal(Number((await sql<{ n: string }>`select count(*) as n from agent_summary_details where message_id = ${summaryId}`
    .execute(admin)).rows[0]?.n), 0);
});

void test('a removed summary keeps no origin (a tombstone keeps only id, topic, author and place)', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner' });
  const room = await f.channel('solo', 'public', ['dan']);
  const summaryId = 'msg_' + randomUUID();
  await admin.transaction().execute(async (tx) => {
    await sql`update channels set last_seq = last_seq + 1 where id = ${room.id}`.execute(tx);
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, origin)
      select ${summaryId}, ${f.tenantId}, ${room.id}, last_seq, 'general', 'summary', ${f.ids.dan}, 'agent_summary', 'direct'
      from channels where id = ${room.id}`.execute(tx);
  });
  const raw = async () => {
    const { status, json } = await f.call('dan', '/channels/' + room.id + '/messages');
    assert.equal(status, 200, JSON.stringify(json));
    return (json as { items: Record<string, unknown>[] }).items.find((m) => m.id === summaryId);
  };
  assert.equal((await raw())?.origin, 'direct');
  assert.equal((await f.call('solo', '/messages/' + summaryId + '/removal', { reason: 'other' })).status, 201);
  const tombstone = await raw();
  assert.ok(tombstone, 'the tombstone is still listed');
  assert.equal(tombstone.deleted_by, 'admin');
  assert.equal(tombstone.body, '');
  assert.equal(tombstone.via_agent_id, null);
  assert.ok(!('origin' in tombstone), JSON.stringify(tombstone));
  assert.equal((await f.page('dan', room.id)).find((m) => m.id === summaryId)?.origin, undefined);
});

void test('S6p-07a/07c: tasks lose their copy in every state; sent ones get a notice; summaries lose the title', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner' });
  const room = await f.channel('solo', 'public', ['dan']);
  const leaked = 'please deploy with ' + secret('task');
  // Before the message: an older summary that cannot quote it.
  const before = await summary(f, room.id, 'general', 'dan', 'earlier work', null);
  const message = await f.post('dan', room.id, leaked);
  const other = await f.post('dan', room.id, 'unrelated work');
  // Fake tasks as channel dispatch writes them: the handoff copies the text into title and instructions, and the
  // server's notices and channel summaries quote the title. swept: claimed once, then put back in the queue by a
  // Bridge sweep; quota: waiting for quota; done: claimed and finished.
  const tasks = { queued: 'tsk_q_' + randomUUID().slice(0, 8), swept: 'tsk_w_' + randomUUID().slice(0, 8),
    quota: 'tsk_z_' + randomUUID().slice(0, 8), running: 'tsk_r_' + randomUUID().slice(0, 8),
    done: 'tsk_s_' + randomUUID().slice(0, 8), untouched: 'tsk_u_' + randomUUID().slice(0, 8) };
  await admin.transaction().execute(async (tx) => {
    const agent = await staffAgent(tx, f, 'dan');
    for (const [name, id] of Object.entries(tasks)) {
      const entryMessage = name === 'untouched' ? other : message;
      const text = name === 'untouched' ? 'unrelated work' : leaked;
      const handoff = 'hnd_' + id.slice(4);
      await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
        values (${handoff}, ${f.tenantId}, ${f.ids.dan}, ${agent}, 1, ${JSON.stringify({
          task: { title: text.slice(0, 200), instructions: text, expected_output: '' },
          entry: { kind: 'channel', channel_id: room.id, topic: 'general', message_id: entryMessage.id },
          context: { message_ids: [], source_ids: [] },
        })}::jsonb)`.execute(tx);
      await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
        values (${id}, ${f.tenantId}, ${handoff}, ${agent}, ${f.ids.dan}, 'queued', 'bridge', 'internal', ${'req_' + id.slice(4)})`.execute(tx);
      const claimed = name === 'swept' || name === 'quota' || name === 'running' || name === 'done';
      if (claimed) {
        await sql`update agent_tasks set status = 'running', claimed_by_bridge = 'brg_fake', lease_until = now() + interval '1 minute'
          where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx);
      }
      const after = { swept: ['queued', null], quota: ['waiting_quota', null], done: ['succeeded', null] }[name];
      if (after) {
        await sql`update agent_tasks set status = ${after[0]}, claimed_by_bridge = ${after[1]}, lease_until = null
          where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx);
      }
      await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, task_id)
        values (${'stm_' + id.slice(4)}, ${f.tenantId}, ${f.ids.dan}, 'staff', ${'Agent 完成「' + text.slice(0, 200) + '」'}, ${id})`.execute(tx);
    }
  });
  // Channel summaries as channelSummary writes them (the detail quotes the title and records the task).
  const linked = new Map<string, string>();
  for (const [name, id] of Object.entries(tasks)) {
    const text = name === 'untouched' ? 'unrelated work' : leaked;
    linked.set(name, await summary(f, room.id, 'general', 'dan', 'dan → @staff：' + text.slice(0, 200), id));
  }
  const legacy = await summary(f, room.id, 'general', 'dan', 'dan → @staff：' + leaked, null);
  const elsewhere = await summary(f, room.id, 'other topic', 'dan', 'unrelated', null);
  for (const id of [tasks.done, tasks.untouched]) {
    const question = id === tasks.untouched ? 'unrelated work' : leaked;
    await sql`insert into kb_unanswered_questions (tenant_id, task_id, asker_id, question, question_sha256)
      values (${f.tenantId}, ${id}, ${f.ids.dan}, ${question}, ${'0'.repeat(64)})`.execute(admin);
  }

  const removed = await f.call('solo', '/messages/' + message.id + '/removal', { reason: 'credential' });
  assert.equal(removed.status, 201, JSON.stringify(removed.json));
  const record = messageRemovalRecord.parse(removed.json);
  assert.deepEqual([...record.sent_task_ids].sort(), [tasks.swept, tasks.quota, tasks.running].sort());
  assert.deepEqual(record.summary_ids_to_check, [legacy]);
  assert.equal(record.topic_to_check, true);
  assert.ok(![before, elsewhere].some((id) => record.summary_ids_to_check.includes(id)));

  const stored = (await sql<{ id: string; body: { task: { title: string; instructions: string } } }>`select t.id, h.body
    from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${f.tenantId}`.execute(admin)).rows;
  for (const row of stored) {
    const expected = row.id === tasks.untouched ? 'unrelated work' : '已由管理員移除';
    assert.deepEqual([row.body.task.title, row.body.task.instructions], [expected, expected], row.id);
  }
  const notices = (await sql<{ task_id: string; body: string }>`select task_id, body from staff_messages
    where tenant_id = ${f.tenantId} and owner_id = ${f.ids.dan} and task_id is not null order by seq`.execute(admin)).rows;
  assert.ok(!JSON.stringify(notices).includes(leaked.slice(0, 30)));
  assert.equal(notices.find((row) => row.task_id === tasks.done)?.body, 'Agent 完成「已由管理員移除」');
  assert.equal(notices.find((row) => row.task_id === tasks.untouched)?.body, 'Agent 完成「unrelated work」');
  // The notice goes to the sent, open ones; nothing is cancelled.
  assert.deepEqual(notices.filter((row) => row.body.startsWith('引用的訊息已被管理員移除')).map((row) => row.task_id).sort(),
    [tasks.swept, tasks.quota, tasks.running].sort());
  const states = (await sql<{ id: string; status: string }>`select id, status from agent_tasks where tenant_id = ${f.tenantId}
    order by id`.execute(admin)).rows;
  assert.deepEqual(Object.fromEntries(states.map((row) => [row.id, row.status])), {
    [tasks.queued]: 'queued', [tasks.swept]: 'queued', [tasks.quota]: 'waiting_quota', [tasks.running]: 'running',
    [tasks.done]: 'succeeded', [tasks.untouched]: 'queued',
  });

  const details = new Map((await sql<{ message_id: string; body: string }>`select message_id, body from agent_summary_details
    where tenant_id = ${f.tenantId}`.execute(admin)).rows.map((row) => [row.message_id, row.body]));
  for (const [name, id] of linked) {
    assert.equal(details.get(id), name === 'untouched' ? 'dan → @staff：unrelated work' : 'dan → @staff：已由管理員移除', name);
  }
  // The listed legacy summary is left as it was, for a core member to remove after checking it.
  assert.ok(details.get(legacy)?.includes(leaked));
  const audited = (await f.auditRows()).filter((row) => row.action === 'message.removed');
  assert.deepEqual(audited.map((row) => row.metadata), [{
    conversation_id: room.id, request_id: record.id, reason: 'credential', sole_core: true,
    task_count: 5, sent_task_count: 3, summary_count: 5, unlinked_summary_count: 1,
    // An older summary opened the topic: not renamed, flagged instead.
    topic_message_count: 0, promoted_object_count: 0, memory_count: 0,
  }]);
  assert.ok(!JSON.stringify(await f.auditRows()).includes(leaked));
  const questions = (await sql<{ task_id: string; question: string }>`select task_id, question from kb_unanswered_questions
    where tenant_id = ${f.tenantId} and task_id = any(${[tasks.done, tasks.untouched]})`.execute(admin)).rows;
  assert.deepEqual(questions, [{ task_id: tasks.untouched, question: 'unrelated work' }]);
});

void test('a summary records only the poster\'s own task; first_claimed_at is set once and never cleared', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner', eve: 'inner' });
  const room = await f.channel('solo', 'public', ['dan', 'eve']);
  const message = await f.post('dan', room.id, 'work for later');
  const task = 'tsk_p_' + randomUUID().slice(0, 8);
  await admin.transaction().execute(async (tx) => {
    const agent = await staffAgent(tx, f, 'dan');
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + task.slice(4)}, ${f.tenantId}, ${f.ids.dan}, ${agent}, 1, ${JSON.stringify({
        task: { title: 'work for later', instructions: 'work for later', expected_output: '' },
        entry: { kind: 'channel', channel_id: room.id, topic: 'general', message_id: message.id },
        context: { message_ids: [], source_ids: [] },
      })}::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${task}, ${f.tenantId}, ${'hnd_' + task.slice(4)}, ${agent}, ${f.ids.dan}, 'queued', 'bridge', 'internal',
        ${'req_' + task.slice(4)})`.execute(tx);
  });
  // Eve cannot tie her summary to Dan's task (RLS on the insert).
  await assert.rejects(summaryAs(f, room.id, 'eve', 'not mine', task), /row-level security/);
  assert.ok(await summaryAs(f, room.id, 'dan', 'mine', task));

  const claimed = async () => (await sql<{ at: Date | null }>`select first_claimed_at as at from agent_tasks
    where tenant_id = ${f.tenantId} and id = ${task}`.execute(admin)).rows.at(0)?.at ?? null;
  assert.equal(await claimed(), null);
  await sql`update agent_tasks set status = 'waiting_bridge' where tenant_id = ${f.tenantId} and id = ${task}`.execute(admin);
  assert.equal(await claimed(), null);
  await sql`update agent_tasks set claimed_by_bridge = 'brg_fake', lease_until = now() where tenant_id = ${f.tenantId}
    and id = ${task}`.execute(admin);
  const first = await claimed();
  assert.ok(first);
  // A sweep clears the claim; a direct write cannot clear or move the mark either.
  await sql`update agent_tasks set status = 'queued', claimed_by_bridge = null, lease_until = null, first_claimed_at = null
    where tenant_id = ${f.tenantId} and id = ${task}`.execute(admin);
  assert.deepEqual(await claimed(), first);
  await sql`update agent_tasks set status = 'running', first_claimed_at = now() + interval '1 day'
    where tenant_id = ${f.tenantId} and id = ${task}`.execute(admin);
  assert.deepEqual(await claimed(), first);
});

void test('the requester, now the single core member, confirms their own request at once (sole_core)', async () => {
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner' });
  const room = await f.channel('alice', 'public', ['bob', 'carol']);
  const message = await f.post('carol', room.id, 'token ' + secret('s2'));
  const asked = messageRemovalRecord.parse((await f.call('alice', '/messages/' + message.id + '/removal', { reason: 'credential' })).json);
  assert.equal(asked.sole_core, false);
  // While Bob is core, Alice cannot confirm her own request.
  await f.expectError(f.call('alice', '/message-removals/' + asked.id + '/decision', { decision: 'confirm' }), 403, 'FORBIDDEN');
  // Bob leaves the core tier: Alice is now the single core member.
  await sql`update member_tiers set tier = 'inner' where tenant_id = ${f.tenantId} and user_id = ${f.ids.bob}`.execute(admin);
  const confirmed = await f.call('alice', '/message-removals/' + asked.id + '/decision', { decision: 'confirm' });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  const record = messageRemovalRecord.parse(confirmed.json);
  assert.deepEqual([record.status, record.sole_core, record.decided_by], ['removed', true, f.ids.alice]);
  assert.equal((await f.page('carol', room.id)).find((m) => m.id === message.id)?.deleted_by, 'admin');
  const audited = (await f.auditRows()).filter((row) => row.action === 'message.removed');
  assert.deepEqual(audited.map((row) => [row.actor_id, row.metadata]), [[f.ids.alice, {
    conversation_id: room.id, request_id: asked.id, reason: 'credential', sole_core: true,
    task_count: 0, sent_task_count: 0, summary_count: 0, unlinked_summary_count: 0, topic_message_count: 1, promoted_object_count: 0, memory_count: 0,
  }]]);
});

void test('a result reported while the removal holds the task does not write the removed text back', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner' });
  const room = await f.channel('solo', 'public', ['dan']);
  const leaked = 'rotate with ' + secret('race');
  const message = await f.post('dan', room.id, leaked);
  const task = 'tsk_m_' + randomUUID().slice(0, 8);
  await admin.transaction().execute(async (tx) => {
    const agent = await staffAgent(tx, f, 'dan');
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + task.slice(4)}, ${f.tenantId}, ${f.ids.dan}, ${agent}, 1, ${JSON.stringify({
        task: { title: leaked, instructions: leaked, expected_output: '' },
        entry: { kind: 'channel', channel_id: room.id, topic: 'general', message_id: message.id },
        context: { message_ids: [], source_ids: [] },
      })}::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        request_id, claimed_by_bridge)
      values (${task}, ${f.tenantId}, ${'hnd_' + task.slice(4)}, ${agent}, ${f.ids.dan}, 'running', 'bridge', 'internal',
        ${'req_' + task.slice(4)}, 'brg_fake')`.execute(tx);
  });
  const dan = { tenantId: f.tenantId, userId: f.ids.dan };
  const solo = { tenantId: f.tenantId, userId: f.ids.solo };
  let finishing: Promise<void> | undefined;
  // Connection 1: the removal, held open after br_remove_message has locked and changed the task's handoff.
  await withSession(db, solo, async (tx) => {
    const id = 'mrm_' + randomUUID().replaceAll('-', '');
    await sql`insert into message_removals (id, tenant_id, message_id, channel_id, author_id, requested_by, reason, status,
        sole_core, expires_at)
      values (${id}, ${f.tenantId}, ${message.id}, ${room.id}, ${f.ids.dan}, ${f.ids.solo}, 'credential', 'pending', true,
        now() + interval '1 day')`.execute(tx);
    await sql`update message_removals set status = 'removed', decided_by = ${f.ids.solo}, decided_at = now()
      where id = ${id}`.execute(tx);
    await sql`select br_remove_message(${id})`.execute(tx);
    const holder = await backendPid(tx);
    // Connection 2: the Bridge reports the result, as its route does (readTaskRow with lock, then finish).
    finishing = withSession(db, dan, async (other) => {
      const row = await readTaskRow(other, dan, task, true);
      assert.ok(row);
      await orchestrator.finish(other, dan, row, {
        status: 'succeeded', text: 'done', summary: 'done', engine: 'claude', account: 'personal', model_used: 'sonnet',
      });
    });
    assert.ok(await someoneWaitsFor(holder), 'the result never waited for the removal');
  });
  await finishing;
  assert.equal((await sql<{ status: string }>`select status from agent_tasks where id = ${task}`.execute(admin)).rows[0]?.status,
    'succeeded');
  const needle = leaked.slice(-20);
  assert.deepEqual(await copiesOf(needle), {});
  // The result was written, with the label where the title was.
  const written = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${f.tenantId}
    and task_id = ${task} and body like '%完成了%'`.execute(admin)).rows;
  assert.ok(written.some((row) => row.body.includes('「已由管理員移除」')), JSON.stringify(written));
});

void test('after a removal, search finds neither the tombstone nor the summary quoting it, nor the old topic', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner' });
  const room = await f.channel('solo', 'public', ['dan']);
  const word = 'mk' + randomUUID().slice(0, 8);
  const topic = '交接 ' + word;
  // Dan opens the topic with the leaked text; Solo replies in the same topic; a 幕僚 summary with the task quotes the
  // title the dispatch took from the message (as channel dispatch and channelSummary write them).
  const opener = await f.post('dan', room.id, '部署金鑰 ' + secret('search') + ' ' + word, topic);
  const reply = await f.post('solo', room.id, '收到，我來換掉 ' + word, topic);
  const taskId = 'tsk_m_' + randomUUID().slice(0, 8);
  await admin.transaction().execute(async (tx) => {
    const agent = await staffAgent(tx, f, 'dan');
    const handoff = 'hnd_' + taskId.slice(4);
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${handoff}, ${f.tenantId}, ${f.ids.dan}, ${agent}, 1, ${JSON.stringify({
        task: { title: opener.body.slice(0, 200), instructions: opener.body, expected_output: '' },
        entry: { kind: 'channel', channel_id: room.id, topic, message_id: opener.id },
        context: { message_ids: [], source_ids: [] },
      })}::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${taskId}, ${f.tenantId}, ${handoff}, ${agent}, ${f.ids.dan}, 'queued', 'bridge', 'internal', ${'req_' + taskId.slice(4)})`
      .execute(tx);
  });
  const quoted = await summary(f, room.id, topic, 'dan', 'dan → @staff：' + opener.body.slice(0, 200), taskId);
  const search = async (who: string) => {
    const { status, json } = await f.call(who, '/search/messages?' + new URLSearchParams({ q: word }).toString());
    assert.equal(status, 200, JSON.stringify(json));
    return messageSearchResult.parse(json);
  };
  // Before: Dan finds all three, the summary through its detail (so the checks below are about the removal, not about
  // search missing them); Solo cannot use Dan's 幕僚, so that detail is not Solo's to search.
  assert.deepEqual((await search('dan')).items.map((item) => item.id).sort(), [opener.id, reply.id, quoted].sort());
  assert.deepEqual((await search('solo')).items.map((item) => item.id).sort(), [opener.id, reply.id].sort());

  assert.equal((await f.call('solo', '/messages/' + opener.id + '/removal', { reason: 'credential' })).status, 201);
  for (const who of ['solo', 'dan']) {
    const found = await search(who);
    assert.deepEqual(found.items.map((item) => item.id), [reply.id], who);
    assert.equal(found.total, 1, who);
    const [hit] = found.items;
    assert.ok(hit.kind === 'channel');
    assert.notEqual(hit.topic, topic);
    const text = JSON.stringify(found);
    assert.ok(!text.includes(topic), who + ': the old topic name is gone: ' + text);
    assert.ok(!text.includes('部署金鑰'), who);
  }
});

void test('a topic the message opened is renamed everywhere; an older topic is only flagged', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner', bob: 'inner' });
  const room = await f.channel('solo', 'public', ['dan', 'bob']);
  const leakedTopic = 'key ' + secret('topic').slice(0, 40);
  const first = await f.post('dan', room.id, 'see topic', leakedTopic);
  const reply = await f.post('bob', room.id, 'a reply', leakedTopic);
  const other = await f.post('bob', room.id, 'elsewhere', 'other topic');
  // Bob has read the topic; a task started from the first message carries the topic in its handoff.
  assert.equal((await f.call('bob', '/channels/' + room.id + '/read', { last_read_message_id: reply.id, topic: leakedTopic })).status, 200);
  const task = 'tsk_t_' + randomUUID().slice(0, 8);
  await admin.transaction().execute(async (tx) => {
    const agent = await staffAgent(tx, f, 'dan');
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + task.slice(4)}, ${f.tenantId}, ${f.ids.dan}, ${agent}, 1, ${JSON.stringify({
        task: { title: 'see topic', instructions: 'see topic', expected_output: '' },
        entry: { kind: 'channel', channel_id: room.id, topic: leakedTopic, message_id: first.id },
        context: { channel_id: room.id, topic: leakedTopic, message_ids: [], source_ids: [] },
      })}::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${task}, ${f.tenantId}, ${'hnd_' + task.slice(4)}, ${agent}, ${f.ids.dan}, 'succeeded', 'bridge', 'internal',
        ${'req_' + task.slice(4)})`.execute(tx);
  });

  const removed = await f.call('solo', '/messages/' + first.id + '/removal', { reason: 'credential' });
  assert.equal(removed.status, 201, JSON.stringify(removed.json));
  const record = messageRemovalRecord.parse(removed.json);
  assert.equal(record.topic_to_check, undefined);
  assert.ok(!('topic_to_check' in (removed.json as object)));
  const code = createHash('sha256').update(first.id).digest('hex').slice(0, 6);
  const renamed = '已由管理員移除 · ' + code;
  const topics = (await sql<{ id: string; topic: string }>`select id, topic from messages where channel_id = ${room.id}`
    .execute(admin)).rows;
  assert.deepEqual(Object.fromEntries(topics.map((row) => [row.id, row.topic])), {
    [first.id]: renamed, [reply.id]: renamed, [other.id]: 'other topic',
  });
  assert.deepEqual((await sql<{ topic: string; last_read_message_id: string }>`select topic, last_read_message_id
    from topic_read_positions where channel_id = ${room.id}`.execute(admin)).rows, [{ topic: renamed, last_read_message_id: reply.id }]);
  const handoff = (await sql<{ body: { entry: { topic: string }; context: { topic: string } } }>`select body from handoffs
    where id = ${'hnd_' + task.slice(4)}`.execute(admin)).rows.at(0)?.body;
  assert.deepEqual([handoff?.entry.topic, handoff?.context.topic], [renamed, renamed]);
  // The old name is in no table the app reads (search indexes messages.topic through the row).
  const needle = leakedTopic.slice(-12);
  assert.deepEqual(await copiesOf(needle), {});
  // The topics list and the page show the new name.
  const listed = (await f.call('bob', '/channels/' + room.id + '/topics')).json as { items: { topic: string }[] };
  assert.deepEqual(listed.items.map((item) => item.topic).sort(), ['other topic', renamed].sort());

  await f.expectError(f.call('bob', '/channels/' + room.id + '/messages', { topic: '已由管理員移除 · 000000', body: 'look-alike' }), 400, 'BAD_REQUEST');
  await f.expectError(f.call('bob', '/channels/' + room.id + '/messages', { topic: '已由管理員移除', body: 'look-alike' }), 400, 'BAD_REQUEST');
  const later = await f.post('dan', room.id, 'still here', renamed);
  assert.equal(later.topic, renamed);

  // The reply is not the topic's first message: removing it renames nothing and flags the name for a check.
  const second = await f.call('solo', '/messages/' + reply.id + '/removal', { reason: 'credential' });
  assert.equal(second.status, 201, JSON.stringify(second.json));
  assert.equal(messageRemovalRecord.parse(second.json).topic_to_check, true);
  assert.equal((await sql<{ topic: string }>`select topic from messages where id = ${reply.id}`.execute(admin)).rows[0]?.topic, renamed);
  const audited = (await f.auditRows()).filter((row) => row.action === 'message.removed').map((row) => row.metadata);
  assert.deepEqual(audited.map((metadata) => (metadata as { topic_message_count: number }).topic_message_count), [2, 0]);
  assert.ok(!JSON.stringify(await f.auditRows()).includes(needle));
  // A tombstone takes only the removal name from the function, nothing else, and nobody else renames it.
  await assert.rejects(sql`update messages set topic = 'back' where id = ${first.id}`.execute(admin), /cannot change/);
  await assert.rejects(admin.transaction().execute(async (tx) => {
    await sql`select set_config('br.topic_redaction', ${renamed}, true)`.execute(tx);
    await sql`update messages set topic = ${renamed}, body = 'x' where id = ${other.id}`.execute(tx);
    await sql`update messages set topic = 'x', body = '' where id = ${first.id}`.execute(tx);
  }), /cannot change/);
});

void test('a removal and a Bridge result on the same task at once both finish (no deadlock)', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner' });
  const room = await f.channel('solo', 'public', ['dan']);
  const leaked = 'deploy with ' + secret('s4');
  const message = await f.post('dan', room.id, leaked);
  const task = 'tsk_d_' + randomUUID().slice(0, 8);
  await admin.transaction().execute(async (tx) => {
    const agent = await staffAgent(tx, f, 'dan');
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + task.slice(4)}, ${f.tenantId}, ${f.ids.dan}, ${agent}, 1, ${JSON.stringify({
        task: { title: leaked, instructions: leaked, expected_output: '' },
        entry: { kind: 'channel', channel_id: room.id, topic: 'general', message_id: message.id },
        context: { message_ids: [], source_ids: [] },
      })}::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        request_id, claimed_by_bridge)
      values (${task}, ${f.tenantId}, ${'hnd_' + task.slice(4)}, ${agent}, ${f.ids.dan}, 'running', 'bridge', 'internal',
        ${'req_' + task.slice(4)}, 'brg_fake')`.execute(tx);
  });
  const dan = { tenantId: f.tenantId, userId: f.ids.dan };
  let removal: ReturnType<typeof f.call> | undefined;
  // Connection 1: the Bridge result holds the task; the removal (the single core member's request, which writes
  // audit records at once) starts meanwhile and must wait for the task before it writes any. Then the result
  // writes its own audit records and commits.
  await withSession(db, dan, async (tx) => {
    const row = await readTaskRow(tx, dan, task, true);
    assert.ok(row);
    removal = f.call('solo', '/messages/' + message.id + '/removal', { reason: 'credential' });
    assert.ok(await someoneWaitsFor(await backendPid(tx)), 'the removal never waited for the task');
    await orchestrator.finish(tx, dan, row, {
      status: 'succeeded', text: 'done', summary: 'done', engine: 'claude', account: 'personal', model_used: 'sonnet',
    });
  });
  const removed = await removal;
  assert.equal(removed?.status, 201, JSON.stringify(removed?.json));
  assert.equal((await sql<{ status: string }>`select status from agent_tasks where id = ${task}`.execute(admin)).rows[0]?.status,
    'succeeded');
  // The result came first, so its notice and summary quoted the title; the removal then replaced it.
  const needle = leaked.slice(-20);
  assert.deepEqual(await copiesOf(needle), {});
  const chain = await withSystemTenant(db, f.tenantId, (tx) => verifyAudit(tx, f.tenantId));
  assert.equal(chain.firstBreak, null);
});

void test('a removal cancelled for a deadlock is tried once more; a second one answers 503', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner' });
  const room = await f.channel('solo', 'public', ['dan']);
  // A fault for this tenant only: the next `remaining` inserts of a removal request fail with 40P01 (a sequence, so
  // the count survives the rolled-back transaction).
  const name = 's6p07d_fault_' + randomUUID().slice(0, 8);
  await sql.raw(`create sequence ${name}_seq; create table ${name} (remaining int not null);
    insert into ${name} values (0);
    create function ${name}() returns trigger language plpgsql security definer as $f$ begin
      if new.tenant_id = '${f.tenantId}' and nextval('${name}_seq') <= (select remaining from ${name}) then
        raise exception 'injected deadlock' using errcode = '40P01';
      end if;
      return new; end $f$;
    create trigger ${name} before insert on message_removals for each row execute function ${name}();`).execute(admin);
  try {
    await sql.raw(`update ${name} set remaining = 1`).execute(admin);
    const once = await f.post('dan', room.id, 'first ' + secret('retry'));
    const retried = await f.call('solo', '/messages/' + once.id + '/removal', { reason: 'credential' });
    assert.equal(retried.status, 201, JSON.stringify(retried.json));
    assert.equal(messageRemovalRecord.parse(retried.json).status, 'removed');

    await sql.raw(`select setval('${name}_seq', 1); update ${name} set remaining = 1000`).execute(admin);
    const twice = await f.post('dan', room.id, 'second ' + secret('retry'));
    const failed = await f.call('solo', '/messages/' + twice.id + '/removal', { reason: 'credential' });
    assert.equal(failed.status, 503, JSON.stringify(failed.json));
    assert.deepEqual(chatApiError.parse(failed.json).error, { code: 'UNAVAILABLE', message: '服務暫時無法使用，請稍後再試。', retryable: true });
    // Nothing half done: the message is still there, with no request and no audit record of one.
    assert.equal((await f.page('dan', room.id)).find((m) => m.id === twice.id)?.deleted_at, null);
    assert.equal(Number((await sql<{ n: string }>`select count(*) as n from message_removals where message_id = ${twice.id}`
      .execute(admin)).rows[0]?.n), 0);
    assert.equal((await f.auditRows()).filter((row) => row.action === 'message.removal_requested').length, 1);
  } finally {
    await sql.raw(`drop trigger ${name} on message_removals; drop function ${name}(); drop table ${name}; drop sequence ${name}_seq`)
      .execute(admin);
  }
});

async function backendPid(tx: DbTransaction) {
  const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0]?.pid;
  assert.ok(pid);
  return pid;
}

async function someoneWaitsFor(pid: number) {
  for (let i = 0; i < 250; i++) {
    const n = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity
      where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows[0]?.n;
    if (Number(n) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function staffAgent(tx: DbTransaction, f: Fixture, who: string) {
  const agent = (await sql<{ id: string }>`select id from agents where tenant_id = ${f.tenantId} and owner_id = ${f.ids[who]}
    and kind = 'staff'`.execute(tx)).rows.at(0)?.id;
  assert.ok(agent);
  return agent;
}

/** A 幕僚 summary message with its detail, written directly (fixture setup, as the admin role). */
async function summary(f: Fixture, channelId: string, topic: string, who: string, detail: string, taskId: string | null) {
  const id = 'msg_' + randomUUID();
  await admin.transaction().execute(async (tx) => {
    await sql`update channels set last_seq = last_seq + 1 where id = ${channelId}`.execute(tx);
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
      select ${id}, ${f.tenantId}, ${channelId}, last_seq, ${topic}, '幕僚工作狀態已更新。', ${f.ids[who]}, 'agent_summary'
      from channels where id = ${channelId}`.execute(tx);
    await sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body, task_id)
      values (${f.tenantId}, ${id}, ${await staffAgent(tx, f, who)}, ${detail}, ${taskId})`.execute(tx);
  });
  return id;
}

/** The same through the app role and insertChannelMessage, as channelSummary posts it. */
async function summaryAs(f: Fixture, channelId: string, who: string, detail: string, taskId: string) {
  const session = { tenantId: f.tenantId, userId: f.ids[who] };
  return withSession(db, session, async (tx) => {
    const agent = (await sql<{ id: string }>`select id from agents where tenant_id = ${f.tenantId} and owner_id = ${session.userId}
      and kind = 'staff'`.execute(tx)).rows.at(0)?.id;
    assert.ok(agent);
    return insertChannelMessage(tx, session, audit, {
      channelId, topic: 'general', body: '幕僚工作狀態已更新。', kind: 'agent_summary', agentSummary: { agentId: agent, body: detail, taskId },
    });
  });
}

async function readableTables() {
  return (await sql<{ relname: string }>`select relname from pg_class
    where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and (has_any_column_privilege('brain_ripple_app', oid, 'SELECT')
      or has_any_column_privilege('brain_ripple_knowledge', oid, 'SELECT'))
    order by relname`.execute(admin)).rows.map((row) => row.relname);
}

/** Waits up to 5 s for an agent's tasks to end (a condition, not a fixed wait). */
async function taskEnded(tenantId: string, agentId: string) {
  for (let i = 0; i < 250; i++) {
    const open = (await sql<{ n: string }>`select count(*) as n from agent_tasks where tenant_id = ${tenantId}
      and agent_id = ${agentId} and status not in (${sql.join([...finalTaskStatuses])})`.execute(admin)).rows[0]?.n;
    if (Number(open) === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('the task did not end within 5 s');
}

async function copiesOf(text: string) {
  const out: Record<string, number> = {};
  for (const table of await readableTables()) {
    if (tablesByCopy.agentWrites.includes(table)) continue;
    const n = Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(table)} t
      where t::text like ${'%' + text + '%'}`.execute(admin)).rows[0]?.n);
    if (n > 0) out[table] = n;
  }
  return out;
}

void test('every table the API can read is listed by what it keeps of a removed message', async () => {
  const listed = Object.values(tablesByCopy).flat();
  assert.deepEqual(listed.filter((table, index) => listed.indexOf(table) !== index), [], 'a table in two groups of tablesByCopy');
  const tables = await readableTables();
  const unlisted = tables.filter((table) => !listed.includes(table));
  assert.deepEqual(unlisted, [], `New tables the app can read: ${unlisted.join(', ')}. Add each to tablesByCopy in
message-removal.integration.ts: cleared when it can hold a copy of a channel message's text (then clear it in
br_remove_message and fill it in 'every copy the server keeps'), agentWrites when only an Agent or runner writes it,
none when it never holds message text.`);
  const gone = listed.filter((table) => !tables.includes(table));
  assert.deepEqual(gone, [], `No longer a table the app can read: remove from tablesByCopy: ${gone.join(', ')}`);
});

void test('every copy the server keeps is gone after a removal, in every table the app reads', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner', bob: 'inner' });
  const room = await f.channel('solo', 'public', ['dan', 'bob']);
  const key = secret('every');
  // Personal data rather than a key: a key-shaped question is not kept (credentialFree in orchestration.ts).
  const topic = 'call ' + key;
  const message = await f.post('dan', room.id, 'customer 0912-000-000 ' + key, topic);
  // The old text (message_edits); the edited text still holds it.
  const edited = await f.call('dan', '/messages/' + message.id, { body: 'customer 0912-000-001 ' + key }, 'PATCH');
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  const text = 'customer 0912-000-001 ' + key;
  // The topic name: messages.topic and Bob's read position.
  assert.equal((await f.call('bob', '/channels/' + room.id + '/read', { last_read_message_id: message.id, topic })).status, 200);
  // A finished task started from the message, as channel dispatch and the task's end write it: the handoff copies the
  // text, the 幕僚 notice and the channel summary quote the title, and an answer without a source keeps the question.
  const task = 'tsk_e_' + randomUUID().slice(0, 8);
  await admin.transaction().execute(async (tx) => {
    const agent = await staffAgent(tx, f, 'dan');
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + task.slice(4)}, ${f.tenantId}, ${f.ids.dan}, ${agent}, 1, ${JSON.stringify({
        task: { title: text, instructions: text, expected_output: '' },
        entry: { kind: 'channel', channel_id: room.id, topic, message_id: message.id },
        context: { channel_id: room.id, topic, message_ids: [], source_ids: [] },
      })}::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${task}, ${f.tenantId}, ${'hnd_' + task.slice(4)}, ${agent}, ${f.ids.dan}, 'succeeded', 'bridge', 'internal',
        ${'req_' + task.slice(4)})`.execute(tx);
    await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, task_id)
      values (${'stm_' + task.slice(4)}, ${f.tenantId}, ${f.ids.dan}, 'staff', ${'Agent 完成「' + text + '」'}, ${task})`.execute(tx);
    await sql`insert into kb_unanswered_questions (tenant_id, task_id, asker_id, question, question_sha256)
      values (${f.tenantId}, ${task}, ${f.ids.dan}, ${text}, ${createHash('sha256').update(text).digest('hex')})`.execute(tx);
    for (const [id, source] of [['mem_e_' + task.slice(4), sql`source_message_id`], ['mem_t_' + task.slice(4), sql`source_task_id`]] as const) {
      await sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, written_by, data_level, ${source})
        values (${id}, ${f.tenantId}, ${agent}, ${f.ids.dan}, ${text}, 'agent', 'internal',
          ${id.startsWith('mem_e_') ? message.id : task})`.execute(tx);
    }
  });
  await summary(f, room.id, topic, 'dan', 'dan → @staff：' + text, task);
  await sql`update channels set data_level = 'public' where tenant_id = ${f.tenantId} and id = ${room.id}`.execute(admin);
  for (const target of ['work_item', 'decision'] as const) {
    const made = await f.call('bob', '/promotions', {
      source_kind: 'channel', channel_id: room.id, message_ids: [message.id], target_kind: target, title: 'FAKE promoted',
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
  }

  // The scan sees each copy before the removal, so an empty scan afterwards means cleared, not missed.
  const before = Object.keys(await copiesOf(key));
  assert.deepEqual([...tablesByCopy.cleared, ...tablesByCopy.left].filter((table) => !before.includes(table)), [],
    'the fixture no longer puts the text in these tables: fill them again');
  const removed = await f.call('solo', '/messages/' + message.id + '/removal', { reason: 'personal_data' });
  assert.equal(removed.status, 201, JSON.stringify(removed.json));
  assert.deepEqual(Object.keys(await copiesOf(key)), tablesByCopy.left, `Tables that still hold the removed text are
neither cleared by br_remove_message nor listed in tablesByCopy.left. A table that left the list is cleared now: move it
to tablesByCopy.cleared.`);
});

void test('a removal replaces the copy in the work items and decisions promoted from the message, and only there', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner', bob: 'inner' });
  const room = await f.channel('solo', 'public', ['dan', 'bob']);
  const other = await f.channel('solo', 'public', ['dan', 'bob']);
  for (const id of [room.id, other.id]) {
    await sql`update channels set data_level = 'public' where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  }
  const leaked = await f.post('dan', room.id, 'customer 0912-000-002 ' + secret('promoted'));
  const kept = await f.post('dan', room.id, 'FAKE kept line ' + randomUUID());
  const elsewhere = await f.post('dan', other.id, 'FAKE other room ' + randomUUID());
  const promote = async (channelId: string, messageIds: string[], target: 'work_item' | 'decision', note?: string) => {
    const made = await f.call('bob', '/promotions', {
      source_kind: 'channel', channel_id: channelId, message_ids: messageIds, target_kind: target,
      title: 'FAKE title ' + target, ...(note ? { note } : {}),
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    return promotionMade.parse(made.json).object_id;
  };
  const item = await promote(room.id, [leaked.id], 'work_item', 'FAKE note');
  // Two messages, one of them removed: the whole copy goes (the text is never matched).
  const both = await promote(room.id, [leaked.id, kept.id], 'decision', 'FAKE decided');
  const keptItem = await promote(room.id, [kept.id], 'work_item');
  const keptDecision = await promote(room.id, [kept.id], 'decision', 'FAKE other decision');
  const otherItem = await promote(other.id, [elsewhere.id], 'work_item');
  const otherDecision = await promote(other.id, [elsewhere.id], 'decision', 'FAKE other room decision');
  // Rows the API never makes (rewritten as the admin role): another channel's promotion that lists this message. The
  // channel condition of 093 leaves their objects alone.
  for (const [target, id] of [['work_item', otherItem], ['decision', otherDecision]]) {
    await sql`delete from message_promotions where tenant_id = ${f.tenantId} and result_object_id = ${id}`.execute(admin);
    await sql`insert into message_promotions (id, tenant_id, source_kind, channel_id, message_ids, target_kind, title,
        requested_by, status, decided_at, result_object_id)
      values (${'prm_' + randomUUID()}, ${f.tenantId}, 'channel', ${other.id}, array[${leaked.id}]::text[], ${target},
        'FAKE crossed', ${f.ids.bob}, 'accepted', now(), ${id})`.execute(admin);
  }
  // A DM with the same words, promoted with both people's consent, is never touched.
  const dm = dmRecord.parse((await f.call('bob', '/dms', { user_id: f.ids.dan })).json);
  const said = dmMessageRecord.parse((await f.call('dan', '/dms/' + dm.id + '/messages', { body: leaked.body })).json);
  const asked = promotionResult.parse((await f.call('bob', '/promotions', { source_kind: 'dm', dm_id: dm.id,
    message_ids: [said.id], target_kind: 'work_item', title: 'FAKE from a DM' })).json);
  const agreed = await f.call('dan', '/promotions/' + asked.promotion.id + '/accept', {});
  assert.equal(agreed.status, 200, JSON.stringify(agreed.json));
  const was = await objects(f.tenantId);
  const dmItem = [...was].find(([, row]) => row.title === 'FAKE from a DM')?.[0] ?? '';
  assert.ok(was.get(dmItem)?.text.includes(leaked.body));

  const removed = await f.call('solo', '/messages/' + leaked.id + '/removal', { reason: 'personal_data' });
  assert.equal(removed.status, 201, JSON.stringify(removed.json));

  const label = '來源已被管理員移除';
  const now = await objects(f.tenantId);
  assert.deepEqual(now.get(item), { title: 'FAKE title work_item', text: label });
  assert.deepEqual(now.get(both), { title: 'FAKE title decision', text: label, decision: 'FAKE decided' });
  assert.deepEqual(now.get(keptItem), was.get(keptItem), 'a work item from another message of the channel stays');
  assert.deepEqual(now.get(otherItem), was.get(otherItem), 'a work item from another channel stays');
  assert.deepEqual(now.get(keptDecision), was.get(keptDecision), 'a decision from another message of the channel stays');
  assert.deepEqual(now.get(otherDecision), was.get(otherDecision), 'a decision from another channel stays');
  assert.deepEqual(now.get(dmItem), was.get(dmItem), 'a work item from a DM stays');
  now.delete(dmItem);
  assert.ok(was.get(keptItem)?.text.includes(kept.body) && was.get(otherItem)?.text.includes(elsewhere.body));
  assert.ok(!JSON.stringify([...now.values()]).includes(leaked.body));
  const moved = (await sql<{ id: string }>`select id from work_items where tenant_id = ${f.tenantId} and updated_at > created_at
    union all select id from decisions where tenant_id = ${f.tenantId} and updated_at > created_at`.execute(admin)).rows;
  assert.deepEqual(moved.map((row) => row.id).sort(), [item, both].sort(), 'only the changed objects have a new updated_at');
  // Read through the API as well.
  const shown = await f.call('dan', '/work-items/' + item);
  assert.equal(shown.status, 200, JSON.stringify(shown.json));
  assert.ok(!JSON.stringify(shown.json).includes(leaked.body) && JSON.stringify(shown.json).includes(label));
  const audited = (await f.auditRows()).filter((row) => row.action === 'message.removed');
  assert.deepEqual(audited.map((row) => (row.metadata as { promoted_object_count: number }).promoted_object_count), [2]);
  // The promotion rows themselves are as they were: ids, the title and note the promoter typed.
  const rows = (await sql<{ n: string }>`select count(*) as n from message_promotions where tenant_id = ${f.tenantId}
    and status = 'accepted'`.execute(admin)).rows[0]?.n;
  assert.equal(Number(rows), 7);
});

/** The label a removal leaves in the copied text (093). */
const removedCopy = '來源已被管理員移除';
const isFree = async (lock: string) => (await sql<{ free: boolean }>`select pg_try_advisory_xact_lock(
  hashtextextended(${lock}, 0)) as free`.execute(admin)).rows[0]?.free ?? false;
const promoteCall = (f: Fixture, channelId: string, ids: string[], target: 'work_item' | 'decision' = 'work_item') =>
  f.call('bob', '/promotions', { source_kind: 'channel', channel_id: channelId, message_ids: ids, target_kind: target, title: 'FAKE title' });
/** The connection that waits for a table lock the test holds. */
async function waitingOn(table: 'message_promotions' | 'message_removals') {
  const pid = (await sql<{ pid: number }>`select pid from pg_locks where not granted and relation = ${table}::regclass`
    .execute(admin)).rows[0]?.pid;
  assert.ok(pid);
  return pid;
}

/** Stops the promotion between reading the messages and writing its row, starts the removal, then lets both go on. */
async function promotionThenRemoval(f: Fixture, channelId: string, ids: string[], remove: () => ReturnType<Fixture['call']>) {
  let promoting: ReturnType<Fixture['call']> | undefined;
  let removing: ReturnType<Fixture['call']> | undefined;
  let waited = false; let auditFree = false;
  await admin.transaction().execute(async (tx) => {
    await sql`lock table message_promotions in share mode`.execute(tx);
    promoting = promoteCall(f, channelId, ids);
    assert.ok(await someoneWaitsFor(await backendPid(tx)), 'the promotion never reached its row');
    const promoter = await waitingOn('message_promotions');
    removing = remove();
    waited = await Promise.race([someoneWaitsFor(promoter), removing.then(() => false)]);
    // The removal waits before it writes audit: the promotion writes audit last, so the other order is a deadlock.
    auditFree = await isFree('brain_ripple.audit:' + f.tenantId);
  });
  const made = await promoting; const removed = await removing;
  assert.equal(made?.status, 201, JSON.stringify(made?.json));
  assert.ok(removed);
  const copy = (await objects(f.tenantId)).get(promotionMade.parse(made.json).object_id);
  const counts = (await f.auditRows()).filter((row) => row.action === 'message.removed')
    .map((row) => (row.metadata as { promoted_object_count: number }).promoted_object_count);
  return { removed, seen: { waited, auditFree, copy, counts } };
}
const cleared = { waited: true, auditFree: true, copy: { title: 'FAKE title', text: removedCopy }, counts: [1] };

void test('a promotion that already read the message finishes first; the removal then clears its copy', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner', bob: 'inner' });
  const room = await f.channel('solo', 'public', ['dan', 'bob']);
  const leaked = await f.post('dan', room.id, 'FAKE race ' + secret('race'));
  const { removed, seen } = await promotionThenRemoval(f, room.id, [leaked.id],
    () => f.call('solo', '/messages/' + leaked.id + '/removal', { reason: 'personal_data' }));
  assert.equal(removed.status, 201, JSON.stringify(removed.json));
  assert.deepEqual(seen, cleared);
});

void test('the second core member\'s confirm waits for the promotion too', async () => {
  const f = await fixture({ alice: 'core', carol: 'core', dan: 'inner', bob: 'inner' });
  const room = await f.channel('alice', 'public', ['dan', 'bob']);
  const leaked = await f.post('dan', room.id, 'FAKE race ' + secret('race'));
  const asked = await f.call('alice', '/messages/' + leaked.id + '/removal', { reason: 'personal_data' });
  const request = messageRemovalRecord.parse(asked.json);
  assert.equal(request.status, 'pending');
  const { removed, seen } = await promotionThenRemoval(f, room.id, [leaked.id],
    () => f.call('carol', '/message-removals/' + request.id + '/decision', { decision: 'confirm' }));
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.deepEqual(seen, cleared);
});

void test('a promotion of several messages holds each of them', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner', bob: 'inner' });
  const room = await f.channel('solo', 'public', ['dan', 'bob']);
  const said = [await f.post('dan', room.id, 'FAKE first line'), await f.post('dan', room.id, 'FAKE race ' + secret('second'))];
  const last = said[1];
  assert.ok(last);
  const { removed, seen } = await promotionThenRemoval(f, room.id, said.map((message) => message.id),
    () => f.call('solo', '/messages/' + last.id + '/removal', { reason: 'personal_data' }));
  assert.equal(removed.status, 201, JSON.stringify(removed.json));
  assert.deepEqual(seen, cleared);
});

void test('a removal that goes first makes the waiting promotion answer 409 and copy nothing', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner', bob: 'inner' });
  const room = await f.channel('solo', 'public', ['dan', 'bob']);
  const leaked = await f.post('dan', room.id, 'FAKE race ' + secret('race'));
  let promoting: ReturnType<typeof f.call> | undefined;
  let removing: ReturnType<typeof f.call> | undefined;
  let waited = false;
  await admin.transaction().execute(async (tx) => {
    // Holds the removal after its locks, before it writes its first row; reading the table stays possible.
    await sql`lock table message_removals in share mode`.execute(tx);
    removing = f.call('solo', '/messages/' + leaked.id + '/removal', { reason: 'personal_data' });
    assert.ok(await someoneWaitsFor(await backendPid(tx)), 'the removal never reached its row');
    const remover = await waitingOn('message_removals');
    promoting = promoteCall(f, room.id, [leaked.id]);
    waited = await Promise.race([someoneWaitsFor(remover), promoting.then(() => false)]);
  });
  const removed = await removing; const made = await promoting;
  assert.equal(removed?.status, 201, JSON.stringify(removed?.json));
  assert.deepEqual({ waited, status: made?.status, objects: (await objects(f.tenantId)).size }, { waited: true, status: 409, objects: 0 });
});

void test('a removal holds the promoted work item and decision before it writes audit, so a claim waits its turn', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner', bob: 'inner' });
  const room = await f.channel('solo', 'public', ['dan', 'bob']);
  // Only a channel marked public may become a decision.
  await sql`update channels set data_level = 'public' where tenant_id = ${f.tenantId} and id = ${room.id}`.execute(admin);
  const leaked = await f.post('dan', room.id, 'FAKE race ' + secret('race'));
  const other = await f.post('dan', room.id, 'FAKE other line');
  const make = async (id: string, target: 'work_item' | 'decision') => {
    const made = await promoteCall(f, room.id, [id], target);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    return promotionMade.parse(made.json).object_id;
  };
  const item = await make(leaked.id, 'work_item'); const decision = await make(leaked.id, 'decision');
  const free = { item: await make(other.id, 'work_item'), decision: await make(other.id, 'decision') };
  let removing: ReturnType<typeof f.call> | undefined;
  let claiming: ReturnType<typeof f.call> | undefined;
  let unlocked: string[] = [];
  await admin.transaction().execute(async (tx) => {
    // The removal stops at its first audit record.
    await sql`select pg_advisory_xact_lock(hashtextextended(${'brain_ripple.audit:' + f.tenantId}, 0))`.execute(tx);
    removing = f.call('solo', '/messages/' + leaked.id + '/removal', { reason: 'personal_data' });
    assert.ok(await someoneWaitsFor(await backendPid(tx)), 'the removal never reached its audit record');
    unlocked = await admin.transaction().execute(async (probe) => [
      ...(await sql<{ id: string }>`select id from work_items where tenant_id = ${f.tenantId} for update skip locked`.execute(probe)).rows,
      ...(await sql<{ id: string }>`select id from decisions where tenant_id = ${f.tenantId} for update skip locked`.execute(probe)).rows,
    ].map((row) => row.id));
    claiming = f.call('bob', '/work-items/' + item + '/claim', {});
    const remover = (await sql<{ pid: number }>`select pid from pg_locks where not granted and locktype = 'advisory'
      and ${await backendPid(tx)}::int = any(pg_blocking_pids(pid)) order by waitstart limit 1`.execute(admin)).rows[0]?.pid;
    assert.ok(remover);
    assert.ok(await someoneWaitsFor(remover), 'the claim never waited');
  });
  const removed = await removing; const claimed = await claiming;
  assert.deepEqual(unlocked.sort(), [free.item, free.decision].sort(), 'locked: only what was made from the message');
  assert.deepEqual([removed?.status, claimed?.status], [201, 200], JSON.stringify([removed?.json, claimed?.json]));
  const left = await objects(f.tenantId);
  assert.deepEqual([left.get(item)?.text, left.get(decision)?.text], [removedCopy, removedCopy]);
});

/** Work items and decisions of the company: title and the copied text (description, context), plus the decision. */
async function objects(tenantId: string) {
  const rows = (await sql<{ id: string; title: string; text: string; decision: string | null }>`select id, title,
      description as text, null as decision from work_items where tenant_id = ${tenantId}
    union all select id, title, context, decision from decisions where tenant_id = ${tenantId}`.execute(admin)).rows;
  return new Map(rows.map((row) => [row.id, { title: row.title, text: row.text, ...(row.decision === null ? {} : { decision: row.decision }) }]));
}

void test('#164 review r3: a channel @ of one\'s own 幕僚 that it answers itself leaves no copy once a core member removes it', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner' });
  const room = await f.channel('solo', 'public', ['dan']);
  const staff = (await sql<{ id: string; name: string }>`select id, name from agents where tenant_id = ${f.tenantId}
    and owner_id = ${f.ids.dan} and kind = 'staff'`.execute(admin)).rows[0];
  assert.ok(staff);
  const leaked = secret('self');
  // No agent fits: the 幕僚 answers itself (staff.ts self route), a task with no entry.
  const posted = await f.post('dan', room.id, '@[' + staff.name + '](' + staff.id + ') ' + leaked);
  const selfTasks = (await sql<{ n: string }>`select count(*) as n from agent_tasks where tenant_id = ${f.tenantId}
    and agent_id = ${staff.id}`.execute(admin)).rows[0]?.n;
  assert.equal(Number(selfTasks), 1, 'the self route ran');
  const removed = await f.call('solo', '/messages/' + posted.id + '/removal', { reason: 'credential' });
  assert.equal(removed.status, 201, JSON.stringify(removed.json));
  assert.deepEqual(await copiesOf(leaked), {});
});

void test('a channel @ of one\'s own 幕僚 picked by capability leaves no copy once removed', async () => {
  const f = await fixture({ solo: 'core', dan: 'inner' });
  const room = await f.channel('solo', 'public', ['dan']);
  const made = await f.call('solo', '/agents', {
    kind: 'team', name: '法務助理', system_prompt: '假資料。', runtime: 'cloud', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, home_channel_id: room.id, position: 'outer',
    capability: { summary: '審閱合約條款與保密協議', skills: ['合約審閱'], examples: [] },
    grants: [{ subject: 'user', user_id: f.ids.dan, level: 'ask' }],
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const legal = (made.json as { id: string }).id;
  const staff = (await sql<{ id: string; name: string }>`select id, name from agents where tenant_id = ${f.tenantId}
    and owner_id = ${f.ids.dan} and kind = 'staff'`.execute(admin)).rows[0];
  assert.ok(staff);
  const leaked = secret('auto');
  // The 幕僚 picks the agent by its capability card (auto) and says so in the thread.
  const posted = await f.post('dan', room.id, '@[' + staff.name + '](' + staff.id + ') 請幫我做合約審閱 ' + leaked, '法務');
  const picked = (await sql<{ n: string }>`select count(*) as n from agent_tasks where tenant_id = ${f.tenantId}
    and agent_id = ${legal}`.execute(admin)).rows[0]?.n;
  assert.equal(Number(picked), 1, 'the auto route ran');
  await taskEnded(f.tenantId, legal);
  const removed = await f.call('solo', '/messages/' + posted.id + '/removal', { reason: 'credential' });
  assert.equal(removed.status, 201, JSON.stringify(removed.json));
  assert.deepEqual(await copiesOf(leaked), {});
});
