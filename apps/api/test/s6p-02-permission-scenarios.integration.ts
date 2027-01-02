import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentDetail, groupRecord } from '@brain-ripple/contracts/agents';
import { bridgePairResult, claimResponse, eventsResponse } from '@brain-ripple/contracts/bridge';
import { channelRecord } from '@brain-ripple/contracts/chat';
import {
  kbDocDetail, kbDocSaved, kbRevisionList, kbSearchResult, kbSourceRecord, kbTrashList, kbTree,
} from '@brain-ripple/contracts/kb';
import { tierChangeList } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import { syncKnowledgeOnce } from '../../bridge/src/kb-sync.ts';
import { createApp } from '../src/app.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { TestAuthzSync } from './fga-test.ts';
import { fakeSourceEmailKey, openSpaces, previewingMemoryAuthz, saveSpace } from './kb-space-fixture.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, sharedSyncDb, withSession, withSystemTenant } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { LinkBackfill } from '../src/kb-link-backfill.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : previewingMemoryAuthz(),
  () => undefined);

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s6p02_' + suffix;
const otherTenant = 'tnt_s6p02b_' + suffix;
// alice: core, the sync user, leads sales. dan: core, not in sales. amy: inner, in sales. carl: inner, not in sales.
// mallory: core of another company.
const tiers = { alice: 'core', dan: 'core', amy: 'inner', carl: 'inner', mallory: 'core' } as const satisfies Record<string, Tier>;
type Who = keyof typeof tiers;
const people = Object.keys(tiers) as Who[];
const ids = Object.fromEntries(people.map((who) => [who, 'usr_s6p02_' + who + '_' + suffix])) as Record<Who, string>;
const tenantOf = (who: Who) => who === 'mallory' ? otherTenant : tenantId;
const sessionOf = (who: Who) => ({ tenantId: tenantOf(who), userId: ids[who] });
const email = (who: Who) => ids[who] + '@example.test';

const kb = new KbService(db, sync, () => undefined);
const relaxed = () => Object.fromEntries(['post', 'document', 'create', 'member', 'read', 'agent', 'importPreview'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => {
  const who = request.headers.get('cookie') as Who | null;
  return Promise.resolve(who && who in tiers ? sessionOf(who) : null);
}, audit, { authzSync: sync, kb, rateLimits: relaxed(), sourceEmailHmacKey: fakeSourceEmailKey, bridgeTokenPepper: 'test-pepper-' + suffix,
  driveEnabled: true });
let server: Server;
let base = '';

// ---- The fake vault ----------------------------------------------------------------------------------------------
// Every secret value is a made-up marker, so a leak anywhere is a plain substring match.
const quoteA = '甲客戶伺服器維護報價每月 12,731 元';
const quoteB = '乙客戶續約折扣代號藍鯨七三一';
const weekly = '全員週會固定在每週三下午兩點';
const parking = '停車場在地下二樓靠近鯨魚雕像';
const salary = '測試員工丙月薪 98,317 元';
// Questions that bring each document into an authorised asker's excerpts (each has a control), so a missing excerpt
// for someone else means permission, not a weak match.
const askQuote = '甲客戶伺服器維護報價每月多少元？';
const askRenewal = '乙客戶續約折扣代號是什麼？';
const askWeekly = '全員週會固定在每週三下午幾點？';
const askParking = '停車場在地下幾樓靠近鯨魚雕像嗎？';
const askSalary = '測試員工丙月薪多少元？';
const vault = mkdtempSync(join(tmpdir(), 's6p02-vault-'));
const write = (path: string, level: string, body: string, share: string[] = []) => {
  mkdirSync(join(vault, path, '..'), { recursive: true });
  writeFileSync(join(vault, path), '---\nclassification: ' + level + '\n'
    + (share.length > 0 ? 'share:\n' + share.map((entry) => "  - '" + entry + "'\n").join('') : '') + '---\n\n' + body + '\n');
};
const git = (args: string[]) => execFileSync('git', args, { cwd: vault, stdio: 'pipe' }).toString().trim();
const commit = (message: string) => {
  git(['add', '-A']);
  git(['commit', '-q', '-m', message]);
};
write('公告/週會.md', '公開', '# 週會公告\n\n' + weekly + '。');
write('公告/停車.md', '公開', '# 停車公告\n\n' + parking + '。');
write('業務/報價.md', '內部', '# 甲客戶報價\n\n' + quoteA + '。');
write('業務組/續約.md', '內部', '# 乙客戶續約\n\n' + quoteB + '。', ['group:業務部' + suffix]);
git(['init', '-q', '-b', 'main']);
git(['config', 'user.email', 'fixture@brain-ripple.test']);
git(['config', 'user.name', 'S6p-02 test']);
commit('s6p-02: initial vault');

// ---- Helpers -----------------------------------------------------------------------------------------------------
async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch('http://' + base + '/api' + path, {
    method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
}
async function ok(promise: ReturnType<typeof call>, status: number) {
  const result = await promise;
  assert.equal(result.status, status, result.text);
  return result.json;
}
async function bridgeCall(token: string, path: string, body: object) {
  const response = await fetch('http://' + base + '/api/bridge' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
}
const beat = async (token: string) => {
  const result = await bridgeCall(token, '/heartbeat',
    { accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], running_task_ids: [] });
  assert.equal(result.status, 200, result.text);
};
async function pair(who: Who) {
  const paired = bridgePairResult.parse(await ok(call(who, '/bridges', { device_name: who + ' 筆電 ' + randomUUID().slice(0, 6) }), 201));
  await beat(paired.token);
  return paired.token;
}

let sourceId = '';
let syncToken = '';
const bridges = new Map<Who, string>();
const agents = new Map<Who, { id: string; name: string }>();

/** One sync as Alice's own Bridge: trigger, then claim, send and complete. Then the links, as the server works them out. */
async function syncOnce() {
  await beat(syncToken);
  await ok(call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST'), 202);
  assert.equal(await syncKnowledgeOnce('http://' + base, syncToken, AbortSignal.timeout(15_000), vault), true);
  await new LinkBackfill(db, sharedSyncDb(), () => undefined).round();
}
async function setSpace(folder: string, setting: object) {
  await ok(saveSpace((path, body, method) => call('alice', path, body, method), sourceId, { ...setting, folder }), 200);
}
async function privateChannel(members: Who[]) {
  return channelRecord.parse(await ok(call('alice', '/channels',
    { name: '業務 ' + randomUUID().slice(0, 8), visibility: 'private', member_ids: members.map((who) => ids[who]) }), 201)).id;
}
const search = async (who: Who, words: string) =>
  kbSearchResult.parse(await ok(call(who, '/kb/search?q=' + encodeURIComponent(words)), 200));
const readStatus = async (who: Who, docId: string) => (await call(who, '/kb/docs/' + docId)).status;
const docId = async (path: string) => (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId}
  and path = ${path}`.execute(admin)).rows.at(0)?.id;
const requireDoc = async (path: string) => {
  const found = await docId(path);
  assert.ok(found, path + ' is synced');
  return found;
};
/** Everything the person can list and search about a marker, as one string. */
async function visible(who: Who, marker: string) {
  const tree = kbTree.parse(await ok(call(who, '/kb/tree'), 200));
  const found = await search(who, marker);
  return { paths: tree.items.flatMap((space) => space.docs.map((doc) => doc.path)).sort(), total: found.total,
    text: JSON.stringify(found) + JSON.stringify(tree) };
}

/** The person's paired Bridge (paired on first use). */
async function bridgeOf(who: Who) {
  let token = bridges.get(who);
  if (!token) bridges.set(who, token = await pair(who));
  return token;
}

/** 問答: the person asks their own Agent; their Bridge claims the task. Returns what the model would be handed. */
async function ask(who: Who, question: string) {
  await bridgeOf(who);
  let agent = agents.get(who);
  if (!agent) {
    agent = agentDetail.parse(await ok(call(who, '/agents', { kind: 'personal', name: '問答' + who + suffix,
      system_prompt: '你是測試 Agent。', runtime: 'bridge', model: { engine: 'claude', model: '' },
      scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '測試用', skills: [], examples: [] } }), 201));
    agents.set(who, agent);
  }
  const asked = staffRequestResult.parse(await ok(call(who, '/staff/requests',
    { body: mention(agent) + ' ' + question }), 201));
  const taskId = asked.task?.id;
  assert.ok(taskId);
  const task = await claim(who);
  assert.equal(task.taskId, taskId);
  return task;
}

const mention = (agent: { id: string; name: string }) => '@[' + agent.name + '](' + agent.id + ')';

/** The person's Bridge claims their waiting task: what the model is handed, and the task's live knowledge reads. */
async function claim(who: Who) {
  const bridgeToken = await bridgeOf(who);
  await beat(bridgeToken);
  const end = Date.now() + 10_000;
  for (;;) {
    const claimed = claimResponse.parse((await bridgeCall(bridgeToken, '/claim', {})).json).task;
    if (claimed) {
      const taskId = claimed.task_id;
      return {
        taskId, payload: JSON.stringify(claimed.context), drive: claimed.drive === true,
        list: async () => {
          const result = await bridgeCall(bridgeToken, '/tasks/' + taskId + '/kb/list', {});
          assert.equal(result.status, 200, result.text);
          return kbTree.parse(result.json).items.flatMap((space) => space.docs.map((doc) => doc.path)).sort();
        },
        search: async (words: string) => {
          const result = await bridgeCall(bridgeToken, '/tasks/' + taskId + '/kb/search', { query: words });
          assert.equal(result.status, 200, result.text);
          return kbSearchResult.parse(result.json);
        },
        read: (id: string) => bridgeCall(bridgeToken, '/tasks/' + taskId + '/kb/docs/' + id, {}),
        complete: async (text: string) => {
          const done = await bridgeCall(bridgeToken, '/tasks/' + taskId + '/complete',
            { status: 'succeeded', text, summary: text, engine: 'claude', account: 'personal', model_used: 'sonnet' });
          assert.equal(done.status, 204, done.text);
        },
      };
    }
    if (Date.now() > end) throw new Error('timed out claiming a task of ' + who);
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
}

let salesGroup = '';
let salesChannel = '';

before(async () => {
  await admin.transaction().execute(async (tx) => {
    for (const tenant of [tenantId, otherTenant]) {
      await sql`insert into tenants (id, name) values (${tenant}, 'S6p-02 fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenant}, 'S6p-02 fixture', ${tenant}, now())`.execute(tx);
    }
    let order = 0;
    for (const who of people) {
      order += 1;
      await tx.insertInto('user').values({ id: ids[who], name: who + suffix, email: email(who), emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantOf(who), userId: ids[who], role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tiers[who]}, updated_at = now() - make_interval(days => ${100 - order})
        where tenant_id = ${tenantOf(who)} and user_id = ${ids[who]}`.execute(tx);
    }
  });
  for (const tenant of [tenantId, otherTenant]) {
    const object = { type: 'tenant', id: tenant } as const;
    await sync.markPendingCommitted(tenant, object);
    assert.equal(await sync.flush(tenant, [object]), true);
  }
  for (const who of people) {
    await withSession(db, sessionOf(who), (tx) => sql`select br_create_staff(${tenantOf(who)}, ${ids[who]})`.execute(tx));
  }
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
  syncToken = await pair('alice');
  salesGroup = groupRecord.parse(await ok(call('alice', '/groups', { name: '業務部' + suffix, member_ids: [ids.amy] }), 201)).id;
  salesChannel = await privateChannel(['amy']);
  sourceId = kbSourceRecord.parse(await ok(call('alice', '/kb/sources',
    { name: '測試知識庫', repo: 'example/kb-test', sync_user_id: ids.alice, interval_minutes: 60 }), 201)).id;
  await syncOnce();
  // The sales quote lives in the sales channel's space; the renewal note is the lead's own, shared with the sales group.
  await setSpace('公告', { kind: 'tenant', classification: null });
  await setSpace('業務', { kind: 'channel', channel_id: salesChannel, classification: null });
  await setSpace('業務組', { kind: 'personal', owner_id: ids.alice, classification: null });
});

after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  await db.destroy();
  await admin.destroy();
  rmSync(vault, { recursive: true, force: true });
});

// ---- ② ③ Only the sales people see the quotes; the rest of the company sees the announcement -----------------------

void test('② 業務報價只有業務那一群看得到：搜尋、清單、讀取、問答', async () => {
  const quote = await requireDoc('業務/報價.md');
  const renewal = await requireDoc('業務組/續約.md');
  for (const who of ['alice', 'amy'] as const) {
    assert.equal((await search(who, '12,731')).total, 1, who);
    assert.equal((await search(who, '藍鯨七三一')).total, 1, who);
    assert.equal(await readStatus(who, quote), 200, who);
    assert.equal(await readStatus(who, renewal), 200, who);
  }
  for (const [question, marker, id] of [[askQuote, '12,731', quote], [askRenewal, '藍鯨七三一', renewal]] as const) {
    const answer = await ask('amy', question);
    assert.ok(answer.payload.includes(marker), 'control: the sales member\'s model gets ' + marker);
    // Without this, the "0 hits" task searches below would also pass if the task search always came back empty.
    assert.equal((await answer.search(marker)).total, 1, 'control: the task search finds ' + marker);
    assert.equal((await answer.read(id)).status, 200);
    await answer.complete('收到。');
  }
});

void test('③ 同公司的其他人（含不在業務的核心圈）看不到報價，但看得到公告', async () => {
  const quote = await requireDoc('業務/報價.md');
  const renewal = await requireDoc('業務組/續約.md');
  const notice = await requireDoc('公告/週會.md');
  for (const who of ['carl', 'dan'] as const) {
    for (const [marker, id] of [['12,731', quote], ['藍鯨七三一', renewal]] as const) {
      const seen = await visible(who, marker);
      assert.equal(seen.total, 0, who + ' ' + marker);
      assert.ok(!seen.paths.some((path) => path.startsWith('業務')), who + ': no sales path in the tree');
      assert.ok(!seen.text.includes('客戶'), who + ': no sales title anywhere');
      assert.equal(await readStatus(who, id), 404, who + ': a hidden document reads like a missing one');
    }
    assert.equal((await search(who, '週會')).total, 1, who);
    assert.equal(await readStatus(who, notice), 200, who);
  }
  const announcement = await ask('carl', askWeekly);
  assert.ok(announcement.payload.includes(weekly), 'control: the announcement reaches the model');
  await announcement.complete('收到。');
  for (const [question, marker, id] of [[askQuote, '12,731', quote], [askRenewal, '藍鯨七三一', renewal]] as const) {
    const answer = await ask('carl', question);
    assert.ok(!answer.payload.includes(marker) && !answer.payload.includes(id), 'nothing of the quote reaches the model');
    assert.equal((await answer.search(marker)).total, 0);
    assert.equal((await answer.search('週會')).total, 1, 'control: this task search does find what carl may read');
    assert.equal((await answer.read(id)).status, 404);
    await answer.complete('找不到資料。');
  }
});

// ---- ④ Another company sees nothing ------------------------------------------------------------------------------

void test('④ 別家公司的人（即使是那家的核心圈）什麼都看不到', async () => {
  const all = await Promise.all(['公告/週會.md', '公告/停車.md', '業務/報價.md', '業務組/續約.md'].map(requireDoc));
  for (const marker of ['週會', '鯨魚雕像', '12,731', '藍鯨七三一']) {
    const seen = await visible('mallory', marker);
    assert.deepEqual([seen.total, seen.paths], [0, []], marker);
  }
  for (const id of all) assert.equal(await readStatus('mallory', id), 404);
  for (const id of all) {
    assert.equal((await call('mallory', '/kb/docs/' + id + '/revisions')).status, 404, id);
    assert.equal((await call('mallory', '/kb/docs/' + id + '/revisions/1')).status, 404, id);
    assert.equal((await call('mallory', '/kb/docs/' + id + '/body', { body: '# 假資料', base_rev: 1 }, 'PUT')).status, 404, id);
    assert.equal((await call('mallory', '/kb/docs/' + id + '/restore', { rev: 1, base_rev: 1 }, 'POST')).status, 404, id);
    for (const [what, body] of [['archive', { archived: true, base_rev: 1 }], ['trash', { base_rev: 1 }],
      ['untrash', { base_rev: 1 }], ['move', { base_rev: 1, space_id: 'ksp_' + '0'.repeat(24) }],
      ['rename', { base_rev: 1, path: '假資料-改名.md' }], ['links/retry', {}], ['index/retry', {}],
      ['links/confirm', { rev: 1, seen_at: '2026-12-01T00:00:00.000Z' }]] as const) {
      assert.equal((await call('mallory', '/kb/docs/' + id + '/' + what, body, 'POST')).status, 404, what + ' ' + id);
    }
    assert.equal((await call('mallory', '/kb/docs/' + id, undefined, 'DELETE')).status, 404, 'purge ' + id);
  }
  const runs = await call('mallory', '/kb/sources/' + sourceId + '/runs');
  assert.equal(runs.status, 404);
  assert.equal((runs.json as { error: { code: string } }).error.code, 'NOT_FOUND');
  const control = await ask('amy', askWeekly);
  assert.equal((await control.search('週會')).total, 1, 'control: the same task search finds it inside the company');
  await control.complete('收到。');
  for (const question of [askWeekly, askQuote, askRenewal]) {
    const answer = await ask('mallory', question);
    for (const marker of [weekly, '12,731', '藍鯨七三一']) assert.ok(!answer.payload.includes(marker), marker);
    assert.equal((await answer.search('週會')).total, 0);
    for (const id of all) assert.equal((await answer.read(id)).status, 404);
    await answer.complete('找不到資料。');
  }
});

// ---- ⑥ A permission change applies at once ------------------------------------------------------------------------

void test('⑥ 權限改了立即生效：退出業務群組、換頻道、降職等，進行中的工作也一樣，不用重新同步', async () => {
  const quote = await requireDoc('業務/報價.md');
  const renewal = await requireDoc('業務組/續約.md');
  const notice = await requireDoc('公告/週會.md');
  const running = await ask('amy', askRenewal);
  assert.equal((await running.read(renewal)).status, 200, 'control: before the change');
  assert.equal((await running.read(quote)).status, 200, 'control: before the change');

  // Out of the sales group: the group-shared note is gone, the channel quote stays.
  await ok(call('alice', '/groups/' + salesGroup + '/members/' + ids.amy, undefined, 'DELETE'), 200);
  assert.equal(await readStatus('amy', renewal), 404);
  assert.equal((await search('amy', '藍鯨七三一')).total, 0);
  assert.equal((await running.read(renewal)).status, 404, 'the running task loses it too');
  assert.equal(await readStatus('amy', quote), 200);
  // Into the group: someone else sees it at once.
  assert.equal(await readStatus('carl', renewal), 404);
  await ok(call('alice', '/groups/' + salesGroup + '/members', { user_id: ids.carl }), 201);
  assert.equal(await readStatus('carl', renewal), 200);
  await ok(call('alice', '/groups/' + salesGroup + '/members/' + ids.carl, undefined, 'DELETE'), 200);
  assert.equal(await readStatus('carl', renewal), 404);

  // The quote's folder moves to a channel without her.
  await setSpace('業務', { kind: 'channel', channel_id: await privateChannel([]), classification: null });
  assert.equal(await readStatus('amy', quote), 404);
  assert.equal((await search('amy', '12,731')).total, 0);
  assert.equal((await running.read(quote)).status, 404);
  await setSpace('業務', { kind: 'channel', channel_id: salesChannel, classification: null });
  assert.equal(await readStatus('amy', quote), 200);

  // Demoted to the outermost tier: internal documents are gone, the public announcement stays.
  await ok(call('alice', '/members/' + ids.amy + '/tier', { tier: 'guest' }, 'PUT'), 200);
  try {
    assert.equal(await readStatus('amy', quote), 404);
    assert.equal((await search('amy', '12,731')).total, 0);
    // The running task is refused outright: its asker may no longer hold the level it has already read.
    const refused = await running.read(quote);
    assert.ok([403, 404].includes(refused.status) && !refused.text.includes('12,731'), refused.text);
    assert.equal(await readStatus('amy', notice), 200);
  } finally {
    await ok(call('alice', '/members/' + ids.amy + '/tier', { tier: 'inner' }, 'PUT'), 200);
    await ok(call('alice', '/groups/' + salesGroup + '/members', { user_id: ids.amy }), 201);
    await ok(call('alice', '/channels/' + salesChannel + '/members', { user_id: ids.amy }), 201);
  }
  assert.equal(await readStatus('amy', quote), 200);
  assert.equal(await readStatus('amy', renewal), 200);
  // The demotion ended that task: restoring the tier does not revive it, and it holds no answer.
  const ended = (await sql<{ status: string; result: string | null }>`select status, result from agent_tasks
    where tenant_id = ${tenantId} and id = ${running.taskId}`.execute(admin)).rows;
  assert.deepEqual(ended, [{ status: 'failed', result: null }]);
});


void test('⑤ 刪檔同步後查不到：搜尋、讀取、問答、資料庫都沒有', async () => {
  const id = await requireDoc('公告/停車.md');
  assert.equal((await search('amy', '鯨魚雕像')).total, 1, 'control: found before');
  const before = await ask('amy', askParking);
  assert.ok(before.payload.includes(parking), 'control: the model gets it before');
  await before.complete('收到。');

  git(['rm', '-q', '公告/停車.md']);
  commit('s6p-02: delete the parking note');
  await syncOnce();

  for (const who of ['alice', 'amy', 'carl'] as const) {
    assert.equal((await visible(who, '鯨魚雕像')).total, 0, who);
    assert.equal(await readStatus(who, id), 404, who);
  }
  const answer = await ask('amy', askParking);
  assert.ok(!answer.payload.includes(parking));
  assert.equal((await answer.search('鯨魚雕像')).total, 0);
  assert.equal((await answer.search('週會')).total, 1, 'control: the task search still finds what is left');
  assert.equal((await answer.read(id)).status, 404);
  await answer.complete('找不到資料。');
  const left = (await sql<{ n: string }>`select count(*) as n from kb_docs where tenant_id = ${tenantId}
    and (id = ${id} or body like ${'%' + parking + '%'})`.execute(admin)).rows[0]?.n;
  assert.equal(Number(left), 0, 'the text is not kept');
});


void test('① 薪資檔被排除：AI 搜尋、讀取、問答都碰不到，連核心圈的 Agent 也一樣', async () => {
  write('人資/薪資/2026.md', '機密', '# 薪資表\n\n' + salary + '。');
  commit('s6p-02: add a fake payroll sheet');
  await syncOnce();
  await setSpace('人資', { kind: 'tenant', classification: null });
  // Control: before the pattern the core tier reads it.
  const id = await requireDoc('人資/薪資/2026.md');
  assert.equal(await readStatus('alice', id), 200);
  const running = await ask('alice', askSalary);
  assert.ok(running.payload.includes('98,317'), 'control: the model gets it before the pattern');

  await ok(call('alice', '/kb/exclude', { patterns: ['人資/薪資/*'] }, 'PUT'), 200);
  // At once, before any sync, also for the task that is already running.
  // The list is about the AI: the person reads the document, marked, until the sync removes it.
  assert.deepEqual((await search('alice', '98,317')).items.map((hit) => [hit.doc.id, hit.doc.ai_excluded]), [[id, true]]);
  assert.equal(await readStatus('alice', id), 200);
  assert.ok(!(await running.list()).includes('人資/薪資/2026.md'));
  assert.equal((await running.search('98,317')).total, 0);
  assert.equal((await running.read(id)).status, 404);
  await running.complete('收到。');
  const answer = await ask('alice', askSalary);
  assert.ok(!answer.payload.includes('98,317'));
  await answer.complete('找不到資料。');
  // The next sync removes the stored text; a changed excluded file never arrives.
  write('人資/薪資/2026.md', '機密', '# 薪資表\n\n' + salary + '（修訂）。');
  commit('s6p-02: edit the excluded sheet');
  await syncOnce();
  assert.equal(await docId('人資/薪資/2026.md'), undefined);
});

// ---- Gaps the scenarios did not cover -----------------------------------------------------------------------------

void test('應用程式的資料庫帳號（含它能切換的知識角色）不能改、刪、清空稽核紀錄', async () => {
  const count = async () => Number((await sql<{ n: string }>`select count(*) as n from audit_records
    where tenant_id = ${tenantId}`.execute(admin)).rows[0]?.n);
  const stored = async () => (await sql<{ h: string }>`select string_agg(hash, ',' order by seq) as h from audit_records
    where tenant_id = ${tenantId}`.execute(admin)).rows[0]?.h;
  assert.ok(await count() > 0, 'control: there are records');
  const before = await stored();
  const statements = [
    'UPDATE audit_records SET metadata = \'{}\'::jsonb', 'DELETE FROM audit_records', 'TRUNCATE audit_records',
    'INSERT INTO audit_daily_digests (tenant_id, cutoff, count, sha256) SELECT tenant_id, \'x\', 0, repeat(\'0\', 64) FROM audit_records LIMIT 1',
    'UPDATE audit_daily_digests SET count = 0', 'DELETE FROM audit_daily_digests',
    'ALTER TABLE audit_records DISABLE ROW LEVEL SECURITY',
    'DROP TABLE audit_records',
  ];
  for (const role of [null, 'brain_ripple_knowledge']) {
    for (const statement of statements) {
      await assert.rejects(withSystemTenant(db, tenantId, async (tx) => {
        if (role) await sql.raw('set local role ' + role).execute(tx);
        await sql.raw(statement).execute(tx);
      }), (error: { code?: string }) => error.code === '42501', (role ?? 'app') + ': ' + statement);
    }
  }
  const owner = (await sql<{ owner: string }>`select tableowner as owner from pg_tables where tablename = 'audit_records'`
    .execute(admin)).rows[0]?.owner;
  assert.ok(owner);
  await assert.rejects(withSystemTenant(db, tenantId, (tx) => sql.raw('set local role "' + owner + '"').execute(tx)),
    { code: '42501' }, 'the app cannot become the table owner');
  assert.equal(await stored(), before);
});

void test('知識問答的稽核不存回答全文，也不存讀到的知識內容', async () => {
  const answerText = '回答全文標記鯨落九九一：' + quoteA + '，' + quoteB + '。';
  const seqBefore = Number((await sql<{ n: string }>`select coalesce(max(seq), 0) as n from audit_records
    where tenant_id = ${tenantId}`.execute(admin)).rows[0]?.n);
  const answer = await ask('amy', '甲客戶伺服器維護報價和乙客戶續約折扣是多少？');
  assert.ok(answer.payload.includes('12,731'), 'control: the answer is built on the knowledge base');
  await answer.search('藍鯨七三一');
  await answer.read(await requireDoc('業務/報價.md'));
  await answer.complete(answerText);
  const records = (await sql<{ action: string; row: string }>`select action, row_to_json(a)::text as row from audit_records a
    where tenant_id = ${tenantId} and seq > ${seqBefore} order by seq`.execute(admin)).rows;
  assert.ok(records.length > 0, 'the question and answer leave audit records');
  for (const record of records) {
    for (const marker of ['鯨落九九一', '12,731', '藍鯨七三一', '甲客戶伺服器維護報價']) {
      assert.ok(!record.row.includes(marker), record.action + ' stores ' + marker);
    }
  }
  assert.equal((await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId))).firstBreak, null);
});

void test('同步同時只跑一個：重複觸發、排程、第二台 Bridge 都不會多開一輪', async () => {
  const active = async () => (await sql<{ status: string }>`select status from kb_sync_runs where tenant_id = ${tenantId}
    and source_id = ${sourceId} and status in ('queued', 'waiting_bridge', 'running')`.execute(admin)).rows.map((row) => row.status);
  const trigger = () => call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST');
  assert.deepEqual(await active(), []);
  const second = await pair('alice');
  await beat(syncToken);

  // Eight triggers at once (a double click, two tabs): one run, the rest are told it is busy.
  const results = await Promise.all(Array.from({ length: 8 }, trigger));
  assert.deepEqual(results.map((result) => result.status).sort(), [202, ...Array<number>(7).fill(409)]);
  assert.deepEqual(await active(), ['queued']);
  // Two Bridges of the sync user claim at the same time: one gets the job.
  const claims = await Promise.all([syncToken, second].map((token) => bridgeCall(token, '/kb/claim', {})));
  const jobs = claims.map((claim) => (claim.json as { job: { run_id: string } | null }).job);
  assert.equal(jobs.filter(Boolean).length, 1, claims.map((claim) => claim.text).join(' | '));
  assert.deepEqual(await active(), ['running']);
  // While it runs: no new trigger, nothing more to claim, and the schedule adds nothing even when the source is due.
  assert.equal((await trigger()).status, 409);
  await sql`update kb_sources set last_synced_at = now() - interval '2 days' where tenant_id = ${tenantId}`.execute(admin);
  await Promise.all([kb.sweep(15), kb.sweep(15), kb.sweep(15)]);
  assert.deepEqual(await active(), ['running']);
  for (const token of [syncToken, second]) {
    assert.deepEqual((await bridgeCall(token, '/kb/claim', {})).json, { job: null });
  }
  // The claimed run ends; then the next one may start.
  const winner = jobs[0] ? syncToken : second;
  const job = jobs.find(Boolean);
  assert.ok(job);
  const failed = await bridgeCall(winner, '/kb/runs/' + job.run_id + '/complete', { status: 'failed', error_kind: 'network' });
  assert.equal(failed.status, 204, failed.text);
  assert.deepEqual(await active(), []);
  await beat(syncToken);
  assert.equal((await trigger()).status, 202);
  assert.equal(await syncKnowledgeOnce('http://' + base, syncToken, AbortSignal.timeout(15_000), vault), true);
});


const floorPrice = '甲客戶伺服器維護底價每月 9,317 元';
const askFloor = '甲客戶伺服器維護底價每月多少元？';
const salesPaths = (paths: string[]) => paths.filter((path) => path.startsWith('業務'));

/** A company Agent at a position; amy and carl are on its 「可提問」 list, so only the position and the entrance differ. */
async function companyAgent(position: 'outer' | 'guest') {
  const agent = agentDetail.parse(await ok(call('alice', '/agents', { kind: 'team',
    name: (position === 'guest' ? '公開助理' : '內部助理') + suffix, system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '測試用', skills: [], examples: [] }, home_channel_id: salesChannel, position,
    grants: (['amy', 'carl'] as const).map((who) => ({ subject: 'user', user_id: ids[who], level: 'ask' })) }), 201));
  assert.equal(agent.position, position);
  return agent;
}
let internalAgent = { id: '', name: '' };
let publicAgent = { id: '', name: '' };

async function askDm(who: Who, agent: { id: string }, question: string, dataLevel: 'public' | 'internal') {
  const asked = staffRequestResult.parse(await ok(call(who, '/agents/' + agent.id + '/direct-messages',
    { body: question, data_level: dataLevel }), 201));
  const task = await claim(who);
  assert.equal(task.taskId, asked.task?.id);
  return task;
}
async function askInChannel(who: Who, channelId: string, agent: { id: string; name: string }, question: string) {
  await ok(call(who, '/channels/' + channelId + '/messages', { topic: '一般', body: mention(agent) + ' ' + question }), 201);
  const task = await claim(who);
  const found = (await sql<{ agent_id: string }>`select agent_id from agent_tasks where tenant_id = ${tenantId}
    and id = ${task.taskId}`.execute(admin)).rows[0]?.agent_id;
  assert.equal(found, agent.id);
  return task;
}

void test('02b 公司 Agent 的職位上限：問的人讀得到，超過 Agent 職位的文件也不給（Agent 私訊）', async () => {
  write('業務/底價.md', '機密', '# 甲客戶底價\n\n' + floorPrice + '。\n\n見 [[公告/索引]]。');
  write('公告/索引.md', '公開', '# 公告索引\n\n詳見 [[業務/報價]] 與 [[業務/底價]]。');
  commit('s6p-02b: a confidential floor price and a public index linking to the sales notes');
  await syncOnce();
  internalAgent = await companyAgent('outer');
  publicAgent = await companyAgent('guest');
  const quote = await requireDoc('業務/報價.md');
  const floor = await requireDoc('業務/底價.md');
  const notice = await requireDoc('公告/週會.md');
  assert.equal(await readStatus('amy', floor), 200, 'control: amy may read the confidential note herself');
  const own = await ask('amy', askFloor);
  assert.ok(own.payload.includes('9,317'), 'control: her personal Agent is handed it');
  await own.complete('收到。');

  // 外圈 position: up to internal. The confidential note stays out, the internal quote comes through.
  const internal = await askDm('amy', internalAgent, askFloor, 'internal');
  assert.ok(!internal.payload.includes('9,317') && !internal.payload.includes(floor), 'nothing confidential at claim');
  assert.ok(internal.payload.includes('12,731'), 'control: the internal quote reaches the same task');
  assert.equal((await internal.search('9,317')).total, 0);
  assert.equal((await internal.search('12,731')).total, 1, 'control');
  assert.equal((await internal.read(floor)).status, 404);
  assert.equal((await internal.read(quote)).status, 200, 'control');
  assert.deepEqual(salesPaths(await internal.list()), ['業務/報價.md', '業務組/續約.md'], 'control: the internal notes only');
  await internal.complete('收到。');

  // 更外圈 position: public only, whoever asks.
  const outermost = await askDm('amy', publicAgent, askQuote, 'public');
  assert.ok(!outermost.payload.includes('12,731') && !outermost.payload.includes(quote), 'nothing internal at claim');
  for (const [marker, id] of [['12,731', quote], ['9,317', floor]] as const) {
    assert.equal((await outermost.search(marker)).total, 0);
    assert.equal((await outermost.read(id)).status, 404);
  }
  assert.equal((await outermost.search('週會')).total, 1, 'control');
  assert.equal((await outermost.read(notice)).status, 200, 'control');
  assert.deepEqual(salesPaths(await outermost.list()), []);
  await outermost.complete('收到。');
  const weeklyAnswer = await askDm('amy', publicAgent, askWeekly, 'public');
  assert.ok(weeklyAnswer.payload.includes(weekly), 'control: public knowledge reaches this Agent');
  await weeklyAnswer.complete('收到。');
});

void test('02b Agent 私訊：同一個公司 Agent，問的人讀不到的就不給', async () => {
  const quote = await requireDoc('業務/報價.md');
  const task = await askDm('carl', internalAgent, askQuote, 'internal');
  assert.ok(!task.payload.includes('12,731') && !task.payload.includes(quote));
  assert.equal((await task.search('12,731')).total, 0);
  assert.equal((await task.read(quote)).status, 404);
  assert.deepEqual(salesPaths(await task.list()), []);
  assert.equal((await task.search('週會')).total, 1, 'control');
  await task.complete('找不到資料。');
  // Another company cannot reach the Agent at all.
  assert.equal((await call('mallory', '/agents/' + internalAgent.id + '/direct-messages', { body: askQuote })).status, 404);
});

void test('02b 頻道 @ 公司 Agent：照職位上限，也照頻道裡每個成員讀得到的範圍', async () => {
  const quote = await requireDoc('業務/報價.md');
  const floor = await requireDoc('業務/底價.md');
  // Everyone in the sales channel reads both notes; only the Agent's position holds the confidential one back.
  const sales = await askInChannel('amy', salesChannel, internalAgent, askFloor);
  assert.ok(!sales.payload.includes('9,317') && !sales.payload.includes(floor), 'the position ceiling applies');
  assert.ok(sales.payload.includes('12,731'), 'control: the internal quote reaches the sales channel task');
  assert.equal((await sales.search('9,317')).total, 0);
  assert.equal((await sales.read(floor)).status, 404);
  assert.equal((await sales.read(quote)).status, 200, 'control');
  await sales.complete('收到。');

  // With carl in the channel, amy's own right to the quote is not enough.
  const mixed = await privateChannel(['amy', 'carl']);
  for (const who of ['amy', 'carl'] as const) {
    const task = await askInChannel(who, mixed, internalAgent, askQuote);
    assert.ok(!task.payload.includes('12,731') && !task.payload.includes(quote), who);
    assert.equal((await task.search('12,731')).total, 0, who);
    assert.equal((await task.read(quote)).status, 404, who);
    assert.deepEqual(salesPaths(await task.list()), [], who);
    assert.equal((await task.search('週會')).total, 1, who + ' control');
    await task.complete('找不到資料。');
  }
});

void test('02b 文件連結和反向連結：讀不到的文件，標題和 id 都不出現', async () => {
  const quote = await requireDoc('業務/報價.md');
  const floor = await requireDoc('業務/底價.md');
  const index = await requireDoc('公告/索引.md');
  const open = async (who: Who) => kbDocDetail.parse(await ok(call(who, '/kb/docs/' + index), 200));
  const full = await open('amy');
  assert.deepEqual(full.links.map((link) => link.doc_id), [quote, floor], 'control: the links resolve');
  assert.deepEqual(full.backlinks.map((link) => link.title), ['甲客戶底價'], 'control: the backlink is listed');
  const hidden = await open('carl');
  assert.deepEqual(hidden.links.map((link) => link.doc_id), [null, null]);
  assert.deepEqual(hidden.backlinks, []);
  for (const secret of ['客戶', quote, floor]) assert.ok(!JSON.stringify(hidden).includes(secret), secret);

  // The same through tasks that may not use the linked notes: no titles, no backlinks.
  const mixed = await privateChannel(['amy', 'carl']);
  const inChannel = await askInChannel('amy', mixed, internalAgent, askWeekly);
  const seen = await inChannel.read(index);
  assert.equal(seen.status, 200, seen.text);
  for (const secret of ['客戶', quote, floor]) assert.ok(!seen.text.includes(secret), 'channel task: ' + secret);
  await inChannel.complete('收到。');
  const outermost = await askDm('amy', publicAgent, askWeekly, 'public');
  const capped = kbDocDetail.parse((await outermost.read(index)).json);
  assert.deepEqual(capped.backlinks, []);
  assert.ok(!JSON.stringify(capped).includes('客戶'), 'no linked title in the capped task');
  await outermost.complete('收到。');
});

void test('02b 超過 Agent 職位上限的文件，連結裡也不帶它的 id',
  async () => {
    const quote = await requireDoc('業務/報價.md');
    const index = await requireDoc('公告/索引.md');
    const task = await askDm('amy', publicAgent, askWeekly, 'public');
    const capped = kbDocDetail.parse((await task.read(index)).json);
    await task.complete('收到。');
    assert.ok(!capped.links.some((link) => link.doc_id === quote), JSON.stringify(capped.links));
  });


/** A company Agent with its own name; amy and carl may ask it. Above 外圈 a second core member (dan) confirms. */
async function anotherAgent(position: 'outer' | 'inner') {
  const created = agentDetail.parse(await ok(call('alice', '/agents', { kind: 'team',
    name: '助理 ' + randomUUID().slice(0, 8), system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '測試用', skills: [], examples: [] }, home_channel_id: salesChannel, position,
    grants: (['amy', 'carl'] as const).map((who) => ({ subject: 'user', user_id: ids[who], level: 'ask' })) }), 201));
  if (created.position !== position) {
    const change = tierChangeList.parse(await ok(call('dan', '/tier-changes'), 200)).items
      .find((item) => item.target_id === created.id);
    assert.ok(change);
    await ok(call('dan', '/tier-changes/' + change.id + '/confirm', {}), 200);
  }
  return created;
}

/** The running task hands over to another Agent and finishes; the asker's Bridge claims the sub-task. */
async function handOver(who: Who, parent: Awaited<ReturnType<typeof claim>>, to: { id: string }) {
  const sent = await bridgeCall(await bridgeOf(who), '/tasks/' + parent.taskId + '/events', { events: [
    { type: 'handoff_request', to_agent_id: to.id, title: '接手', instructions: askFloor, action_level: 'A0' }] });
  assert.equal(sent.status, 200, sent.text);
  const childId = eventsResponse.parse(sent.json).results[0]?.task_id;
  assert.ok(childId, sent.text);
  await parent.complete('已交接。');
  const child = await claim(who);
  assert.equal(child.taskId, childId);
  return child;
}

void test('(442) 沒標等級的文件當機密；中英文標法都認', async () => {
  const labels = [['公開', 'public'], ['內部', 'internal'], ['機密', 'confidential'], ['極機密', 'secret'],
    ['public', 'public'], ['internal', 'internal'], ['confidential', 'confidential'], ['secret', 'secret']] as const;
  for (const [index, [label]] of labels.entries()) write('業務/標籤樣本' + String(index) + '.md', label, '# 標籤測試 ' + String(index) + '\n\n等級樣本。');
  writeFileSync(join(vault, '業務/沒標等級.md'), '# 沒標等級\n\n沒標等級的內容代號紫海豚四二。\n');
  commit('s6p-08: labelled and unlabelled documents');
  await syncOnce();
  const level = async (path: string) => (await sql<{ data_level: string }>`select data_level from kb_docs
    where tenant_id = ${tenantId} and path = ${path}`.execute(admin)).rows[0]?.data_level;
  for (const [index, [label, expected]] of labels.entries()) assert.equal(await level('業務/標籤樣本' + String(index) + '.md'), expected, label);
  assert.equal(await level('業務/沒標等級.md'), 'confidential');
  const unlabelled = await requireDoc('業務/沒標等級.md');
  const open = await requireDoc('業務/標籤樣本0.md');
  const task = await askDm('amy', publicAgent, askWeekly, 'public');
  assert.equal((await task.read(unlabelled)).status, 404, 'a public-only task does not get it');
  assert.equal((await task.read(open)).status, 200, 'control');
  await task.complete('收到。');
  assert.equal(await readStatus('amy', unlabelled), 200, 'control: an inner member reads confidential herself');
});

void test('(452) 分享寫錯、或同名的頻道不只一個時，誰也不會因此讀到', async () => {
  const twice = '重名 ' + randomUUID().slice(0, 8);
  const once = '獨名 ' + randomUUID().slice(0, 8);
  const channelBy = async (who: Who, name: string) => ok(call(who, '/channels',
    { name, visibility: 'private', member_ids: [ids.carl] }), 201);
  // Private channel names are unique per creator only, so two people can make the same one.
  await channelBy('alice', twice);
  await channelBy('dan', twice);
  await channelBy('alice', once);
  write('業務組/錯分享.md', '內部', '# 分享寫錯\n\n錯分享內容。',
    ['#' + twice, 'group:沒有這個群組' + suffix, 'user:nobody-' + suffix + '@example.test', '#沒有這個頻道' + suffix]);
  write('業務組/對分享.md', '內部', '# 分享寫對\n\n對分享內容。', ['#' + once]);
  commit('s6p-08: wrong and ambiguous shares');
  await syncOnce();
  const wrong = await requireDoc('業務組/錯分享.md');
  assert.equal(await readStatus('alice', wrong), 200, 'control: the owner reads it');
  for (const who of ['carl', 'amy', 'dan'] as const) assert.equal(await readStatus(who, wrong), 404, who);
  assert.equal(await readStatus('carl', await requireDoc('業務組/對分享.md')), 200, 'control: a share that names one channel works');
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from kb_doc_shares where tenant_id = ${tenantId}
    and doc_id = ${wrong}`.execute(admin)).rows[0]?.n, 0);
});

void test('(455) 兩道檢查各自擋得住：只靠資料庫規則、只靠權限服務', async () => {
  const quote = await requireDoc('業務/報價.md');
  const inDatabase = async (who: Who) => (await withSession(db, sessionOf(who),
    (tx) => sql`select id from kb_docs where id = ${quote}`.execute(tx))).rows.length;
  // The database alone: even asked directly, carl gets no row.
  assert.deepEqual([await inDatabase('amy'), await inDatabase('carl')], [1, 0]);
  // The permission service alone: it says no for everyone, while the database would show amy the row.
  const refusing = new Proxy(sync.authz, { get(target, name) {
    if (name === 'canReadKbDoc') return () => Promise.resolve(false);
    if (name === 'listReadableKbDocs') return () => Promise.resolve([]);
    const value = Reflect.get(target, name) as unknown;
    return typeof value === 'function' ? (value as (...input: unknown[]) => unknown).bind(target) : value;
  } });
  const guarded = new TestAuthzSync(db, refusing, () => undefined,
    { retry: { off: 'reads only, through a service that refuses: the file\'s own sync retries its pushes' } });
  const other = createApp(db, () => Promise.resolve(sessionOf('amy')), audit,
    { authzSync: guarded, kb: new KbService(db, guarded, () => undefined), rateLimits: relaxed() });
  assert.equal((await other.request('/api/kb/docs/' + quote)).status, 404);
  const listed = kbTree.parse(await (await other.request('/api/kb/tree')).json());
  assert.deepEqual(listed.items.flatMap((space) => space.docs.map((doc) => doc.path)), []);
  assert.equal(await readStatus('amy', quote), 200, 'control: with the real service');
});

void test('(466) 貼回公開頻道的答案最高只用到內部，私人頻道可以更高', async () => {
  write('公告/影印機.md', '內部', '# 影印機校正\n\n影印機每天清晨校正 6,254 張。');
  write('公告/編制.md', '機密', '# 年度編制\n\n年度編制上限 4,821 席。');
  commit('kb test: an internal and a confidential company-wide note');
  await syncOnce();
  const copier = await requireDoc('公告/影印機.md');
  const headcount = await requireDoc('公告/編制.md');
  assert.equal(await readStatus('amy', headcount), 200, 'control: amy reads the confidential company-wide note herself');
  const floor = await requireDoc('業務/底價.md');
  const quote = await requireDoc('業務/報價.md');
  const high = await anotherAgent('inner');
  const open = channelRecord.parse(await ok(call('alice', '/channels',
    { name: '公開討論 ' + randomUUID().slice(0, 8), visibility: 'public', member_ids: [ids.amy] }), 201)).id;
  const inPublic = await askInChannel('amy', open, high, askFloor);
  assert.ok(!inPublic.payload.includes('9,317') && !inPublic.payload.includes(floor));
  assert.equal((await inPublic.read(floor)).status, 404);
  assert.equal((await inPublic.read(headcount)).status, 404, 'confidential stays out, also when it is company-wide');
  assert.equal((await inPublic.read(copier)).status, 200, 'control: internal is still used in a public channel');
  assert.equal((await inPublic.read(quote)).status, 404, 'a document of one channel stays out of a public channel');
  await inPublic.complete('收到。');
  const closed = await askInChannel('amy', await privateChannel(['amy']), high, askFloor);
  assert.ok(closed.payload.includes('9,317'), 'control: the same Agent and members in a private channel');
  assert.equal((await closed.read(floor)).status, 200);
  assert.equal((await closed.read(headcount)).status, 200);
  await closed.complete('收到。');
});

void test('(467、477) 交接鏈上任何一個公司 Agent 讀不到的等級，後面接手的也拿不到，讀不到機密就沒有 Drive', async () => {
  const floor = await requireDoc('業務/底價.md');
  const high = await anotherAgent('inner');
  const direct = await askDm('amy', high, askFloor, 'internal');
  assert.ok(direct.payload.includes('9,317'), 'control: asked directly, the 內圈 Agent is handed the confidential note');
  assert.equal(direct.drive, true, 'control: asked directly, it is offered Drive');
  await direct.complete('收到。');
  const first = await askDm('amy', internalAgent, askFloor, 'internal');
  assert.equal(first.drive, false);
  const child = await handOver('amy', first, high);
  assert.equal(child.drive, false, 'the same 內圈 Agent after an 外圈 one is not offered Drive');
  assert.ok(!child.payload.includes('9,317') && !child.payload.includes(floor), 'the 外圈 Agent before it caps the chain');
  assert.equal((await child.search('9,317')).total, 0);
  assert.equal((await child.read(floor)).status, 404);
  assert.equal((await child.read(await requireDoc('業務/報價.md'))).status, 200, 'control');
  await child.complete('收到。');
});

void test(' 幕僚裡 @ 公司 Agent 也照職位上限', async () => {
  const floor = await requireDoc('業務/底價.md');
  await ok(call('amy', '/staff/requests', { body: mention(internalAgent) + ' ' + askFloor }), 201);
  const task = await claim('amy');
  assert.ok(!task.payload.includes('9,317') && !task.payload.includes(floor));
  assert.ok(task.payload.includes('12,731'), 'control: the internal quote reaches the same task');
  assert.equal((await task.read(floor)).status, 404);
  await task.complete('收到。');
});

void test(' Agent 交給 Agent 的子任務延續原頻道的讀取範圍', async () => {
  const quote = await requireDoc('業務/報價.md');
  const helper = await anotherAgent('outer');
  const sales = await handOver('amy', await askInChannel('amy', salesChannel, internalAgent, askQuote), helper);
  assert.equal((await sales.read(quote)).status, 200, 'control: everyone in the sales channel reads the quote');
  await sales.complete('收到。');
  const mixed = await privateChannel(['amy', 'carl']);
  const child = await handOver('amy', await askInChannel('amy', mixed, internalAgent, askQuote), helper);
  assert.ok(!child.payload.includes('12,731') && !child.payload.includes(quote));
  assert.equal((await child.search('12,731')).total, 0);
  assert.equal((await child.search('週會')).total, 1, 'control');
  assert.equal((await child.read(quote)).status, 404);
  await child.complete('找不到資料。');
});

// ---- The exclusion list is about the AI; people keep their rights -------------------------------------------------

void test('名稱符合「AI 不讀」規則的文件：AI 每條路都讀不到，人照原本權限看、改、搬、丟、刪', async () => {
  // An editable source with Amy's own space and one for the whole company.
  const source = 'kbs_s6p02_own_' + suffix;
  const key = suffix + randomUUID().replaceAll('-', '').slice(0, 16);
  const own = 'ksp_' + key, shared = 'ksp_' + Array.from(key).reverse().join('');
  const note = 'kbd_s6p02_note_' + suffix, index = 'kbd_s6p02_index_' + suffix;
  const fake = 'd'.repeat(40);
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by,
      canonical, imported_at, imported_commit) values (${source}, ${tenantId}, '可編輯知識庫', 'example/kb-own', 'main',
      ${ids.alice}, 60, ${ids.alice}, 'postgres', now(), ${fake})`.execute(admin);
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup) values
    (${own}, ${tenantId}, ${source}, '個人-amy', 'personal', ${ids.amy}, true),
    (${shared}, ${tenantId}, ${source}, '共用', 'tenant', null, true)`.execute(admin);
  await openSpaces(admin, tenantId, [own, shared]);
  for (const [id, path, title, body] of [
    [note, '個人-amy/小組代號.md', '小組代號', '小組代號橘貓是 4,417 號，目錄見 [[個人-amy/目錄]]。'],
    [index, '個人-amy/目錄.md', '目錄', '小組代號見 [[個人-amy/小組代號]]。'],
  ] as const) {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level,
      commit, rev) values (${id}, ${tenantId}, ${source}, ${own}, ${path}, ${title}, ${body}, 'internal', 'internal',
      ${fake}, 1)`.execute(admin);
  }
  const objects = [{ type: 'kb_space' as const, id: own }, { type: 'kb_space' as const, id: shared },
    { type: 'kb_doc' as const, id: note }, { type: 'kb_doc' as const, id: index }];
  for (const object of objects) await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, objects), true);

  const open = async (who: Who, id: string) => kbDocDetail.parse(await ok(call(who, '/kb/docs/' + id), 200));
  const marked = async (who: Who) => kbTree.parse(await ok(call(who, '/kb/tree'), 200)).items
    .flatMap((space) => space.docs).find((doc) => doc.id === note)?.ai_excluded;
  const act = async (who: Who, path: string, body: object, status = 200, method = 'POST') =>
    ok(call(who, '/kb/docs/' + note + path, { ...body, base_rev: (await open('amy', note)).rev }, method), status);
  const question = '小組代號橘貓是幾號？';

  // Control: the AI gets it on every path while the name matches nothing.
  const running = await ask('amy', question);
  assert.ok(running.payload.includes('4,417'), 'control: the excerpt');
  assert.ok((await running.list()).includes('個人-amy/小組代號.md'), 'control: the list');
  assert.equal((await running.search('4,417')).total, 1, 'control: the search');
  assert.equal((await running.read(note)).status, 200, 'control: the read');
  const linked = kbDocDetail.parse((await running.read(index)).json);
  assert.deepEqual([linked.links.map((link) => link.doc_id), linked.backlinks.map((doc) => doc.id)], [[note], [note]]);
  assert.equal((await open('amy', note)).ai_excluded, undefined);

  // A fixed rule (*密碼*) matches the new name. No sync is involved: the document stays.
  await act('amy', '/rename', { path: '個人-amy/密碼-小組代號.md' });
  const aiSeesNothing = async (path: string) => {
    assert.ok(!(await running.list()).includes(path), 'the AI list');
    assert.equal((await running.search('4,417')).total, 0, 'the AI search');
    assert.equal((await running.read(note)).status, 404, 'the AI read');
  };
  await aiSeesNothing('個人-amy/密碼-小組代號.md');
  const beside = kbDocDetail.parse((await running.read(index)).json);
  assert.deepEqual([beside.links.map((link) => link.doc_id), beside.backlinks], [[null], []], 'no link leads the AI there');
  await running.complete('收到。');
  const later = await ask('amy', question);
  assert.ok(!later.payload.includes('4,417') && !later.payload.includes(note), 'no excerpt either');
  await later.complete('找不到資料。');

  // Amy still has it everywhere, marked; a colleague without the right still finds nothing.
  assert.equal(await marked('amy'), true);
  assert.deepEqual((await search('amy', '4,417')).items.map((hit) => [hit.doc.id, hit.doc.ai_excluded]), [[note, true]]);
  assert.equal((await open('amy', note)).ai_excluded, true);
  const page = await open('amy', index);
  assert.deepEqual(page.links.map((link) => link.doc_id), [note]);
  assert.deepEqual(page.backlinks.map((doc) => [doc.id, doc.ai_excluded]), [[note, true]]);
  const versions = kbRevisionList.parse(await ok(call('amy', '/kb/docs/' + note + '/revisions'), 200)).items;
  assert.equal(versions[0]?.origin, 'rename');
  await ok(call('amy', '/kb/docs/' + note + '/revisions/' + String(versions[0]?.rev)), 200);
  for (const who of ['carl', 'dan', 'alice'] as const) {
    assert.equal(await readStatus(who, note), 404, who);
    assert.equal((await search(who, '4,417')).total, 0, who);
  }

  // She edits it and renames it back (the AI reads it again), then moves it to the company's space under the matching name.
  assert.equal(kbDocSaved.parse(await act('amy', '/body', { body: '小組代號橘貓改成 5,528 號。' }, 200, 'PUT')).changed, true);
  await act('amy', '/rename', { path: '個人-amy/小組代號.md' });
  assert.equal(await marked('amy'), undefined);
  const again = await ask('amy', question);
  assert.equal((await again.read(note)).status, 200, 'the name no longer matches');
  await again.complete('收到。');
  await act('amy', '/rename', { path: '個人-amy/密碼-小組代號.md' });
  await act('amy', '/archive', { archived: true });
  await act('amy', '/archive', { archived: false });
  await act('amy', '/move', { space_id: shared, confirm_more_readers: true });
  assert.equal((await open('carl', note)).ai_excluded, true, 'a colleague reads the company space as before');
  const colleague = await ask('carl', question);
  assert.ok(!colleague.payload.includes('5,528') && !(await colleague.list()).some((path) => path.includes('密碼')));
  assert.equal((await colleague.read(note)).status, 404);
  await colleague.complete('找不到資料。');

  // The trash: listed and marked for those who manage it, taken back, and deleted for good only by the core tier.
  const trash = async (who: Who) => kbTrashList.parse(await ok(call(who, '/kb/trash'), 200)).items
    .filter((item) => item.id === note).map((item) => [item.ai_excluded, item.rev] as const);
  await act('amy', '/trash', {});
  const [inTrash] = await trash('amy');
  assert.ok(inTrash[0], 'in the trash, marked');
  await ok(call('amy', '/kb/docs/' + note + '/untrash', { base_rev: inTrash[1] }), 200);
  assert.equal(await readStatus('amy', note), 200);
  await act('amy', '/trash', {});
  await ok(call('amy', '/kb/docs/' + note, undefined, 'DELETE'), 403);
  await ok(call('alice', '/kb/docs/' + note, undefined, 'DELETE'), 200);
  assert.deepEqual(await trash('alice'), []);
  assert.equal(await readStatus('amy', note), 404);
});
