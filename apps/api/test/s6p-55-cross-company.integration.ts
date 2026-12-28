import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { bridgePairAsked, bridgePairState } from '@brain-ripple/contracts/bridge';
import { createAuthenticatedApp } from '../src/auth.ts';
import { memoryAuthz } from '../src/authz.ts';
import { settled } from './fga-test.ts';
import { startWorld } from './s6p-08-world.ts';
import { openSpaces } from './kb-space-fixture.ts';
import { confirmedPair } from './pair-confirmed.ts';

const world = await startWorld('s6p55');
after(world.close);

const app = createAuthenticatedApp(world.db,
  { baseURL: 'http://localhost:4310', webOrigin: world.origin, secret: 'x'.repeat(64) }, audit, { authz: memoryAuthz() });
const routes = [...new Set(app.routes.filter((route) => route.method !== 'ALL' && route.path.startsWith('/api/'))
  .map((route) => route.method + ' ' + route.path))].sort();

// Sign-in steps a browser walks before it has a session. Without their own query and page headers they refuse with 400
// and never set a session cookie.
const desktopSignIn: Partial<Record<string, number>> = {
  'GET /api/auth/desktop/start': 503, 'GET /api/auth/desktop/finish': 400, 'GET /api/auth/desktop/redeem': 400,
  'GET /api/auth/pair/start': 400, 'GET /api/auth/pair/finish': 400,
};

void test('every API route answers 401 without a sign-in', async () => {
  assert.ok(routes.length > 150, 'the route list was read: ' + String(routes.length));
  const wrong: string[] = [];
  for (const route of routes) {
    const [method = '', path = ''] = route.split(' ');
    // The sign-in routes themselves: the one catch-all, which answers its own four paths and 404 for the rest.
    if (path === '/api/auth/*') continue;
    const response = await app.request('http://localhost:4310' + path.replace(/:\w+/g, 'zzz'), {
      method, headers: { origin: world.origin, 'content-type': 'application/json' },
      ...(method === 'GET' || method === 'DELETE' ? {} : { body: '{}' }),
    });
    const signIn = desktopSignIn[route];
    if (signIn !== undefined) {
      if (response.status !== signIn || response.headers.getSetCookie().some((c) => c.includes('session_token'))) {
        wrong.push(route + ' → ' + String(response.status));
      }
      continue;
    }
    if (response.status !== 401) wrong.push(route + ' → ' + String(response.status));
  }
  assert.deepEqual(wrong, []);
});

/** Routes with an id that another test drives with another company's id, and where. Invitations need a real sign-in. */
const coveredElsewhere: Record<string, string> = {
  'DELETE /api/invitations/:id': 's6p-55-signin',
  'POST /api/invitations/:id/accept': 's6p-55-signin',
  'GET /api/kb/docs/:id': 's6p-02-permission-scenarios ④',
  'POST /api/kb/docs/:id/share-to-company': 's5b2-01-share-company (another company: 404)',
  'GET /api/kb/docs/:id/share-to-company/spaces': 's5b2-01-share-company (list, another company: 404)',
  'POST /api/kb/docs/:id/share-to-company/suggest-level': 's5b2-01-share-company (another company: 404)',
  'GET /api/kb/docs/:id/revisions': 's6p-02-permission-scenarios ④',
  'GET /api/kb/docs/:id/revisions/:rev': 's6p-02-permission-scenarios ④',
  'PUT /api/kb/docs/:id/body': 's6p-02-permission-scenarios ④',
  'POST /api/kb/docs/:id/restore': 's6p-02-permission-scenarios ④',
  'GET /api/departed/:tenantId/export': 'departed-export (another workspace\'s id: the same 404)',
  'POST /api/kb/docs/:id/archive': 's6p-02-permission-scenarios ④',
  'POST /api/kb/docs/:id/trash': 's6p-02-permission-scenarios ④',
  'POST /api/kb/docs/:id/untrash': 's6p-02-permission-scenarios ④',
  'POST /api/kb/docs/:id/move': 's6p-02-permission-scenarios ④',
  'POST /api/kb/docs/:id/rename': 's6p-02-permission-scenarios ④',
  'DELETE /api/kb/docs/:id': 's6p-02-permission-scenarios ④',
  // Off unless the server switches them on, so here every one answers 404 to our own people too.
  'GET /api/change-drafts/:id': 'change-drafts (nobody else sees or presses a card)',
  'POST /api/change-drafts/:id/apply': 'change-drafts (nobody else sees or presses a card)',
  'POST /api/change-drafts/:id/cancel': 'change-drafts (nobody else sees or presses a card)',
  'POST /api/bridge/tasks/:taskId/change-drafts/*': 'change-drafts (with the switch off no route answers)',
};

interface Case { route: string; path: string; body?: object; who?: 'ann' | 'amy' | 'ina' }

void test('another company\'s core admin gets 404 for every id of ours', async () => {
  const ours = await world.tenant({ ann: 'core', amy: 'core', ina: 'inner', otto: 'outer' });
  const theirs = await world.tenant({ ben: 'core' });

  // ---- our company's things ----
  const room = await ours.channel('ann', 'private', ['amy']);
  const id = (value: unknown) => (value as { id: string }).id;
  const message = id(await ours.ok(ours.call('amy', '/channels/' + room.id + '/messages', { topic: 't', body: 'FAKE ours' }), 201));
  const doomed = id(await ours.ok(ours.call('amy', '/channels/' + room.id + '/messages', { topic: 't', body: 'FAKE remove me' }), 201));
  const removal = id(await ours.ok(ours.call('ann', '/messages/' + doomed + '/removal', { reason: 'personal_data' }), 201));
  const dm = await ours.openDm('ann', 'amy');
  const upload = async (path: string, name = 'note.txt', content = 'FAKE ours', type = 'text/plain') => {
    const form = new FormData();
    form.append('file', new File([content], name, { type }));
    const response = await fetch('http://' + world.base + '/api' + path,
      { method: 'POST', headers: { cookie: 's6p08=' + ours.ids.ann, origin: world.origin }, body: form });
    assert.equal(response.status, 201, await response.clone().text());
    return id(await response.json());
  };
  const dmFile = await upload('/dms/' + dm.id + '/files');
  const roomFile = await upload('/channels/' + room.id + '/files');
  const dmMessage = id(await ours.ok(ours.call('ann', '/dms/' + dm.id + '/messages', { body: 'FAKE ours' }), 201));
  const promotion = async () => ((await ours.ok(ours.call('ann', '/promotions', { source_kind: 'dm', dm_id: dm.id,
    message_ids: [dmMessage], target_kind: 'work_item', title: 'FAKE ours' }), 201)) as { promotion: { id: string } }).promotion.id;
  const [toAccept, toDecline, toWithdrawAsk] = [await promotion(), await promotion(), await promotion()];
  const agent = await ours.personal('ann');
  const team = await ours.company('ann', { position: 'outer' });
  const attachment = await upload('/agents/' + agent.id + '/attachments');
  const skillMd = '---\nname: s55-' + randomUUID().slice(0, 6) + '\ndescription: 測試用技能\n---\n\nFAKE\n';
  const skill = id(await ours.ok(ours.call('ann', '/skills', { skill_md: skillMd }), 201));
  const schedule = id(await ours.ok(ours.call('ann', '/schedules', { agent_id: agent.id, title: 'FAKE', instructions: 'FAKE',
    trigger: { kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' } }), 201));
  const group = id(await ours.ok(ours.call('ann', '/groups', { name: 'g' + randomUUID().slice(0, 6) }), 201));
  // a shared table of ours with two columns and two rows (one of each is deleted last).
  const table = (await ours.ok(ours.call('ann', '/tables', { name: 'FAKE ' + randomUUID().slice(0, 6), data_level: 'internal',
    scope: 'tenant', columns: [{ name: 'FAKE a', kind: 'text', position: 0 }, { name: 'FAKE b', kind: 'text', position: 1 }] }),
  201)) as { id: string; columns: { id: string }[] };
  const [keepColumn = '', dropColumn = ''] = table.columns.map((column) => column.id);
  const tableRows = (await ours.ok(ours.call('ann', '/tables/' + table.id + '/rows',
    { rows: [{ [keepColumn]: 'FAKE 1' }, { [keepColumn]: 'FAKE 2' }] }), 201)) as { items: { id: string }[] };
  const [rowA = '', rowB = ''] = tableRows.items.map((row) => row.id);
  const unit = id(await ours.ok(ours.call('ann', '/org-units', { kind: 'project', name: 'FAKE ' + randomUUID().slice(0, 6),
    description: '', due_on: null, data_level: 'internal', member_ids: [], agent_ids: [] }), 201));
  const graph = async (resource: string, body: object) => id(await ours.ok(ours.call('ann', '/' + resource, body), 201));
  const owner = ours.ids.ann;
  const goal = await graph('goals', { title: 'FAKE', description: '', owner_id: owner });
  const space = await graph('spaces', { name: 'FAKE', description: '' });
  const workItem = await graph('work-items', { title: 'FAKE', description: '', owner_id: owner });
  const wait = await graph('waits', { work_item_id: workItem, external_description: 'FAKE', reason: '' });
  const decision = await graph('decisions', { title: 'FAKE', context: '', decision: '', decided_by: owner });
  const source = await graph('sources', { kind: 'file', uri: 'src_fixture', title: 'FAKE' });
  const runRecord = await graph('run-records', { actor: owner, summary: '', result: '', status: 'failed' });
  const kbSource = id(await ours.ok(ours.call('ann', '/kb/sources', { name: 's' + randomUUID().slice(0, 6),
    repo: 'example/fake', sync_user_id: owner }), 201));

  // One sync run and one folder setting, so the two knowledge lists below have something of ours to give away.
  await ours.ok(ours.call('ann', '/kb/sources/' + kbSource + '/sync', {}), 202);
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, awaiting_setup)
    values (${'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24)}, ${ours.tenantId}, ${kbSource}, 'FAKE', 'tenant', true)`
    .execute(world.admin);
  // A preview of that folder's first setting, waiting to be confirmed.
  const firstSetting = { folder: 'FAKE', setting: { kind: 'tenant', classification: 'internal' } };
  const importPreview = 'kip_' + randomUUID().replaceAll('-', '');
  await sql`insert into kb_import_previews (tenant_id, id, source_id, created_by, version, folders, required_items)
    values (${ours.tenantId}, ${importPreview}, ${kbSource}, ${owner}, ${'a'.repeat(64)}, ${JSON.stringify([firstSetting])}::jsonb, '{}')`
    .execute(world.admin);

  const hex = () => randomUUID().replaceAll('-', '');
  const unmigrated = await ours.company('ann', { position: 'outer' });
  await sql`update agents set position_tier = null where tenant_id = ${ours.tenantId} and id = ${unmigrated.id}`.execute(world.admin);
  const review = 'rvw_' + hex();
  await sql`insert into d1_review (id, tenant_id, agent_id, kind, subject, subject_id, level)
    values (${review}, ${ours.tenantId}, ${team.id}, 'channel_grant', 'channel', ${room.id}, 'ask')`.execute(world.admin);
  await sql`insert into d1_review (id, tenant_id, agent_id, kind, subject, subject_id, level, rule, tier, group_key)
    values (${'rvw_' + hex()}, ${ours.tenantId}, ${unmigrated.id}, 'widened', 'user', ${ours.ids.amy}, 'ask',
      'outer_ask', 'outer', 'outer_ask:outer')`.execute(world.admin);
  // An MCP change of ours, let expire: our own person gets 409 at confirm (no paired Mac is needed for that), never 404.
  const mcpChange = id(await ours.ok(ours.call('ann', '/mcp/changes', { op: 'accept',
    server: { name: 'Notion', transport: 'http', target: 'https://mcp.notion.com:443/mcp' },
    tools: [{ tool: 'notion-fetch', schema_hash: 'a'.repeat(64) }] }), 201));
  await sql`update mcp_changes set expires_at = now() - interval '1 second'
    where tenant_id = ${ours.tenantId} and id = ${mcpChange}`.execute(world.admin);
  const hooked = id(await ours.ok(ours.call('ann', '/schedules', { agent_id: agent.id, title: 'FAKE hook', instructions: 'FAKE',
    trigger: { kind: 'webhook' } }), 201));
  const hookToken = async (who: typeof ours | typeof theirs, scheduleId: string) =>
    ((await who.ok((who === ours ? ours.call('ann', '/schedules/' + scheduleId + '/webhook-token', {})
      : theirs.call('ben', '/schedules/' + scheduleId + '/webhook-token', {})), 201)) as { token: string }).token;

  // A PDF sent with a run, which only that run's Bridge may read.
  const pdf = await upload('/agents/' + agent.id + '/attachments', 'a.pdf', '%PDF-1.4 FAKE', 'application/pdf');

  // Three cards, each from its own run on our Bridge.
  const bridge = await ours.bridge('ann');
  const bridgeId = ((await ours.ok(ours.call('ann', '/bridges'), 200)) as { items: { id: string }[] }).items[0]?.id ?? '';
  // A pairing she asked for and has not confirmed. Asked now: the computer-use grant below refuses new pairings.
  const asked = bridgePairAsked.parse(await ours.ok(ours.call('ann', '/bridges/confirmations', { device_name: 'FAKE asked' }), 201));
  const running = async (body: string, extra: object = {}, via: 'dm' | 'staff' = 'dm') => {
    const sent = via === 'dm' ? await ours.askDm('ann', agent.id, body, extra)
      : await ours.askStaff('ann', ours.mention(agent) + ' ' + body, extra);
    const taskId = sent.task?.id ?? '';
    await ours.until(async () => (await bridge.claim())?.task_id === taskId, 'claim ' + body);
    return taskId;
  };
  const a3 = await running('FAKE a3', { action_level: 'A3' }, 'staff');
  await bridge.events(a3, [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: 'FAKE' }]);
  const raise = await running('FAKE raise', { action_level: 'A1' });
  await bridge.events(raise, [{ type: 'level_raise_request', to_level: 'A2', reason: 'FAKE' }]);
  const asking = await running('FAKE decide');
  await bridge.events(asking, [{ type: 'decision_request', question: 'FAKE?',
    options: [{ id: 'first', label: 'A' }, { id: 'second', label: 'B' }] }]);
  // a 「請你接手」 card, from its own run (one waiting card per task).
  const handing = await running('FAKE handover');
  await bridge.events(handing, [{ type: 'takeover_request', reason: 'sign_in', site_origin: 'https://shop.example.test', note: 'FAKE' }]);
  const one = async (table: 'approvals' | 'level_raises' | 'decision_cards' | 'takeovers', taskId: string) =>
    (await sql<{ id: string }>`select id from ${sql.table(table)} where tenant_id = ${ours.tenantId} and task_id = ${taskId}`
      .execute(world.admin)).rows[0]?.id ?? '';
  const approval = await one('approvals', a3);
  const levelRaise = await one('level_raises', raise);
  const grant = 'cug_s6p55_' + randomUUID().slice(0, 8);
  await sql`insert into computer_use_grants (id, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, bundle_id,
      app_name, bridge_id, approval_id, created_at, expires_at)
    values (${grant}, ${ours.tenantId}, ${ours.ids.ann}, ${agent.id}, ${agent.id}, 'FAKE start', 'com.example.fake', 'FAKE',
      ${bridgeId}, ${approval}, now(), now() + interval '1 hour')`.execute(world.admin);
  const card = await one('decision_cards', asking);
  const takeover = await one('takeovers', handing);
  for (const value of [approval, levelRaise, card, takeover, bridgeId]) assert.ok(value, 'every card and the Bridge exist');
  const working = await running('FAKE working', { attachment_ids: [pdf] });
  const syncRun = (await sql<{ id: string }>`select id from kb_sync_runs where tenant_id = ${ours.tenantId}`.execute(world.admin)).rows[0]?.id ?? '';
  await sql`update kb_sync_runs set status = 'running', bridge_id = ${bridgeId}, lease_until = now() + interval '5 minutes'
    where tenant_id = ${ours.tenantId} and id = ${syncRun}`.execute(world.admin);

  const plan = 'spl_' + hex().slice(0, 24);
  await sql`insert into staff_plans (id, tenant_id, owner_id, request_id, status, input, candidate_ids, items, level, expires_at)
    values (${plan}, ${ours.tenantId}, ${ours.ids.ann}, ${'req_' + hex().slice(0, 24)}, 'proposed',
      ${JSON.stringify({ action_level: null, data_level: null, context: {}, channel: false })}::jsonb, ${[agent.id]},
      ${JSON.stringify([{ agent_id: agent.id, instructions: 'FAKE', level: 'A2' }])}::jsonb, 'A2', now() + interval '1 day')`
    .execute(world.admin);

  const folder = id(await ours.ok(ours.call('ann', '/agent-folders', { name: 'FAKE ours' }), 201));
  // a pause of Ann's own Agents (owner scope, so nothing else in this test is paused). Only Ann may lift it.
  const pause = id(await ours.ok(ours.call('ann', '/agent-pauses', { scope: 'owner' }), 201));
  await ours.ok(ours.call('ann', '/agent-folders/agents/' + agent.id, { folder_id: folder }, 'PUT'), 200);
  const filed = async () => (await ours.call('ann', '/agent-folders')).text.includes(agent.id);
  assert.equal((await theirs.call('ben', '/agent-folders/agents/' + agent.id, undefined, 'DELETE')).status, 204);
  assert.ok(await filed(), 'another company took our agent out of our folder');
  const their = await theirs.personal('ben');
  assert.equal((await theirs.call('ben', '/agent-folders/agents/' + their.id, { folder_id: folder }, 'PUT')).status, 404);

  // Three position changes waiting for a second person, one for each way of deciding.
  const waiting: string[] = [];
  for (let n = 0; n < 3; n += 1) {
    const candidate = await ours.company('ann', { position: 'outer' });
    await ours.ok(ours.call('ann', '/agents/' + candidate.id + '/position', { position: 'inner' }, 'PUT'), 202);
    const open = (await ours.ok(ours.call('ann', '/tier-changes'), 200)) as { items: { id: string; target_id: string }[] };
    waiting.push(open.items.find((change) => change.target_id === candidate.id)?.id ?? '');
  }
  const [toConfirm = '', toReject = '', toWithdraw = ''] = waiting;
  for (const value of waiting) assert.ok(value, 'every change is waiting');

  // Three requests to raise somebody's tier, one for each way of ending one.
  const askTier = async (subject: string, to: string) =>
    id(await ours.ok(ours.call('ina', '/member-requests', { subject_id: subject, to_tier: to }), 201));
  const askApply = await askTier(ours.ids.otto, 'inner');
  const askDecline = await askTier(ours.ids.ann, 'inner');
  const askWithdraw = await askTier(ours.ids.ina, 'core');
  const askComment = id(await ours.ok(ours.call('ina', '/member-requests/' + askDecline + '/comments', { body: 'FAKE ours' }), 201));
  // Two requests to see a channel: one the owner answers, one the person who asked takes back.
  const askToSee = async (channel: string) =>
    id(await ours.ok(ours.call('ina', '/access-requests', { kind: 'channel', target_id: channel }), 201));
  const seeDecide = await askToSee(room.id);
  const seeWithdraw = await askToSee('chn_' + hex().slice(0, 24));

  const ourNote = await ours.ok(ours.call('ann', '/agents/' + agent.id + '/memories', { body: 'FAKE 我們的記憶' }), 201) as
    { id: string; updated_at: string };
  const memory = ourNote.id;
  const pendingNote = async (body: string) => {
    const noteId = 'mem_' + randomUUID();
    const at = (await sql<{ updated_at: Date }>`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, status,
        written_by, data_level, external)
      values (${noteId}, ${ours.tenantId}, ${agent.id}, ${owner}, ${body}, 'pending', 'agent', 'internal', ${['no_tool_record']})
      returning updated_at`.execute(world.admin)).rows[0]?.updated_at;
    assert.ok(at);
    return { id: noteId, updated_at: at.toISOString() };
  };
  const toConfirmNote = await pendingNote('FAKE 待確認');
  const toRejectNote = await pendingNote('FAKE 待拒絕');

  const notification = 'ntf_' + hex().slice(0, 24);
  await sql`insert into notifications (id, tenant_id, recipient_id, kind, category, delivery, object_type, object_id)
    values (${notification}, ${ours.tenantId}, ${ours.ids.ann}, 'task.stuck_twice', 'stuck_twice', 'digest', 'task', ${working})`
    .execute(world.admin);
  const personalSpace = 'ksp_' + hex().slice(0, 24);
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
    values (${personalSpace}, ${ours.tenantId}, ${kbSource}, 'FAKE-personal', 'personal', ${ours.ids.ann}, true)`.execute(world.admin);
  await openSpaces(world.admin, ours.tenantId, [personalSpace]);
  const personalDoc = 'kbd_' + hex().slice(0, 24);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
    values (${personalDoc}, ${ours.tenantId}, ${kbSource}, ${personalSpace}, 'FAKE-personal/a.md', 'FAKE', 'FAKE', 'internal',
      'internal', ${'a'.repeat(40)})`.execute(world.admin);
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id, via)
    values (${ours.tenantId}, ${personalDoc}, 'user', ${ours.ids.amy}, 'mention')`.execute(world.admin);
  for (const object of [{ type: 'kb_space', id: personalSpace }, { type: 'kb_doc', id: personalDoc }] as const) {
    await world.sync.markPendingCommitted(ours.tenantId, object);
  }
  // The background retry confirms both. One push that gets no answer in time is tried again; what stays pending is named.
  await settled(world.admin, ours.tenantId);

  const dispatchCard = async () => {
    const value = 'dsp_' + hex().slice(0, 24);
    // One card per work item.
    const dispatchItem = await graph('work-items', { title: 'FAKE dispatched', description: '', owner_id: owner });
    await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind, assignee_id,
        origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
      values (${value}, ${ours.tenantId}, ${dispatchItem}, 'user', ${owner}, 'user', ${ours.ids.amy}, ${owner}, 'internal',
        'FAKE', 'FAKE', 'pending', ${sql`array[${'user:' + ours.ids.amy}]`}, false)`.execute(world.admin);
    return value;
  };
  const dispatched = await dispatchCard();
  const transferred = await dispatchCard();
  const transfer = 'dtr_' + hex().slice(0, 24);
  await sql`update dispatch_cards set status = 'transfer_pending', status_before_request = 'pending'
    where tenant_id = ${ours.tenantId} and id = ${transferred}`.execute(world.admin);
  await sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${transfer}, ${ours.tenantId}, ${transferred}, 'user', ${ours.ids.amy}, 'user', ${owner}, 'FAKE')`.execute(world.admin);
  const cardVersion = async (value: string) => (await sql<{ version: number }>`select version from dispatch_cards
    where tenant_id = ${ours.tenantId} and id = ${value}`.execute(world.admin)).rows[0]?.version ?? 1;
  const dispatchedAt = { expected_version: await cardVersion(dispatched) };
  const transferredAt = { expected_version: await cardVersion(transferred) };
  await sql`insert into dispatch_results (id, tenant_id, card_id, work_item_id, summary, accepted_by_kind, accepted_by_id, accepted_at)
    select ${'dres_' + hex().slice(0, 24)}, tenant_id, id, work_item_id, 'FAKE', 'user', ${owner}, now() from dispatch_cards
    where tenant_id = ${ours.tenantId} and id = ${dispatched}`.execute(world.admin);
  const rolledUp = await graph('work-items', { title: 'FAKE parent', description: '', owner_id: owner });
  await sql`insert into dispatch_rollups (id, tenant_id, parent_work_item_id)
    values (${'drl_' + hex().slice(0, 24)}, ${ours.tenantId}, ${rolledUp})`.execute(world.admin);

  // ---- every route that takes an id (writes that destroy come last, for the owner's control below) ----
  const c = (route: string, params: string[], body?: object, who?: 'ann' | 'amy' | 'ina'): Case => {
    const [, template = ''] = route.split(' ');
    let next = 0;
    const path = template.replace('/api', '').replace(/:\w+/g, () => params[next++] ?? 'missing');
    return { route, path, ...(body && { body }), ...(who && { who }) };
  };
  const cases: Case[] = [
    c('GET /api/channels/:id', [room.id]), c('GET /api/channels/:id/members', [room.id]),
    c('GET /api/kb/sources/:id/runs', [kbSource]), c('GET /api/kb/sources/:id/spaces', [kbSource]),
    c('GET /api/channels/:id/messages', [room.id]), c('GET /api/channels/:id/topics', [room.id]),
    c('POST /api/channels/:id/messages', [room.id], { topic: 't', body: 'FAKE' }),
    c('POST /api/channels/:id/members', [room.id], { user_id: ours.ids.amy }),
    // Ann is the room's only owner: our own call is refused (409) and changes nothing.
    c('DELETE /api/channels/:id/members/:userId', [room.id, ours.ids.ann]),
    c('POST /api/channels/:id/read', [room.id], { last_read_message_id: message }),
    c('PATCH /api/channels/:id/agent-auto-speak', [room.id], { enabled: false }),
    c('PATCH /api/messages/:id', [message], { body: 'FAKE changed' }, 'amy'),
    c('POST /api/messages/:id/removal', [message], { reason: 'personal_data' }),
    c('POST /api/message-removals/:id/decision', [removal], { decision: 'reject' }, 'amy'),
    c('GET /api/dms/:id/messages', [dm.id]), c('GET /api/dms/:id/files/:fileId', [dm.id, dmFile]),
    c('GET /api/channels/:id/files/:fileId', [room.id, roomFile]),
    c('POST /api/dms/:id/messages', [dm.id], { body: 'FAKE' }),
    c('POST /api/dms/:id/read', [dm.id], { last_read_message_id: dmMessage }),
    c('GET /api/promotions/:id', [toAccept]),
    c('POST /api/promotions/:id/accept', [toAccept], {}, 'amy'),
    c('POST /api/promotions/:id/decline', [toDecline], {}, 'amy'),
    c('POST /api/promotions/:id/withdraw', [toWithdrawAsk], {}),
    c('PATCH /api/dm-messages/:id', [dmMessage], { body: 'FAKE changed' }),
    c('GET /api/agents/:id', [agent.id]), c('PATCH /api/agents/:id', [agent.id], { name: 'FAKE renamed ' + randomUUID().slice(0, 6) }),
    c('PUT /api/agents/:id/position', [team.id], { position: 'guest' }),
    c('GET /api/agents/:agentId/direct-messages', [agent.id]), c('GET /api/agents/:agentId/direct-messages/limits', [agent.id]),
    c('POST /api/agents/:agentId/direct-messages', [agent.id], { body: 'FAKE' }),
    c('GET /api/attachments/:id', [attachment]),
    c('GET /api/tasks/:id', [working]), c('GET /api/tasks/:id/events', [working]), c('GET /api/tasks/:id/timeline', [working]),
    c('POST /api/tasks/:id/instructions', [working], { body: 'FAKE' }),
    c('POST /api/approvals/:id', [approval], { decision: 'keep_draft' }),
    c('POST /api/approvals/:id/resubmit', [approval], {}),
    c('POST /api/level-raises/:id', [levelRaise], { decision: 'approve' }),
    c('POST /api/decision-cards/:id', [card], { option_id: 'first' }),
    c('POST /api/mcp/changes/:id/confirm', [mcpChange], { desktop_proof: 'A'.repeat(86) }),
    c('POST /api/decision-cards/:id/release', [card], { body: 'FAKE' }),
    c('GET /api/skills/:id', [skill]), c('GET /api/skills/:id/versions', [skill]),
    c('PUT /api/skills/:id', [skill], { skill_md: skillMd + 'v2\n' }),
    c('POST /api/skills/:id/restore', [skill], { version: 1 }),
    c('PUT /api/skills/:id/agents', [skill], { agent_ids: [] }),
    c('GET /api/schedules/:id', [schedule]), c('GET /api/schedules/:id/runs', [schedule]),
    c('PATCH /api/schedules/:id', [schedule], { title: 'FAKE changed' }),
    c('PATCH /api/agent-folders/:id', [folder], { name: 'FAKE changed' }),
    c('PUT /api/agent-folders/agents/:agentId', [agent.id], { folder_id: folder }),
    c('POST /api/agent-conversations/:agentId/read', [agent.id], {}),
    c('POST /api/schedules/:id/test-run', [schedule], {}),
    c('POST /api/schedules/:id/webhook-token', [schedule], {}),
    c('POST /api/tier-changes/:id/confirm', [toConfirm], {}, 'amy'),
    c('POST /api/tier-changes/:id/reject', [toReject], {}, 'amy'),
    c('POST /api/tier-changes/:id/withdraw', [toWithdraw], {}),
    c('GET /api/member-requests/:id', [askDecline]),
    c('POST /api/member-requests/:id/comments', [askDecline], { body: 'FAKE' }),
    c('DELETE /api/member-requests/:id/comments/:commentId', [askDecline, askComment]),
    c('GET /api/member-requests/:id/channels/:channelId/preview', [askApply, room.id]),
    c('POST /api/member-requests/:id/later', [askDecline], {}),
    c('POST /api/member-requests/:id/apply', [askApply], { choice: 'tier', expected_tier: 'outer', to_tier: 'inner' }),
    c('POST /api/member-requests/:id/decline', [askDecline], {}),
    c('POST /api/member-requests/:id/withdraw', [askWithdraw], {}, 'ina'),
    c('POST /api/access-requests/:id/decision', [seeDecide], { decision: 'decline' }),
    c('POST /api/access-requests/:id/withdraw', [seeWithdraw], {}, 'ina'),
    c('GET /api/org-units/:id', [unit]), c('PATCH /api/org-units/:id', [unit], { name: 'FAKE changed' }),
    c('POST /api/org-units/:id/members', [unit], { member_kind: 'user', member_id: ours.ids.amy, role: 'member' }),
    c('DELETE /api/org-units/:id/members/:kind/:memberId', [unit, 'user', ours.ids.amy]),
    c('POST /api/groups/:id/members', [group], { user_id: ours.ids.amy }),
    c('DELETE /api/groups/:id/members/:userId', [group, ours.ids.amy]),
    c('PUT /api/members/:id/tier', [ours.ids.amy], { tier: 'inner' }),
    c('POST /api/authz/d1-review/:id', [review], { decision: 'confirm' }),
    c('POST /api/authz/d1-review/groups/:key', ['outer_ask:outer'], { decision: 'confirm' }),
    c('PUT /api/kb/sources/:id/spaces', [kbSource], { kind: 'tenant', folder: 'FAKE' }),
    c('POST /api/kb/sources/:id/import-previews', [kbSource], { folders: [firstSetting] }),
    c('GET /api/kb/sources/:id/import-previews/:previewId', [kbSource, importPreview]),
    c('POST /api/kb/sources/:id/import-previews/:previewId/apply', [kbSource, importPreview],
      { preview_version: 'a'.repeat(64), confirmed: [] }),
    c('GET /api/goals/:id', [goal]), c('PATCH /api/goals/:id/status', [goal], { status: 'active' }),
    c('GET /api/spaces/:id', [space]), c('PATCH /api/spaces/:id/status', [space], { status: 'archived' }),
    c('GET /api/work-items/:id', [workItem]), c('PATCH /api/work-items/:id/status', [workItem], { status: 'in_progress' }),
    c('POST /api/work-items/:id/claim', [workItem], {}), c('POST /api/work-items/:id/release', [workItem], {}),
    c('GET /api/waits/:id', [wait]), c('PATCH /api/waits/:id/status', [wait], { status: 'resolved' }),
    c('GET /api/decisions/:id', [decision]), c('GET /api/decision-views/:id', [decision]),
    c('PATCH /api/decisions/:id/status', [decision], { status: 'decided' }),
    c('GET /api/sources/:id', [source]),
    c('GET /api/run-records/:id', [runRecord]), c('PATCH /api/run-records/:id/status', [runRecord], { status: 'succeeded' }),
    c('GET /api/kb/sources/:id', [kbSource]), c('PATCH /api/kb/sources/:id', [kbSource], { name: 'FAKE changed' }),
    c('GET /api/agents/:agentId/memories', [agent.id]),
    c('POST /api/agents/:agentId/memories', [agent.id], { body: 'FAKE 新記憶' }),
    // updated_at is required (optimistic lock): without it the body check answers 400 before the note lookup.
    c('PATCH /api/memories/:id', [memory], { body: 'FAKE 改過的記憶', updated_at: ourNote.updated_at }),
    c('POST /api/memories/:id/confirm', [toConfirmNote.id], { updated_at: toConfirmNote.updated_at }),
    c('POST /api/kb/sources/:id/sync', [kbSource], {}), c('POST /api/kb/sources/:id/import', [kbSource], {}),
    c('GET /api/tables/:id', [table.id]), c('PATCH /api/tables/:id', [table.id], { description: 'FAKE changed' }),
    c('POST /api/tables/:id/columns', [table.id], { name: 'FAKE c', kind: 'text', position: 5 }),
    c('PATCH /api/tables/:id/columns/:colId', [table.id, keepColumn], { name: 'FAKE a2' }),
    c('POST /api/tables/:id/rows/query', [table.id], {}),
    c('POST /api/tables/:id/rows', [table.id], { rows: [{ [keepColumn]: 'FAKE 3' }] }),
    c('PATCH /api/tables/:id/rows/:rowId', [table.id, rowA], { cells: { [keepColumn]: 'FAKE 1b' }, version: 1 }),
    { route: 'GET /api/notifications', path: '/notifications?after=' + notification },
    // answering ends the card, so reopening it after answers 409 to our own person (not 404).
    c('POST /api/takeovers/:id', [takeover], { result: 'done' }),
    c('POST /api/takeovers/:id/reopen', [takeover], {}),
    c('GET /api/dispatch-cards/:id', [dispatched]),
    c('POST /api/dispatch-cards/:id/accept', [dispatched], dispatchedAt),
    c('POST /api/dispatch-cards/:id/return', [dispatched], { ...dispatchedAt, return_code: 'no_time', reason: 'FAKE' }),
    c('POST /api/dispatch-cards/:id/transfer-requests', [dispatched],
      { ...dispatchedAt, to: { kind: 'user', id: owner }, reason: 'FAKE' }),
    c('POST /api/dispatch-cards/:id/submit', [dispatched], { ...dispatchedAt, summary: 'FAKE' }),
    c('POST /api/dispatch-cards/:id/confirm', [dispatched], dispatchedAt),
    c('POST /api/dispatch-cards/:id/redispatch', [dispatched], { ...dispatchedAt, to: { kind: 'user', id: ours.ids.amy } }),
    c('POST /api/dispatch-cards/:id/review', [dispatched], { ...dispatchedAt, accept: true }),
    c('GET /api/dispatch-cards/:id/result', [dispatched]), c('GET /api/work-items/:id/rollup', [rolledUp]),
    c('PUT /api/work-items/:id/rollup/note', [rolledUp], { expected_version: 1, note: 'FAKE' }),
    c('POST /api/dispatch-cards/:id/reclaim', [dispatched], dispatchedAt),
    c('POST /api/dispatch-cards/:id/transfer-requests/:rid/withdraw', [transferred, transfer], transferredAt),
    c('GET /api/staff/plans/:id', [plan]), c('POST /api/staff/plans/:id/confirm', [plan], {}),
    c('POST /api/bridges/:id/seen', [bridgeId], {}),
    // Destroying writes.
    c('POST /api/memories/:id/reject', [toRejectNote.id], {}),
    c('DELETE /api/memories/:id', [memory]),
    // Before DELETE /api/bridges/:id, which ends the Bridge's grants.
    c('DELETE /api/computer-use/grants/:id', [grant]),
    c('POST /api/dispatch-cards/:id/transfer-requests/:rid/decide', [transferred, transfer], { ...transferredAt, approve: false }),
    c('POST /api/dispatch-cards/:id/cancel', [dispatched], { ...dispatchedAt, reason: 'FAKE' }),
    c('POST /api/tasks/:id/cancel', [working], {}),
    c('POST /api/staff/plans/:id/cancel', [plan], {}),
    c('POST /api/tasks/:id/output-removal', [working], { reason: 'personal_data' }),
    c('POST /api/attachments/:id/removal', [pdf], { reason: 'personal_data' }),
    c('DELETE /api/dms/:id/files/:fileId', [dm.id, dmFile]), c('DELETE /api/channels/:id/files/:fileId', [room.id, roomFile]), c('DELETE /api/dm-messages/:id', [dmMessage]),
    c('DELETE /api/attachments/:id', [attachment]), c('DELETE /api/skills/:id', [skill]),
    c('DELETE /api/schedules/:id', [schedule]), c('DELETE /api/bridges/:id', [bridgeId]),
    c('DELETE /api/agent-folders/:id', [folder]),
    c('DELETE /api/tables/:id/columns/:colId', [table.id, dropColumn]), c('DELETE /api/tables/:id/rows/:rowId', [table.id, rowB]),
    c('DELETE /api/agent-pauses/:id', [pause]),
    c('DELETE /api/kb/docs/:id/shares/:userId', [personalDoc, ours.ids.amy]),
    c('DELETE /api/members/:id', [ours.ids.amy]),
  ];

  const method = (item: Case) => item.route.split(' ')[0] ?? 'GET';

  // ---- Bridge routes: another company's Bridge, with its own valid token, against our runs ----
  const pair = async (who: typeof ours | typeof theirs) => ((await (who === ours
    ? ours.ok(ours.call('ann', '/bridges', await confirmedPair((p, b) => ours.call('ann', p, b), { device_name: 'ours ' + hex().slice(0, 6) })), 201)
    : theirs.ok(theirs.call('ben', '/bridges', await confirmedPair((p, b) => theirs.call('ben', p, b), { device_name: 'theirs' })), 201))) as { token: string }).token;
  const asBridge = async (token: string, item: Case) => {
    const response = await fetch('http://' + world.base + '/api' + item.path, {
      method: method(item), headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(item.body && { body: JSON.stringify(item.body) }),
    });
    return { status: response.status, text: await response.text() };
  };
  const bridgeCases: Case[] = [
    c('GET /api/bridge/tasks/:id/attachments/:attachmentId', [working, pdf]),
    c('GET /api/bridge/takeovers/:id', [takeover]),
    c('POST /api/bridge/tasks/:id/events', [working], { events: [{ type: 'step', label: 'FAKE' }] }),
    c('POST /api/bridge/tasks/:taskId/kb/search', [working], { query: 'FAKE' }),
    c('POST /api/bridge/tasks/:taskId/kb/list', [working], {}),
    c('POST /api/bridge/tasks/:taskId/kb/docs/:docId', [working, 'kbd_' + hex().slice(0, 24)], {}),
    c('POST /api/bridge/tasks/:taskId/drive/search', [working], { query: 'FAKE' }),
    c('POST /api/bridge/tasks/:taskId/drive/files/:fileId', [working, 'FAKEfileId'], {}),
    c('POST /api/bridge/tasks/:taskId/memories/save', [working], { body: 'FAKE 任務存的', tools_used: [] }),
    c('POST /api/bridge/tasks/:taskId/memories/search', [working], { query: 'FAKE' }),
    // the shared-table tools. Writes need A2, so they are left out of our own control below
    // (rls-data-tables-agent.integration.ts drives them).
    c('POST /api/bridge/tasks/:taskId/tables/list', [working], {}),
    c('POST /api/bridge/tasks/:taskId/tables/:tableId/query', [working, table.id], {}),
    c('POST /api/bridge/tasks/:taskId/tables/create', [working],
      { name: 'FAKE agent', data_level: 'internal', scope: 'personal', columns: [] }),
    c('POST /api/bridge/tasks/:taskId/tables/:tableId/rows', [working, table.id], { rows: [{ [keepColumn]: 'FAKE' }] }),
    c('POST /api/bridge/tasks/:taskId/tables/:tableId/rows/:rowId', [working, table.id, rowA],
      { cells: { [keepColumn]: 'FAKE' }, version: 1 }),
    c('POST /api/bridge/tasks/:id/complete', [working],
      { status: 'failed', text: 'FAKE', summary: 'FAKE', engine: 'claude', account: 'personal', model_used: 'sonnet', error_kind: 'other' }),
  ];
  const theirToken = await pair(theirs);
  const crossed: string[] = [];
  for (const item of bridgeCases) {
    const answer = await asBridge(theirToken, item);
    if (answer.status !== 404) crossed.push(item.route + ' → ' + String(answer.status) + ' ' + answer.text.slice(0, 120));
  }
  assert.deepEqual(crossed, []);
  // A sync run that is not the calling Bridge's own answers 409, whether it exists or not: nothing to learn from it.
  const runCases = (runId: string) => [
    c('POST /api/bridge/kb/runs/:id/changes', [runId], { head_commit: 'a'.repeat(40), changes: [] }),
    c('POST /api/bridge/kb/runs/:id/complete', [runId], { status: 'succeeded', head_commit: 'a'.repeat(40) }),
  ];
  for (const item of [...runCases(syncRun), ...runCases('kbr_' + hex())]) {
    assert.equal((await asBridge(theirToken, item)).status, 409, item.path);
  }
  const runStatus = async () => (await sql<{ status: string }>`select status from kb_sync_runs
    where tenant_id = ${ours.tenantId} and id = ${syncRun}`.execute(world.admin)).rows[0]?.status;
  assert.equal(await runStatus(), 'running', 'our sync run is untouched');
  // Control: our own Bridge gets through on the same requests (the completion last: it ends the run).
  const empty: string[] = [];
  // Not the document route: its document id is made up. The refusal above is the run lookup it shares with kb/list.
  const controlled = bridgeCases.filter((one) => !one.route.includes(':docId') && !one.route.includes('/tables/create')
    && !one.route.includes('/rows'));
  for (const item of [...controlled, ...runCases(syncRun).slice(0, 1)]) {
    const answer = await asBridge(bridge.token, item);
    if (answer.status >= 400) empty.push(item.route + ' → ' + String(answer.status) + ' ' + answer.text.slice(0, 120));
  }
  assert.deepEqual(empty, []);

  // Webhook: their own valid hook token does not open our schedule.
  const theirAgent = await theirs.personal('ben');
  const theirHook = (await theirs.ok(theirs.call('ben', '/schedules', { agent_id: theirAgent.id, title: 'FAKE', instructions: 'FAKE',
    trigger: { kind: 'webhook' } }), 201) as { id: string }).id;
  const theirHookToken = await hookToken(theirs, theirHook);
  const hookCase = c('POST /api/hooks/schedules/:id', [hooked], { n: 1 });
  // A token that is not the schedule's answers 401, as for a schedule that does not exist.
  for (const item of [hookCase, c('POST /api/hooks/schedules/:id', ['sch_' + hex()], { n: 1 })]) {
    assert.equal((await asBridge(theirHookToken, item)).status, 401, item.path);
  }
  assert.ok((await asBridge(await hookToken(ours, hooked), hookCase)).status < 300, 'our own token opens it');

  // Uploads (multipart, so not in the table below).
  for (const [route, path] of [['POST /api/dms/:id/files', '/dms/' + dm.id + '/files'],
    ['POST /api/channels/:id/files', '/channels/' + room.id + '/files'],
    ['POST /api/agents/:agentId/attachments', '/agents/' + agent.id + '/attachments']] as const) {
    const form = new FormData();
    form.append('file', new File(['FAKE theirs'], 'x.txt', { type: 'text/plain' }));
    const response = await fetch('http://' + world.base + '/api' + path,
      { method: 'POST', headers: { cookie: 's6p08=' + theirs.ids.ben, origin: world.origin }, body: form });
    assert.equal(response.status, 404, route);
  }
  // Not ours.call: some of these answer with file bytes, not JSON.
  const ask = async (userId: string, item: Case) => {
    const response = await fetch('http://' + world.base + '/api' + item.path, {
      method: method(item), headers: { cookie: 's6p08=' + userId, origin: world.origin, 'content-type': 'application/json' },
      ...(item.body && { body: JSON.stringify(item.body) }),
    });
    return { status: response.status, text: await response.text() };
  };
  const leaked: string[] = [];
  for (const item of cases) {
    const answer = await ask(theirs.ids.ben, item);
    if (answer.status !== 404) leaked.push(item.route + ' → ' + String(answer.status) + ' ' + answer.text.slice(0, 120));
  }
  assert.deepEqual(leaked, []);

  // Control: the same requests are real ones. Our own person does not get 404 (or 400, a body the route never takes).
  const hollow: string[] = [];
  for (const item of cases) {
    const answer = await ask(ours.ids[item.who ?? 'ann'], item);
    if (answer.status === 404 || answer.status === 400) hollow.push(item.route + ' → ' + String(answer.status) + ' ' + answer.text.slice(0, 120));
  }
  assert.deepEqual(hollow, []);

  const takeOverRoute = 'POST /api/channels/:channelId/messages/:messageId/take-over';
  const takeoverCase = c(takeOverRoute, [room.id, message], {});
  const pressed = await ask(theirs.ids.ben, takeoverCase);
  assert.equal(pressed.status, 409, pressed.text);
  assert.deepEqual(pressed, await ask(theirs.ids.ben, c(takeOverRoute, ['chn_' + hex().slice(0, 24), 'msg_' + hex()], {})),
    'our message answers another company unlike a made-up one');

  // The page polls a pairing while it waits, so an unknown one answers 「gone」, not 404.
  const pairingRoute = 'GET /api/bridges/confirmations/:id';
  const pairingCase = c(pairingRoute, [asked.id]);
  const mine = await ask(ours.ids.ann, pairingCase);
  assert.deepEqual([mine.status, bridgePairState.parse(JSON.parse(mine.text)).state], [200, 'waiting'], mine.text);
  const looked = await ask(theirs.ids.ben, pairingCase);
  assert.deepEqual([looked.status, bridgePairState.parse(JSON.parse(looked.text)).state], [200, 'gone'], looked.text);
  assert.deepEqual(looked, await ask(theirs.ids.ben, c(pairingRoute, ['bpr_' + hex()])),
    'our pairing answers another company unlike a made-up one');

  // Turning an own MCP server off only reaches the person's own rows: the answer is the same as for one that is not there.
  const ourServer = hex();
  await sql`insert into mcp_servers (tenant_id, user_id, server_key, name, transport, target_norm)
    values (${ours.tenantId}, ${ours.ids.ann}, ${ourServer}, 'FAKE ours', 'http', 'https://mcp.example.test:443/ours')`.execute(world.admin);
  const ourServersOn = () => ours.count(sql`select count(*) as n from mcp_servers where tenant_id = ${ours.tenantId}
    and server_key = ${ourServer} and enabled`);
  const offRoute = 'POST /api/mcp/servers/:key/off';
  const offCase = c(offRoute, [ourServer], {});
  const turnedOff = await ask(theirs.ids.ben, offCase);
  const madeUp = await ask(theirs.ids.ben, c(offRoute, ['f'.repeat(32)], {}));
  assert.equal(turnedOff.status, 200, turnedOff.text);
  assert.deepEqual({ ...turnedOff, text: turnedOff.text.replace(ourServer, '') }, { ...madeUp, text: madeUp.text.replace('f'.repeat(32), '') });
  assert.equal(await ourServersOn(), 1, 'ours is still on');
  assert.equal((await ask(ours.ids.ann, offCase)).status, 200);
  assert.equal(await ourServersOn(), 0, 'control: its own person turns it off');

  assert.equal(await ours.count(sql`select count(*) as n from kb_sync_runs where tenant_id = ${ours.tenantId}`) > 0, true);
  assert.equal(await ours.count(sql`select count(*) as n from kb_spaces where tenant_id = ${ours.tenantId}`) > 0, true);

  const covered = new Set([...[...cases, ...bridgeCases, ...runCases(syncRun), hookCase, takeoverCase, pairingCase, offCase].map((item) => item.route),
    'POST /api/dms/:id/files', 'POST /api/channels/:id/files', 'POST /api/agents/:agentId/attachments',
    'DELETE /api/agent-folders/agents/:agentId', ...Object.keys(coveredElsewhere)]);
  assert.deepEqual(routes.filter((route) => route.includes(':') && !covered.has(route)), [], 'routes with an id and no case');
  assert.deepEqual([...covered].filter((route) => !routes.includes(route)), [], 'cases for routes that are gone');
});
