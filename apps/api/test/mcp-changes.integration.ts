import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { agentApiPaths, mcpChangeRecord, mcpChangeResult } from '@brain-ripple/contracts/a2a';
import type { McpChangeRequest } from '@brain-ripple/contracts/a2a';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { desktopProofMessage } from '@brain-ripple/contracts/desktop';
import { mcpServerKey } from '@brain-ripple/contracts/mcp-identity';
import { createApp } from '../src/app.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { access, admin, api, audited, base, call, db, orchestrator, people, recordingAudit, relaxed, resolveSession, run, tenantId,
  unique } from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { confirmedPair } from './pair-confirmed.ts';

// Notion's hosted server as the risk table names it: notion-fetch is A1 there (markable), notion-create-pages A3.
const notion = { name: 'Notion', transport: 'http' as const, target: 'https://mcp.notion.com:443/mcp' };
const hash = (digit: string) => digit.repeat(64);
const read = { tool: 'notion-fetch', schema_hash: hash('a') };
const write = { tool: 'notion-create-pages', schema_hash: hash('b') };
// notion-get-users is A1 there too, but the table says it cannot be marked: it reads other people's data.
const members = { tool: 'notion-get-users', schema_hash: hash('c') };
// So is notion-search, which can look up people too.
const search = { tool: 'notion-search', schema_hash: hash('e') };

/** A Mac of `who` paired with a key made here; `prove` signs an MCP change as the desktop app would. */
async function mac(t: TestContext, who: Who) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const desktopKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const response = await call(who, '/bridges', await confirmedPair((p, b) => call(who, p, b), { device_name: unique('Mac'), desktop_key: desktopKey }));
  assert.equal(response.status, 201, JSON.stringify(response.json));
  const { bridge, token } = bridgePairResult.parse(response.json);
  t.after(() => call(who, '/bridges/' + bridge.id, undefined, 'DELETE'));
  const prove = (change: { id: string; issued_at: string }, answer: string, scope: 'once' | 'conversation_app' = 'once') =>
    sign(null, Buffer.from(desktopProofMessage({ kind: 'mcp_change', id: change.id, answer, scope, bridge_id: bridge.id,
      tenant_id: tenantId, user_id: people[who].id, issued_at: change.issued_at })), privateKey).toString('base64url');
  return { token, prove };
}

async function ask(who: Who, change: McpChangeRequest) {
  const response = await call(who, api(agentApiPaths.mcpChanges), change);
  assert.equal(response.status, 201, JSON.stringify(response.json));
  return mcpChangeRecord.parse(response.json);
}
const confirm = (who: Who, id: string, body: object) => call(who, api(agentApiPaths.mcpChangeConfirm(id)), body);
const accept = (tools: readonly { tool: string; schema_hash: string }[],
  server: Extract<McpChangeRequest, { op: 'accept' }>['server'] = notion): McpChangeRequest =>
  ({ op: 'accept', server, tools: [...tools] });

const rows = async (who: Who) => ({
  servers: (await sql<{ server_key: string; enabled: boolean }>`select server_key, enabled from mcp_servers
    where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(admin)).rows,
  tools: (await sql<{ tool: string; schema_hash: string; enabled: boolean; accepted_at: Date }>`select tool, schema_hash, enabled,
    accepted_at from mcp_tools_accepted where tenant_id = ${tenantId} and user_id = ${people[who].id} order by tool`.execute(admin)).rows,
  marks: (await sql<{ id: string; tool: string; schema_hash: string; revoked_at: Date | null }>`select id, tool, schema_hash, revoked_at
    from mcp_tool_marks where tenant_id = ${tenantId} and user_id = ${people[who].id} order by created_at`.execute(admin)).rows,
});

/** A live MCP grant of Alice's on this tool, for an answered card of a finished task of an Agent of hers. */
async function grantOn(serverKey: string, tool: { tool: string; schema_hash: string }) {
  const [agentId, handoff, task, card, id] = ['agt_', 'hnd_', 'tsk_', 'apr_', 'cug_'].map((prefix) => prefix + randomUUID());
  const alice = people.alice.id;
  await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
    values (${agentId}, ${tenantId}, 'personal', 'Fixture', ${alice}, 'test', 'bridge',
      ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
      ${JSON.stringify({ summary: 'Fixture', skills: [], examples: [] })})`.execute(admin);
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
    values (${handoff}, ${tenantId}, ${alice}, ${agentId}, 1, '{}'::jsonb)`.execute(admin);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
      request_id, origin, finished_at)
    values (${task}, ${tenantId}, ${handoff}, ${agentId}, ${alice}, 'succeeded', 'bridge', 'public', ${'req_' + randomUUID()},
      'person', now())`.execute(admin);
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status)
    values (${card}, ${tenantId}, ${task}, ${agentId}, ${alice}, 'fixture.action', 'Fixture approval', 'stopped')`.execute(admin);
  await sql`insert into computer_use_grants (id, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, server_key,
      tool, schema_hash, accepted_id, bridge_id, approval_id, created_at, expires_at)
    values (${id}, ${tenantId}, ${alice}, ${agentId}, ${agentId}, ${'start_' + randomUUID()}, ${serverKey}, ${tool.tool},
      ${tool.schema_hash}, ${randomUUID()}, 'brg_fixture', ${card}, clock_timestamp(), clock_timestamp() + interval '24 hours')`.execute(admin);
  return id;
}
const grantEnd = async (id: string) => {
  const row = (await sql<{ end_reason: string | null }>`select end_reason from computer_use_grants
    where id = ${id}`.execute(admin)).rows.at(0);
  return row ? row.end_reason : 'missing';
};

void test('an accept is kept as asked and applied only with a proof over its id and time, once', async (t) => {
  const own = await mac(t, 'erin');
  const asked = await ask('erin', accept([read, write]));
  assert.equal(asked.server_key, await mcpServerKey('http', notion.target), 'the API works out server_key itself');
  assert.equal(asked.op, 'accept');
  assert.match(asked.summary, /Notion.*2 個工具/);
  assert.deepEqual((await rows('erin')).servers, [], 'nothing is accepted before it is confirmed');

  // A proof over something else (the other op, another id, another time, a conversation scope) or none: 400, nothing written.
  for (const proof of [own.prove(asked, 'mark_readonly'), own.prove({ ...asked, id: 'mcc_other' }, 'accept'),
    own.prove({ ...asked, issued_at: new Date().toISOString() }, 'accept'), own.prove(asked, 'accept', 'conversation_app')]) {
    assert.equal((await confirm('erin', asked.id, { desktop_proof: proof })).status, 400);
  }
  assert.equal((await confirm('erin', asked.id, {})).status, 400);
  assert.equal((await confirm('erin', asked.id, { desktop_proof: own.prove(asked, 'accept'), tools: [] })).status, 400,
    'nothing but the proof is read at confirm');
  assert.deepEqual((await rows('erin')).servers, []);

  const done = await confirm('erin', asked.id, { desktop_proof: own.prove(asked, 'accept') });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.deepEqual(mcpChangeResult.parse(done.json), { id: asked.id, op: 'accept', server_key: asked.server_key });
  const after = await rows('erin');
  assert.deepEqual(after.servers, [{ server_key: asked.server_key, enabled: true }]);
  assert.deepEqual(after.tools.map(({ tool, schema_hash, enabled }) => ({ tool, schema_hash, enabled })),
    [{ ...write, enabled: true }, { ...read, enabled: true }]);
  assert.ok(audited.some((entry) => entry.action === 'mcp.server_accepted' && entry.objectId === asked.id
    && JSON.stringify(entry.metadata) === JSON.stringify({ server_key: asked.server_key, tool_count: 2, turned_off: 0 })));

  const again = await confirm('erin', asked.id, { desktop_proof: own.prove(asked, 'accept') });
  assert.equal(again.status, 409, 'a change is used once');
  const kept = (await sql<{ content: unknown; used_at: Date | null }>`select content, used_at from mcp_changes
    where tenant_id = ${tenantId} and id = ${asked.id}`.execute(admin)).rows[0];
  assert.equal(kept.content, null, 'a used change keeps no content');
  assert.ok(kept.used_at);
});

void test('only the person, with their session, on their own change; an expired one is refused', async (t) => {
  const own = await mac(t, 'frank');
  const other = await mac(t, 'gina');
  const asked = await ask('frank', accept([read]));
  // Someone else's change is not found, even with a proof of their own Mac over it.
  assert.equal((await confirm('gina', asked.id, { desktop_proof: other.prove(asked, 'accept') })).status, 404);
  // A Bridge token is not a session.
  for (const path of [agentApiPaths.mcpChanges, agentApiPaths.mcpChangeConfirm(asked.id)]) {
    const response = await fetch('http://' + base + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + own.token, 'content-type': 'application/json' },
      body: JSON.stringify(path === agentApiPaths.mcpChanges ? accept([read]) : { desktop_proof: own.prove(asked, 'accept') }) });
    assert.equal(response.status, 401, path);
  }
  await sql`update mcp_changes set expires_at = now() - interval '1 second'
    where tenant_id = ${tenantId} and id = ${asked.id}`.execute(admin);
  assert.equal((await confirm('frank', asked.id, { desktop_proof: own.prove(asked, 'accept') })).status, 409);
  assert.deepEqual((await rows('frank')).servers, []);

  // Asking again clears what expired; the new ask keeps its own.
  const again = await ask('frank', accept([read]));
  const kept = async (id: string) => (await sql<{ content: unknown }>`select content from mcp_changes
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0]?.content ?? null;
  assert.equal(await kept(asked.id), null, 'an expired change does not keep what was asked');
  assert.notEqual(await kept(again.id), null);
});

void test('asking for MCP changes is limited per person', async () => {
  const tight = createApp(db, resolveSession, recordingAudit, { agentAccess: access, orchestrator, bridgeTokenPepper: 'test-pepper-' + run,
    claimWaitMs: 500, attachmentRetentionDays: 365, rateLimits: { ...relaxed(), agent: slidingWindowLimiter(2, 60_000) } });
  const askAs = async (who: Who) => (await tight.request(agentApiPaths.mcpChanges, { method: 'POST',
    headers: { cookie: 'dm_user=' + people[who].id, 'content-type': 'application/json' }, body: JSON.stringify(accept([read])) })).status;
  assert.deepEqual([await askAs('frank'), await askAs('frank'), await askAs('frank')], [201, 201, 429]);
  assert.equal(await askAs('gina'), 201, 'one person asking a lot does not stop another');
});

void test('a target not in its normal form, with a key shape, or the Computer Use driver is refused', async () => {
  for (const server of [
    { ...notion, target: 'https://mcp.notion.com/mcp' },
    { ...notion, target: 'http://mcp.notion.com:80/mcp' },
    { ...notion, target: 'https://mcp.notion.com:443/mcp?key=x' },
    { name: 'Driver', transport: 'stdio' as const, target: JSON.stringify(['/Applications/Cua.app/Contents/MacOS/cua-driver', 'mcp']) },
  ]) {
    assert.equal((await call('carol', api(agentApiPaths.mcpChanges), accept([read], server))).status, 400, server.target);
  }
  for (const tools of [[read, read], [{ tool: 'a__b', schema_hash: hash('c') }], [{ tool: 'x', schema_hash: 'short' }]]) {
    assert.equal((await call('carol', api(agentApiPaths.mcpChanges), accept(tools))).status, 400, JSON.stringify(tools));
  }
  assert.equal((await sql<{ n: string }>`select count(*) as n from mcp_changes where tenant_id = ${tenantId}
    and user_id = ${people.carol.id}`.execute(admin)).rows[0].n, '0');
});

void test('only an accepted tool the table puts at A0 or A1 is marked, checked again at confirm', async (t) => {
  const own = await mac(t, 'bob');
  const accepted = await ask('bob', accept([read, write, members, search]));
  assert.equal((await confirm('bob', accepted.id, { desktop_proof: own.prove(accepted, 'accept') })).status, 200);
  const key = accepted.server_key;
  const mark = (tool: { tool: string; schema_hash: string }) => ({ op: 'mark_readonly' as const, server_key: key, ...tool });
  for (const tool of [write, members, search, { ...read, schema_hash: hash('9') }, { tool: 'notion-not-listed', schema_hash: hash('a') }]) {
    assert.equal((await call('bob', api(agentApiPaths.mcpChanges), mark(tool))).status, 400, tool.tool);
  }
  assert.equal((await call('bob', api(agentApiPaths.mcpChanges), { ...mark(read), server_key: '0'.repeat(32) })).status, 400);

  // Turned off between asking and confirming: 409, nothing marked.
  const first = await ask('bob', mark(read));
  assert.match(first.summary, /notion-fetch/);
  await sql`update mcp_tools_accepted set enabled = false where tenant_id = ${tenantId} and user_id = ${people.bob.id}
    and tool = ${read.tool}`.execute(admin);
  assert.equal((await confirm('bob', first.id, { desktop_proof: own.prove(first, 'mark_readonly') })).status, 409);
  assert.deepEqual((await rows('bob')).marks, []);
  await sql`update mcp_tools_accepted set enabled = true where tenant_id = ${tenantId} and user_id = ${people.bob.id}
    and tool = ${read.tool}`.execute(admin);

  const second = await ask('bob', mark(read));
  assert.equal((await confirm('bob', second.id, { desktop_proof: own.prove(second, 'accept') })).status, 400, 'the proof names the op');
  assert.equal((await confirm('bob', second.id, { desktop_proof: own.prove(second, 'mark_readonly') })).status, 200);
  const [made] = (await rows('bob')).marks;
  assert.deepEqual({ tool: made.tool, schema_hash: made.schema_hash, revoked_at: made.revoked_at }, { ...read, revoked_at: null });
  assert.ok(audited.some((entry) => entry.action === 'mcp.tool_marked' && entry.objectId === made.id));
  // A second mark of the same tool is refused at confirm, the first one stays.
  const third = await ask('bob', mark(read));
  assert.equal((await confirm('bob', third.id, { desktop_proof: own.prove(third, 'mark_readonly') })).status, 409);
  assert.equal((await rows('bob')).marks.length, 1);
});

void test('accepting again is exactly the new list; a changed hash or a tool left out loses its mark and grants', async (t) => {
  const own = await mac(t, 'alice');
  const ok = async (change: McpChangeRequest, answer: string) => {
    const asked = await ask('alice', change);
    const response = await confirm('alice', asked.id, { desktop_proof: own.prove(asked, answer) });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    return asked;
  };
  const first = await ok(accept([read, write]), 'accept');
  await ok({ op: 'mark_readonly', server_key: first.server_key, ...read }, 'mark_readonly');
  const grants = [await grantOn(first.server_key, read), await grantOn(first.server_key, write)];
  const before = await rows('alice');

  // The same list again changes nothing: no new accepted_at, the mark and the grants stay.
  await ok(accept([read, write]), 'accept');
  const same = await rows('alice');
  assert.deepEqual(same.tools, before.tools);
  assert.equal(same.marks[0].revoked_at, null);
  assert.deepEqual(await Promise.all(grants.map(grantEnd)), [null, null], 'control: the grants are still live');

  // notion-fetch gets another format hash (its mark is taken back), notion-create-pages is left out (turned off).
  const changed = { ...read, schema_hash: hash('d') };
  const second = await ok(accept([changed]), 'accept');
  const after = await rows('alice');
  const byTool = new Map(after.tools.map((row) => [row.tool, row]));
  assert.equal(byTool.get(read.tool)?.schema_hash, changed.schema_hash);
  const [readNow, readBefore] = [byTool.get(read.tool), before.tools.find((row) => row.tool === read.tool)];
  assert.ok(readNow && readBefore && readNow.accepted_at > readBefore.accepted_at);
  assert.equal(byTool.get(read.tool)?.enabled, true);
  assert.equal(byTool.get(write.tool)?.enabled, false, 'a tool left out is turned off');
  assert.ok(after.marks[0].revoked_at, 'the mark of the old format is taken back');
  assert.ok(audited.some((entry) => entry.action === 'mcp.mark_revoked' && entry.objectId === after.marks[0].id
    && (entry.metadata as { reason?: string }).reason === 'schema_changed'));
  assert.ok(audited.some((entry) => entry.action === 'mcp.server_accepted' && entry.objectId === second.id
    && (entry.metadata as { turned_off?: number }).turned_off === 1));
  // Both tools' grants end with them: the one with another format hash and the one left out.
  assert.deepEqual(await Promise.all(grants.map(grantEnd)), ['taken_back', 'taken_back'], 'their grants are taken back');
  for (const grant of grants) {
    assert.ok(audited.some((entry) => entry.action === 'computer_use.grant_ended' && entry.objectId === grant
      && (entry.metadata as { end_reason?: string }).end_reason === 'taken_back'), grant);
  }

  // Accepted again, the turned-off tool is on with a new accepted_at: no card made before can be used on it.
  await ok(accept([changed, write]), 'accept');
  const [back, writeBefore] = [(await rows('alice')).tools.find((row) => row.tool === write.tool), byTool.get(write.tool)];
  assert.ok(back && writeBefore);
  assert.equal(back.enabled, true);
  assert.ok(back.accepted_at > writeBefore.accepted_at);
});
