import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { WebSocket } from 'ws';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { staffMessagePage, staffRequestResult, taskRecord } from '@brain-ripple/contracts/a2a';
import { agentDetail, agentList } from '@brain-ripple/contracts/agents';
import { bridgePairResult, claimResponse, eventsResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { channelRecord, dmRecord } from '@brain-ripple/contracts/chat';
import { tierChangeList } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import { realtimePath, serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import type { Audit } from '../src/audit-port.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { AuthzUnavailable, withTimeout } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';
import { TestAuthzSync } from './fga-test.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSystemTenant, withSession } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { TierChanges } from '../src/members.ts';
import { Orchestrator } from '../src/orchestration.ts';
import type { OrchestrationOptions } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import type { RateLimiter } from '../src/rate-limit.ts';
import { attachRealtime, createPgRealtimeBus } from '../src/realtime.ts';
import { fakeSourceEmailKey, previewingMemoryAuthz } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL ?? '';
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL ?? '';
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');

const origin = 'http://localhost:5188';
const authzTimeoutMs = 2500;

const reasonOf = (error: unknown): string => error instanceof Error
  ? error.message + (error.cause === undefined ? '' : ' (' + reasonOf(error.cause) + ')') : String(error);

/** Prints a permission write that failed or answered after the deadline, with its object: flush answers only false. */
function watchWrite(name: string, args: unknown[], answer: Promise<unknown>) {
  if (!name.startsWith('sync') && name !== 'writeAgentGrants') return answer;
  const started = Date.now();
  const say = (outcome: string) => {
    const ids = args.filter((value) => typeof value === 'string').join(' ');
    console.warn('[world] ' + name + ' ' + ids + ': ' + outcome + ', after ' + String(Date.now() - started) + ' ms');
  };
  answer.then(() => { if (Date.now() - started >= authzTimeoutMs) say('answered after the deadline'); },
    (error: unknown) => { say(reasonOf(error)); });
  return answer;
}

export async function startWorld(label: string, options: {
  productionLimits?: boolean;
  orchestration?: OrchestrationOptions;
  /** Google Drive is in use on this server; off as in the server without DRIVE_ENABLED. */
  driveEnabled?: boolean;
  /** The app's audit store and some of its rate limits, instead of the usual ones. */
  appAudit?: Audit;
  limits?: Partial<Record<RateBucket, RateLimiter>>;
} = {}) {
  const db = openDb(url);
  const admin = openDb(adminUrl);
  const run = randomUUID().slice(0, 8);
  const fgaUrl = process.env.OPENFGA_TEST_URL;
  const real: Authz = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : previewingMemoryAuthz();
  // Names of the permission-service calls that currently fail, or '*' for all of them.
  const failing = new Set<string>();
  // Names of the permission-service calls that currently never answer.
  const silent = new Set<string>();
  // Tenant permissions the service currently answers 「no」 to, whatever the database says.
  const refused = new Set<string>();
  const authz = new Proxy(real, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => name === 'checkTenant' && refused.has(String(args[2])) ? Promise.resolve(false)
        : silent.has(String(name)) ? new Promise(() => undefined)
        : failing.has('*') || failing.has(String(name))
        ? Promise.reject(new AuthzUnavailable())
        : watchWrite(String(name), args, (value as (...input: unknown[]) => Promise<unknown>).apply(target, args));
    },
  });
  const sync = new TestAuthzSync(db, withTimeout(authz, authzTimeoutMs), () => undefined,
    { retryWhen: () => failing.size === 0 && silent.size === 0 && refused.size === 0 });
  const access = new AgentAccess(sync);
  const orchestrator = new Orchestrator(db, audit, access,
    { cloudSlowSteps: 2, cloudStepMs: 20, log: () => undefined, ...options.orchestration });
  const tierChanges = new TierChanges(db, audit, sync, orchestrator);

  const sessions = new Map<string, DbSession>();
  const resolveSession = (request: Request): Promise<DbSession | null> => {
    const userId = /(?:^|;\s*)s6p08=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
    return Promise.resolve((userId ? sessions.get(userId) : undefined) ?? null);
  };
  const relaxed = Object.fromEntries(['post', 'document', 'create', 'member', 'read', 'agent', 'importPreview'].map((bucket) =>
    [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
  const app = createApp(db, resolveSession, options.appAudit ?? audit, { authzSync: sync, agentAccess: access, orchestrator, tierChanges,
    rateLimits: options.productionLimits ? undefined : { ...relaxed, ...options.limits }, bridgeTokenPepper: 'test-pepper-' + run, claimWaitMs: 300,
    sourceEmailHmacKey: fakeSourceEmailKey, driveEnabled: options.driveEnabled ?? false });
  process.env.PGAPPNAME = 'brain-ripple-s6p08-' + label;
  const bus = createPgRealtimeBus(url, () => undefined);
  const server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  const gateway = attachRealtime(server, { db, bus, resolveSession, trustedOrigins: new Set([origin]), agents: access });
  await bus.ready();
  const base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
  const sockets: WebSocket[] = [];

  async function close() {
    failing.clear();
    for (const socket of sockets) socket.terminate();
    orchestrator.cloud.abort(orchestrator.cloud.activeIds());
    await orchestrator.cloud.idle();
    await gateway.close();
    await new Promise((resolve) => { server.close(resolve); });
    await bus.close();
    await db.destroy();
    await admin.destroy();
  }

  async function tenant<Who extends string>(tiers: Record<Who, Tier>, days: Partial<Record<Who, number>> = {}) {
    const suffix = randomUUID().slice(0, 8);
    const tenantId = 'tnt_s6p08_' + suffix;
    const people = Object.keys(tiers) as Who[];
    const ids = Object.fromEntries(people.map((who) => [who, 'usr_s6p08_' + who + '_' + suffix])) as Record<Who, string>;
    const sessionOf = (who: Who): DbSession => ({ tenantId, userId: ids[who] });
    await admin.transaction().execute(async (tx) => {
      await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-08 fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-08 fixture', ${tenantId}, now())`.execute(tx);
      for (const who of people) {
        await tx.insertInto('user').values({ id: ids[who], name: who + suffix, email: ids[who] + '@example.test', emailVerified: true }).execute();
        await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: ids[who], role: 'member', createdAt: new Date() }).execute();
        await sql`update member_tiers set tier = ${tiers[who]}, updated_at = now() - make_interval(secs => ${Math.round((days[who] ?? 10) * 86_400)})
          where tenant_id = ${tenantId} and user_id = ${ids[who]}`.execute(tx);
        sessions.set(ids[who], sessionOf(who));
      }
      const first = people.find((who) => tiers[who] === 'core');
      if (first) {
        await sql`insert into tenant_settings as s (tenant_id, admin_user_id) values (${tenantId}, ${ids[first]})
          on conflict (tenant_id) do update set admin_user_id = excluded.admin_user_id, updated_at = now()`.execute(tx);
      }
    });
    const object = { type: 'tenant', id: tenantId } as const;
    await sync.markPendingCommitted(tenantId, object);
    assert.equal(await sync.flush(tenantId, [object]), true);
    for (const who of people) {
      await withSession(db, sessionOf(who), (tx) => sql`select br_create_staff(${tenantId}, ${ids[who]})`.execute(tx));
    }

    async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
      const response = await fetch('http://' + base + '/api' + path, {
        method, headers: { cookie: 's6p08=' + ids[who], origin, ...(body ? { 'content-type': 'application/json' } : {}) },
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

    const agentBody = (name: string, extra: object) => ({
      name: (name + ' ' + randomUUID().slice(0, 6)).slice(0, 60), system_prompt: '你是測試 Agent。',
      model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
      capability: { summary: '測試用', skills: [], examples: [] }, ...extra,
    });
    async function personal(who: Who, runtime: 'bridge' | 'cloud' = 'bridge') {
      return agentDetail.parse(await ok(call(who, '/agents', agentBody('個人', { kind: 'personal', runtime })), 201));
    }
    let home: string | undefined;
    /** A company agent at `position`; a high position is confirmed by `confirmer` when the server asks for it. */
    async function company(who: Who, input: { position: Tier; runtime?: 'bridge' | 'cloud'; confirmer?: Who; extra?: object }) {
      home ??= (await channel(who, 'public')).id;
      const created = agentDetail.parse(await ok(call(who, '/agents', agentBody('公司', {
        kind: 'team', runtime: input.runtime ?? 'bridge', position: input.position, home_channel_id: home, ...input.extra,
      })), 201));
      if (created.position === input.position) return created;
      assert.ok(input.confirmer, 'this position needs a confirmer');
      const change = tierChangeList.parse(await ok(call(input.confirmer, '/tier-changes'), 200)).items
        .find((item) => item.target_id === created.id);
      assert.ok(change);
      await ok(call(input.confirmer, '/tier-changes/' + change.id + '/confirm', {}), 200);
      return agentDetail.parse(await ok(call(who, '/agents/' + created.id), 200));
    }
    const usable = async (who: Who) => agentList.parse(await ok(call(who, '/agents'), 200)).items;

    async function channel(who: Who, visibility: 'public' | 'private', members: Who[] = []) {
      return channelRecord.parse(await ok(call(who, '/channels',
        { name: visibility + ' ' + randomUUID().slice(0, 8), visibility, member_ids: members.map((key) => ids[key]) }), 201));
    }
    async function openDm(who: Who, other: Who) {
      const result = await call(who, '/dms', { user_id: ids[other] });
      assert.ok(result.status === 200 || result.status === 201, result.text);
      return dmRecord.parse(result.json);
    }

    const mention = (target: { id: string; name: string }) => '@[' + target.name + '](' + target.id + ')';
    async function request(who: Who, path: string, body: object) {
      return staffRequestResult.parse(await ok(call(who, path, body), 201));
    }
    const askDm = (who: Who, agentId: string, body: string, extra: object = {}) =>
      request(who, '/agents/' + agentId + '/direct-messages', { body, ...extra });
    const askStaff = (who: Who, body: string, extra: object = {}) => request(who, '/staff/requests', { body, ...extra });
    const dmThread = async (who: Who, agentId: string) =>
      staffMessagePage.parse(await ok(call(who, '/agents/' + agentId + '/direct-messages?limit=100'), 200)).items;
    const staffThread = async (who: Who) =>
      staffMessagePage.parse(await ok(call(who, '/staff/messages?limit=100'), 200)).items;
    const task = async (who: Who, id: string) => taskRecord.parse(await ok(call(who, '/tasks/' + id), 200));
    /** The task as the database has it, for people who can no longer read it through the API. */
    const taskRow = async (id: string) => (await sql<{ status: string; error_message: string | null; data_level: string }>`
      select status, error_message, data_level from agent_tasks where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
    async function until<T>(read: () => Promise<T | undefined | false>, what: string, ms = 10_000): Promise<T> {
      const end = Date.now() + ms;
      for (;;) {
        const value = await read();
        if (value) return value;
        if (Date.now() > end) throw new Error('timed out waiting for ' + what);
        await new Promise((resolve) => { setTimeout(resolve, 100); });
      }
    }

    /** A Bridge of `who`, driven by hand: heartbeat, claim, send events, complete. */
    async function bridge(who: Who) {
      const paired = bridgePairResult.parse(await ok(call(who, '/bridges', { device_name: '測試筆電 ' + randomUUID().slice(0, 6) }), 201));
      /** Any API path and method with this Bridge's token, and no one's sign-in. */
      async function request(method: string, path: string, body?: object) {
        const response = await fetch('http://' + base + '/api' + path, {
          method, headers: { authorization: 'Bearer ' + paired.token, 'content-type': 'application/json' },
          ...(body && { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
      }
      const send = (path: string, body: object) => request('POST', '/bridge' + path, body);
      const beat = () => send('/heartbeat', { accounts: [
        { engine: 'claude', account: 'personal', models: ['sonnet'] }, { engine: 'claude', account: 'company', models: ['sonnet'] },
      ], running_task_ids: [] });
      assert.equal((await beat()).status, 200);
      return {
        request, send, beat, token: paired.token,
        /** One claim attempt (the server waits claimWaitMs). */
        async claim() {
          await beat();
          const result = await send('/claim', {});
          assert.equal(result.status, 200, result.text);
          return claimResponse.parse(result.json).task;
        },
        async events(taskId: string, events: BridgeEvent[]) {
          const result = await send('/tasks/' + taskId + '/events', { events });
          return { ...result, results: result.status === 200 ? eventsResponse.parse(result.json).results : [] };
        },
        async complete(taskId: string, text: string) {
          const done = await send('/tasks/' + taskId + '/complete',
            { status: 'succeeded', text, summary: text, engine: 'claude', account: 'personal', model_used: 'sonnet' });
          assert.equal(done.status, 204, done.text);
        },
      };
    }

    /** A live connection of `who`; frames collects everything the server pushes. */
    async function connect(who: Who) {
      const socket = new WebSocket('ws://' + base + realtimePath, { headers: { origin, cookie: 's6p08=' + ids[who] } });
      sockets.push(socket);
      const frames: ServerEvent[] = [];
      socket.on('message', (data: Buffer) => { frames.push(serverEvent.parse(JSON.parse(data.toString('utf8')))); });
      await new Promise<void>((resolve, reject) => { socket.once('message', () => { resolve(); }); socket.once('error', reject); });
      return { frames, close: () => { socket.terminate(); } };
    }

    /** Sets a tier directly in the database (a state the screens cannot reach in one step) and syncs it. */
    async function setTier(who: Who, tier: Tier, days = 10) {
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - make_interval(secs => ${Math.round(days * 86_400)})
        where tenant_id = ${tenantId} and user_id = ${ids[who]}`.execute(admin);
      await syncTenant();
    }
    async function syncTenant() {
      await sync.markPendingCommitted(tenantId, object);
      assert.equal(await sync.flush(tenantId, [object]), true);
    }
    const count = async (query: ReturnType<typeof sql>) =>
      Number(((await query.execute(admin)).rows[0] as { n: string | number }).n);

    const auditChain = async () => {
      const chain = await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId));
      assert.equal(chain.firstBreak, null);
    };
    const auditRows = async (action: string) => (await sql<{ actor_id: string | null; object_id: string; metadata: unknown }>`
      select actor_id, object_id, metadata from audit_records where tenant_id = ${tenantId} and action = ${action}
      order by seq`.execute(admin)).rows;

    return {
      tenantId, ids, sessionOf, call, ok, personal, company, usable, channel, openDm, mention, askDm, askStaff,
      dmThread, staffThread, task, taskRow, until, bridge, connect, auditChain, auditRows, setTier, syncTenant, count,
    };
  }

  return { db, admin, sync, orchestrator, tierChanges, failing, silent, refused, tenant, close, base, origin };
}
