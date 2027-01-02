import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { bridgeTask, eventsResponse, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { DriveService, fixtureDriveClient, fixtureDriveToken } from '../src/drive.ts';
import type { FixtureDriveFile } from '../src/drive.ts';
import { ExtractorRegistry, kbExtractor, urlExtractor } from '../src/extractors.ts';
import { KbAnswer } from '../src/kb-answer.ts';
import { KbService, withKbSync } from '../src/kb.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { bridgeTokenHash } from '../src/orchestration-routes.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { settled, TestAuthzSync } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

/**
 * A fake company with knowledge documents of every reach, for the limited-knowledge tests. `boss` asks and their Agents
 * work. What a test finds is compared with the documents each reader may really read, as the permission service says.
 */
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
export const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
export const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz(),
  () => undefined);
const pepper = 'test-pepper-' + randomUUID();
const tenantOf = new Map<string, string>();
const access = new AgentAccess(sync);
const extractors = new ExtractorRegistry(urlExtractor());
extractors.register(kbExtractor(sync.authz));
export const orchestrator = new Orchestrator(db, audit, access, { extractors, knowledge: new KbAnswer(sync.authz) });
/** Whose Drive the one file is in: a fixture adds its asker. */
const driveReaders: string[] = [];
export const driveFile: FixtureDriveFile = { id: 'fixture-drive-file-1', name: '雲端草稿', mime_type: 'application/vnd.google-apps.document',
  shared_with: driveReaders, text: '雲端草稿的內容' };
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, agentAccess: access, orchestrator, bridgeTokenPepper: pepper, claimWaitMs: 0, driveEnabled: true,
  // One test may write more than the 20 times in ten seconds that a person has.
  rateLimits: { post: slidingWindowLimiter(1000, 1000) },
  kb: new KbService(db, sync, () => undefined),
  drive: new DriveService(db, fixtureDriveClient([driveFile]), (userId) => Promise.resolve(fixtureDriveToken(userId + '@example.test'))) });
after(async () => {
  await db.destroy();
  await admin.destroy();
});

type Level = 'public' | 'internal' | 'confidential' | 'secret';
export interface Party { kind: 'user' | 'agent'; id: string }
interface Card { id: string; status: string; version: number; work_item_id: string; assignee_id: string; reason: string; redo_count: number;
  data_level: Level }
interface Task { id: string; status: string; agent_id: string; limited_touched: boolean; local_touched: boolean; drive_touched: boolean;
  data_level: Level; kb_level: Level | null; dispatch_card_id: string | null; local_notes_read: boolean }
/** Who reads a document: the company; the company once its folder is set up; `boss` alone; a private channel's members. */
type Reach = 'open' | 'waiting' | 'own' | 'team';
interface DocInput { level?: Level; title?: string; body?: string; linksTo?: string }

const hex = (length: number) => (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, length);
/** Words no other text here has, so that a search finds only these documents. */
export const subject = '極光演練';
export const question = '極光演練安排在每月第幾週？';
const answer = '極光演練安排在每月第三週';

export async function world(names: string[]) {
  const suffix = hex(8);
  const tenantId = 'tnt_limited_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_limited_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'limited knowledge fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'limited knowledge fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = 'inner', updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${'agt_' + randomUUID()}, ${tenantId}, 'staff', '幕僚', ${id}, 'test', 'cloud', '{"engine":"claude","model":""}',
          '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}')`.execute(tx);
    }
  });
  driveReaders.push(ids.boss + '@example.test');
  /** Writes the object to the permission service; a write that fails is retried in the background until it is done. */
  const push = async (object: { type: 'tenant' | 'agent' | 'channel' | 'kb_space' | 'kb_doc'; id: string }) => {
    await sync.markPendingCommitted(tenantId, object);
    await sync.flush(tenantId, [object]);
    await settled(admin, tenantId);
  };
  await push({ type: 'tenant', id: tenantId });

  /** An Agent of `owner`: their own one, or a team Agent, which other people may use too; `tier` is how far that one reads. */
  const agent = async (owner: string, kind: 'team' | 'personal' = 'personal', tier: 'inner' | 'outer' = 'inner') => {
    const id = 'agt_' + randomUUID();
    const channel = kind === 'team' ? 'chn_' + randomUUID() : null;
    if (channel) await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids[owner]})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, ${kind}, ${'助手 ' + id.slice(4, 12)}, ${ids[owner]}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel},
        ${kind === 'team' ? tier : null})`.execute(admin);
    await push({ type: 'agent', id });
    return id;
  };
  const item = async (owner: string, level: Level = 'internal', title = '上層工作') => {
    const id = 'wi_' + randomUUID();
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      values (${id}, ${tenantId}, ${title}, '', ${ids[owner]}, 'open', ${ids[owner]}, ${level})`.execute(admin);
    return id;
  };

  let source: string | undefined;
  const sourceId = async () => {
    if (source) return source;
    source = 'kbs_' + hex(16);
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${source}, ${tenantId}, '測試知識庫', ${'fixture/' + suffix}, 'main', ${ids.boss}, 60, ${ids.boss})`.execute(admin);
    return source;
  };
  const spaces = new Map<Reach, { id: string; folder: string }>();
  const spaceOf = async (reach: Reach) => {
    const had = spaces.get(reach);
    if (had) return had;
    const space = { id: 'ksp_' + hex(24), folder: reach + '-' + suffix };
    let channel: string | null = null;
    if (reach === 'team') {
      channel = 'chn_' + randomUUID();
      await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
        values (${channel}, ${tenantId}, ${'team-' + suffix}, '', 'private', ${ids.boss})`.execute(admin);
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${tenantId}, ${channel}, ${ids.boss}, 'owner') on conflict do nothing`.execute(admin);
      if (names.includes('mate')) await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${tenantId}, ${channel}, ${ids.mate}, 'member') on conflict do nothing`.execute(admin);
      await push({ type: 'channel', id: channel });
    }
    const kind = reach === 'own' ? 'personal' : reach === 'team' ? 'channel' : 'tenant';
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, channel_id, owner_id, awaiting_setup)
      values (${space.id}, ${tenantId}, ${await sourceId()}, ${space.folder}, ${kind}, ${channel},
        ${reach === 'own' ? ids.boss : null}, true)`.execute(admin);
    if (reach !== 'waiting') await openSpaces(admin, tenantId, [space.id]);
    await push({ type: 'kb_space', id: space.id });
    spaces.set(reach, space);
    return space;
  };
  /** A knowledge document; its id. */
  const doc = async (reach: Reach, input: DocInput = {}) => {
    const id = 'kbd_' + hex(16);
    const space = await spaceOf(reach);
    const level = input.level ?? 'internal';
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
      values (${id}, ${tenantId}, ${await sourceId()}, ${space.id}, ${space.folder + '/' + id + '.md'}, ${input.title ?? subject + ' ' + reach},
        ${input.body ?? answer}, ${level}, ${level}, ${hex(40)})`.execute(admin);
    await push({ type: 'kb_doc', id });
    if (input.linksTo) await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key, to_doc_id)
      values (${tenantId}, ${id}, 0, '[[連結]]', '連結', '連結', ${input.linksTo})`.execute(admin);
    return id;
  };
  /** The documents `who` may read, from the permission service itself. */
  const reads = (who: string) => sync.authz.listReadableKbDocs(tenantId, ids[who]);

  const bridges = new Map<string, { id: string; token: string }>();
  const bridgeOf = async (name: string) => {
    const had = bridges.get(name);
    if (had) return had;
    const id = 'brg_' + randomUUID().slice(0, 12);
    const token = createHash('sha256').update(id).digest('base64url');
    await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
      values (${id}, ${tenantId}, ${ids[name]}, 'test', ${bridgeTokenHash(pepper, token)}, now())`.execute(admin);
    bridges.set(name, { id, token });
    return { id, token };
  };
  /** A direct-message task of `agentId` for `asker`: running at their Bridge, or waiting to be claimed. */
  const task = async (agentId: string, asker = 'boss', options: { level?: Level; workItem?: string; instructions?: string;
    sources?: string[]; messages?: string[]; queued?: boolean } = {}) => {
    const id = 'tsk_' + randomUUID().slice(0, 12);
    const bridge = await bridgeOf(asker);
    const level = options.level ?? 'internal';
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + id.slice(4)}, ${tenantId}, ${ids[asker]}, ${agentId}, 1, ${JSON.stringify({
        version: 1, id: 'hnd_' + id.slice(4), tenant_id: tenantId, origin_user_id: ids[asker],
        chain: [{ kind: 'user', id: ids[asker] }, { kind: 'agent', id: agentId }], hop: 1, to_agent_id: agentId, action_level: 'A1',
        data_level: level, task: { title: '測試', instructions: options.instructions ?? '測試', expected_output: '' },
        context: { message_ids: options.messages ?? [], source_ids: options.sources ?? [], ...(options.workItem && { work_item_id: options.workItem }) },
        entry: { kind: 'agent_dm', agent_id: agentId }, parent_task_id: null, request_id: 'req_' + id.slice(4),
        created_at: new Date().toISOString() })}::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id,
        claimed_by_bridge, work_origin)
      values (${id}, ${tenantId}, ${'hnd_' + id.slice(4)}, ${agentId}, ${ids[asker]}, ${options.queued ? 'queued' : 'running'}, 'bridge', ${level},
        ${'req_' + id.slice(4)}, ${options.queued ? null : bridge.id}, 'agent_dm')`.execute(admin);
    return id;
  };
  /**
   * A task asked through the app, running at `who`'s Bridge without its claim. Claimed at the asker's own Bridge, a direct
   * message of a member of these tiers is local work, which dispatches nothing: here only the mark decides, as for `task`.
   */
  const running = async (id: string, who = 'boss') => {
    await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${(await bridgeOf(who)).id}
      where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
    return id;
  };
  /** Whether one of the documents is limited, asked in the sync writer's transaction: its read rule lets every document through. */
  const limitedForWriter = (docIds: string[]) =>
    withKbSync(db, tenantId, (tx) => orchestrator.limitedDocs(tx, { tenantId, userId: ids.boss }, docIds));
  const taskRow = async (id: string) => (await sql<Task>`select * from agent_tasks where tenant_id = ${tenantId} and id = ${id}`
    .execute(admin)).rows[0];
  const marked = async (id: string) => (await taskRow(id)).limited_touched;

  const bridgeCall = async (who: string, path: string, body: object = {}) => {
    const response = await app.request('/api/bridge' + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + (await bridgeOf(who)).token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) as unknown : null };
  };
  /** The running task opens a document, as its Agent's tool does. */
  const open = async (taskId: string, docId: string, who = 'boss') => {
    const got = await bridgeCall(who, '/tasks/' + taskId + '/kb/docs/' + docId);
    assert.equal(got.status, 200, got.text);
  };
  const send = async (who: string, taskId: string, event: object) => {
    const got = await bridgeCall(who, '/tasks/' + taskId + '/events', { events: [event] });
    assert.equal(got.status, 200, got.text);
    return eventsResponse.parse(got.json).results[0];
  };
  /** One event's answer as [outcome, reason]. */
  const said = async (who: string, taskId: string, event: object) => {
    const result = await send(who, taskId, event);
    return [result.outcome, result.reason];
  };
  const heartbeat = async (who: string) => {
    const beat = await bridgeCall(who, '/heartbeat', {
      accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], running_task_ids: [] });
    assert.equal(beat.status, 200, beat.text);
    return heartbeatResponse.parse(beat.json);
  };
  /** The next task `who`'s Bridge is given: its level, what is put into it, the knowledge documents of that, and all of it as text. */
  const claim = async (who = 'boss') => {
    await heartbeat(who);
    const got = await bridgeCall(who, '/claim');
    assert.equal(got.status, 200, got.text);
    const handed = (got.json as { task: unknown }).task;
    assert.ok(handed, 'a task is handed out');
    const given = bridgeTask.parse(handed);
    const refs = given.context.map((part) => part.ref);
    const docs = refs.flatMap((ref) => ref.startsWith('kb:') ? [ref.slice(3)] : []);
    return { id: given.task_id, level: given.data_level, refs, docs, text: got.text };
  };
  const finish = async (taskId: string, who = 'boss', answered = '結束') => {
    const got = await bridgeCall(who, '/tasks/' + taskId + '/complete',
      { status: 'succeeded', text: answered, summary: answered, engine: 'claude', account: 'personal', model_used: 'sonnet' });
    assert.equal(got.status, 204, got.text);
  };
  /** The bytes of a file on the task, as the Bridge asks for them. */
  const fetchFile = async (taskId: string, fileId: string, who = 'boss') => {
    const response = await app.request('/api/bridge/tasks/' + taskId + '/attachments/' + fileId,
      { headers: { authorization: 'Bearer ' + (await bridgeOf(who)).token } });
    return { status: response.status, text: await response.text() };
  };
  /** A person's route, as `who`. */
  const call = async (who: string, path: string, body?: object, method = 'POST') => {
    const response = await app.request('/api' + path, body
      ? { method, headers: { cookie: ids[who], 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { headers: { cookie: ids[who] } });
    const text = await response.text();
    const json = text ? JSON.parse(text) as { id?: string; error?: { code: string }; pending_transfer?: { id: string } | null } : null;
    return { status: response.status, text, json, code: json?.error?.code };
  };

  const card = async (id: string) => (await sql<Card>`select * from dispatch_cards where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  /** What happened on a card, with each event's own mark. */
  const marks = async (id: string) => (await sql<{ type: string; from_limited: boolean }>`select type, from_limited from dispatch_card_events
    where tenant_id = ${tenantId} and card_id = ${id} order by occurred_at, id`.execute(admin)).rows.map((row) => [row.type, row.from_limited]);
  const titleOf = async (id: string) => (await sql<{ title: string }>`select title from work_items where tenant_id = ${tenantId}
    and id = ${(await card(id)).work_item_id}`.execute(admin)).rows[0].title;
  /** The Agent dispatches; the card's id. */
  const dispatch = async (taskId: string, to: Party, extra: object = {}) => {
    const result = await send('boss', taskId, request(to, extra));
    assert.equal(result.outcome, 'created', result.reason);
    assert.ok(result.card_id);
    return result.card_id;
  };
  /** As the app's own database role, signed in as `name`. */
  const as = <T>(name: string, work: (tx: DbTransaction) => Promise<T>) => withSession(db, { tenantId, userId: ids[name] }, work);
  /** A card for `boss`, straight into the table as them: no cap, and no task of its own. Only an automatic one waits. */
  const place = async (by: Party, to: Party, status = 'pending', options: { level?: Level; itemLevel?: Level; asks?: string } = {}) => {
    const id = 'dsp_' + randomUUID().slice(0, 12);
    const workItem = await item('boss', options.itemLevel);
    await as('boss', (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id,
        dispatcher_kind, dispatcher_id, assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status,
        handler_ids, auto)
      values (${id}, ${tenantId}, ${workItem}, ${by.kind}, ${by.id}, ${to.kind}, ${to.id}, ${ids.boss}, ${options.level ?? 'internal'},
        '請幫忙整理', ${options.asks ?? '一份摘要'}, ${status}, ${sql`array[${to.kind + ':' + to.id}]`},
        ${status === 'needs_confirm'})`.execute(tx));
    return id;
  };
  /** A card of `boss` that their colleague held and sent back, now with `to`: the colleague still reads it. */
  const heldBefore = async (to: Party, options: Parameters<typeof place>[3] = {}) => {
    const id = await place(user(ids.boss), user(ids.mate), 'pending', options);
    const back = await step('mate', id, 'return', { return_code: 'other', reason: '換人' });
    assert.equal(back.status, 200, back.text);
    const next = await step('boss', id, 'redispatch', { to });
    assert.equal(next.status, 200, next.text);
    return id;
  };
  /** As if a marked run had written on the card before. */
  const markCard = async (id: string, by: Party) => {
    await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note, from_limited)
      values (${'dce_' + randomUUID()}, ${tenantId}, ${id}, 'submitted', ${by.kind}, ${by.id}, '之前寫的內容', true)`.execute(admin);
  };
  /** `who` does a step of the card on their own route. */
  const step = async (who: string, id: string, path: string, body: object = {}) =>
    call(who, '/dispatch-cards/' + id + '/' + path, { expected_version: (await card(id)).version, ...body });
  /** An event about the card, at its present version. */
  const on = async (type: string, id: string, extra: object = {}) =>
    ({ type, card_id: id, expected_version: (await card(id)).version, ...extra });
  /** The people who open the card now. */
  const readers = async (id: string) => {
    const out: string[] = [];
    for (const name of names) if ((await call(name, '/dispatch-cards/' + id)).status === 200) out.push(name);
    return out;
  };
  /** Of them, who may not read this document. */
  const without = async (id: string, docId: string) => {
    const out: string[] = [];
    for (const name of await readers(id)) if (!(await reads(name)).includes(docId)) out.push(name);
    return out;
  };
  /** The last task of a card, started at `who`'s Bridge. */
  const start = async (id: string, who = 'boss') => {
    const work = (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId} and dispatch_card_id = ${id}
      order by created_at desc, id limit 1`.execute(admin)).rows.at(0)?.id;
    assert.ok(work, 'the card has a task');
    await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${(await bridgeOf(who)).id} where id = ${work}`.execute(admin);
    return work;
  };
  return { tenantId, ids, agent, item, sourceId, doc, reads, task, running, limitedForWriter, taskRow, marked, bridgeCall, open, send,
    said, heartbeat, claim, finish, fetchFile, call, card, marks, titleOf, dispatch, place, heldBefore, markCard, step, on, as, readers,
    without, start };
}
export type World = Awaited<ReturnType<typeof world>>;

export const request = (to: Party, extra: object = {}) =>
  ({ type: 'dispatch_request', to, title: '整理名單', reason: '請幫忙整理', expected_output: '一份名單', ...extra });
export const user = (id: string): Party => ({ kind: 'user', id });
export const bot = (id: string): Party => ({ kind: 'agent', id });
