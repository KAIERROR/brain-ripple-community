// S4-c Google Drive connector, against a fixture Drive (CI never contacts Google). Acceptance:
//  1. A file shared only with Alice: Alice's Agent DM finds it and cites it; Bob's cannot see that it exists.
//  2. A channel @Agent task has no Drive tools; calls are refused and the answer has no Drive content.
//  3. Reading Drive raises the task to confidential; a demoted asker's task ends with a permission change.
//  4. Not linked, revoked or expired with a failed refresh: the tool answers a hint and the task still completes.
//  5. Unlinking deletes the tokens; the audit log has one link and one unlink entry.
//  (6, the shared 8-call limit, is in apps/bridge/test/drive-qa.test.ts; 7 is `pnpm license:scan`.)
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { strToU8, zipSync } from 'fflate';
import { sql } from 'kysely';
import { z } from 'zod';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { startBridge } from '@brain-ripple/bridge-mock/src/bridge.ts';
import { finalTaskStatuses, staffRequestResult, taskList, taskRecord } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, claimResponse, eventsResponse } from '@brain-ripple/contracts/bridge';
import { driveMessages, driveOffMessage, driveReadResult, driveScope, driveSearchResult, driveStatus } from '@brain-ripple/contracts/drive';
import { aiExcludeDefaults, kbMaxFileBytes } from '@brain-ripple/contracts/kb';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import { executeWithEngines } from '../../bridge/src/engine.ts';
import { fakeEngines } from '../../bridge/src/fake.ts';
import { driveQaTools, kbQaTools } from '../../bridge/src/kb-qa.ts';
import { createApp } from '../src/app.ts';
import { fixtureCompanyDrive } from '../src/company-drive.ts';
import { AgentAccess } from '../src/agents.ts';
import type { AuditInput } from '../src/audit-port.ts';
import { createAuthenticated, makeAuth } from '../src/auth.ts';
import { memoryAuthz, withTimeout } from '../src/authz.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import {
  DriveService, DriveUnavailableError, betterAuthDriveTokens, driveCallTimeoutMs, driveDeadlineMs, driveExcludedBy, driveFolderDepth,
  driveFolderPaths, driveTokenTimeoutMs, fixtureDriveClient, fixtureDriveToken, googleDriveClient,
} from '../src/drive.ts';
import type { FixtureDriveFile, FixtureDriveFolder } from '../src/drive.ts';
import { KbService } from '../src/kb.ts';
import { Orchestrator, readTaskRow } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { joinAsFixture } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to read stored tokens');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
/** Tests about Drive itself, not the exclude list (which every call must now pass). */
const noExclude = () => false as const;
const run = randomUUID().slice(0, 8);
const people = {
  alice: { id: 'usr_dr_alice_' + run, email: 'alice-dr-' + run + '@example.test', role: 'admin', tier: 'core' },
  bob: { id: 'usr_dr_bob_' + run, email: 'bob-dr-' + run + '@example.test', role: 'member', tier: 'inner' },
  carol: { id: 'usr_dr_carol_' + run, email: 'carol-dr-' + run + '@example.test', role: 'member', tier: 'outer' },
  erin: { id: 'usr_dr_erin_' + run, email: 'erin-dr-' + run + '@example.test', role: 'member', tier: 'inner' },
} as const;
type Who = keyof typeof people;

const googleDoc = 'application/vnd.google-apps.document';
const files: FixtureDriveFile[] = [
  { id: 'aliceOnlyBudget' + run, name: '第三季預算草稿', mime_type: googleDoc, shared_with: [people.alice.email],
    text: '只分享給 Alice。行銷預算 120 萬，研發預算 300 萬。' },
  { id: 'sharedNotes' + run, name: '週會筆記.md', mime_type: 'text/markdown',
    shared_with: [people.alice.email, people.bob.email, people.carol.email], text: '# 週會筆記\n\n下週一發佈 S4。' },
  { id: 'slides' + run, name: '產品簡報', mime_type: 'application/vnd.google-apps.presentation',
    shared_with: [people.alice.email], text: '簡報' },
  { id: 'pwSheet' + run, name: '伺服器密碼', mime_type: googleDoc, shared_with: [people.alice.email],
    text: '假的密碼頁，不能被 AI 讀到。藍鯨暗號' },
  { id: 'payroll' + run, name: '薪資表 2026.md', mime_type: 'text/markdown', shared_with: [people.alice.email],
    text: '# 假薪資表\n\n藍鯨暗號 薪資' },
  { id: 'hrPay' + run, name: '2026.xlsx', mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    shared_with: [people.alice.email], text: '藍鯨薪資夾 假薪資', parent: 'fPay' + run },
  { id: 'hrLeave' + run, name: '請假規則.md', mime_type: 'text/markdown', shared_with: [people.alice.email],
    text: '# 請假規則\n\n藍鯨薪資夾 對照組', parent: 'fLeave' + run },
  { id: 'hiddenPay' + run, name: '獎金.md', mime_type: 'text/markdown', shared_with: [people.alice.email],
    text: '藍鯨薪資夾 上層看不到', parent: 'fPayHidden' + run },
  { id: 'nfd' + run, name: 'パスワード一覧.md'.normalize('NFD'), mime_type: 'text/markdown', shared_with: [people.alice.email],
    text: '假的 NFD 檔名' },
];
const folders: FixtureDriveFolder[] = [
  { id: 'fCompany' + run, name: '公司' },
  { id: 'fHr' + run, name: '人資', parent: 'fCompany' + run },
  { id: 'fPay' + run, name: '薪資', parent: 'fHr' + run },
  { id: 'fLeave' + run, name: '請假', parent: 'fHr' + run },
  { id: 'fHrHidden' + run, name: '人資', shared_with: [people.bob.email] },
  { id: 'fPayHidden' + run, name: '薪資', parent: 'fHrHidden' + run },
];
const [aliceFile, sharedFile] = files as [FixtureDriveFile, FixtureDriveFile];

const openFgaUrl = process.env.OPENFGA_TEST_URL;
const fga = openFgaUrl ? openFgaAuthz({ apiUrl: openFgaUrl, ...fgaTestOptions }) : memoryAuthz();
const sync = new TestAuthzSync(db, withTimeout(fga, 2500), () => undefined);
const access = new AgentAccess(sync);
const audited: AuditInput[] = [];
const recordingAudit = { async record(tx: Parameters<typeof audit.record>[0], input: AuditInput) {
  await audit.record(tx, input);
  audited.push(input);
} };
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const resolveSession = (request: Request): Promise<DbSession | null> => {
  const userId = /(?:^|;\s*)or_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  const who = Object.values(people).find((person) => person.id === userId);
  return Promise.resolve(who ? { tenantId, userId: who.id } : null);
};
const authConfig = {
  baseURL: 'http://localhost:4310', webOrigin: 'http://localhost:5187', secret: randomUUID() + randomUUID(),
  google: { clientId: 'fixture.apps.googleusercontent.com', clientSecret: 'fixture-only' },
};
// The real token path: better-auth decrypts the stored grant and refreshes it when it is about to expire.
const drive = new DriveService(db, fixtureDriveClient(files, folders), betterAuthDriveTokens(db, makeAuth(db, authConfig).api));
const orchestrator = new Orchestrator(db, recordingAudit, access, { log: () => undefined });
const appOptions = {
  agentAccess: access, rateLimits: relaxed(), orchestrator, bridgeTokenPepper: 'test-pepper-' + run,
  kb: new KbService(db, sync, () => undefined), drive,
};
const app = createApp(db, resolveSession, recordingAudit, { ...appOptions, driveEnabled: true });
/** The same server without DRIVE_ENABLED. */
const driveOffApp = createApp(db, resolveSession, recordingAudit, appOptions);
let server: Server;
let base = '';

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, person] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: person.id, name, email: person.email, emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, person.id, person.tier);
    }
  });
  for (const person of Object.values(people)) {
    await withSession(db, { tenantId, userId: person.id },
      (tx) => sql`select br_create_staff(${tenantId}, ${person.id})`.execute(tx));
  }
  await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  base = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port);
});

after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  await db.destroy();
  await admin.destroy();
});

// ---- Helpers -----------------------------------------------------------------------------

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch(base + '/api' + path, {
    method,
    headers: { cookie: 'or_user=' + people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json: unknown = response.status === 204 ? null : await response.json();
  return { status: response.status, json };
}

async function bridgeCall(token: string, path: string, body: object) {
  const response = await fetch(base + '/api/bridge' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const json: unknown = response.status === 204 ? null : await response.json();
  return { status: response.status, json };
}

const accounts = [{ engine: 'claude' as const, account: 'personal' as const, models: ['sonnet'] }];

async function pair(who: Who) {
  const { status, json } = await call(who, '/bridges', { device_name: 'Drive 測試 ' + run });
  assert.equal(status, 201, JSON.stringify(json));
  const paired = bridgePairResult.parse(json);
  assert.equal((await bridgeCall(paired.token, '/heartbeat', { accounts, running_task_ids: [] })).status, 200);
  return paired.token;
}

const agents = new Map<Who, { id: string; name: string }>();
async function personalAgent(who: Who) {
  const known = agents.get(who);
  if (known) return known;
  const created = await call(who, '/agents', {
    kind: 'personal', name: 'Drive 助理 ' + who + ' ' + run, system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '測試用', skills: [], examples: [] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const agent = agentDetail.parse(created.json);
  agents.set(who, { id: agent.id, name: agent.name });
  return { id: agent.id, name: agent.name };
}

/** Sends an Agent DM (the only place Drive is offered) and returns the task id. */
async function askInDm(who: Who, body: string, fresh = false) {
  const agent = await personalAgent(who);
  const asked = await call(who, '/agents/' + agent.id + '/direct-messages', { body, ...(fresh && { conversation: 'new' }) });
  assert.equal(asked.status, 201, JSON.stringify(asked.json));
  const taskId = staffRequestResult.parse(asked.json).task?.id;
  assert.ok(taskId);
  return taskId;
}

async function waitUntil<T>(check: () => Promise<T>, timeoutMs: number, what: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await check();
    if (answer) return answer;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
}

async function claim(token: string, taskId: string) {
  return waitUntil(async () => {
    const task = claimResponse.parse((await bridgeCall(token, '/claim', {})).json).task;
    return task?.task_id === taskId ? task : undefined;
  }, 10_000, 'claim ' + taskId);
}

const taskRow = (who: Who, taskId: string) => withSession(db, { tenantId, userId: people[who].id },
  (tx) => readTaskRow(tx, { tenantId, userId: people[who].id }, taskId));

async function finished(who: Who, taskId: string) {
  return waitUntil(async () => {
    const row = await taskRow(who, taskId);
    return row && (finalTaskStatuses as readonly string[]).includes(row.status) ? row : undefined;
  }, 20_000, 'task ' + taskId + ' to finish');
}

const done = { status: 'succeeded', text: '完成', summary: '完成', engine: 'claude', account: 'personal', model_used: 'sonnet' };

/** Stores a Drive grant the way the link callback does (account row with drive.readonly and a token). */
async function linkDrive(who: Who, token = fixtureDriveToken(people[who].email),
  extra: { refreshToken?: string; expiresAt?: Date } = {}) {
  await sql`delete from "account" where "userId" = ${people[who].id}`.execute(admin);
  await sql`insert into "account" (id, "accountId", "providerId", "userId", "accessToken", "refreshToken",
      "accessTokenExpiresAt", scope, "createdAt", "updatedAt")
    values (${'acc_' + randomUUID()}, ${'google-' + who + '-' + run}, 'google', ${people[who].id}, ${token},
      ${extra.refreshToken ?? null}, ${extra.expiresAt ?? null}, ${'openid,email,profile,' + driveScope}, now(), now())`.execute(admin);
}

const runners: { stop(): Promise<void> }[] = [];
/** The person's real runner loop (fake engine, no AI) with knowledge and Drive tools, as `dev:bridge` wires it. */
async function startRunner(who: Who) {
  const token = await pair(who);
  const bridge = startBridge({
    apiUrl: base, token, accounts, heartbeatMs: 200,
    execute: executeWithEngines(fakeEngines(['claude:personal:sonnet'])),
    kb: (taskId, signal) => kbQaTools(base, token, taskId, signal),
    drive: (taskId, signal) => driveQaTools(base, token, taskId, signal),
    log: () => undefined,
  });
  runners.push(bridge);
  return bridge;
}
after(async () => { await Promise.all(runners.map((runner) => runner.stop())); });

// ---- 1. Per-person Drive visibility ----------------------------------------------------------

void test('#1: Alice\'s Agent DM finds and cites a file shared only with her; Bob cannot tell it exists', async () => {
  await linkDrive('alice');
  await linkDrive('bob');
  const aliceRunner = await startRunner('alice');
  const aliceTask = await askInDm('alice', '幫我找 [Drive:預算草稿]');
  const aliceRow = await finished('alice', aliceTask);
  assert.equal(aliceRow.status, 'succeeded', aliceRow.error_message ?? '');
  assert.ok(aliceRow.result?.includes('行銷預算 120 萬'), 'Alice gets the content');
  assert.ok(aliceRow.result?.includes('[[drive:' + aliceFile.id + '|' + aliceFile.name + ']]'), 'with a Drive citation');
  assert.ok(aliceRow.result?.includes('<data source="drive_file"'), 'Drive content reaches the model as data');
  await aliceRunner.stop();

  const bobRunner = await startRunner('bob');
  const bobTask = await askInDm('bob', '幫我找 [Drive:預算草稿]');
  const bobRow = await finished('bob', bobTask);
  assert.equal(bobRow.status, 'succeeded');
  assert.ok(!bobRow.result?.includes('預算 120 萬') && !bobRow.result?.includes(aliceFile.id), 'nothing of Alice\'s file');
  assert.ok(bobRow.result?.includes('查無結果'));
  await bobRunner.stop();

  // Asking for Alice's file by id answers exactly like a file that does not exist.
  const token = await pair('bob');
  const probe = await askInDm('bob', '讀一下檔案');
  await claim(token, probe);
  const byId = driveReadResult.parse((await bridgeCall(token, '/tasks/' + probe + '/drive/files/' + aliceFile.id, {})).json);
  const missing = driveReadResult.parse((await bridgeCall(token, '/tasks/' + probe + '/drive/files/noSuchFile' + run, {})).json);
  assert.deepEqual(byId, missing);
  assert.deepEqual(byId, { status: 'unavailable', reason: 'not_found', message: driveMessages.not_found });
  const search = driveSearchResult.parse((await bridgeCall(token, '/tasks/' + probe + '/drive/search', { query: '預算' })).json);
  assert.deepEqual(search, { status: 'ok', items: [] });
  // Another person's Bridge cannot use this task (not the claiming Bridge).
  const alice = await pair('alice');
  assert.equal((await bridgeCall(alice, '/tasks/' + probe + '/drive/search', { query: '預算' })).status, 404);
  assert.equal((await bridgeCall(token, '/tasks/' + probe + '/complete', done)).status, 204);
});

// ---- 2. Channel tasks never read Drive ------------------------------------------------------

void test('#2: a channel @Agent task gets no Drive tools; calls are refused and the answer has no Drive content', async () => {
  const channel = await call('alice', '/channels', { name: 'Drive 頻道 ' + run, visibility: 'private', member_ids: [people.bob.id] });
  assert.equal(channel.status, 201, JSON.stringify(channel.json));
  const channelId = (channel.json as { id: string }).id;
  const created = await call('alice', '/agents', {
    kind: 'team', name: 'Drive 頻道助理 ' + run, system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '測試用', skills: [], examples: [] }, home_channel_id: channelId, position: 'outer', grants: [],
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const agent = agentDetail.parse(created.json);
  const token = await pair('alice');
  const posted = await call('alice', '/channels/' + channelId + '/messages', {
    topic: '一般', body: '@[' + agent.name + '](' + agent.id + ') 幫我找 [Drive:預算草稿]',
  });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const claimed = await waitUntil(async () => claimResponse.parse((await bridgeCall(token, '/claim', {})).json).task ?? undefined,
    10_000, 'claim channel task');
  assert.equal(claimed.drive, undefined, 'the runner is not offered Drive tools');
  const search = driveSearchResult.parse((await bridgeCall(token, '/tasks/' + claimed.task_id + '/drive/search', { query: '預算' })).json);
  assert.deepEqual(search, { status: 'unavailable', reason: 'channel', message: driveMessages.channel });
  const read = driveReadResult.parse((await bridgeCall(token, '/tasks/' + claimed.task_id + '/drive/files/' + aliceFile.id, {})).json);
  assert.equal(read.status === 'unavailable' && read.reason, 'channel');
  // The runner's own answer for this task (fake engine without Drive tools) carries the refusal only.
  const [engine] = fakeEngines(['claude:personal:sonnet']);
  assert.ok(engine);
  const answer = await engine.run({ model: 'sonnet', cwd: '.', task: claimed, tools: {
    signal: new AbortController().signal, emit: () => Promise.resolve({ results: [] }), requestAction: () => Promise.resolve(false),
  } });
  assert.ok(answer.text.includes(driveMessages.channel));
  assert.ok(!answer.text.includes('行銷預算'));
  assert.equal((await bridgeCall(token, '/tasks/' + claimed.task_id + '/complete', { ...done, text: answer.text })).status, 204);
  const row = await taskRow('alice', claimed.task_id);
  assert.ok(row && dataLevelRank[row.data_level] < dataLevelRank.secret);
  assert.ok(!row.result?.includes('行銷預算'));
});

// ---- 3. Confidential level and demotion ---------------------------------------------------------

void test('#3: reading Drive raises the task to confidential; a demoted asker\'s task ends on the permission change', async () => {
  await linkDrive('bob');
  const token = await pair('bob');
  const taskId = await askInDm('bob', '幫我整理一下');
  await claim(token, taskId);
  const before = await taskRow('bob', taskId);
  assert.ok(before && dataLevelRank[before.data_level] < dataLevelRank.confidential, 'starts below confidential');
  const read = driveReadResult.parse((await bridgeCall(token, '/tasks/' + taskId + '/drive/files/' + sharedFile.id, {})).json);
  assert.equal(read.status, 'ok');
  const raised = await taskRow('bob', taskId);
  assert.ok(raised);
  assert.equal(raised.data_level, 'confidential');
  assert.equal(raised.kb_level, 'confidential');
  const view = taskRecord.parse((await call('bob', '/tasks/' + taskId)).json);
  assert.ok(dataLevelRank[view.handoff.data_level] < dataLevelRank.confidential, 'handed off below confidential');
  assert.equal(view.data_level, 'confidential');
  const listed = taskList.parse((await call('bob', '/tasks?limit=100')).json).items.find((task) => task.id === taskId);
  assert.equal(listed?.data_level, 'confidential');
  const fileReads = audited.filter((entry) => entry.action === 'drive.file_read' && entry.objectId === taskId);
  assert.deepEqual(fileReads.map((entry) => entry.metadata), [{ drive_file_id: sharedFile.id }], 'file id only, no content');
  const raises = audited.filter((entry) => entry.action === 'task.level_raised' && entry.objectId === taskId);
  assert.deepEqual(raises.map((entry) => [entry.actorId, entry.metadata]),
    [[people.bob.id, { from: before.data_level, to: 'confidential', cause: 'drive' }]]);

  const setTier = async (value: string) => {
    const changed = await call('alice', '/members/' + people.bob.id + '/tier', { tier: value }, 'PUT');
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
  };
  await setTier('outer');
  try {
    await bridgeCall(token, '/tasks/' + taskId + '/complete', { ...done, text: '週會筆記：下週一發佈 S4。' });
    const row = await taskRow('bob', taskId);
    assert.ok(row);
    assert.equal(row.status, 'failed');
    assert.equal(row.error_kind, 'permission');
    assert.equal(row.result, null);
  } finally {
    await setTier('inner');
  }
});

void test('#3: an asker who may not read confidential data gets a hint instead of Drive content', async () => {
  await linkDrive('carol');
  const token = await pair('carol');
  const taskId = await askInDm('carol', '幫我找週會筆記');
  await claim(token, taskId);
  const search = driveSearchResult.parse((await bridgeCall(token, '/tasks/' + taskId + '/drive/search', { query: '週會' })).json);
  assert.deepEqual(search, { status: 'unavailable', reason: 'tier', message: driveMessages.tier });
  assert.equal((await bridgeCall(token, '/tasks/' + taskId + '/complete', done)).status, 204);
  assert.equal((await taskRow('carol', taskId))?.status, 'succeeded');
});

// ---- A server that does not use Google Drive ------------------------------------------------------

void test('a task claimed with Drive tools can no longer search or read once the server does not use Google Drive', async () => {
  await linkDrive('alice');
  const token = await pair('alice');
  const taskId = await askInDm('alice', '幫我整理一下', true);
  assert.equal((await claim(token, taskId)).drive, true);
  const off = { status: 'unavailable', reason: 'drive_error', message: driveOffMessage };
  const askOff = async (path: string, body: object) => {
    const response = await driveOffApp.request('/api/bridge/tasks/' + taskId + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    const json: unknown = await response.json();
    return json;
  };
  assert.deepEqual(driveSearchResult.parse(await askOff('/drive/search', { query: '預算' })), off);
  assert.deepEqual(driveReadResult.parse(await askOff('/drive/files/' + aliceFile.id, {})), off);
  const untouched = await taskRow('alice', taskId);
  assert.ok(untouched && dataLevelRank[untouched.data_level] < dataLevelRank.confidential, 'nothing was read');
  assert.ok(!audited.some((entry) => entry.action === 'drive.file_read' && entry.objectId === taskId));

  // Control: the same task, link and file on the server that uses Drive.
  const found = driveSearchResult.parse((await bridgeCall(token, '/tasks/' + taskId + '/drive/search', { query: '預算' })).json);
  assert.ok(found.status === 'ok' && found.items.some((file) => file.id === aliceFile.id));
  const read = driveReadResult.parse((await bridgeCall(token, '/tasks/' + taskId + '/drive/files/' + aliceFile.id, {})).json);
  assert.equal(read.status, 'ok');
  assert.equal((await bridgeCall(token, '/tasks/' + taskId + '/complete', done)).status, 204);
});

// ---- 4. Missing or failed grants ---------------------------------------------------------------

void test('#4: not linked, revoked, or expired with a failed refresh: a hint, and the task still completes', async (t) => {
  const realFetch = globalThis.fetch;
  let refresh: 'fail' | 'ok' = 'fail';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://oauth2.googleapis.com/token') {
      return refresh === 'ok'
        ? Response.json({ access_token: fixtureDriveToken(people.bob.email), token_type: 'Bearer', expires_in: 3600 })
        : Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    if (!href.startsWith(base)) throw new Error('Unexpected external request: ' + new URL(href).host);
    return realFetch(input, init);
  });
  const token = await pair('bob');
  const taskId = await askInDm('bob', '幫我找週會筆記');
  await claim(token, taskId);
  const search = async () => driveSearchResult.parse((await bridgeCall(token, '/tasks/' + taskId + '/drive/search', { query: '週會' })).json);
  const notLinked = { status: 'unavailable', reason: 'not_linked', message: driveMessages.not_linked };

  await sql`delete from "account" where "userId" = ${people.bob.id}`.execute(admin);
  assert.deepEqual(await search(), notLinked, 'never linked');
  await linkDrive('bob', 'revoked-by-google');
  assert.deepEqual(await search(), notLinked, 'revoked grant');
  await linkDrive('bob', 'expired', { refreshToken: 'fixture-refresh:' + people.bob.email, expiresAt: new Date(Date.now() - 60_000) });
  assert.deepEqual(await search(), notLinked, 'expired and the refresh fails');
  // Control: the same expired grant with a working refresh reads again, and the new token is stored encrypted.
  refresh = 'ok';
  const after = await search();
  assert.equal(after.status, 'ok');
  assert.ok(after.items.some((file) => file.id === sharedFile.id));
  const stored = (await sql<{ accessToken: string }>`select "accessToken" from "account" where "userId" = ${people.bob.id}`.execute(admin)).rows[0];
  assert.ok(!stored.accessToken.includes('fixture-drive'), 'refreshed token is encrypted at rest');

  assert.equal((await bridgeCall(token, '/tasks/' + taskId + '/complete', done)).status, 204);
  assert.equal((await taskRow('bob', taskId))?.status, 'succeeded');
});

// ---- 5. Link and unlink through Google (mocked), tokens and audit --------------------------------

void test('#5: linking stores an encrypted drive.readonly grant; unlinking deletes it; both are audited', async (t) => {
  const email = 'linker-' + run + '@example.test';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-google', alg: 'RS256', use: 'sig' };
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const codes = new Map<string, { idToken: string; drive: boolean }>();
  const idToken = (nonce: string | null) => {
    const iat = Math.floor(Date.now() / 1000);
    const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({
      sub: 'linker-' + run, email, email_verified: true, iss: 'https://accounts.google.com', aud: authConfig.google.clientId,
      name: 'Linker', iat, exp: iat + 300, nonce,
    });
    return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
  };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = input instanceof Request ? await input.text()
        : init?.body instanceof URLSearchParams || typeof init?.body === 'string' ? init.body : '';
      const issued = codes.get(new URLSearchParams(body).get('code') ?? '');
      assert.ok(issued);
      return Response.json(issued.drive ? {
        id_token: issued.idToken, access_token: fixtureDriveToken(email), refresh_token: 'fixture-refresh:' + email,
        token_type: 'Bearer', expires_in: 3600, scope: 'openid email profile ' + driveScope,
      } : { id_token: issued.idToken, access_token: 'sign-in-access', refresh_token: 'sign-in-refresh', token_type: 'Bearer', expires_in: 300 });
    }
    throw new Error('Unexpected external request');
  });
  const events: AuditInput[] = [];
  const authed = createAuthenticated(db, { ...authConfig, allowedEmails: new Set([email]) }, { async record(tx, input) {
    await audit.record(tx, input);
    events.push(input);
  } }, { authz: memoryAuthz(), driveClient: fixtureDriveClient([{ ...aliceFile, shared_with: [email] }]),
    driveEnabled: true, notice: { preaccepted: new Set([email]) } });
  const request = (path: string, init?: RequestInit) => authed.app.request(authConfig.baseURL + path, init);
  // Like a browser: an expired (empty) cookie is dropped, so the used sign-in state cookie does not shadow the new one.
  const cookies = (response: Response) => response.headers.getSetCookie().map((value) => value.split(';')[0] ?? '')
    .filter((pair) => !pair.endsWith('=')).join('; ');
  const jsonHeaders = { origin: authConfig.webOrigin, 'content-type': 'application/json' };
  async function googleCallback(start: Response, url: string, cookie: string, drive: boolean) {
    const authorization = new URL(url);
    assert.equal(authorization.origin, 'https://accounts.google.com');
    const code = randomUUID();
    codes.set(code, { idToken: idToken(authorization.searchParams.get('nonce')), drive });
    const query = new URLSearchParams({ code, state: authorization.searchParams.get('state') ?? '' });
    return request('/api/auth/callback/google?' + query.toString(), {
      headers: { cookie: [cookie, cookies(start)].filter(Boolean).join('; ') },
    });
  }
  const tokensOf = async () => (await sql<{ accessToken: string | null; refreshToken: string | null; scope: string | null }>`
    select a."accessToken", a."refreshToken", a.scope from "account" a join "user" u on u.id = a."userId"
    where lower(u.email) = ${email}`.execute(admin)).rows;

  for (const extra of [{ scopes: [driveScope] }, { additionalData: { x: 1 } }, { idToken: { token: 'x' } }]) {
    const sneaky = await request('/api/auth/sign-in/social', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ provider: 'google', callbackURL: authConfig.webOrigin, ...extra }),
    });
    assert.equal(sneaky.status, 400, Object.keys(extra).join());
  }
  assert.deepEqual(await tokensOf(), [], 'no account from a refused sign-in');
  // Sign-in keeps no Google tokens, even when Google's answer carries an earlier Drive grant (include_granted_scopes).
  const start = await request('/api/auth/sign-in/social', {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ provider: 'google', callbackURL: authConfig.webOrigin }),
  });
  const signedIn = await googleCallback(start, z.object({ url: z.string() }).parse(await start.json()).url, '', true);
  assert.equal(signedIn.status, 302);
  const session = cookies(signedIn);
  assert.deepEqual((await tokensOf()).map((row) => [row.accessToken, row.refreshToken]), [[null, null]]);
  const status = async () => driveStatus.parse(await (await request('/api/drive', { headers: { cookie: session } })).json());
  assert.deepEqual(await status(), { available: true, linked: false });

  // 「連結 Google Drive」: drive.readonly only, offline access for a refresh token, back to the settings page.
  assert.equal((await request('/api/drive/link', { method: 'POST', headers: { ...jsonHeaders, origin: 'https://evil.example', cookie: session }, body: '{}' })).status, 403);
  const link = await request('/api/drive/link', { method: 'POST', headers: { ...jsonHeaders, cookie: session },
    body: JSON.stringify({ return_to: '//evil.example/x' }) });
  assert.equal(link.status, 200);
  const linkUrl = new URL(z.object({ url: z.string() }).parse(await link.json()).url);
  assert.ok(linkUrl.searchParams.get('scope')?.split(' ').includes(driveScope));
  assert.ok(!linkUrl.searchParams.get('scope')?.split(' ').some((scope) => scope.includes('auth/drive') && scope !== driveScope));
  assert.equal(linkUrl.searchParams.get('access_type'), 'offline');
  const linked = await googleCallback(link, linkUrl.href, session, true);
  assert.equal(linked.status, 302);
  assert.equal(linked.headers.get('location'), authConfig.webOrigin + '/#/settings');
  assert.deepEqual(await status(), { available: true, linked: true });
  const stored = await tokensOf();
  assert.equal(stored.length, 1, 'the same Google account, not a second one');
  assert.ok(stored[0]?.accessToken && !stored[0].accessToken.includes('fixture-drive'), 'access token encrypted at rest');
  assert.ok(stored[0]?.refreshToken && !stored[0].refreshToken.includes('fixture-refresh'), 'refresh token encrypted at rest');
  assert.ok(stored[0]?.scope?.split(',').includes(driveScope));
  // The stored grant works: Drive answers as this person.
  const userId = (await sql<{ id: string }>`select id from "user" where lower(email) = ${email}`.execute(admin)).rows[0]?.id;
  assert.ok(userId);
  const found = await authed.drive.search(userId, '預算', 5, noExclude);
  assert.ok(found.status === 'ok' && found.items.length === 1);

  // 「中斷連結」 deletes the tokens and the scope; a second unlink changes nothing and is not audited again.
  assert.equal((await request('/api/drive/link', { method: 'DELETE', headers: { origin: authConfig.webOrigin, cookie: session } })).status, 204);
  assert.deepEqual((await tokensOf()).map((row) => [row.accessToken, row.refreshToken, row.scope?.includes('drive') ?? false]),
    [[null, null, false]]);
  assert.deepEqual(await status(), { available: true, linked: false });
  assert.equal((await authed.drive.search(userId, '預算', 5, noExclude)).status, 'unavailable');
  assert.equal((await request('/api/drive/link', { method: 'DELETE', headers: { origin: authConfig.webOrigin, cookie: session } })).status, 204);
  const driveEvents = events.filter((entry) => entry.action.startsWith('drive.'));
  assert.deepEqual(driveEvents.map((entry) => [entry.action, entry.actorId]), [['drive.linked', userId], ['drive.unlinked', userId]]);
});

// ---- Round 1 fixes -------------------------------------------------------------------------

/** A second personal Agent of the same person, to hand work to. */
async function helperAgent(who: Who) {
  const created = await call(who, '/agents', {
    kind: 'personal', name: '接手助理 ' + who + ' ' + randomUUID().slice(0, 6), system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '測試用', skills: [], examples: [] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  return agentDetail.parse(created.json).id;
}

/** The parent hands work on (with what it read in the instructions), then finishes. Returns the child task id. */
async function handOn(token: string, parentId: string, to: string, instructions: string) {
  const handed = eventsResponse.parse((await bridgeCall(token, '/tasks/' + parentId + '/events', { events: [{
    type: 'handoff_request', to_agent_id: to, title: '接手整理', instructions, action_level: 'A0',
  }] })).json).results[0];
  assert.equal(handed.outcome, 'allowed', JSON.stringify(handed));
  assert.equal((await bridgeCall(token, '/tasks/' + parentId + '/complete', done)).status, 204);
  const child = (await sql<{ id: string; kb_level: string | null; drive_touched: boolean }>`
    select t.id, t.kb_level, t.drive_touched from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where h.parent_task_id = ${parentId}`.execute(admin)).rows;
  assert.equal(child.length, 1);
  return child[0] ?? { id: '', kb_level: null, drive_touched: false };
}

const setBobTier = async (value: string) => {
  const changed = await call('alice', '/members/' + people.bob.id + '/tier', { tier: value }, 'PUT');
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
};

void test('round 1 (review 1): a handoff child carries the Drive read; a demoted asker\'s child is not delivered', async () => {
  await linkDrive('bob');
  const token = await pair('bob');
  const parentId = await askInDm('bob', '幫我整理週會筆記');
  await claim(token, parentId);
  const read = driveReadResult.parse((await bridgeCall(token, '/tasks/' + parentId + '/drive/files/' + sharedFile.id, {})).json);
  assert.equal(read.status, 'ok');
  const child = await handOn(token, parentId, await helperAgent('bob'), '週會筆記原文：下週一發佈 S4。請整理成待辦。');
  assert.equal(child.kb_level, 'confidential', 'inherits the parent\'s level');
  assert.equal(child.drive_touched, true, 'inherits the Drive flag');
  // Claimed while Bob is still inner; demoted before it finishes: the completion re-check stops the delivery.
  const claimed = await claim(token, child.id);
  assert.equal(claimed.drive, true, 'still an Agent DM chain');
  await setBobTier('outer');
  try {
    // The completion is refused (403) and the task ends on the permission change; nothing is delivered.
    assert.equal((await bridgeCall(token, '/tasks/' + child.id + '/complete', { ...done, text: '待辦：下週一發佈 S4。' })).status, 403);
    const row = await taskRow('bob', child.id);
    assert.ok(row);
    assert.equal(row.status, 'failed');
    assert.equal(row.error_kind, 'permission');
    assert.equal(row.result, null);
  } finally {
    await setBobTier('inner');
  }
});

void test('round 1 (review 1): a handoff child carries the knowledge level; a demoted asker\'s child is not claimed', async () => {
  const token = await pair('bob');
  const parentId = await askInDm('bob', '幫我整理第二季計畫', true);
  await claim(token, parentId);
  // The parent read confidential knowledge (what the kb routes record; set directly here, no vault in this file).
  await sql`update agent_tasks set kb_level = 'confidential', data_level = 'confidential' where id = ${parentId}`.execute(admin);
  const child = await handOn(token, parentId, await helperAgent('bob'), '第二季計畫原文：……請整理成待辦。');
  assert.equal(child.kb_level, 'confidential');
  assert.equal(child.drive_touched, false);
  await setBobTier('outer');
  try {
    // The claim re-check fails the child instead of handing its context to the runner.
    const offered = claimResponse.parse((await bridgeCall(token, '/claim', {})).json).task;
    assert.notEqual(offered?.task_id, child.id);
    const row = await finished('bob', child.id);
    assert.equal(row.status, 'failed');
    assert.equal(row.error_kind, 'permission');
  } finally {
    await setBobTier('inner');
  }
});

void test('round 1 (review 3): removing a member deletes their Drive tokens and audits it', async () => {
  await linkDrive('erin', fixtureDriveToken(people.erin.email), { refreshToken: 'fixture-refresh:' + people.erin.email });
  assert.equal(await drive.linked(people.erin.id), true);
  const removed = await call('alice', '/members/' + people.erin.id, undefined, 'DELETE');
  assert.ok([200, 204].includes(removed.status), JSON.stringify(removed.json));
  const rows = (await sql<{ accessToken: string | null; refreshToken: string | null; scope: string | null }>`
    select "accessToken", "refreshToken", scope from "account" where "userId" = ${people.erin.id}`.execute(admin)).rows;
  assert.deepEqual(rows.map((row) => [row.accessToken, row.refreshToken, row.scope?.includes('drive') ?? false]), [[null, null, false]]);
  assert.ok(audited.some((entry) => entry.action === 'drive.unlinked' && entry.objectId === people.erin.id
    && entry.actorId === people.alice.id));
});

void test('round 1: Google rate limits, refusals, errors and timeouts become hints, never a failure', async () => {
  const google = (status: number, body: object = {}) => () => Promise.resolve(Response.json(body, { status }));
  const reason = (value: string) => ({ error: { code: 403, errors: [{ reason: value }] } });
  const meta = { id: 'docX', name: '大文件', mimeType: googleDoc };
  const service = (fake: typeof fetch) => new DriveService(db, googleDriveClient({ fetch: fake, timeoutMs: 300 }),
    () => Promise.resolve('tok'));
  const searchOf = async (fake: typeof fetch) => (await service(fake).search(people.alice.id, '預算', 5, noExclude));
  assert.deepEqual(await searchOf(google(429)), { status: 'unavailable', reason: 'rate_limited', message: driveMessages.rate_limited });
  assert.deepEqual(await searchOf(google(403, reason('userRateLimitExceeded'))),
    { status: 'unavailable', reason: 'rate_limited', message: driveMessages.rate_limited });
  assert.deepEqual(await searchOf(google(500)), { status: 'unavailable', reason: 'drive_error', message: driveMessages.drive_error });
  assert.deepEqual(await searchOf(google(401)), { status: 'unavailable', reason: 'not_linked', message: driveMessages.not_linked });
  // Timeout: Google never answers within the per-call limit.
  const hang: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')); });
  });
  const started = Date.now();
  assert.equal((await searchOf(hang)).status, 'unavailable');
  assert.ok(Date.now() - started < 5000, 'the per-call time limit applies');
  // Read: an export over Google's limit is "too large"; a file the person may not download looks missing.
  const readOf = async (second: () => Promise<Response>) => {
    let calls = 0;
    const fake: typeof fetch = () => { calls += 1; return calls === 1 ? Promise.resolve(Response.json(meta)) : second(); };
    return service(fake).read(people.alice.id, 'docX', noExclude);
  };
  assert.equal((await readOf(google(403, reason('exportSizeLimitExceeded'))) as { reason?: string }).reason, 'too_large');
  assert.equal((await readOf(google(403, reason('cannotDownloadFile'))) as { reason?: string }).reason, 'not_found');
  assert.equal((await readOf(google(429)) as { reason?: string }).reason, 'rate_limited');
  assert.equal((await readOf(google(503)) as { reason?: string }).reason, 'drive_error');
  // Control: a normal export still reads.
  const ok = await readOf(() => Promise.resolve(new Response('第三季預算', { headers: { 'content-type': 'text/plain' } })));
  assert.equal(ok.status, 'ok');
  assert.ok(ok.text.includes('第三季預算'));
});

void test('exports permitted Google Slides as plain text and skips excluded Slides', async () => {
  const requests: URL[] = [];
  const fake: typeof fetch = (input) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    requests.push(url);
    if (!url.pathname.endsWith('/export')) {
      return Promise.resolve(Response.json({ id: 'slideX', name: '測試簡報', mimeType: 'application/vnd.google-apps.presentation' }));
    }
    return Promise.resolve(new Response('第一頁\n第二頁', { headers: { 'content-type': 'text/plain' } }));
  };
  const client = googleDriveClient({ fetch: fake });
  const result = await client.read('fixture-token', 'slideX', () => false);
  assert.ok(result && typeof result === 'object');
  assert.equal(result.text, '第一頁\n第二頁');
  assert.equal(requests[1]?.searchParams.get('mimeType'), 'text/plain');

  requests.length = 0;
  assert.equal(await client.read('fixture-token', 'slideX', () => 'excluded'), null);
  assert.equal(requests.length, 1, 'an excluded slide fetches metadata only');
});

void test('S5b2-05/07: Google Sheets is exported as Excel and every tab is read; uploaded Excel, Word, PowerPoint and PDF too, within caps', async () => {
  const workbook = (tabs: Record<string, string[][]>) => {
    const names = Object.keys(tabs);
    const files: Record<string, Uint8Array> = {
      'xl/workbook.xml': strToU8(`<workbook><sheets>${names.map((name, index) => `<sheet name="${name}" r:id="rId${String(index + 1)}"/>`).join('')}</sheets></workbook>`),
      'xl/_rels/workbook.xml.rels': strToU8(`<Relationships>${names.map((_, index) => `<Relationship Id="rId${String(index + 1)}" Target="worksheets/sheet${String(index + 1)}.xml"/>`).join('')}</Relationships>`),
    };
    names.forEach((name, index) => {
      files[`xl/worksheets/sheet${String(index + 1)}.xml`] = strToU8('<worksheet><sheetData>' + (tabs[name] ?? []).map((row, r) => `<row r="${String(r + 1)}">${
        row.map((value) => `<c t="inlineStr"><is><t>${value}</t></is></c>`).join('')}</row>`).join('') + '</sheetData></worksheet>');
    });
    return zipSync(files);
  };
  const book = workbook({ 業績: [['部門', '金額'], ['北區', '120']], 名單: [['姓名'], ['王小明']] });
  const requests: URL[] = [];
  let meta: Record<string, unknown> = {};
  let body: Uint8Array = book;
  // Set: the download is an 8 MiB stream without Content-Length, counting the bytes Google was asked for.
  let endless: { sent: number } | undefined;
  const fake: typeof fetch = (input) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    requests.push(url);
    const download = url.pathname.endsWith('/export') || url.searchParams.get('alt') === 'media';
    if (download && endless) {
      const counter = endless;
      return Promise.resolve(new Response(new ReadableStream({
        pull(controller) {
          if (counter.sent >= 8 * 1024 * 1024) { controller.close(); return; }
          counter.sent += 64 * 1024;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
      })));
    }
    if (download) return Promise.resolve(new Response(new Blob([body.slice()])));
    return Promise.resolve(Response.json(meta));
  };
  const client = googleDriveClient({ fetch: fake });
  const excel = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  meta = { id: 'sheetX', name: '假業績表', mimeType: 'application/vnd.google-apps.spreadsheet' };
  const sheet = await client.read('fixture-token', 'sheetX', () => false);
  assert.ok(sheet && typeof sheet === 'object');
  assert.equal(sheet.text, '## 工作表：業績\n第 2 列：部門：北區｜金額：120\n## 工作表：名單\n第 2 列：姓名：王小明', 'both tabs, rows with column names');
  assert.equal(requests[1]?.searchParams.get('mimeType'), excel, 'exported as Excel, not CSV (which has the first tab only)');

  meta = { id: 'xlsY', name: '上傳.xlsx', mimeType: excel, size: '2048' };
  requests.length = 0;
  const uploaded = await client.read('fixture-token', 'xlsY', () => false);
  assert.ok(uploaded && typeof uploaded === 'object');
  assert.match(uploaded.text, /第 2 列：姓名：王小明/);
  assert.equal(requests[1]?.searchParams.get('alt'), 'media');

  // An uploaded file over the knowledge-file size is refused from its metadata, before any download.
  meta = { ...meta, size: String(5 * 1024 * 1024 + 1) };
  requests.length = 0;
  assert.equal(await client.read('fixture-token', 'xlsY', () => false), 'too_large');
  assert.equal(requests.length, 1, 'metadata only');

  // A damaged file is a format we cannot read; a parse past its time limit is too large; neither is a 500.
  meta = { ...meta, size: '20' };
  body = new TextEncoder().encode('not an excel file');
  assert.equal(await client.read('fixture-token', 'xlsY', () => false), 'unsupported');
  body = book;
  meta = { id: 'sheetX', name: '假業績表', mimeType: 'application/vnd.google-apps.spreadsheet' };
  endless = { sent: 0 };
  assert.equal(await client.read('fixture-token', 'sheetX', () => false), 'too_large');
  assert.ok(endless.sent < kbMaxFileBytes + 1024 * 1024, `stopped near the cap, read ${String(endless.sent)} bytes`);
  endless = undefined;
  meta = { id: 'xlsY', name: '上傳.xlsx', mimeType: excel, size: '20' };
  const slow = googleDriveClient({ fetch: fake, office: { timeoutMs: 1, memoryMb: 192 } });
  assert.equal(await slow.read('fixture-token', 'xlsY', () => false), 'too_large');

  // Excluded: metadata only, nothing downloaded or parsed.
  requests.length = 0;
  assert.equal(await client.read('fixture-token', 'xlsY', () => 'excluded'), null);
  assert.equal(requests.length, 1);

  // Uploaded Word and PowerPoint files are read the same way.
  meta = { id: 'docW', name: '假報告.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: '900' };
  body = zipSync({ 'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>假報告第一段</w:t></w:r></w:p></w:body></w:document>') });
  assert.deepEqual(await client.read('fixture-token', 'docW', () => false), { file: { id: 'docW', name: '假報告.docx',
    mime_type: meta.mimeType, web_view_link: null, modified_time: null }, text: '假報告第一段' });
  meta = { id: 'pptP', name: '假簡報.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', size: '900' };
  body = zipSync({
    'ppt/presentation.xml': strToU8('<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'),
    'ppt/_rels/presentation.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>'),
    'ppt/slides/slide1.xml': strToU8('<p:sld><a:p><a:r><a:t>季度目標</a:t></a:r></a:p></p:sld>'),
  });
  const slides = await client.read('fixture-token', 'pptP', () => false);
  assert.ok(slides && typeof slides === 'object');
  assert.equal(slides.text, '## 第 1 張投影片\n季度目標');

  // PDF: the text layer, page by page (packages/office pdf.test.ts covers caps and damaged files).
  meta = { id: 'pdfQ', name: '假說明.pdf', mimeType: 'application/pdf', size: '900' };
  const stream = 'BT /F1 12 Tf 72 720 Td (Fake manual) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => { const at = pdf.length; pdf += `${String(index + 1)} 0 obj\n${object}\nendobj\n`; return at; });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  body = strToU8(pdf);
  const manual = await client.read('fixture-token', 'pdfQ', () => false);
  assert.ok(manual && typeof manual === 'object');
  assert.equal(manual.text, '## 第 1 頁\nFake manual');
});

void test('a person\'s Drive and the shared folder give the same text for the same file', async () => {
  const word = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const report = zipSync({ 'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>假報告第一段</w:t></w:r></w:p></w:body></w:document>') });
  const link = { tenantId, id: 'cdl_same', rootFolderId: 'root' };
  const cases: [mimeType: string, content: Uint8Array, expected: string][] = [
    [word, report, '假報告第一段'],
    [word, strToU8('not a Word file'), 'unsupported'],
    ['text/markdown', strToU8('# 請假規定'), '# 請假規定'],
    ['application/vnd.google-apps.document', strToU8('會議紀錄內文'), '會議紀錄內文'],
    ['image/png', new Uint8Array([137, 80, 78, 71]), 'unsupported'],
  ];
  for (const [mimeType, content, expected] of cases) {
    const own = googleDriveClient({ fetch: (input) => {
      const url = input instanceof Request ? new URL(input.url) : new URL(input);
      const download = url.pathname.endsWith('/export') || url.searchParams.get('alt') === 'media';
      return Promise.resolve(download ? new Response(new Blob([content.slice()]))
        : Response.json({ id: 'same', name: '同一份檔', mimeType, size: String(content.byteLength) }));
    } });
    const shared = fixtureCompanyDrive([{ id: 'same', name: '同一份檔', mime: mimeType, content }]);
    const ownText = await own.read('fixture-token', 'same', () => false);
    const sharedText = await shared.text(link, 'same');
    assert.equal(ownText && typeof ownText === 'object' ? ownText.text : ownText, expected, mimeType);
    assert.equal(sharedText && typeof sharedText === 'object' ? sharedText.text : sharedText, expected, mimeType);
  }
});

void test('(S4-c review 10): the whole Drive answer ends before the runner gives up, token refresh included', async () => {
  // The production limits: the runner gives up after 30 s (apps/bridge kb-qa.ts post()).
  assert.deepEqual([driveTokenTimeoutMs, driveCallTimeoutMs, driveDeadlineMs], [8_000, 10_000, 25_000]);
  const slow = (ms: number): typeof fetch => (_input, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { resolve(Response.json({ id: 'docX', name: '大文件', mimeType: googleDoc })); }, ms);
    init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); });
  });
  // Each Google call stays within its own limit (250 ms), but a read needs two: past the 300 ms deadline.
  const twoCalls = new DriveService(db, googleDriveClient({ fetch: slow(200), timeoutMs: 250 }), () => Promise.resolve('tok'),
    { deadlineMs: 300, tokenMs: 200 });
  let started = Date.now();
  assert.deepEqual(await twoCalls.read(people.alice.id, 'docX', () => false),
    { status: 'unavailable', reason: 'drive_error', message: driveMessages.drive_error });
  assert.ok(Date.now() - started < 1000, 'the deadline covers the whole read');
  // A token refresh that hangs is a Drive error within its own limit, not a hung tool call or "not linked".
  const hangingToken = new DriveService(db, fixtureDriveClient(files), () => new Promise<string | null>(() => undefined),
    { deadlineMs: 2000, tokenMs: 100 });
  started = Date.now();
  assert.equal((await hangingToken.search(people.alice.id, '預算', 5, () => false) as { reason?: string }).reason, 'drive_error');
  assert.ok(Date.now() - started < 1000, 'the token limit applies');
});

void test('an excluded Drive file is missing for the AI, even for its owner; an admin pattern applies at once', async () => {
  await linkDrive('alice');
  const token = await pair('alice');
  const probe = await askInDm('alice', '讀一下 Drive 檔案');
  await claim(token, probe);
  const read = async (id: string) => driveReadResult.parse((await bridgeCall(token, '/tasks/' + probe + '/drive/files/' + id, {})).json);
  const find = async (query: string) => driveSearchResult.parse((await bridgeCall(token, '/tasks/' + probe + '/drive/search', { query })).json);
  const missing = await read('noSuchFile' + run);
  // Default *密碼*: same answer as a file that does not exist, and no content in search.
  assert.deepEqual(await read('pwSheet' + run), missing);
  const found = await find('藍鯨暗號');
  if (found.status !== 'ok') assert.fail('search should succeed');
  assert.deepEqual(found.items.map((file) => file.id), ['payroll' + run]);
  assert.equal((await read('payroll' + run)).status, 'ok', 'control: not excluded yet');
  // The admin adds a pattern: the next read already misses the file.
  assert.equal((await call('bob', '/kb/exclude', { patterns: ['薪資*'] }, 'PUT')).status, 403, 'only the admin changes the list');
  assert.equal((await call('alice', '/kb/exclude', { patterns: ['薪資*'] }, 'PUT')).status, 200);
  assert.deepEqual(await read('payroll' + run), missing);
  assert.deepEqual(await find('藍鯨暗號'), { status: 'ok', items: [] });
  assert.ok(!audited.some((entry) => entry.action === 'drive.file_read' && entry.objectId === probe
    && JSON.stringify(entry.metadata).includes('pwSheet')), 'an excluded read is never a Drive read');
  assert.equal((await call('alice', '/kb/exclude', { patterns: [] }, 'PUT')).status, 200);
  assert.equal((await bridgeCall(token, '/tasks/' + probe + '/complete', done)).status, 204);
});

void test('the Google client checks the name before fetching any content', async () => {
  let calls = 0;
  const fake: typeof fetch = () => { calls += 1; return Promise.resolve(Response.json({ id: 'docK', name: 'prod.KEY', mimeType: 'text/plain' })); };
  const service = new DriveService(db, googleDriveClient({ fetch: fake, timeoutMs: 300 }), () => Promise.resolve('tok'));
  const result = await service.read(people.alice.id, 'docK', driveExcludedBy([...aiExcludeDefaults]));
  assert.deepEqual(result, { status: 'unavailable', reason: 'not_found', message: driveMessages.not_found });
  assert.equal(calls, 1, 'only the metadata call; the content is never downloaded');
});

void test('the Google client sends a token to revoke in the body only, and never along a redirect', async (t) => {
  const asked: string[][] = [];
  let answer = () => new Response(null, { status: 200 });
  const google = await new Promise<Server>((resolve) => {
    const started = serve({ hostname: '127.0.0.1', port: 0, fetch: async (incoming) => {
      const { pathname, search } = new URL(incoming.url);
      asked.push([incoming.method, pathname + search, await incoming.text()]);
      return answer();
    } }, () => { resolve(started as Server); });
  });
  t.after(() => {
    google.close();
    google.closeAllConnections();
  });
  const origin = 'http://127.0.0.1:' + String((google.address() as AddressInfo).port);
  // A real request, with everything the client set on it; only the host is another one.
  const client = googleDriveClient({ fetch: (input, init) => {
    const address = new URL(input instanceof Request ? input.url : input);
    return fetch(origin + address.pathname + address.search, init);
  } });
  const revoke = () => client.revoke('fixture-refresh', AbortSignal.timeout(5000));
  const sent = ['POST', '/revoke', 'token=fixture-refresh'];

  assert.equal(await revoke(), true);
  answer = () => new Response(null, { status: 400 });
  assert.equal(await revoke(), false, 'Google refused');
  answer = () => Response.json({ error: 'invalid_request' }, { status: 400 });
  assert.equal(await revoke(), false, 'Google refused, for another reason');
  answer = () => Response.json({ error: 'invalid_token' }, { status: 400 });
  assert.equal(await revoke(), true, 'the grant was over before');
  answer = () => new Response(null, { status: 503 });
  await assert.rejects(revoke(), DriveUnavailableError, 'no answer that settles it');
  assert.deepEqual(asked.splice(0), [sent, sent, sent, sent, sent]);
  // 307 repeats the method and the body at the new address, so following it would hand the token on.
  answer = () => new Response(null, { status: 307, headers: { location: origin + '/elsewhere' } });
  await assert.rejects(revoke());
  assert.deepEqual(asked, [sent], 'nothing arrives at the other address');
});

void test('a folder pattern hides Drive files under that folder from search and read; NFD names match', async () => {
  await linkDrive('alice');
  const token = await pair('alice');
  const probe = await askInDm('alice', '讀一下 Drive 資料夾');
  await claim(token, probe);
  const read = async (id: string) => driveReadResult.parse((await bridgeCall(token, '/tasks/' + probe + '/drive/files/' + id, {})).json);
  const find = async (query: string) => driveSearchResult.parse((await bridgeCall(token, '/tasks/' + probe + '/drive/search', { query })).json);
  const ids = async (query: string) => {
    const found = await find(query);
    if (found.status !== 'ok') assert.fail('search should succeed');
    return found.items.map((file) => file.id).sort();
  };
  const missing = await read('noSuchFile' + run);
  // Control: nothing excluded yet.
  assert.deepEqual(await ids('藍鯨薪資夾'), ['hiddenPay' + run, 'hrLeave' + run, 'hrPay' + run].sort());
  assert.equal((await read('nfd' + run)).status, 'ok');
  assert.equal((await call('alice', '/kb/exclude', { patterns: ['人資/薪資/*', 'パスワード*'] }, 'PUT')).status, 200);
  const auditedBefore = audited.length;
  // 公司/人資/薪資/2026.xlsx: gone from search, and read by id answers exactly like a missing file.
  assert.deepEqual(await read('hrPay' + run), missing);
  assert.deepEqual(await ids('藍鯨薪資夾'), ['hrLeave' + run],
    'the 請假 folder is not covered; S6p-01c: a file whose 人資 folder Alice cannot see is left out under a folder rule');
  assert.deepEqual(await read('hiddenPay' + run),
    { status: 'unavailable', reason: 'folder_unknown', message: driveMessages.folder_unknown });
  assert.equal((await read('hrLeave' + run)).status, 'ok');
  // A decomposed (NFD) file name is caught by the composed (NFC) pattern.
  assert.deepEqual(await read('nfd' + run), missing);
  assert.deepEqual(await find('NFD 檔名'), { status: 'ok', items: [] });
  assert.ok(!audited.slice(auditedBefore).some((entry) => entry.action === 'drive.file_read' && entry.objectId === probe
    && /hrPay|"nfd/.test(JSON.stringify(entry.metadata))), 'an excluded read is never a Drive read');
  assert.equal((await call('alice', '/kb/exclude', { patterns: [] }, 'PUT')).status, 200);
  assert.equal((await bridgeCall(token, '/tasks/' + probe + '/complete', done)).status, 204);
});

void test('the Google client follows parents (cached per call) and checks folders before any content', async () => {
  const items: Record<'payX' | 'payY' | 'fPay' | 'fHr' | 'root', object> & Record<string, object | undefined> = {
    payX: { id: 'payX', name: '2026.txt', mimeType: 'text/plain', parents: ['fPay'] },
    payY: { id: 'payY', name: '2027.txt', mimeType: 'text/plain', parents: ['fPay'] },
    fPay: { id: 'fPay', name: '薪資', parents: ['fHr'] },
    fHr: { id: 'fHr', name: '人資', parents: ['root'] },
    root: { id: 'root', name: '我的雲端硬碟' },
  };
  const fake = (answer: (id: string) => Response | undefined) => {
    const asked: string[] = [];
    const fetch: typeof globalThis.fetch = (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const id = decodeURIComponent(url.pathname.split('/files/')[1] ?? '');
      asked.push(id === '' ? 'list' : url.searchParams.get('alt') === 'media' ? 'content:' + id : id);
      if (id === '') return Promise.resolve(Response.json({ files: [items.payX, items.payY] }));
      if (url.searchParams.get('alt') === 'media') return Promise.resolve(new Response('假內容'));
      const known = Object.hasOwn(items, id);
      return Promise.resolve(answer(id) ?? Response.json(known ? items[id] : {}, { status: known ? 200 : 404 }));
    };
    return { asked, service: new DriveService(db, googleDriveClient({ fetch, timeoutMs: 300 }), () => Promise.resolve('tok')) };
  };
  const folderRule = driveExcludedBy(['人資/薪資/*']);
  const blocked = fake(() => undefined);
  assert.deepEqual(await blocked.service.read(people.alice.id, 'payX', folderRule),
    { status: 'unavailable', reason: 'not_found', message: driveMessages.not_found });
  assert.deepEqual(blocked.asked, ['payX', 'fPay', 'fHr', 'root', 'root']);
  // Search: both files share a folder; each folder is asked for once.
  const listed = fake(() => undefined);
  assert.deepEqual(await listed.service.search(people.alice.id, '薪資', 5, folderRule), { status: 'ok', items: [] });
  assert.deepEqual(listed.asked, ['list', 'fPay', 'fHr', 'root', 'root']);
  const reason = (value: string) => ({ error: { code: 403, errors: [{ reason: value }] } });
  const hidden = fake((id) => (id === 'fHr' ? Response.json(reason('insufficientFilePermissions'), { status: 403 }) : undefined));
  assert.deepEqual(await hidden.service.read(people.alice.id, 'payX', folderRule),
    { status: 'unavailable', reason: 'folder_unknown', message: driveMessages.folder_unknown });
  assert.deepEqual(hidden.asked, ['payX', 'fPay', 'fHr']);
  // Without a folder rule the file name decides alone, as before.
  const nameOnly = fake((id) => (id === 'fHr' ? Response.json(reason('insufficientFilePermissions'), { status: 403 }) : undefined));
  assert.equal((await nameOnly.service.read(people.alice.id, 'payX', driveExcludedBy(['*.key']))).status, 'ok');
  assert.deepEqual(nameOnly.asked, ['payX', 'fPay', 'fHr', 'content:payX']);
  // Google busy on a parent: the call fails (a hint for the model), never a read that skipped the folder check.
  const busy = fake((id) => (id === 'fHr' ? Response.json({}, { status: 429 }) : undefined));
  assert.equal((await busy.service.read(people.alice.id, 'payX', folderRule) as { reason?: string }).reason, 'rate_limited');
  assert.ok(!busy.asked.some((call) => call.startsWith('content:')));
  assert.equal((await busy.service.search(people.alice.id, '薪資', 5, folderRule) as { reason?: string }).reason, 'rate_limited');
});

void test('a chain deeper than the walk is not read when a rule could match an outer folder', async () => {
  // 人資/薪資/ then `depth` nested folders, then the file. Deeper than driveFolderDepth, 薪資 is out of sight.
  const chain = (depth: number) => {
    const items: Record<string, object> = { fHr: { id: 'fHr', name: '人資' }, fPay: { id: 'fPay', name: '薪資', parents: ['fHr'] } };
    let parent = 'fPay';
    for (let level = 1; level <= depth; level += 1) {
      items[`f${String(level)}`] = { id: `f${String(level)}`, name: `第${String(level)}層`, parents: [parent] };
      parent = `f${String(level)}`;
    }
    items.deep = { id: 'deep', name: '名單.txt', mimeType: 'text/plain', parents: [parent] };
    const asked: string[] = [];
    const fetch: typeof globalThis.fetch = (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const id = decodeURIComponent(url.pathname.split('/files/')[1] ?? '');
      asked.push(id === '' ? 'list' : url.searchParams.get('alt') === 'media' ? 'content:' + id : id);
      if (id === '') return Promise.resolve(Response.json({ files: [items.deep] }));
      if (url.searchParams.get('alt') === 'media') return Promise.resolve(new Response('薪資名單'));
      return Promise.resolve(Object.hasOwn(items, id) ? Response.json(items[id]) : Response.json({}, { status: 404 }));
    };
    return { asked, service: new DriveService(db, googleDriveClient({ fetch, timeoutMs: 300 }), () => Promise.resolve('tok')) };
  };
  const folderRule = driveExcludedBy(['人資/薪資/*']);
  const tooDeep = { status: 'unavailable', reason: 'folder_too_deep', message: driveMessages.folder_too_deep };
  // 18 levels below 薪資 (20 folders in all): the walk reaches 人資 and the rule excludes it as usual.
  assert.deepEqual(await chain(18).service.read(people.alice.id, 'deep', folderRule),
    { status: 'unavailable', reason: 'not_found', message: driveMessages.not_found });
  // 19 and 25 levels: 薪資 is past the walk. Not read, and the answer says why; the content is never downloaded.
  for (const depth of [19, 25]) {
    const deep = chain(depth);
    assert.deepEqual(await deep.service.read(people.alice.id, 'deep', folderRule), tooDeep, `${String(depth)} levels`);
    assert.ok(!deep.asked.some((call) => call.startsWith('content:')));
    assert.equal(deep.asked.length, 1 + driveFolderDepth, 'the walk stops at the cap');
    assert.deepEqual(await chain(depth).service.search(people.alice.id, '名單', 5, folderRule), { status: 'ok', items: [] });
  }
  // Default patterns also match folder names (*密碼*), so they leave a too-deep file unread too.
  assert.deepEqual(await chain(25).service.read(people.alice.id, 'deep', driveExcludedBy([...aiExcludeDefaults])), tooDeep);
  // Only rules decided by the file name: the outer folders cannot change the answer, so it is read as usual.
  const nameOnly = chain(25);
  assert.equal((await nameOnly.service.read(people.alice.id, 'deep', driveExcludedBy(['*.key', 'report.txt']))).status, 'ok');
  assert.ok(nameOnly.asked.includes('content:deep'));
  assert.equal((await chain(25).service.read(people.alice.id, 'deep', driveExcludedBy([]))).status, 'ok');
});

void test('every parent is followed; one excluded way up is enough', async () => {
  const items: Record<string, object> = {
    root: { id: 'myRoot' },
    myRoot: { id: 'myRoot', name: '我的雲端硬碟' },
    fHr: { id: 'fHr', name: '人資', parents: ['myRoot'] },
    fPay: { id: 'fPay', name: '薪資', parents: ['fHr'] },
    fOpen: { id: 'fOpen', name: '公開', parents: ['myRoot'] },
    fMid: { id: 'fMid', name: '共用', parents: ['fOpen', 'fPay'] },
    twoParents: { id: 'twoParents', name: 'a.txt', mimeType: 'text/plain', parents: ['fOpen', 'fPay'] },
    viaFolder: { id: 'viaFolder', name: 'b.txt', mimeType: 'text/plain', parents: ['fMid'] },
    openOnly: { id: 'openOnly', name: 'c.txt', mimeType: 'text/plain', parents: ['fOpen'] },
  };
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const id = decodeURIComponent(url.pathname.split('/files/')[1] ?? '');
    asked.push(url.searchParams.get('alt') === 'media' ? 'content:' + id : id);
    if (id === '') return Promise.resolve(Response.json({ files: [items.twoParents, items.viaFolder, items.openOnly] }));
    if (url.searchParams.get('alt') === 'media') return Promise.resolve(new Response('內容'));
    return Promise.resolve(Object.hasOwn(items, id) ? Response.json(items[id]) : Response.json({}, { status: 404 }));
  };
  const service = new DriveService(db, googleDriveClient({ fetch, timeoutMs: 300 }), () => Promise.resolve('tok'));
  const rule = driveExcludedBy(['人資/薪資/*']);
  const missing = { status: 'unavailable', reason: 'not_found', message: driveMessages.not_found };
  // The file's second parent is 人資/薪資; the first (公開) is harmless.
  assert.deepEqual(await service.read(people.alice.id, 'twoParents', rule), missing);
  // A folder with two parents, one of them under 人資/薪資.
  assert.deepEqual(await service.read(people.alice.id, 'viaFolder', rule), missing);
  assert.equal((await service.read(people.alice.id, 'openOnly', rule)).status, 'ok', 'control');
  assert.ok(!asked.some((call) => call === 'content:twoParents' || call === 'content:viaFolder'));
  const found = await service.search(people.alice.id, 'x', 5, rule);
  assert.deepEqual(found.status === 'ok' && found.items.map((file) => file.id), ['openOnly']);
});

void test('the fixture Drive walks folders like Google (depth cap, every parent, at most 10 ways up)', async () => {
  const token = fixtureDriveToken('alice@example.test');
  const shared = ['alice@example.test'];
  const folders: FixtureDriveFolder[] = [{ id: 'hr', name: '人資' }, { id: 'pay', name: '薪資', parent: 'hr' }, { id: 'open', name: '公開' }];
  let parent = 'pay';
  for (let level = 1; level <= 25; level += 1) {
    folders.push({ id: `l${String(level)}`, name: `第${String(level)}層`, parent });
    parent = `l${String(level)}`;
  }
  const files: FixtureDriveFile[] = [
    { id: 'deep', name: '名單.txt', mime_type: 'text/plain', shared_with: shared, text: '薪資名單', parent },
    { id: 'shallow', name: '名單.txt', mime_type: 'text/plain', shared_with: shared, text: '薪資名單', parent: 'l18' },
    { id: 'two', name: 'a.txt', mime_type: 'text/plain', shared_with: shared, text: '內容', parent: 'open', also_in: ['pay'] },
    { id: 'open', name: 'c.txt', mime_type: 'text/plain', shared_with: shared, text: '內容', parent: 'open' },
  ];
  const client = fixtureDriveClient(files, folders);
  const rule = driveExcludedBy(['人資/薪資/*']);
  assert.equal(await client.read(token, 'deep', rule), 'folder_too_deep');
  assert.equal(await client.read(token, 'shallow', rule), null);
  assert.equal(await client.read(token, 'two', rule), null);
  assert.notEqual(await client.read(token, 'open', rule), null);
  assert.equal(typeof await client.read(token, 'deep', driveExcludedBy(['*.key'])), 'object');
  assert.deepEqual((await client.search(token, '內容', 5, rule)).map((file) => file.id), ['open']);
  assert.deepEqual(await client.search(token, '名單', 5, rule), []);
  const ways = async (count: number, lastIsPay: boolean) => {
    const many: FixtureDriveFolder[] = Array.from({ length: count }, (_, index) => ({
      id: `w${String(index)}`, name: lastIsPay && index === count - 1 ? '薪資' : `資料夾${String(index)}`,
    }));
    const file: FixtureDriveFile = {
      id: 'many', name: 'x.txt', mime_type: 'text/plain', shared_with: shared, text: '內容', parent: 'w0',
      also_in: many.slice(1).map((folder) => folder.id),
    };
    return fixtureDriveClient([file], many).read(token, 'many', driveExcludedBy([...aiExcludeDefaults, '薪資/*']));
  };
  assert.equal(driveFolderPaths, 10);
  assert.equal(typeof await ways(10, false), 'object', '10 clean ways up: read');
  assert.equal(await ways(10, true), null, 'the 10th way up is checked: excluded');
  assert.equal(await ways(11, false), 'folder_too_deep', 'an 11th way up is not followed: not read');
  assert.equal(await ways(11, true), 'folder_too_deep', 'the 11th (薪資) is never read');
});

void test('a file whose folders cannot all be seen is not read under a folder rule, and is read without one', async (t) => {
  const token = fixtureDriveToken('alice@example.test');
  const shared = ['alice@example.test'];
  const folders: FixtureDriveFolder[] = [
    { id: 'theirs', name: '別人的資料夾', shared_with: ['bob@example.test'] },
    { id: 'team', name: '專案', parent: 'sharedDriveRoot' },
    { id: 'sharedDriveRoot', name: '人資共用雲端硬碟', shared_with: ['hr@example.test'] },
  ];
  const file = (id: string, parent: string): FixtureDriveFile => ({
    id, name: id + '.txt', mime_type: 'text/plain', shared_with: shared, text: '藍鯨 內容', parent,
  });
  const client = fixtureDriveClient(
    [file('notShared', 'theirs'), file('shortcutTarget', 'nowhere'), file('sharedDrive', 'team')], folders);
  const cases = ['notShared', 'shortcutTarget', 'sharedDrive'];
  const folderRule = driveExcludedBy(['人資/薪資/*', '*.key']);
  const nameRules = driveExcludedBy(['*.key', '*secret*']);
  // The six cases of the ticket: each place, with and without a folder rule.
  for (const id of cases) {
    await t.test(id + ', with a folder rule: not read', async () => {
      assert.equal(await client.read(token, id, folderRule), 'folder_unknown');
    });
    await t.test(id + ', without a folder rule: the name decides, read', async () => {
      assert.equal(typeof await client.read(token, id, nameRules), 'object');
    });
  }
  assert.deepEqual(await client.search(token, '藍鯨', 5, folderRule), [], 'all three are left out of search');
  assert.deepEqual((await client.search(token, '藍鯨', 5, nameRules)).map((found) => found.id), cases);
  // The file name still excludes first, whatever the folders.
  assert.equal(await client.read(token, 'notShared', driveExcludedBy(['人資/*', 'notShared*'])), null);
  // The service's answer names neither the file nor a folder.
  const service = new DriveService(db, client, () => Promise.resolve(token));
  const answer = await service.read(people.alice.id, 'notShared', folderRule);
  assert.deepEqual(answer, { status: 'unavailable', reason: 'folder_unknown', message: driveMessages.folder_unknown });
  assert.ok(!/notShared|別人|專案|人資共用/.test(JSON.stringify(answer)));
});

void test('Google gives a file no parent when its folder is hidden; security the full name is checked', async () => {
  const longKey = 'a'.repeat(600) + '.key';
  const items: Record<string, object> = {
    orphan: { id: 'orphan', name: 'orphan.txt', mimeType: 'text/plain' },
    long: { id: 'long', name: longKey, mimeType: 'text/plain', parents: ['root'] },
    root: { id: 'root', name: '我的雲端硬碟' },
  };
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const id = decodeURIComponent(url.pathname.split('/files/')[1] ?? '');
    asked.push(id === '' ? 'list' : url.searchParams.get('alt') === 'media' ? 'content:' + id : id);
    if (id === '') return Promise.resolve(Response.json({ files: [items.orphan, items.long] }));
    if (url.searchParams.get('alt') === 'media') return Promise.resolve(new Response('內容'));
    return Promise.resolve(Object.hasOwn(items, id) ? Response.json(items[id]) : Response.json({}, { status: 404 }));
  };
  const client = googleDriveClient({ fetch, timeoutMs: 300 });
  assert.equal(await client.read('tok', 'orphan', driveExcludedBy(['人資/*'])), 'folder_unknown');
  assert.equal(typeof await client.read('tok', 'orphan', driveExcludedBy(['*.key'])), 'object');
  // A 605-character name ending in .key: the shown name is cut to 500, the check uses the whole one.
  assert.equal(await client.read('tok', 'long', driveExcludedBy(['*.key'])), null);
  assert.deepEqual((await client.search('tok', 'a', 5, driveExcludedBy(['*.key']))).map((found) => found.id), ['orphan'],
    'the .key file is left out by its full name; the orphan is checked by name only (no folder rule)');
  assert.ok(!asked.includes('content:long'), 'the .key file is never downloaded');
});

void test('a visible folder with no parent that is not a root leaves the place unknown (Google client)', async () => {
  const items: Record<string, object> = {
    root: { id: 'myRoot' },
    myRoot: { id: 'myRoot', name: '我的雲端硬碟' },
    sharedPay: { id: 'sharedPay', name: '薪資' },
    teamDrive: { id: 'teamDrive', name: '專案共用雲端硬碟', driveId: 'teamDrive' },
    payFile: { id: 'payFile', name: '2026.txt', mimeType: 'text/plain', parents: ['sharedPay'] },
    teamFile: { id: 'teamFile', name: '週報.txt', mimeType: 'text/plain', parents: ['teamDrive'] },
    homeFile: { id: 'homeFile', name: '筆記.txt', mimeType: 'text/plain', parents: ['myRoot'] },
  };
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const id = decodeURIComponent(url.pathname.split('/files/')[1] ?? '');
    asked.push(id === '' ? 'list' : url.searchParams.get('alt') === 'media' ? 'content:' + id : id);
    if (id === '') return Promise.resolve(Response.json({ files: [items.payFile, items.teamFile, items.homeFile] }));
    if (url.searchParams.get('alt') === 'media') return Promise.resolve(new Response('內容'));
    return Promise.resolve(Object.hasOwn(items, id) ? Response.json(items[id]) : Response.json({}, { status: 404 }));
  };
  const client = googleDriveClient({ fetch, timeoutMs: 300 });
  const folderRule = driveExcludedBy(['人資/薪資/*']);
  assert.equal(await client.read('tok', 'payFile', folderRule), 'folder_unknown');
  assert.ok(!asked.includes('content:payFile'), 'never downloaded');
  // A shared drive's root (id = driveId) and My Drive's root are real tops: their files are read.
  assert.equal(typeof await client.read('tok', 'teamFile', folderRule), 'object');
  assert.equal(typeof await client.read('tok', 'homeFile', folderRule), 'object');
  assert.deepEqual((await client.search('tok', 'x', 5, folderRule)).map((found) => found.id), ['teamFile', 'homeFile']);
  // Without a folder rule the name decides, as before.
  assert.equal(typeof await client.read('tok', 'payFile', driveExcludedBy(['*.key'])), 'object');
});

void test('the fixture Drive leaves out hidden parents, so a folder under a hidden one is not a top', async () => {
  const token = fixtureDriveToken('alice@example.test');
  const folders: FixtureDriveFolder[] = [
    { id: 'hr', name: '人資', shared_with: ['hr@example.test'] },
    { id: 'pay', name: '薪資', parent: 'hr' },
    { id: 'loopA', name: '甲', parent: 'loopB' },
    { id: 'loopB', name: '乙', parent: 'loopA' },
  ];
  const files: FixtureDriveFile[] = [
    { id: 'payFile', name: '2026.txt', mime_type: 'text/plain', shared_with: ['alice@example.test'], text: '內容', parent: 'pay' },
    { id: 'loopFile', name: 'x.txt', mime_type: 'text/plain', shared_with: ['alice@example.test'], text: '內容', parent: 'loopA' },
  ];
  const client = fixtureDriveClient(files, folders);
  const folderRule = driveExcludedBy(['人資/薪資/*']);
  assert.equal(await client.read(token, 'payFile', folderRule), 'folder_unknown');
  assert.deepEqual(await client.search(token, '內容', 5, folderRule), []);
  assert.equal(typeof await client.read(token, 'payFile', driveExcludedBy(['*.key'])), 'object');
  assert.equal(await client.read(token, 'loopFile', folderRule), 'folder_unknown');
});

void test('Drive actions leave an intact audit chain', async () => {
  const verified = await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId));
  assert.equal(verified.firstBreak, null);
});
