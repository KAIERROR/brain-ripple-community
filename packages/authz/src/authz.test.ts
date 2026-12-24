import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  AuthzError, agentPolicyTuples, agentPositionTuples, createAuthz, defaultTimeoutMs, grantTuples, kbSpaceTuples, loadModel, orgUnitTuples, storeName,
  tenantTierTuples,
} from './index.ts';

const tenant = 'tnt_unit';
const agent = 'agt_pm';

describe('org units', () => {
  it('writes user_member for people and only member for agents, so an agent never opens the unit space (A-2)', () => {
    const tuples = orgUnitTuples(tenant, 'ou_eng', { leads: ['usr_lee'], members: ['usr_mia'], agents: ['agt_pm'] });
    expect(tuples).toEqual(expect.arrayContaining([
      { user: 'tenant:' + tenant, relation: 'tenant', object: 'org_unit:ou_eng' },
      { user: 'user:usr_lee', relation: 'lead', object: 'org_unit:ou_eng' },
      { user: 'user:usr_lee', relation: 'user_member', object: 'org_unit:ou_eng' },
      { user: 'user:usr_mia', relation: 'member', object: 'org_unit:ou_eng' },
      { user: 'user:usr_mia', relation: 'user_member', object: 'org_unit:ou_eng' },
      { user: 'agent:agt_pm', relation: 'member', object: 'org_unit:ou_eng' },
    ]));
    expect(tuples.filter(tuple => tuple.relation === 'user_member').map(tuple => tuple.user)).toEqual(['user:usr_lee', 'user:usr_mia']);
    expect(tuples).toHaveLength(6);
  });

  it('binds a unit space to its unit, and a unit with no members still has its tenant tuple', () => {
    expect(kbSpaceTuples(tenant, 'spc_eng', { kind: 'unit', channel_id: null, owner_id: null, unit_id: 'ou_eng' })).toEqual([
      { user: 'tenant:' + tenant, relation: 'tenant', object: 'kb_space:spc_eng' },
      { user: 'org_unit:ou_eng', relation: 'unit', object: 'kb_space:spc_eng' },
    ]);
    expect(orgUnitTuples(tenant, 'ou_eng', { leads: [], members: [], agents: [] })).toEqual([
      { user: 'tenant:' + tenant, relation: 'tenant', object: 'org_unit:ou_eng' },
    ]);
  });

  it('refuses a malformed unit id', () => {
    expect(() => orgUnitTuples(tenant, 'eng', { leads: [], members: [], agents: [] })).toThrow();
  });
});

describe('model', () => {
  it('parses authz/model.fga: D1 positions, exceptions and the knowledge types', () => {
    const model = loadModel();
    expect(model.type_definitions.map(type => type.type)).toEqual([
      'user', 'sync_mark', 'group', 'tenant', 'channel', 'agent', 'org_unit', 'kb_space', 'kb_doc', 'data_table',
    ]);
    const relations = model.type_definitions.find(type => type.type === 'agent')?.relations ?? {};
    expect(Object.keys(relations)).toEqual(expect.arrayContaining([
      'approve', 'ask', 'assign', 'by_tier', 'in_scope', 'extra_assign', 'extra_ask', 'excluded', 'channel_scope',
      'tier_core', 'tier_inner', 'tier_outer', 'tier_guest',
    ]));
    expect(Object.keys(relations)).not.toEqual(expect.arrayContaining(['approve_grant']));
    expect(Object.keys(relations)).not.toContain('open_to_outer');
    expect(JSON.stringify(relations['ask'])).toContain('"relation":"assign"');
    expect(JSON.stringify(relations['approve'])).toContain('"relation":"approve_high_risk"');
    expect(JSON.stringify(relations['approve'])).not.toContain('extra_assign');
    const tenantRelations = model.type_definitions.find(type => type.type === 'tenant')?.relations ?? {};
    expect(Object.keys(tenantRelations)).toEqual(expect.arrayContaining(['agent_core', 'agent_inner', 'agent_outer', 'agent_guest']));
  });

  it('pins the same OpenFGA image in docker-compose and CI', () => {
    const image = /openfga\/openfga:v[\d.]+@sha256:[a-f0-9]{64}/;
    const compose = image.exec(readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8'))?.[0];
    const ci = image.exec(readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8'))?.[0];
    expect(compose).toBeTruthy();
    expect(ci).toBe(compose);
  });
});

describe('tuple mapping', () => {
  it('maps user and group exceptions; approve, channel and role entries are never written (fail closed)', () => {
    expect(grantTuples(tenant, agent, [
      { subject: 'channel', channel_id: 'chn_general', level: 'ask' },
      { subject: 'group', group_id: 'grp_pm', level: 'assign' },
      { subject: 'role', role: 'member', level: 'ask' },
      { subject: 'role', role: 'admin', level: 'approve' },
      { subject: 'user', user_id: 'usr_alice', level: 'approve' },
      { subject: 'user', user_id: 'usr_bob', level: 'ask' },
    ])).toEqual([
      { user: 'group:grp_pm#member', relation: 'extra_assign', object: 'agent:agt_pm' },
      { user: 'user:usr_bob', relation: 'extra_ask', object: 'agent:agt_pm' },
    ]);
  });

  it('writes a position as two tuples, and a channel scope instead of team_of (N-1)', () => {
    expect(agentPositionTuples(tenant, agent, 'inner')).toEqual([
      { user: 'tenant:tnt_unit', relation: 'tier_inner', object: 'agent:agt_pm' },
      { user: 'agent:agt_pm', relation: 'agent_inner', object: 'tenant:tnt_unit' },
    ]);
    const scoped = agentPolicyTuples(tenant, agent, { team: true, channelScopeId: 'chn_proj', guestAsk: true, excluded: [] });
    // A channel agent never gets guest_ask: only its channel's members ask it.
    expect(scoped.map(tuple => tuple.relation)).toEqual(['tenant', 'channel_scope']);
    expect(agentPolicyTuples(tenant, agent, { team: true, channelScopeId: null, guestAsk: true, excluded: [] })
      .map(tuple => tuple.relation)).toEqual(['tenant', 'team_of', 'guest_ask']);
    expect(agentPolicyTuples(tenant, agent, { team: true, channelScopeId: null, guestAsk: false, excluded: [] })
      .map(tuple => tuple.relation)).toEqual(['tenant', 'team_of']);
    expect(agentPolicyTuples(tenant, agent, { team: false, channelScopeId: null, guestAsk: true, excluded: [] })
      .map(tuple => tuple.relation)).toEqual(['tenant']);
  });

  it('rejects ids that could smuggle another object or relation', () => {
    expect(() => grantTuples(tenant, agent, [{ subject: 'user', user_id: 'usr_x#member', level: 'ask' }])).toThrow();
    expect(() => grantTuples(tenant, 'agt_x:y', [])).toThrow();
    expect(() => grantTuples(tenant, agent, [{ subject: 'group', group_id: 'grp_x#member', level: 'ask' }])).toThrow();
    expect(() => agentPositionTuples('tenant:evil', agent, 'core')).toThrow();
    expect(() => agentPolicyTuples(tenant, agent, { team: true, channelScopeId: 'chn_x#member', guestAsk: false, excluded: [] })).toThrow();
  });

  it('maps one direct tier per person and rejects duplicate tiers', () => {
    const members = [
      { user_id: 'usr_kai', tier: 'core' }, { user_id: 'usr_amy', tier: 'inner' },
      { user_id: 'usr_bob', tier: 'outer' }, { user_id: 'usr_carl', tier: 'guest' },
    ] as const;
    expect(tenantTierTuples(tenant, members).map(tuple => `${tuple.user} ${tuple.relation}`)).toEqual([
      'user:usr_kai core', 'user:usr_amy inner', 'user:usr_bob outer', 'user:usr_carl guest',
    ]);
    expect(() => tenantTierTuples(tenant, [...members, { user_id: 'usr_kai', tier: 'outer' }])).toThrow();
  });
});

describe('store names', () => {
  it('keeps the plain name without a namespace, and puts a test namespace in front of the tenant', () => {
    expect(storeName(tenant)).toBe('brain-ripple/tnt_unit');
    expect(storeName(tenant, 'p1a2b3c-f3')).toBe('brain-ripple/p1a2b3c-f3/tnt_unit');
    const long = 'tnt_' + 'x'.repeat(48);
    expect(storeName(long)).toMatch(/^brain-ripple\/h-[0-9a-f]{48}$/);
    expect(storeName(long, 'w1')).toMatch(/^brain-ripple\/h-[0-9a-f]{48}$/);
    expect(storeName(long, 'w1')).not.toBe(storeName(long));
    expect(storeName(long, 'w1')).not.toBe(storeName(long, 'w2'));
    for (const bad of ['', 'A', 'a/b', 'a'.repeat(17), '../x']) expect(() => storeName(tenant, bad)).toThrow();
  });
});

// A stand-in OpenFGA that serves the store and model, then misbehaves on checks.
describe('fail closed', () => {
  let server: Server;
  let url = '';
  let mode: 'hang' | 'error' = 'hang';
  const storeId = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
  const modelId = '01JYYYYYYYYYYYYYYYYYYYYYYY';
  beforeAll(async () => {
    const model = loadModel();
    server = createServer((request, response) => {
      const path = request.url ?? '';
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };
      if (request.method === 'GET' && path.startsWith('/stores?')) {
        { json(200, { stores: [{ id: storeId, name: `brain-ripple/${tenant}`, created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z' }], continuation_token: '' }); return; }
      }
      if (request.method === 'GET' && path.startsWith(`/stores/${storeId}/authorization-models`)) {
        { json(200, { authorization_models: [{ id: modelId, ...model }], continuation_token: '' }); return; }
      }
      if (mode === 'hang') return; // never answers
      { json(500, { code: 'internal_error', message: 'boom' }); return; }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('defaults to a 2 second deadline', () => {
    expect(defaultTimeoutMs).toBe(2000);
  });

  it('denies when OpenFGA does not answer in time', async () => {
    mode = 'hang';
    const errors: string[] = [];
    const authz = await createAuthz({ apiUrl: url, timeoutMs: 300, setupTimeoutMs: 10_000, onError: op => errors.push(op) })
      .ensureStore(tenant);
    // On a fake clock (the deadline and the client timeout): each call gives up at 300 ms, never before, whatever the load.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const deniedAtDeadline = async <T>(call: Promise<T>) => {
        let settled = false;
        void call.finally(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(299);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        return call;
      };
      expect(await deniedAtDeadline(authz.useLevel('usr_alice', agent))).toBeNull();
      expect(await deniedAtDeadline(authz.canSend('usr_alice', agent, 'A0'))).toBe(false);
      expect(await deniedAtDeadline(authz.listUsableAgents('usr_alice', 'ask'))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(errors).toEqual(['useLevel', 'useLevel', 'listUsableAgents']);
  });

  it('denies on server errors and throws on failed writes', async () => {
    mode = 'error';
    const authz = await createAuthz({ apiUrl: url, timeoutMs: 1000 }).ensureStore(tenant);
    expect(await authz.useLevel('usr_alice', agent)).toBeNull();
    expect(await authz.listUsableAgents('usr_alice', 'ask')).toEqual([]);
    await expect(authz.writeAgentGrants(agent, [])).rejects.toThrow(/writeAgentGrants|read/);
  });

  it('fails when OpenFGA is unreachable', async () => {
    await expect(createAuthz({ apiUrl: 'http://127.0.0.1:1', timeoutMs: 500 }).ensureStore('tnt_down'))
      .rejects.toThrow();
  });
});

// A stand-in OpenFGA where one step fails: the failure is reported once, under a fixed name, and still thrown.
describe('reports a failed setup or read', () => {
  type Step = 'listStores' | 'createStore' | 'readModel' | 'writeModel' | 'read' | null;
  let server: Server;
  let url = '';
  let failing: Step = null;
  const tenantId = 'tnt_report_7f3a91';
  const agentId = 'agt_report_9c2e44';
  const storeId = '01JXAAAAAAAAAAAAAAAAAAAAAA';
  const modelId = '01JXBBBBBBBBBBBBBBBBBBBBBB';
  beforeAll(async () => {
    const model = loadModel();
    server = createServer((request, response) => {
      const path = request.url ?? '';
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };
      const fail = () => { json(500, { code: 'internal_error', message: 'boom' }); };
      if (request.method === 'GET' && path.startsWith('/stores?')) {
        if (failing === 'listStores') { fail(); return; }
        const stores = failing === 'createStore' ? [] : [{ id: storeId, name: `brain-ripple/${tenantId}`, created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z' }];
        json(200, { stores, continuation_token: '' }); return;
      }
      if (request.method === 'POST' && path === '/stores') {
        if (failing === 'createStore') { fail(); return; }
        json(201, { id: storeId, name: `brain-ripple/${tenantId}`, created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z' }); return;
      }
      if (request.method === 'GET' && path.startsWith(`/stores/${storeId}/authorization-models`)) {
        if (failing === 'readModel') { fail(); return; }
        json(200, { authorization_models: failing === 'writeModel' ? [] : [{ id: modelId, ...model }], continuation_token: '' }); return;
      }
      if (request.method === 'POST' && path === `/stores/${storeId}/authorization-models`) {
        if (failing === 'writeModel') { fail(); return; }
        json(201, { authorization_model_id: modelId }); return;
      }
      if (request.method === 'POST' && path === `/stores/${storeId}/read`) {
        if (failing === 'read') { fail(); return; }
        json(200, { tuples: [], continuation_token: '' }); return;
      }
      json(404, { code: 'undefined_endpoint', message: 'not here' });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  /** Runs `run` against an OpenFGA failing at `step`: what onError got, and what was thrown. */
  async function failAt(step: Exclude<Step, null>, run: (authz: ReturnType<typeof createAuthz>) => Promise<unknown>) {
    failing = step;
    const reports: { operation: string; error: unknown }[] = [];
    const authz = createAuthz({ apiUrl: url, timeoutMs: 5000, onError: (operation, error) => reports.push({ operation, error }) });
    try {
      const thrown = await run(authz).then(() => undefined, (error: unknown) => error);
      return { reports, thrown };
    } finally {
      failing = null;
    }
  }
  const openStore = (authz: ReturnType<typeof createAuthz>) => authz.ensureStore(tenantId);
  const readPosition = async (authz: ReturnType<typeof createAuthz>) => (await authz.ensureStore(tenantId)).readAgentPosition(agentId);

  it('reports a failed store lookup as openStore and still throws', async () => {
    const { reports, thrown } = await failAt('listStores', openStore);
    expect(thrown).toBeInstanceOf(AuthzError);
    expect(reports.map(report => report.operation)).toEqual(['openStore']);
    expect(reports[0]?.error).toBe(thrown);
  });

  it('reports a failed store creation as openStore and still throws', async () => {
    const { reports, thrown } = await failAt('createStore', openStore);
    expect(thrown).toBeInstanceOf(AuthzError);
    expect(reports.map(report => report.operation)).toEqual(['openStore']);
    expect(reports[0]?.error).toBe(thrown);
  });

  it('reports a failed model read as openModel and still throws', async () => {
    const { reports, thrown } = await failAt('readModel', openStore);
    expect(thrown).toBeInstanceOf(AuthzError);
    expect(reports.map(report => report.operation)).toEqual(['openModel']);
    expect(reports[0]?.error).toBe(thrown);
  });

  it('reports a failed model write as openModel and still throws', async () => {
    const { reports, thrown } = await failAt('writeModel', openStore);
    expect(thrown).toBeInstanceOf(AuthzError);
    expect(reports.map(report => report.operation)).toEqual(['openModel']);
    expect(reports[0]?.error).toBe(thrown);
  });

  it('reports a failed Agent position read as readAgentPosition and still throws', async () => {
    const { reports, thrown } = await failAt('read', readPosition);
    expect(thrown).toBeInstanceOf(AuthzError);
    expect(reports.map(report => report.operation)).toEqual(['readAgentPosition']);
    expect(reports[0]?.error).toBe(thrown);
  });

  it('opens and reads with nothing to report when no step fails', async () => {
    const reports: string[] = [];
    const authz = createAuthz({ apiUrl: url, timeoutMs: 5000, onError: operation => reports.push(operation) });
    expect(await (await authz.ensureStore(tenantId)).readAgentPosition(agentId)).toEqual({ object: [], subject: [] });
    expect(reports).toEqual([]);
  });

  it('names no workspace, Agent, store or model in what it reports', async () => {
    const seen: string[] = [];
    for (const step of ['listStores', 'createStore', 'readModel', 'writeModel'] as const) {
      const { reports, thrown } = await failAt(step, openStore);
      seen.push(...reports.map(report => report.operation), (thrown as Error).message);
    }
    const { reports, thrown } = await failAt('read', readPosition);
    seen.push(...reports.map(report => report.operation), (thrown as Error).message);
    expect(seen).toHaveLength(10);
    for (const text of seen) {
      for (const id of [tenantId, agentId, storeId, modelId, 'tnt_', 'agt_', 'agent:', 'tenant:', 'user:']) expect(text).not.toContain(id);
    }
    expect(new Set(seen.filter((_, at) => at % 2 === 0))).toEqual(new Set(['openStore', 'openModel', 'readAgentPosition']));
  });
});
