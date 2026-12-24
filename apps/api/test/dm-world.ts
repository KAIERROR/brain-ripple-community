import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { WebSocket } from 'ws';
import { audit } from '@brain-ripple/audit';
import { startBridge } from '@brain-ripple/bridge-mock/src/bridge.ts';
import type { RunningBridge } from '@brain-ripple/bridge-mock/src/bridge.ts';
import { taskRecord } from '@brain-ripple/contracts/a2a';
import type { TaskStatus } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { tierChangeList } from '@brain-ripple/contracts/members';
import type { AccountSummary } from '@brain-ripple/bridge-mock/src/scenario.ts';
import { bridgePairResult, claimResponse, eventsResponse, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { channelRecord, chatApiError } from '@brain-ripple/contracts/chat';
import { dmApiPaths, dmSendResult } from '@brain-ripple/contracts/dm';
import { realtimePath, serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { gateA2aChannelMessage } from '../src/a2a-speech.ts';
import { createApp } from '../src/app.ts';
import type { A2aSpeechGateResult } from '../src/orchestration-routes.ts';
import { AgentAccess } from '../src/agents.ts';
import type { AuditInput } from '../src/audit-port.ts';
import { withTimeout } from '../src/authz.ts';
import { fgaTestOptions, settled, TestAuthzSync } from './fga-test.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { DecisionCards } from '../src/decisions.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { attachRealtime, createPgRealtimeBus } from '../src/realtime.ts';
import { joinAsFixture, tierOfRole } from './fixture-member.ts';
import { fakeSourceEmailKey, previewingMemoryAuthz } from './kb-space-fixture.ts';
import { confirmedPair } from './pair-confirmed.ts';

export const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
export const db = openDb(url);
export const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to age attachments and tasks (S6p-12)');
export const admin = openDb(adminUrl);

export const tenantId = 'tnt_belltech';
export const origin = 'http://localhost:5188';
export const run = randomUUID().slice(0, 8);
// Admins start core, members outer (014-tiers.sql); frank is set to inner and gina to guest below.
export const people = {
  alice: { id: 'usr_dm_alice_' + run, role: 'admin', tier: null },
  bob: { id: 'usr_dm_bob_' + run, role: 'admin', tier: null },
  carol: { id: 'usr_dm_carol_' + run, role: 'member', tier: null },
  erin: { id: 'usr_dm_erin_' + run, role: 'member', tier: null },
  frank: { id: 'usr_dm_frank_' + run, role: 'member', tier: 'inner' },
  gina: { id: 'usr_dm_gina_' + run, role: 'member', tier: 'guest' },
  hank: { id: 'usr_dm_hank_' + run, role: 'member', tier: null },
  ivan: { id: 'usr_dm_ivan_' + run, role: 'member', tier: null },
  judy: { id: 'usr_dm_judy_' + run, role: 'member', tier: null },
} as const;
export type Who = keyof typeof people;

export const openFgaUrl = process.env.OPENFGA_TEST_URL;
export const fga = openFgaUrl ? openFgaAuthz({ apiUrl: openFgaUrl, ...fgaTestOptions }) : previewingMemoryAuthz();
export const sync = new TestAuthzSync(db, withTimeout(fga, openFgaUrl ? 2500 : 1000), () => undefined);
export const access = new AgentAccess(sync);
export const audited: AuditInput[] = [];
export const recordingAudit = { async record(tx: Parameters<typeof audit.record>[0], input: AuditInput) {
  await audit.record(tx, input);
  audited.push(input);
} };
export const relaxed = () => Object.fromEntries(['post', 'upload', 'document', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
export const resolveSession = (request: Request): Promise<DbSession | null> => {
  const userId = /(?:^|;\s*)dm_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(userId && Object.values(people).some((person) => person.id === userId) ? { tenantId, userId } : null);
};
export const serverSecret = 'FAKE-server-secret-' + run + '-0123456789';
export const orchestrator = new Orchestrator(db, recordingAudit, access, { cloudSlowSteps: 100, cloudStepMs: 200, log: () => undefined,
  serverSecrets: [serverSecret], agentQuestions: true });
/**
 * the speech check as these tests set it (it has its own tests); the checks of an Agent message come after it. null =
 * allow the Bridge's body unchanged with no personal mentions. A review opens the real confirm card first, as that
 * check does: the held message is only posted for a task that waits on one. real: the server's own check.
 */
export const speech = { gate: null as A2aSpeechGateResult | null, real: false };
const cards = new DecisionCards(orchestrator, recordingAudit);
export const appOptions = { agentAccess: access, rateLimits: relaxed(), orchestrator, bridgeTokenPepper: 'test-pepper-' + run,
  claimWaitMs: 500, attachmentRetentionDays: 365, sourceEmailHmacKey: fakeSourceEmailKey };
export const app = createApp(db, resolveSession, recordingAudit, {
  ...appOptions,
  agentSpeechGate: async (tx, session, task, body, kind, askAgentIds) => {
    if (speech.real) return gateA2aChannelMessage(tx, session, task, body, cards, kind, askAgentIds);
    if (speech.gate?.outcome === 'confirm_card') {
      assert.deepEqual(await cards.requestA2aSpeechReview(tx, session, task, body, 'unclassified', askAgentIds),
        { outcome: 'pending' });
    }
    return speech.gate ?? { outcome: 'allow', body, level: 'internal', mentions: [] };
  },
});
process.env.PGAPPNAME = 'brain-ripple-dm-test';
export const bus = createPgRealtimeBus(url, () => undefined);
export let server: Server;
export let gateway: ReturnType<typeof attachRealtime>;
export let base = '';
export const running: RunningBridge[] = [];
export const sockets: WebSocket[] = [];

// node:test starts a file's top-level before() hooks one after another without waiting for the one before (after()
// hooks do wait): a hook that needs the world started (the fixtures below, or a test file's own) awaits
// startWorld() instead of counting on the order.
let started: Promise<void> | undefined;
export const startWorld = () => (started ??= (async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, person] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: person.id, name, email: person.id + '@example.test', emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, person.id, person.tier ?? tierOfRole(person.role));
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
  gateway = attachRealtime(server, { db, bus, resolveSession, trustedOrigins: new Set([origin]), agents: access });
  await bus.ready();
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
})());
before(startWorld);

after(async () => {
  for (const socket of sockets) socket.close();
  await Promise.allSettled(running.map((bridge) => bridge.stop()));
  orchestrator.cloud.abort(orchestrator.cloud.activeIds());
  await orchestrator.cloud.idle();
  await gateway.close();
  await new Promise((resolve) => { server.close(resolve); });
  await bus.close();
  await admin.destroy();
  await db.destroy();
});

// ---- Helpers -------------------------------------------------------------------------

export const api = (path: string) => path.replace(/^\/api/, '');

export async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch('http://' + base + '/api' + path, {
    method,
    headers: { cookie: 'dm_user=' + people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json: unknown = response.status === 204 ? null : await response.json();
  return { status: response.status, json };
}

export async function bridgeCall(token: string, path: string, body: object) {
  const response = await fetch('http://' + base + '/api/bridge' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const json: unknown = response.status === 204 ? null : await response.json();
  return { status: response.status, json };
}

export async function expectError(promise: ReturnType<typeof call>, status: number, message?: string) {
  const { status: actual, json } = await promise;
  assert.equal(actual, status, JSON.stringify(json));
  if (message) assert.equal(chatApiError.parse(json).error.message, message);
}

export const unique = (label: string) => label + '-' + run + '-' + randomUUID().slice(0, 6);
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await sleep(50);
  }
}

export const card = { summary: '測試用', skills: [], examples: [] };
export const scope = { space_ids: [], channel_ids: [], tools: [] };
/** A personal agent, or a company agent with these grants. `inner`: the other core member (Bob, or Alice for Bob's) confirms the promotion; `outer` needs none. */
export async function agent(who: Who, kind: 'personal' | 'team', grants: object[] = [], position?: 'inner' | 'outer') {
  let home: string | undefined;
  if (kind === 'team') {
    const room = await call(who, '/channels', { name: unique('room'), visibility: 'public', member_ids: [] });
    assert.equal(room.status, 201, JSON.stringify(room.json));
    home = channelRecord.parse(room.json).id;
  }
  const { status, json } = await call(who, '/agents', {
    kind, name: unique(kind === 'team' ? '團隊' : '個人').slice(0, 60), system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope, capability: card, ...(grants.length > 0 && { grants }),
    ...(home && { home_channel_id: home }), ...(position && { position }),
  });
  assert.equal(status, 201, JSON.stringify(json));
  const created = agentDetail.parse(json);
  if (position !== 'inner') {
    await settled(admin, tenantId);
    return created;
  }
  const other = who === 'bob' ? 'alice' : 'bob';
  const change = tierChangeList.parse((await call(other, '/tier-changes')).json).items.find((item) => item.target_id === created.id);
  assert.ok(change, 'promotion request for ' + created.id);
  const confirmed = await call(other, '/tier-changes/' + change.id + '/confirm', {});
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  await settled(admin, tenantId);
  return created;
}

export async function send(who: Who, agentId: string, body: string, extra: object = {}) {
  const { status, json } = await call(who, api(dmApiPaths.messages(agentId)), { body, ...extra });
  assert.equal(status, 201, JSON.stringify(json));
  return dmSendResult.parse(json);
}

export async function task(who: Who, id: string) {
  const { status, json } = await call(who, '/tasks/' + id);
  assert.equal(status, 200, JSON.stringify(json));
  return taskRecord.parse(json);
}

export const settle = (who: Who, id: string, statuses: TaskStatus[], timeoutMs = 10_000) => waitUntil(async () => {
  const current = await task(who, id);
  return statuses.includes(current.status) ? current : undefined;
}, timeoutMs, id + ' → ' + statuses.join('|'));

export const personal: AccountSummary[] = [{ engine: 'claude', account: 'personal', models: ['sonnet'] }];
export const both: AccountSummary[] = [...personal, { engine: 'codex', account: 'personal', models: ['gpt-5.6-sol'] }];

/** A paired Bridge driven by hand. */
export async function rawBridge(who: Who, accounts: AccountSummary[] = personal) {
  const { status, json } = await call(who, '/bridges', await confirmedPair((p, b) => call(who, p, b), { device_name: '測試筆電 ' + run }));
  assert.equal(status, 201, JSON.stringify(json));
  const paired = bridgePairResult.parse(json);
  const beat = await bridgeCall(paired.token, '/heartbeat', { accounts, running_task_ids: [] });
  assert.equal(beat.status, 200, JSON.stringify(beat.json));
  return {
    token: paired.token,
    async retire() { assert.equal((await call(who, '/bridges/' + paired.bridge.id, undefined, 'DELETE')).status, 200); },
  };
}

export async function claim(token: string, taskId: string) {
  return waitUntil(async () => {
    const claimed = claimResponse.parse((await bridgeCall(token, '/claim', {})).json).task;
    return claimed?.task_id === taskId ? claimed : undefined;
  }, 10_000, 'claim ' + taskId);
}

export async function events(token: string, taskId: string, list: BridgeEvent[]) {
  const { status, json } = await bridgeCall(token, '/tasks/' + taskId + '/events', { events: list });
  assert.equal(status, 200, JSON.stringify(json));
  return eventsResponse.parse(json).results;
}

export async function heartbeat(token: string, runningIds: string[], accounts: AccountSummary[] = personal) {
  const { status, json } = await bridgeCall(token, '/heartbeat', { accounts, running_task_ids: runningIds });
  assert.equal(status, 200, JSON.stringify(json));
  return heartbeatResponse.parse(json);
}

export const completeOk = { status: 'succeeded', engine: 'claude', account: 'personal', model_used: 'sonnet' } as const;
export async function complete(token: string, taskId: string, text: string) {
  const done = await bridgeCall(token, '/tasks/' + taskId + '/complete', { ...completeOk, text, summary: text.slice(0, 500) });
  assert.equal(done.status, 204, JSON.stringify(done.json));
}

/** Pairs and starts a mock Bridge for `who`, waiting until the service has its accounts. */
export async function mockBridge(who: Who, options: { slowSteps?: number; slowStepMs?: number } = {}) {
  const { status, json } = await call(who, '/bridges', await confirmedPair((p, b) => call(who, p, b), { device_name: '測試筆電 ' + run }));
  assert.equal(status, 201, JSON.stringify(json));
  const paired = bridgePairResult.parse(json);
  const started = startBridge({
    apiUrl: 'http://' + base, token: paired.token, accounts: personal, heartbeatMs: 200,
    slowSteps: options.slowSteps ?? 3, slowStepMs: options.slowStepMs ?? 100, maxTasks: 5, log: () => undefined,
  });
  running.push(started);
  await sleep(300);
  return {
    runtime: started,
    async retire() {
      await started.stop();
      assert.equal((await call(who, '/bridges/' + paired.bridge.id, undefined, 'DELETE')).status, 200);
    },
  };
}

export function connect(who: Who) {
  const socket = new WebSocket('ws://' + base + realtimePath, { headers: { origin, cookie: 'dm_user=' + people[who].id } });
  sockets.push(socket);
  const frames: ServerEvent[] = [];
  socket.on('message', (data: Buffer) => { frames.push(serverEvent.parse(JSON.parse(data.toString('utf8')))); });
  const ready = new Promise<void>((resolve) => { socket.on('message', () => { resolve(); }); });
  return { socket, frames, ready };
}

export async function upload(who: Who, agentId: string, name: string, type: string, bytes: Uint8Array) {
  const form = new FormData();
  form.set('file', new File([Buffer.from(bytes)], name, { type }));
  const response = await fetch('http://' + base + dmApiPaths.attachments(agentId), {
    method: 'POST', headers: { cookie: 'dm_user=' + people[who].id }, body: form,
  });
  const json: unknown = await response.json();
  return { status: response.status, json };
}

export const auditFor = (objectId: string) => audited.filter((entry) => entry.objectId === objectId);

// ---- Fixtures ---------------------------------------------------------------------------

export const fixtures = {} as {
  team: Awaited<ReturnType<typeof agent>>;
  carolsOwn: Awaited<ReturnType<typeof agent>>;
  alicesOwn: Awaited<ReturnType<typeof agent>>;
};

// Made once before the tests (was the first test, "setup: …"): an inner company agent that Carol (outer) may
// assign and Gina (guest) may ask; Carol's and Alice's personal agents.
before(async () => {
  await startWorld();
  // Inner: Erin (outer, no grant) may only ask it; Carol's assign and Gina's ask are exceptions (extra_*).
  fixtures.team = await agent('alice', 'team', [
    { subject: 'user', user_id: people.carol.id, level: 'assign' },
    { subject: 'user', user_id: people.gina.id, level: 'ask' },
  ], 'inner');
  fixtures.carolsOwn = await agent('carol', 'personal');
  fixtures.alicesOwn = await agent('alice', 'personal');
});
