import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { RawNode, sql, ValueNode } from 'kysely';
import type { KyselyPlugin } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentDetail, agentList } from '@brain-ripple/contracts/agents';
import { channelRecord, chatApiError } from '@brain-ripple/contracts/chat';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import {
  agentFolderList, agentFolderMax, agentFolderRecord, agentFolderRefusal, agentFolderRefusalMessages, defaultFolderNames,
  defaultPinned, sidebarApiPaths, sidebarPrefs, systemFolderNames,
} from '@brain-ripple/contracts/sidebar';
import { z } from 'zod';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { memoryAuthz, withTimeout } from '../src/authz.ts';
import { fgaTestOptions, settled, TestAuthzSync } from './fga-test.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { folderNameKey } from '../src/sidebar.ts';
import { joinAsFixture } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to verify database roles');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
const people = {
  alice: { id: 'usr_sb_alice_' + run, role: 'admin', tier: 'core' },
  bob: { id: 'usr_sb_bob_' + run, role: 'member', tier: 'inner' },
  carol: { id: 'usr_sb_carol_' + run, role: 'member', tier: 'inner' },
  dave: { id: 'usr_sb_dave_' + run, role: 'member', tier: 'inner' },
  erin: { id: 'usr_sb_erin_' + run, role: 'member', tier: 'inner' },
  frank: { id: 'usr_sb_frank_' + run, role: 'admin', tier: 'core' },
  gina: { id: 'usr_sb_gina_' + run, role: 'member', tier: 'inner' },
  hank: { id: 'usr_sb_hank_' + run, role: 'member', tier: 'inner' },
  ivan: { id: 'usr_sb_ivan_' + run, role: 'member', tier: 'inner' },
  judy: { id: 'usr_sb_judy_' + run, role: 'member', tier: 'inner' },
  kate: { id: 'usr_sb_kate_' + run, role: 'member', tier: 'inner' },
  liam: { id: 'usr_sb_liam_' + run, role: 'member', tier: 'inner' },
  mona: { id: 'usr_sb_mona_' + run, role: 'member', tier: 'inner' },
} as const;
type Who = keyof typeof people;

const openFgaUrl = process.env.OPENFGA_TEST_URL;
const fga = openFgaUrl ? openFgaAuthz({ apiUrl: openFgaUrl, ...fgaTestOptions }) : memoryAuthz();
const sync = new TestAuthzSync(db, withTimeout(fga, openFgaUrl ? 2500 : 1000), () => undefined);
const access = new AgentAccess(sync);
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const resolveSession = (request: Request): Promise<DbSession | null> => {
  const userId = /(?:^|;\s*)sb_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(userId && Object.values(people).some((person) => person.id === userId) ? { tenantId, userId } : null);
};
const app = createApp(db, resolveSession, audit, {
  agentAccess: access, rateLimits: relaxed(), bridgeTokenPepper: 'sidebar-pepper-' + run, claimWaitMs: 300,
});
let server: Server;
let base = '';

// Everything the server writes to the console while this file runs: no folder name may appear in it.
const logged: string[] = [];
const consoleError = console.error;
const consoleLog = console.log;
const consoleWarn = console.warn;
const capture = (original: (...args: unknown[]) => void) => (...args: unknown[]) => {
  logged.push(args.map((arg) => arg instanceof Error ? arg.message + ' ' + (arg.stack ?? '') : typeof arg === 'string' ? arg
    : JSON.stringify(arg)).join(' '));
  original(...args);
};
/** Every folder name used here carries this marker. */
const marker = '資料夾記號' + run;

before(async () => {
  console.error = capture(consoleError);
  console.log = capture(consoleLog);
  console.warn = capture(consoleWarn);
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, person] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: person.id, name, email: person.id + '@example.test', emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, person.id, person.tier);
    }
  });
  for (const person of Object.values(people)) {
    await withSession(db, { tenantId, userId: person.id }, (tx) => sql`select br_create_staff(${tenantId}, ${person.id})`.execute(tx));
  }
  await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
});

after(async () => {
  console.error = consoleError;
  console.log = consoleLog;
  console.warn = consoleWarn;
  await new Promise((resolve) => { server.close(resolve); });
  await db.destroy();
  await admin.destroy();
});

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch('http://' + base + path, {
    method,
    headers: { cookie: 'sb_user=' + people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
}

async function expectError(promise: ReturnType<typeof call>, status: number, code: string) {
  const { status: actual, json, text } = await promise;
  assert.equal(actual, status, text);
  assert.equal(chatApiError.parse(json).error.code, code);
  assert.ok(!text.includes(marker), 'no folder name in an error body');
}

const refusalBody = z.strictObject({
  error: z.strictObject({ code: agentFolderRefusal, message: z.string(), retryable: z.literal(false) }),
});
async function expectRefusal(promise: ReturnType<typeof call>, code: z.infer<typeof agentFolderRefusal>) {
  const { status, json, text } = await promise;
  assert.equal(status, code === 'stale_order' ? 409 : 400, text);
  const parsed = refusalBody.parse(json);
  assert.equal(parsed.error.code, code);
  assert.equal(parsed.error.message, agentFolderRefusalMessages[code], 'the fixed message only');
}

const folderName = (label: string) => (label + marker).slice(0, 40);
const listOf = async (who: Who) => {
  const { status, json, text } = await call(who, sidebarApiPaths.folders);
  assert.equal(status, 200, text);
  return agentFolderList.parse(json).items;
};
const systemOf = async (who: Who, system: 'pinned' | 'archived') => {
  const folder = (await listOf(who)).find((item) => item.system === system);
  assert.ok(folder);
  return folder;
};
async function createFolder(who: Who, name: string) {
  const { status, json, text } = await call(who, sidebarApiPaths.folders, { name });
  assert.equal(status, 201, text);
  return agentFolderRecord.parse(json);
}
const file = (who: Who, agentId: string, folderId: string) => call(who, sidebarApiPaths.file(agentId), { folder_id: folderId }, 'PUT');
async function filed(who: Who, agentId: string, folderId: string) {
  const { status, json, text } = await file(who, agentId, folderId);
  assert.equal(status, 200, text);
  return agentFolderList.parse(json).items;
}
async function personalAgent(who: Who) {
  const { status, json, text } = await call(who, '/api/agents', {
    kind: 'personal', name: ('個人' + run + randomUUID().slice(0, 6)).slice(0, 60), system_prompt: '你是測試 Agent。',
    runtime: 'bridge', model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '測試用', skills: [], examples: [] },
  });
  assert.equal(status, 201, text);
  return agentDetail.parse(json);
}
async function teamAgent(who: Who) {
  const room = await call(who, '/api/channels', { name: 'room-' + run + randomUUID().slice(0, 6), visibility: 'public', member_ids: [] });
  assert.equal(room.status, 201, room.text);
  const { status, json, text } = await call(who, '/api/agents', {
    kind: 'team', name: ('公司' + run + randomUUID().slice(0, 6)).slice(0, 60), system_prompt: '你是測試 Agent。',
    runtime: 'bridge', model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '測試用', skills: [], examples: [] }, home_channel_id: channelRecord.parse(room.json).id, position: 'outer',
  });
  assert.equal(status, 201, text);
  await settled(admin, tenantId);
  return agentDetail.parse(json);
}
async function staffOf(who: Who) {
  const staff = agentList.parse((await call(who, '/api/agents?kind=staff')).json).items[0];
  assert.ok(staff);
  return staff;
}
/** Rows of a person in the four tables, read past RLS. */
async function rowsOf(userId: string) {
  const count = async (table: 'sidebar_prefs' | 'agent_folders' | 'agent_folder_items' | 'agent_read_positions') =>
    Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(table)} where tenant_id = ${tenantId}
      and user_id = ${userId}`.execute(admin)).rows[0]?.n);
  return {
    prefs: await count('sidebar_prefs'), folders: await count('agent_folders'), items: await count('agent_folder_items'),
    reads: await count('agent_read_positions'),
  };
}

// ---- Pinned categories -------------------------------------------------------------------------------------------

void test('pinned categories: the default until saved, then the saved order; last write wins; unknown ones dropped', async () => {
  const fresh = sidebarPrefs.parse((await call('alice', sidebarApiPaths.prefs)).json);
  assert.deepEqual(fresh, { pinned: [...defaultPinned], updated_at: null });

  const saved = await call('alice', sidebarApiPaths.prefs, { pinned: ['files', 'home', 'usage'] }, 'PUT');
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(sidebarPrefs.parse(saved.json).pinned, ['files', 'home', 'usage']);
  const again = await call('alice', sidebarApiPaths.prefs, { pinned: [] }, 'PUT');
  assert.deepEqual(sidebarPrefs.parse(again.json).pinned, [], 'everything may go under 更多');
  const read = sidebarPrefs.parse((await call('alice', sidebarApiPaths.prefs)).json);
  assert.deepEqual(read.pinned, []);
  assert.ok(read.updated_at);
  // Another person still has the default.
  assert.deepEqual(sidebarPrefs.parse((await call('bob', sidebarApiPaths.prefs)).json).pinned, [...defaultPinned]);

  for (const pinned of [['home', 'home'], ['more'], ['dashboard']]) {
    await expectError(call('alice', sidebarApiPaths.prefs, { pinned }, 'PUT'), 400, 'BAD_REQUEST');
  }
  const moved = await call('carol', sidebarApiPaths.prefs, { pinned: ['chat', 'home'], only_if_unsaved: true }, 'PUT');
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(sidebarPrefs.parse(moved.json).pinned, ['chat', 'home']);
  await expectError(call('carol', sidebarApiPaths.prefs, { pinned: ['files'], only_if_unsaved: true }, 'PUT'), 409, 'CONFLICT');
  assert.deepEqual(sidebarPrefs.parse((await call('carol', sidebarApiPaths.prefs)).json).pinned, ['chat', 'home']);
  const racing = await Promise.all([0, 1].map((index) =>
    call('dave', sidebarApiPaths.prefs, { pinned: index === 0 ? ['work'] : ['files'], only_if_unsaved: true }, 'PUT')));
  assert.deepEqual(racing.map((response) => response.status).sort(), [200, 409]);
  const won = racing.find((response) => response.status === 200);
  assert.deepEqual(sidebarPrefs.parse((await call('dave', sidebarApiPaths.prefs)).json).pinned, sidebarPrefs.parse(won?.json).pinned);
  await expectError(call('carol', sidebarApiPaths.prefs, { pinned: ['files'], only_if_unsaved: false }, 'PUT'), 400, 'BAD_REQUEST');

  // A category that was removed after it was saved is dropped on read.
  await sql`update sidebar_prefs set pinned = array['retired', 'chat'] where tenant_id = ${tenantId}
    and user_id = ${people.alice.id}`.execute(admin);
  assert.deepEqual(sidebarPrefs.parse((await call('alice', sidebarApiPaths.prefs)).json).pinned, ['chat']);
});

// ---- Folders ----------------------------------------------------------------------------------------------------

void test('folders: 置頂 and 封存 always there and fixed; names unique after NFKC and case; rename, reorder, delete', async () => {
  const first = await listOf('bob');
  assert.deepEqual(first.map((folder) => [folder.system, folder.name, folder.position, folder.agent_ids]),
    [['pinned', systemFolderNames.pinned, 0, []], ['archived', systemFolderNames.archived, 1, []],
      [null, defaultFolderNames.personal, 2, []], [null, defaultFolderNames.team, 3, []]]);
  assert.deepEqual(await listOf('bob'), first, 'reading twice adds nothing');

  const work = await createFolder('bob', folderName('ＡＢ專案'));
  assert.deepEqual([work.position, work.system, work.agent_ids], [4, null, []]);
  // Full-width and case variants are the same name; 置頂 and 封存 are taken.
  await expectRefusal(call('bob', sidebarApiPaths.folders, { name: folderName('ab專案') }), 'name_taken');
  await expectRefusal(call('bob', sidebarApiPaths.folders, { name: '置頂' }), 'name_taken');
  await expectRefusal(call('bob', sidebarApiPaths.folders, { name: ' 封存 ' }), 'name_taken');
  // Another person may use the same name.
  await createFolder('carol', folderName('ＡＢ專案'));
  // Bad names: a bare 400 that never quotes them.
  for (const name of ['', '   ', 'x'.repeat(41), marker + '\u200b乙', '\u202e' + marker, marker + '\n乙']) {
    await expectError(call('bob', sidebarApiPaths.folders, { name }), 400, 'BAD_REQUEST');
  }

  // Emoji sequences are names (U+200D, U+FE0F); the joiners do not make a new name, so 「置\u200d頂」 is 置頂.
  const emoji = await createFolder('bob', '👨\u200d💻' + marker);
  assert.equal(emoji.name, '👨\u200d💻' + marker);
  assert.equal((await createFolder('bob', '❤\ufe0f' + marker)).name, '❤\ufe0f' + marker);
  await expectRefusal(call('bob', sidebarApiPaths.folders, { name: '置\u200d頂' }), 'name_taken');
  await expectRefusal(call('bob', sidebarApiPaths.folders, { name: '👨💻' + marker }), 'name_taken');
  for (const name of ['置\ufe00頂', '置\u034f頂', '置\u3164頂', '置\u{e0100}頂']) {
    await expectRefusal(call('bob', sidebarApiPaths.folders, { name }), 'name_taken');
  }
  const accented = await createFolder('bob', '\u00e9' + marker);
  await expectRefusal(call('bob', sidebarApiPaths.folders, { name: 'e\u200d\u0301' + marker }), 'name_taken');
  await expectRefusal(call('bob', sidebarApiPaths.folders, { name: 'e\u0301' + marker }), 'name_taken');
  assert.equal((await call('bob', sidebarApiPaths.folder(accented.id), undefined, 'DELETE')).status, 204);
  // Other format characters stay out, the direction marks above all.
  for (const mark of ['\u202a', '\u202d', '\u202e', '\u2066', '\u2069']) {
    await expectError(call('bob', sidebarApiPaths.folders, { name: marker + mark + '乙' }), 400, 'BAD_REQUEST');
  }
  // NFKC can make one character 18 (U+FDFA): every name the contract accepts is stored, created or renamed.
  const long = await createFolder('bob', 'ﷺ'.repeat(10));
  assert.equal(long.name, 'ﷺ'.repeat(10));
  assert.equal((await call('bob', sidebarApiPaths.folder(long.id), { name: 'ﷺ'.repeat(40) }, 'PATCH')).status, 200);
  await expectRefusal(call('bob', sidebarApiPaths.folders, { name: 'ﷺ'.repeat(40) }), 'name_taken');
  for (const id of [emoji.id, long.id]) assert.equal((await call('bob', sidebarApiPaths.folder(id), undefined, 'DELETE')).status, 204);
  const hearts = (await listOf('bob')).find((folder) => folder.name === '❤\ufe0f' + marker);
  assert.ok(hearts);
  assert.equal((await call('bob', sidebarApiPaths.folder(hearts.id), undefined, 'DELETE')).status, 204);

  const other = await createFolder('bob', folderName('客戶'));
  const renamed = await call('bob', sidebarApiPaths.folder(other.id), { name: folderName('客戶二') }, 'PATCH');
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(agentFolderRecord.parse(renamed.json).name, folderName('客戶二'));
  await expectRefusal(call('bob', sidebarApiPaths.folder(other.id), { name: folderName('ab專案') }, 'PATCH'), 'name_taken');
  // Renaming to its own name in another case is fine.
  assert.equal((await call('bob', sidebarApiPaths.folder(work.id), { name: folderName('ab專案') }, 'PATCH')).status, 200);
  const pinned = await systemOf('bob', 'pinned');
  await expectRefusal(call('bob', sidebarApiPaths.folder(pinned.id), { name: folderName('改名') }, 'PATCH'), 'system_folder');
  await expectRefusal(call('bob', sidebarApiPaths.folder(pinned.id), undefined, 'DELETE'), 'system_folder');

  // Reorder: exactly every folder once, else 409 stale_order and nothing moves.
  const ids = (await listOf('bob')).map((folder) => folder.id);
  const reversed = [...ids].reverse();
  const reordered = await call('bob', sidebarApiPaths.folderOrder, { folder_ids: reversed }, 'PUT');
  assert.equal(reordered.status, 200, reordered.text);
  assert.deepEqual(agentFolderList.parse(reordered.json).items.map((folder) => [folder.id, folder.position]),
    reversed.map((id, position) => [id, position]));
  await expectRefusal(call('bob', sidebarApiPaths.folderOrder, { folder_ids: ids.slice(1) }, 'PUT'), 'stale_order');
  await expectRefusal(call('bob', sidebarApiPaths.folderOrder, { folder_ids: [...ids.slice(1), 'afd_' + run] }, 'PUT'), 'stale_order');
  const carolsFolders = (await listOf('carol')).map((folder) => folder.id);
  await expectRefusal(call('bob', sidebarApiPaths.folderOrder, { folder_ids: [...ids.slice(1), carolsFolders[0]] }, 'PUT'),
    'stale_order');
  assert.deepEqual((await listOf('bob')).map((folder) => folder.id), reversed);

  // Deleting a folder puts its agents back in no folder.
  const mine = await personalAgent('bob');
  assert.deepEqual((await filed('bob', mine.id, other.id)).find((folder) => folder.id === other.id)?.agent_ids, [mine.id]);
  assert.equal((await call('bob', sidebarApiPaths.folder(other.id), undefined, 'DELETE')).status, 204);
  const left = await listOf('bob');
  assert.ok(!left.some((folder) => folder.id === other.id));
  assert.ok(!left.some((folder) => folder.agent_ids.includes(mine.id)), 'the agent is in no folder now');
  assert.equal((await rowsOf(people.bob.id)).items, 0);
});

void test(`at most ${String(agentFolderMax)} folders of one's own (置頂 and 封存 not counted; the two defaults are)`, async () => {
  for (let index = 0; index < agentFolderMax - 2; index += 1) await createFolder('erin', folderName('上限' + String(index) + '-'));
  await expectRefusal(call('erin', sidebarApiPaths.folders, { name: folderName('一個太多') }), 'too_many');
  assert.equal((await listOf('erin')).length, agentFolderMax + 2);
  const order = await call('erin', sidebarApiPaths.folderOrder, { folder_ids: (await listOf('erin')).map((folder) => folder.id) }, 'PUT');
  assert.equal(order.status, 200, order.text);
});


void test('the first list makes 個人 Agent and 公司 Agent once, with the agents usable then; never again', async () => {
  const mine = await personalAgent('frank');
  const company = await teamAgent('frank');
  const staff = await staffOf('frank');
  // Two first requests at once: one makes the folders, the other waits on 置頂 and makes nothing.
  const [one, two] = await Promise.all([listOf('frank'), listOf('frank')]);
  assert.deepEqual(one, two);
  assert.deepEqual(one.map((folder) => [folder.system, folder.name, folder.position]),
    [['pinned', systemFolderNames.pinned, 0], ['archived', systemFolderNames.archived, 1],
      [null, defaultFolderNames.personal, 2], [null, defaultFolderNames.team, 3]]);
  const personal = one.find((folder) => folder.name === defaultFolderNames.personal);
  const team = one.find((folder) => folder.name === defaultFolderNames.team);
  assert.ok(personal && team);
  assert.deepEqual(personal.agent_ids, [mine.id], 'own personal agents only, never the 幕僚');
  assert.ok(team.agent_ids.includes(company.id));
  // Exactly the company agents frank can use now.
  const usable = agentList.parse((await call('frank', '/api/agents?kind=team')).json).items.map((agent) => agent.id);
  assert.deepEqual([...team.agent_ids].sort(), [...usable].sort());
  assert.ok(!one.some((folder) => folder.agent_ids.includes(staff.id)));
  assert.equal((await rowsOf(people.frank.id)).folders, 4);

  // They are folders of frank's own: emptied, renamed or deleted, they never come back.
  assert.equal((await call('frank', sidebarApiPaths.file(mine.id), undefined, 'DELETE')).status, 204);
  assert.equal((await call('frank', sidebarApiPaths.folder(team.id), undefined, 'DELETE')).status, 204);
  assert.equal((await call('frank', sidebarApiPaths.folder(personal.id), { name: folderName('改過') }, 'PATCH')).status, 200);
  const later = await personalAgent('frank');
  const afterwards = await listOf('frank');
  assert.deepEqual(afterwards.map((folder) => folder.name),
    [systemFolderNames.pinned, systemFolderNames.archived, folderName('改過')]);
  assert.ok(!afterwards.some((folder) => folder.agent_ids.includes(mine.id) || folder.agent_ids.includes(later.id)),
    'a later agent and an unfiled one stay in no folder');
});

/**
 * Two first requests of one person, in an order that does not depend on timing. `first` stops inside its first folder
 * INSERT: past the ON CONFLICT check, before the row is in the name index. (The plugin gives that row the id of a row
 * that `holder` has inserted and not committed, so PostgreSQL waits for `holder` at the primary key, which it fills
 * before the name index.) Then `second` runs until it is answered or waits for `first`; then `holder` rolls back.
 */
async function firstRequestsAtOnce(who: Who, first: { path: string; body?: object }, second: () => ReturnType<typeof call>) {
  const heldId = 'afd_' + randomUUID();
  let stopped = false;
  const sameId: KyselyPlugin = {
    transformQuery: ({ node }) => {
      if (stopped || !RawNode.is(node) || !node.sqlFragments[0]?.startsWith('insert into agent_folders ')) return node;
      stopped = true;
      return { ...node, parameters: [ValueNode.create(heldId), ...node.parameters.slice(1)] };
    },
    transformResult: ({ result }) => Promise.resolve(result),
  };
  const stopping = createApp(db.withPlugin(sameId), resolveSession, audit, {
    agentAccess: access, rateLimits: relaxed(), bridgeTokenPepper: 'sidebar-pepper-' + run, claimWaitMs: 300,
  });
  const waiting = async (event: 'transactionid' | 'advisory') => (await sql`select 1 from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock' and wait_event = ${event}
      and query like ${event === 'advisory' ? '%pg_advisory_xact_lock%' : 'insert into agent_folders %'}`.execute(admin)).rows.length > 0;
  const until = async (what: string, done: () => boolean | Promise<boolean>) => {
    const started = Date.now();
    while (!await done()) {
      assert.ok(Date.now() - started < 10_000, 'never happened: ' + what);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const holder = await admin.startTransaction().execute();
  let one: Promise<Response> | undefined;
  let two: ReturnType<typeof call> | undefined;
  try {
    await sql`insert into agent_folders (id, tenant_id, user_id, name, name_key, position)
      values (${heldId}, ${tenantId}, ${people.alice.id}, ${folderName('占位')}, ${folderNameKey(folderName('占位'))}, 99)`.execute(holder);
    one = Promise.resolve(stopping.request(first.path, {
      method: first.body ? 'PUT' : 'GET', headers: { cookie: 'sb_user=' + people[who].id, 'content-type': 'application/json' },
      ...(first.body ? { body: JSON.stringify(first.body) } : {}),
    }));
    await until('the first request waits inside its INSERT', () => waiting('transactionid'));
    let answered = false;
    two = second().finally(() => { answered = true; });
    await until('the second request is answered or waits for the first', async () => answered || await waiting('advisory'));
  } finally {
    await holder.rollback().execute();
    await Promise.allSettled([one, two]);
  }
  const response = await one;
  const text = await response.text();
  return [{ status: response.status, json: JSON.parse(text) as unknown, text }, await two] as const;
}
const firstFolders = [['pinned', systemFolderNames.pinned, 0], ['archived', systemFolderNames.archived, 1],
  [null, defaultFolderNames.personal, 2], [null, defaultFolderNames.team, 3]];
const shape = (items: z.infer<typeof agentFolderList>['items']) => items.map((folder) => [folder.system, folder.name, folder.position]);

void test('two first lists at once both answer with the same folders, made once', async () => {
  const [one, two] = await firstRequestsAtOnce('kate', { path: sidebarApiPaths.folders }, () => call('kate', sidebarApiPaths.folders));
  assert.deepEqual([one.status, two.status], [200, 200], one.text + two.text);
  assert.deepEqual(one.json, two.json);
  assert.deepEqual(shape(agentFolderList.parse(one.json).items), firstFolders);
  assert.equal((await rowsOf(people.kate.id)).folders, 4);
});

void test('a first list and a first new folder at once both succeed', async () => {
  const [one, two] = await firstRequestsAtOnce('liam', { path: sidebarApiPaths.folders },
    () => call('liam', sidebarApiPaths.folders, { name: folderName('第一個') }));
  assert.deepEqual([one.status, two.status], [200, 201], one.text + two.text);
  assert.deepEqual(shape(agentFolderList.parse(one.json).items), firstFolders);
  assert.deepEqual(shape(await listOf('liam')), [...firstFolders, [null, folderName('第一個'), 4]]);
});

void test('filing an agent as the first request, at once with a first list: the missing folder is a 404, the list is whole', async () => {
  const agent = await personalAgent('mona');
  const [one, two] = await firstRequestsAtOnce('mona',
    { path: sidebarApiPaths.file(agent.id), body: { folder_id: 'afd_' + randomUUID() } }, () => call('mona', sidebarApiPaths.folders));
  assert.deepEqual([one.status, two.status], [404, 200], one.text + two.text);
  assert.deepEqual(shape(agentFolderList.parse(two.json).items), firstFolders);
});

void test('marking a conversation read counts against the read limit, not the one for changing folders', async () => {
  const staff = await staffOf('frank');
  const limited = createApp(db, resolveSession, audit, {
    agentAccess: access, bridgeTokenPepper: 'sidebar-pepper-' + run, claimWaitMs: 300,
    rateLimits: { ...relaxed(), agent: slidingWindowLimiter(1, 60_000), read: slidingWindowLimiter(2, 60_000) },
  });
  const send = async (path: string, body: object) => (await limited.request(path, { method: 'POST', body: JSON.stringify(body),
    headers: { cookie: 'sb_user=' + people.frank.id, 'content-type': 'application/json' } })).status;
  const read = () => send(`/api/agent-conversations/${staff.id}/read`, {});
  assert.deepEqual([await read(), await read(), await read()], [200, 200, 429]);
  // Reading took nothing from the folder limit: its one change still goes through, the second does not.
  const add = (label: string) => send(sidebarApiPaths.folders, { name: folderName(label) });
  assert.deepEqual([await add('讀完再加一'), await add('讀完再加二')], [201, 429]);
});

/** Folders from before migration 145, as it left them (defaults_made false): 置頂, 封存, then `own`. Returns the ids. */
async function folderedBefore(who: Who, own: readonly string[]) {
  const rows = [['pinned', systemFolderNames.pinned], ['archived', systemFolderNames.archived],
    ...own.map((name) => [null, name] as const)] as const;
  const ids = rows.map(() => 'afd_' + randomUUID());
  for (const [position, [system, name]] of rows.entries()) {
    await sql`insert into agent_folders (id, tenant_id, user_id, name, name_key, system, position)
      values (${ids[position]}, ${tenantId}, ${people[who].id}, ${name}, ${folderNameKey(name)}, ${system}, ${position})`.execute(admin);
  }
  return ids;
}

void test('someone who already had 置頂 gets the default folders once; what they arranged stays', async () => {
  const [pinnedOne, filedOne, loose] = [await personalAgent('gina'), await personalAgent('gina'), await personalAgent('gina')];
  const [pinnedId, , ownId] = await folderedBefore('gina', [folderName('以前的')]);
  for (const [agentId, folderId] of [[pinnedOne.id, pinnedId], [filedOne.id, ownId]]) {
    await sql`insert into agent_folder_items (tenant_id, user_id, agent_id, folder_id)
      values (${tenantId}, ${people.gina.id}, ${agentId}, ${folderId})`.execute(admin);
  }
  // Two requests at once: one makes the folders, the other waits on 置頂 and makes nothing.
  const [one, two] = await Promise.all([listOf('gina'), listOf('gina')]);
  assert.deepEqual(one, two);
  assert.deepEqual(one.map((folder) => folder.name), [systemFolderNames.pinned, systemFolderNames.archived, folderName('以前的'),
    defaultFolderNames.personal, defaultFolderNames.team]);
  assert.deepEqual(one.filter((folder) => folder.name !== defaultFolderNames.team).map((folder) => folder.agent_ids),
    [[pinnedOne.id], [], [filedOne.id], [loose.id]]);
  for (const folder of one.slice(3)) {
    assert.equal((await call('gina', sidebarApiPaths.folder(folder.id), undefined, 'DELETE')).status, 204);
  }
  assert.deepEqual((await listOf('gina')).map((folder) => folder.name),
    [systemFolderNames.pinned, systemFolderNames.archived, folderName('以前的')], 'deleted ones never come back');
});

void test('a default folder whose name the person already uses is left alone', async () => {
  const agent = await personalAgent('hank');
  const [, , ownId] = await folderedBefore('hank', [defaultFolderNames.personal]);
  const items = await listOf('hank');
  assert.deepEqual(items.map((folder) => folder.name),
    [systemFolderNames.pinned, systemFolderNames.archived, defaultFolderNames.personal, defaultFolderNames.team]);
  assert.equal(items[2]?.id, ownId);
  assert.deepEqual(items[2]?.agent_ids, [], 'nothing is put in the folder they made themselves');
  assert.ok(!items.some((folder) => folder.agent_ids.includes(agent.id)));
});

void test('no default folders when both do not fit under the limit; the order can still be changed', async () => {
  for (const [who, before, after] of [['ivan', agentFolderMax - 2, agentFolderMax], ['judy', agentFolderMax - 1, agentFolderMax - 1]] as const) {
    await folderedBefore(who, Array.from({ length: before }, (_, index) => folderName('滿' + String(index) + '-')));
    const items = await listOf(who);
    assert.equal(items.filter((folder) => !folder.system).length, after, who);
    assert.equal(items.some((folder) => folder.name === defaultFolderNames.team), after > before, who);
    const order = await call(who, sidebarApiPaths.folderOrder, { folder_ids: items.map((folder) => folder.id).reverse() }, 'PUT');
    assert.equal(order.status, 200, order.text);
  }
  // Room later does not bring them back: judy's turn is used.
  for (const folder of (await listOf('judy')).filter((each) => !each.system).slice(0, 3)) {
    assert.equal((await call('judy', sidebarApiPaths.folder(folder.id), undefined, 'DELETE')).status, 204);
  }
  assert.equal((await listOf('judy')).filter((folder) => !folder.system).length, agentFolderMax - 4);
});

// ---- Filing agents ---------------------------------------------------------------------------------------------

void test('filing: 置頂 and 封存 take any visible agent; own folders any visible agent but the 幕僚; one folder at a time', async () => {
  const mine = await personalAgent('alice');
  const staff = await staffOf('alice');
  const pinned = await systemOf('alice', 'pinned');
  const archived = await systemOf('alice', 'archived');
  const own = await createFolder('alice', folderName('自己的'));

  // A 幕僚 (not a personal agent) may be pinned or archived, but not put in a folder of one's own.
  assert.deepEqual((await filed('alice', staff.id, pinned.id)).find((folder) => folder.id === pinned.id)?.agent_ids, [staff.id]);
  await expectRefusal(file('alice', staff.id, own.id), 'staff_folder');
  // Moving it to another folder takes it out of the first.
  const moved = await filed('alice', staff.id, archived.id);
  assert.deepEqual(moved.find((folder) => folder.id === pinned.id)?.agent_ids, []);
  assert.deepEqual(moved.find((folder) => folder.id === archived.id)?.agent_ids, [staff.id]);

  // The personal agent goes into the folder; most recently filed last.
  const second = await personalAgent('alice');
  await filed('alice', mine.id, own.id);
  const both = await filed('alice', second.id, own.id);
  assert.deepEqual(both.find((folder) => folder.id === own.id)?.agent_ids, [mine.id, second.id]);

  // Out of its folder; nothing to do is still 204.
  assert.equal((await call('alice', sidebarApiPaths.file(second.id), undefined, 'DELETE')).status, 204);
  assert.equal((await call('alice', sidebarApiPaths.file(second.id), undefined, 'DELETE')).status, 204);
  assert.equal((await call('alice', sidebarApiPaths.file('agt_missing_' + run), undefined, 'DELETE')).status, 204);
  assert.deepEqual((await listOf('alice')).find((folder) => folder.id === own.id)?.agent_ids, [mine.id]);

  const company = await teamAgent('alice');
  const withCompany = await filed('alice', company.id, own.id);
  assert.deepEqual(withCompany.find((folder) => folder.id === own.id)?.agent_ids, [mine.id, company.id]);
});

void test('a missing or hidden agent and a missing or foreign folder answer the same 404, before staff_folder', async () => {
  const bobsAgent = await personalAgent('bob');
  const bobsStaff = await staffOf('bob');
  const mine = await personalAgent('alice');
  const alicesOwn = await createFolder('alice', folderName('探測'));
  const alicesPinned = await systemOf('alice', 'pinned');
  const bobsOwn = await createFolder('bob', folderName('鮑伯的'));
  const bobsPinned = await systemOf('bob', 'pinned');
  const before = await rowsOf(people.alice.id);

  // Agents alice cannot see: the same 404 into 置頂 and into her own folder (never staff_folder, never 23503).
  for (const agentId of [bobsAgent.id, bobsStaff.id, 'agt_missing_' + run]) {
    await expectError(file('alice', agentId, alicesPinned.id), 404, 'NOT_FOUND');
    await expectError(file('alice', agentId, alicesOwn.id), 404, 'NOT_FOUND');
    // Even with someone else's folder the agent is checked first.
    await expectError(file('alice', agentId, bobsOwn.id), 404, 'NOT_FOUND');
  }
  // A visible agent into a folder that is not hers or does not exist: the same 404, also where staff_folder would
  // otherwise apply.
  const staff = await staffOf('alice');
  for (const folderId of [bobsOwn.id, bobsPinned.id, 'afd_missing_' + run]) {
    await expectError(file('alice', mine.id, folderId), 404, 'NOT_FOUND');
    await expectError(file('alice', staff.id, folderId), 404, 'NOT_FOUND');
  }
  // Another person's folder cannot be renamed, deleted or ordered.
  await expectError(call('alice', sidebarApiPaths.folder(bobsOwn.id), { name: folderName('搶') }, 'PATCH'), 404, 'NOT_FOUND');
  await expectError(call('alice', sidebarApiPaths.folder(bobsOwn.id), undefined, 'DELETE'), 404, 'NOT_FOUND');
  await expectError(call('alice', sidebarApiPaths.folder('afd_missing_' + run), undefined, 'DELETE'), 404, 'NOT_FOUND');
  assert.deepEqual(await rowsOf(people.alice.id), before, 'nothing changed');
  assert.ok((await listOf('bob')).some((folder) => folder.id === bobsOwn.id && folder.name === folderName('鮑伯的')));
});

void test('an agent that becomes hidden drops out of the list (its row stays); a deleted agent takes its rows along', async () => {
  const bobsAgent = await personalAgent('bob');
  const pinned = await systemOf('alice', 'pinned');
  // As if alice could once see it (no API path files a hidden agent).
  await sql`insert into agent_folder_items (tenant_id, user_id, agent_id, folder_id)
    values (${tenantId}, ${people.alice.id}, ${bobsAgent.id}, ${pinned.id})`.execute(admin);
  assert.ok(!(await listOf('alice')).some((folder) => folder.agent_ids.includes(bobsAgent.id)), 'filtered on read');
  const kept = await sql`select 1 from agent_folder_items where tenant_id = ${tenantId} and user_id = ${people.alice.id}
    and agent_id = ${bobsAgent.id}`.execute(admin);
  assert.equal(kept.rows.length, 1);

  const mine = await personalAgent('alice');
  await filed('alice', mine.id, pinned.id);
  // No API deletes an agent yet; the row going is what ON DELETE CASCADE answers to.
  await sql`delete from agents where tenant_id = ${tenantId} and id = ${mine.id}`.execute(admin);
  const gone = await sql`select 1 from agent_folder_items where tenant_id = ${tenantId} and agent_id = ${mine.id}`.execute(admin);
  assert.equal(gone.rows.length, 0);
});


void test('as the app role, nobody reads, adds or changes another person\'s rows', async () => {
  await call('bob', sidebarApiPaths.prefs, { pinned: ['chat'] }, 'PUT');
  const bobsFolder = await createFolder('bob', folderName('RLS'));
  const bobsAgent = await personalAgent('bob');
  await filed('bob', bobsAgent.id, bobsFolder.id);
  const carol = { tenantId, userId: people.carol.id };

  await withSession(db, carol, async (tx) => {
    for (const table of ['sidebar_prefs', 'agent_folders', 'agent_folder_items']) {
      const foreign = await sql`select 1 from ${sql.table(table)} where user_id = ${people.bob.id}`.execute(tx);
      assert.equal(foreign.rows.length, 0, table);
    }
    const changed = await sql`update agent_folders set name = 'x' where user_id = ${people.bob.id}`.execute(tx);
    assert.equal(Number(changed.numAffectedRows ?? 0), 0);
    const removed = await sql`delete from agent_folder_items where user_id = ${people.bob.id}`.execute(tx);
    assert.equal(Number(removed.numAffectedRows ?? 0), 0);
  });
  // Rows in another person's name are refused.
  await assert.rejects(withSession(db, carol, (tx) => sql`insert into sidebar_prefs (tenant_id, user_id, pinned)
    values (${tenantId}, ${people.bob.id}, array['home'])`.execute(tx)), /row-level security/);
  await assert.rejects(withSession(db, carol, (tx) => sql`insert into agent_folders (id, tenant_id, user_id, name, name_key, position)
    values (${'afd_rls_' + run}, ${tenantId}, ${people.bob.id}, 'x', 'x', 9)`.execute(tx)), /row-level security/);
  // Carol's own item cannot point at bob's folder: the FK carries user_id (and RLS hides the folder anyway).
  const carols = await personalAgent('carol');
  await assert.rejects(withSession(db, carol, (tx) => sql`insert into agent_folder_items (tenant_id, user_id, agent_id, folder_id)
    values (${tenantId}, ${people.carol.id}, ${carols.id}, ${bobsFolder.id})`.execute(tx)), /foreign key/);
  assert.deepEqual((await listOf('bob')).find((folder) => folder.id === bobsFolder.id)?.agent_ids, [bobsAgent.id]);
});


void test('a removed member and one who leaves on their own take their rows in all four tables along', async () => {
  const fill = async (who: 'carol' | 'dave') => {
    assert.equal((await call(who, sidebarApiPaths.prefs, { pinned: ['files'] }, 'PUT')).status, 200);
    const folder = await createFolder(who, folderName('離開前'));
    const own = await personalAgent(who);
    await filed(who, own.id, folder.id);
    const staff = await staffOf(who);
    await filed(who, staff.id, (await systemOf(who, 'pinned')).id);
    await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, agent_id) values
      (${'stm_m1s_' + who + run}, ${tenantId}, ${people[who].id}, 'staff', '幕僚說', null),
      (${'stm_m1a_' + who + run}, ${tenantId}, ${people[who].id}, 'staff', 'Agent 說', ${own.id})`.execute(admin);
    for (const agentId of [staff.id, own.id]) {
      assert.equal((await call(who, sidebarApiPaths.conversationRead(agentId), {})).status, 200);
    }
    const rows = await rowsOf(people[who].id);
    assert.ok(rows.prefs === 1 && rows.folders >= 3 && rows.items >= 2 && rows.reads === 2, JSON.stringify(rows));
  };
  const others = await rowsOf(people.bob.id);

  await fill('carol');
  assert.equal((await call('alice', '/api/members/' + people.carol.id, undefined, 'DELETE')).status, 204);
  assert.deepEqual(await rowsOf(people.carol.id), { prefs: 0, folders: 0, items: 0, reads: 0 });

  await fill('dave');
  const left = await call('dave', workspaceApiPaths.leave, {});
  assert.equal(left.status, 204, left.text);
  assert.deepEqual(await rowsOf(people.dave.id), { prefs: 0, folders: 0, items: 0, reads: 0 });

  assert.deepEqual(await rowsOf(people.bob.id), others, 'other people keep theirs');
  // Their folder names are gone from the database.
  const names = await sql`select 1 from agent_folders where tenant_id = ${tenantId} and user_id in (${people.carol.id}, ${people.dave.id})`
    .execute(admin);
  assert.equal(names.rows.length, 0);
});

void test('no folder name ever reached the server log', () => {
  assert.ok(logged.length > 0, 'the log was captured (refusals and 404s write to it)');
  for (const line of logged) assert.ok(!line.includes(marker), line);
});
