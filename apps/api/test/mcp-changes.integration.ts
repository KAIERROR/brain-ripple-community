import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { agentApiPaths, mcpChangeRecord, mcpChangeResult, mcpServerOffResult } from '@brain-ripple/contracts/a2a';
import type { McpChangeRequest } from '@brain-ripple/contracts/a2a';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { desktopProofMessage } from '@brain-ripple/contracts/desktop';
import { mcpChangeFingerprint, mcpServerKey } from '@brain-ripple/contracts/mcp-identity';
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

/** A Mac of `who` paired with a key made here; `prove` signs an MCP change as the desktop app would: over what it showed. */
async function mac(t: TestContext, who: Who) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const desktopKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const response = await call(who, '/bridges', await confirmedPair((p, b) => call(who, p, b), { device_name: unique('Mac'), desktop_key: desktopKey }));
  assert.equal(response.status, 201, JSON.stringify(response.json));
  const { bridge, token } = bridgePairResult.parse(response.json);
  t.after(() => call(who, '/bridges/' + bridge.id, undefined, 'DELETE'));
  const prove = async (change: { id: string; issued_at: string; read: McpChangeRequest }, answer: string,
    scope: 'once' | 'conversation_app' = 'once') =>
    sign(null, Buffer.from(desktopProofMessage({ kind: 'mcp_change', id: change.id, answer, scope, bridge_id: bridge.id,
      tenant_id: tenantId, user_id: people[who].id, issued_at: change.issued_at, fingerprint: await mcpChangeFingerprint(change.read) })),
    privateKey).toString('base64url');
  return { token, prove };
}

async function ask(who: Who, change: McpChangeRequest) {
  const response = await call(who, api(agentApiPaths.mcpChanges), change);
  assert.equal(response.status, 201, JSON.stringify(response.json));
  // `read` is what the person reads in the App: the same content, unless the page asked for something else.
  return { ...mcpChangeRecord.parse(response.json), read: change };
}
const off = (who: Who, serverKey: string) => call(who, api(agentApiPaths.mcpServerOff(serverKey)), {});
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
  for (const proof of [await own.prove(asked, 'mark_readonly'), await own.prove({ ...asked, id: 'mcc_other' }, 'accept'),
    await own.prove({ ...asked, issued_at: new Date().toISOString() }, 'accept'), await own.prove(asked, 'accept', 'conversation_app')]) {
    assert.equal((await confirm('erin', asked.id, { desktop_proof: proof })).status, 400);
  }
  assert.equal((await confirm('erin', asked.id, {})).status, 400);
  assert.equal((await confirm('erin', asked.id, { desktop_proof: await own.prove(asked, 'accept'), tools: [] })).status, 400,
    'nothing but the proof is read at confirm');
  assert.deepEqual((await rows('erin')).servers, []);

  const done = await confirm('erin', asked.id, { desktop_proof: await own.prove(asked, 'accept') });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.deepEqual(mcpChangeResult.parse(done.json), { id: asked.id, op: 'accept', server_key: asked.server_key });
  const after = await rows('erin');
  assert.deepEqual(after.servers, [{ server_key: asked.server_key, enabled: true }]);
  assert.deepEqual(after.tools.map(({ tool, schema_hash, enabled }) => ({ tool, schema_hash, enabled })),
    [{ ...write, enabled: true }, { ...read, enabled: true }]);
  assert.ok(audited.some((entry) => entry.action === 'mcp.server_accepted' && entry.objectId === asked.id
    && JSON.stringify(entry.metadata) === JSON.stringify({ server_key: asked.server_key, tool_count: 2, turned_off: 0 })));

  const again = await confirm('erin', asked.id, { desktop_proof: await own.prove(asked, 'accept') });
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
  assert.equal((await confirm('gina', asked.id, { desktop_proof: await other.prove(asked, 'accept') })).status, 404);
  // A Bridge token is not a session.
  for (const path of [agentApiPaths.mcpChanges, agentApiPaths.mcpChangeConfirm(asked.id), agentApiPaths.mcpServerOff(asked.server_key)]) {
    const response = await fetch('http://' + base + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + own.token, 'content-type': 'application/json' },
      body: JSON.stringify(path === agentApiPaths.mcpChanges ? accept([read]) : { desktop_proof: await own.prove(asked, 'accept') }) });
    assert.equal(response.status, 401, path);
  }
  await sql`update mcp_changes set expires_at = now() - interval '1 second'
    where tenant_id = ${tenantId} and id = ${asked.id}`.execute(admin);
  assert.equal((await confirm('frank', asked.id, { desktop_proof: await own.prove(asked, 'accept') })).status, 409);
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

void test('a server whose command has code in it is refused, when asked for and again at confirm', async (t) => {
  const own = await mac(t, 'gina');
  const count = async () => Number((await sql<{ n: string }>`select count(*) as n from mcp_changes where tenant_id = ${tenantId}
    and user_id = ${people.gina.id}`.execute(admin)).rows[0].n);
  const command = (...argv: string[]) => accept([read], { name: 'Notes', transport: 'stdio', target: JSON.stringify(argv) });
  // Kept as a server with an older rule kept it: checked and with its key, but not sent through the API.
  const keep = async (change: McpChangeRequest) => {
    if (change.op !== 'accept') throw new Error('only an accept has a command');
    const { transport, target } = change.server;
    const content = { ...change, server_key: await mcpServerKey(transport, target), target_norm: target };
    const id = 'mcc_' + randomUUID().replaceAll('-', '');
    const row = (await sql<{ created_at: Date }>`insert into mcp_changes (id, tenant_id, user_id, op, content)
      values (${id}, ${tenantId}, ${people.gina.id}, 'accept', ${JSON.stringify(content)}::jsonb) returning created_at`.execute(admin)).rows[0];
    return { id, server_key: content.server_key, issued_at: row.created_at.toISOString(), read: change };
  };
  const file = command('python', 'server.py');
  const code = command('python', '-c', 'mark_x7()');

  assert.equal((await ask('gina', file)).op, 'accept', 'control: a file');
  const before = await count();
  const refused = await call('gina', api(agentApiPaths.mcpChanges), code);
  assert.equal(refused.status, 400);
  assert.ok(!JSON.stringify(refused.json).includes('mark_x7'), 'the answer does not repeat the command');
  assert.equal(await count(), before, 'nothing is kept');

  const kept = await keep(code);
  assert.equal((await confirm('gina', kept.id, { desktop_proof: await own.prove(kept, 'accept') })).status, 409);
  assert.deepEqual((await rows('gina')).servers, []);
  const fine = await keep(file);
  assert.equal((await confirm('gina', fine.id, { desktop_proof: await own.prove(fine, 'accept') })).status, 200, 'control: a file');
  assert.deepEqual((await rows('gina')).servers, [{ server_key: fine.server_key, enabled: true }]);
});

void test('only an accepted tool the table puts at A0 or A1 is marked, checked again at confirm', async (t) => {
  const own = await mac(t, 'bob');
  const accepted = await ask('bob', accept([read, write, members, search]));
  assert.equal((await confirm('bob', accepted.id, { desktop_proof: await own.prove(accepted, 'accept') })).status, 200);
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
  assert.equal((await confirm('bob', first.id, { desktop_proof: await own.prove(first, 'mark_readonly') })).status, 409);
  assert.deepEqual((await rows('bob')).marks, []);
  await sql`update mcp_tools_accepted set enabled = true where tenant_id = ${tenantId} and user_id = ${people.bob.id}
    and tool = ${read.tool}`.execute(admin);

  const second = await ask('bob', mark(read));
  assert.equal((await confirm('bob', second.id, { desktop_proof: await own.prove(second, 'accept') })).status, 400, 'the proof names the op');
  assert.equal((await confirm('bob', second.id, { desktop_proof: await own.prove(second, 'mark_readonly') })).status, 200);
  const [made] = (await rows('bob')).marks;
  assert.deepEqual({ tool: made.tool, schema_hash: made.schema_hash, revoked_at: made.revoked_at }, { ...read, revoked_at: null });
  assert.ok(audited.some((entry) => entry.action === 'mcp.tool_marked' && entry.objectId === made.id));
  // A second mark of the same tool is refused at confirm, the first one stays.
  const third = await ask('bob', mark(read));
  assert.equal((await confirm('bob', third.id, { desktop_proof: await own.prove(third, 'mark_readonly') })).status, 409);
  assert.equal((await rows('bob')).marks.length, 1);
});

void test('accepting again is exactly the new list; a changed hash or a tool left out loses its mark and grants', async (t) => {
  const own = await mac(t, 'alice');
  const ok = async (change: McpChangeRequest, answer: string) => {
    const asked = await ask('alice', change);
    const response = await confirm('alice', asked.id, { desktop_proof: await own.prove(asked, answer) });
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

void test('what the page asked for has to be what the person read in the App', async (t) => {
  const own = await mac(t, 'hank');
  const shown = accept([read, members]);
  for (const [what, sent] of Object.entries({
    'one more tool': accept([read, members, write]),
    'one tool less': accept([read]),
    'another order': accept([members, read]),
    'another format hash': accept([read, { ...members, schema_hash: hash('d') }]),
    'another address': accept([read, members], { ...notion, target: 'https://mcp.example.test:443/mcp' }),
    'another name': accept([read, members], { ...notion, name: 'Calendar' }),
  })) {
    const asked = await ask('hank', sent);
    assert.equal((await confirm('hank', asked.id, { desktop_proof: await own.prove({ ...asked, read: shown }, 'accept') })).status, 400, what);
  }
  // What was shown cannot be added at confirm either: nothing but the proof is read there.
  const asked = await ask('hank', accept([read, members, write]));
  const proof = await own.prove({ ...asked, read: shown }, 'accept');
  assert.equal((await confirm('hank', asked.id, { desktop_proof: proof, fingerprint: await mcpChangeFingerprint(shown) })).status, 400);
  // A mark: another format of the same tool than the one read.
  const same = await ask('hank', shown);
  assert.equal((await confirm('hank', same.id, { desktop_proof: await own.prove(same, 'accept') })).status, 200, 'control: what was read');
  const mark = { op: 'mark_readonly' as const, server_key: same.server_key, ...read };
  const marking = await ask('hank', mark);
  const other = { ...marking, read: { ...mark, schema_hash: hash('d') } };
  assert.equal((await confirm('hank', marking.id, { desktop_proof: await own.prove(other, 'mark_readonly') })).status, 400);
  const now = await rows('hank');
  assert.deepEqual([now.servers.length, now.tools.map((row) => row.tool).sort(), now.marks.length],
    [1, [members.tool, read.tool].sort(), 0]);
});

void test('a confirm sent again after its answer was lost keeps the one accept and its time', async (t) => {
  const own = await mac(t, 'ivan');
  const first = await ask('ivan', accept([read]));
  assert.equal((await confirm('ivan', first.id, { desktop_proof: await own.prove(first, 'accept') })).status, 200);
  const before = await rows('ivan');
  // The App never heard the answer, so the page asks again for the same content and confirms that.
  const again = await ask('ivan', accept([read]));
  assert.equal((await confirm('ivan', again.id, { desktop_proof: await own.prove(again, 'accept') })).status, 200);
  assert.deepEqual(await rows('ivan'), before, 'nothing moved, so a card made in between can still be used');
});

void test('off takes the tools, marks, grants and unconfirmed changes of that server, for that person only', async (t) => {
  const [own, others] = [await mac(t, 'alice'), await mac(t, 'judy')];
  const second = { name: 'Files', transport: 'http' as const, target: 'https://files.example.test:443/mcp' };
  const turnOn = async (who: 'alice' | 'judy', server = notion, tools = [read, write]) => {
    const asked = await ask(who, accept(tools, server));
    const proof = await (who === 'alice' ? own : others).prove(asked, 'accept');
    assert.equal((await confirm(who, asked.id, { desktop_proof: proof })).status, 200);
    return asked.server_key;
  };
  const key = await turnOn('alice');
  const secondKey = await turnOn('alice', second, [{ tool: 'look', schema_hash: hash('f') }]);
  assert.equal(await turnOn('judy'), key, 'control: the same server of someone else');
  if (!(await rows('alice')).marks.some((mark) => mark.revoked_at === null)) {
    const mark = await ask('alice', { op: 'mark_readonly', server_key: key, ...read });
    assert.equal((await confirm('alice', mark.id, { desktop_proof: await own.prove(mark, 'mark_readonly') })).status, 200);
  }
  const grant = await grantOn(key, write);
  // Signed before the off, sent after it.
  const waiting = await ask('alice', accept([read, write]));
  const waitingMark = await ask('alice', { op: 'mark_readonly', server_key: key, ...read });
  const waitingSecond = await ask('alice', accept([{ tool: 'look', schema_hash: hash('f') }], second));
  const proof = await own.prove(waiting, 'accept');
  const audits = () => audited.filter((entry) => entry.action === 'mcp.server_off').length;
  const before = audits();

  const done = await off('alice', key);
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.deepEqual(mcpServerOffResult.parse(done.json), { server_key: key, enabled: false });
  const now = await rows('alice');
  assert.deepEqual(new Map(now.servers.map((row) => [row.server_key, row.enabled])), new Map([[key, false], [secondKey, true]]));
  assert.deepEqual(now.tools.filter((row) => row.enabled).map((row) => row.tool), ['look']);
  assert.ok(now.marks.every((mark) => mark.revoked_at !== null));
  assert.equal(await grantEnd(grant), 'taken_back');
  assert.equal(audits(), before + 1);
  assert.ok((await rows('judy')).tools.every((row) => row.enabled), 'nobody else is turned off');

  // The accept that was on its way does not turn it on again; the one for the other server still works.
  assert.equal((await confirm('alice', waiting.id, { desktop_proof: proof })).status, 409);
  assert.equal((await confirm('alice', waitingMark.id, { desktop_proof: await own.prove(waitingMark, 'mark_readonly') })).status, 409);
  assert.equal((await rows('alice')).servers.find((row) => row.server_key === key)?.enabled, false);
  assert.equal((await confirm('alice', waitingSecond.id, { desktop_proof: await own.prove(waitingSecond, 'accept') })).status, 200);

  // Again, and one that was never there: the same answer, nothing more is taken back or written down.
  for (const one of [key, '0'.repeat(32)]) {
    const again = await off('alice', one);
    assert.deepEqual([again.status, again.json], [200, { server_key: one, enabled: false }]);
  }
  assert.equal(audits(), before + 1);
  assert.deepEqual(await rows('alice').then(({ marks }) => marks), now.marks);
  assert.equal((await off('alice', 'notion')).status, 400);

  // On again only by another accept, with a new time for every tool.
  const old = now.tools.find((row) => row.tool === read.tool);
  await turnOn('alice');
  const back = (await rows('alice')).tools.find((row) => row.tool === read.tool);
  assert.ok(old && back?.enabled && back.accepted_at > old.accepted_at);
});

void test('a server can be turned off when no more changes can be asked for', async (t) => {
  const own = await mac(t, 'carol');
  const asked = await ask('carol', accept([read]));
  assert.equal((await confirm('carol', asked.id, { desktop_proof: await own.prove(asked, 'accept') })).status, 200);
  const none = createApp(db, resolveSession, recordingAudit, { agentAccess: access, orchestrator, bridgeTokenPepper: 'test-pepper-' + run,
    claimWaitMs: 500, attachmentRetentionDays: 365, rateLimits: { ...relaxed(), agent: slidingWindowLimiter(1, 60_000) } });
  const send = async (path: string, body: object) => (await none.request(path, { method: 'POST',
    headers: { cookie: 'dm_user=' + people.carol.id, 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  assert.deepEqual([await send(agentApiPaths.mcpChanges, accept([read])), await send(agentApiPaths.mcpChanges, accept([read]))], [201, 429]);
  assert.equal(await send(agentApiPaths.mcpServerOff(asked.server_key), {}), 200);
  assert.deepEqual((await rows('carol')).servers, [{ server_key: asked.server_key, enabled: false }]);
});
