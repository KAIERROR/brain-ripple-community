import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mcpServerKey } from '@brain-ripple/contracts/mcp-identity';
import {
  mcpCallTarget, mcpCanMark, mcpRiskLevel, mcpRiskTable, riskIndex, riskTableProblem, type McpRiskRule,
} from '../src/mcp-risk-table.ts';

// No database: the table and its rules alone.
const remote = 'https://mcp.example.test:443/mcp';
const row = (tool: string, level: McpRiskRule['level'], server: McpRiskRule['server'] = { transport: 'http', target: remote }):
  McpRiskRule => ({ server, tool, level, target: null, note: 'test row' });
const table = [row('search', 'A0'), row('draft', 'A1'), row('share', 'A2'), row('write', 'A3'), row('delete', 'deny')];

void test('the table we ship can be used', async () => {
  assert.equal(await riskTableProblem(mcpRiskTable), null);
  await riskIndex();
});

void test('the shipped Notion rows: only tools that read are below A3, at A1, at both addresses, and each says it is not measured', async () => {
  const notion = ['https://mcp.notion.com:443/mcp', 'https://mcp.notion.com:443/sse'];
  assert.ok(mcpRiskTable.length > 0);
  for (const rule of mcpRiskTable) {
    assert.ok(rule.server.transport !== 'stdio' && notion.includes(rule.server.target), rule.tool);
    assert.ok(rule.level === 'A1' || rule.level === 'A3', rule.tool);
    assert.equal(rule.level === 'A1', /^notion-(search|connector-search|fetch|list-|query-|get-|view-version$)/.test(rule.tool), rule.tool);
    assert.match(rule.note, /not measured yet\.$/);
  }
  const http = mcpRiskTable.filter(rule => rule.server.transport === 'http').map(rule => rule.tool).sort();
  const sse = mcpRiskTable.filter(rule => rule.server.transport === 'sse').map(rule => rule.tool).sort();
  assert.deepEqual(sse, http);
  const index = await riskIndex();
  const key = await mcpServerKey('http', notion[0] ?? '');
  assert.equal(mcpRiskLevel(index, { server_key: key, tool: 'notion-fetch' }, false).level, 'A1');
  assert.deepEqual(mcpRiskLevel(index, { server_key: key, tool: 'notion-fetch' }, true), { level: 'A0',
    rule: index.get(key + '\nnotion-fetch'), byMark: true }, 'marked, a read is A0');
  assert.equal(mcpRiskLevel(index, { server_key: key, tool: 'notion-delete-pages' }, true).level, 'A3');
  assert.equal(mcpRiskLevel(index, { server_key: key, tool: 'notion-not-listed' }, true).level, 'A3');
});

void test('notion-get-users lists the workspace\'s people: A1 at both addresses, and it says it stays A1', async () => {
  const rows = mcpRiskTable.filter(rule => rule.tool === 'notion-get-users');
  assert.equal(rows.length, 2);
  for (const rule of rows) {
    assert.equal(rule.level, 'A1');
    assert.equal(rule.markable, false);
    assert.match(rule.note, /personal data: stays A1 when measured and cannot be marked/);
  }
  assert.deepEqual(mcpRiskTable.filter(rule => rule.markable === false).map(rule => rule.tool),
    ['notion-search', 'notion-connector-search', 'notion-get-users', 'notion-search', 'notion-connector-search', 'notion-get-users'],
    'the people list and the two searches, at both addresses');
  const index = await riskIndex();
  const server_key = await mcpServerKey('http', 'https://mcp.notion.com:443/mcp');
  assert.equal(mcpCanMark(index, { server_key, tool: 'notion-get-users' }), false);
  assert.equal(mcpRiskLevel(index, { server_key, tool: 'notion-get-users' }, true).level, 'A1', 'marked, it stays A1');
  assert.equal(mcpCanMark(index, { server_key, tool: 'notion-get-self' }), true, 'control: another read');
});

void test('notion-search can look up people too: A1 at both addresses, it cannot be marked, and a mark does not lower it', async () => {
  const rows = mcpRiskTable.filter(rule => rule.tool === 'notion-search');
  assert.equal(rows.length, 2);
  for (const rule of rows) {
    assert.equal(rule.level, 'A1');
    assert.equal(rule.markable, false);
    assert.match(rule.note, /can look up its people, which is personal data: stays A1 when measured and cannot be marked/);
  }
  const index = await riskIndex();
  for (const target of ['https://mcp.notion.com:443/mcp', 'https://mcp.notion.com:443/sse']) {
    const server_key = await mcpServerKey(target.endsWith('/sse') ? 'sse' : 'http', target);
    assert.equal(mcpCanMark(index, { server_key, tool: 'notion-search' }), false, target);
    assert.deepEqual(mcpRiskLevel(index, { server_key, tool: 'notion-search' }, true), { level: 'A1',
      rule: index.get(server_key + '\nnotion-search'), byMark: false }, target + ': marked, it stays A1');
    assert.equal(mcpCanMark(index, { server_key, tool: 'notion-fetch' }), true, target + ': control, another read');
  }
});

void test('notion-connector-search can look up people in connected sources: it cannot be marked; the team and group lists can', async () => {
  const index = await riskIndex();
  for (const target of ['https://mcp.notion.com:443/mcp', 'https://mcp.notion.com:443/sse']) {
    const server_key = await mcpServerKey(target.endsWith('/sse') ? 'sse' : 'http', target);
    const rule = index.get(server_key + '\nnotion-connector-search');
    assert.equal(rule?.level, 'A1', target);
    assert.equal(rule?.markable, false, target);
    assert.match(rule?.note ?? '', /look up people there, which is personal data: stays A1 when measured and cannot be marked/);
    assert.equal(mcpCanMark(index, { server_key, tool: 'notion-connector-search' }), false, target);
    assert.deepEqual(mcpRiskLevel(index, { server_key, tool: 'notion-connector-search' }, true), { level: 'A1', rule,
      byMark: false }, target + ': marked, it stays A1');
    for (const tool of ['notion-get-teams', 'notion-get-groups']) {
      const names = index.get(server_key + '\n' + tool);
      assert.equal(mcpCanMark(index, { server_key, tool }), true, target + ': ' + tool + ' lists names only');
      assert.match(names?.note ?? '', /If measuring shows members' names or emails in what it returns, it cannot be marked/, tool);
    }
  }
});

void test('a row the table says cannot be marked is not markable, and a mark does not lower it', async () => {
  const people = { ...row('people', 'A1'), markable: false } satisfies McpRiskRule;
  const index = await riskIndex([people, row('draft', 'A1'), { ...row('lookup', 'A0'), markable: false }]);
  const server_key = await mcpServerKey('http', remote);
  for (const [tool, level] of [['people', 'A1'], ['lookup', 'A0']] as const) {
    assert.equal(mcpCanMark(index, { server_key, tool }), false, tool);
    assert.deepEqual(mcpRiskLevel(index, { server_key, tool }, true), { level, rule: index.get(server_key + '\n' + tool),
      byMark: false }, tool);
  }
  assert.equal(mcpCanMark(index, { server_key, tool: 'draft' }), true, 'control');
  assert.equal(mcpRiskLevel(index, { server_key, tool: 'draft' }, true).level, 'A0', 'control');
});

void test('a row names one whole server in its normal form, https only, and a stdio command is never less than A3', async () => {
  const refused: [McpRiskRule[], RegExp][] = [
    [[row('search', 'A0', { transport: 'http', target: 'https://MCP.example.test/mcp' })], /normal form/],
    [[row('search', 'A0', { transport: 'http', target: 'https://mcp.example.test:443/mcp?token=x' })], /normal form/],
    [[row('search', 'A0', { transport: 'http', target: 'http://localhost:80/mcp' })], /not https/],
    [[row('search', 'A0', { transport: 'stdio', argv: ['npx', '-y', 'some-mcp@1.0.0'] })], /stdio below A3/],
    [[row('search', 'A1', { transport: 'stdio', argv: ['npx', '-y', 'some-mcp@1.0.0'] })], /stdio below A3/],
    [[row('a__b', 'A3')], /bad tool name/],
    [[row('search', 'A0'), row('search', 'A3')], /listed twice/],
    [[{ ...row('search', 'A0'), note: ' ' }], /no note/],
    [[{ ...row('search', 'A0'), level: 'A4' as McpRiskRule['level'] }], /unknown level/],
  ];
  for (const [rows, why] of refused) {
    assert.match(await riskTableProblem(rows) ?? '', why, JSON.stringify(rows[0]));
    await assert.rejects(riskIndex(rows), why);
  }
  for (const level of ['A3', 'deny'] as const) {
    assert.equal(await riskTableProblem([row('run', level, { transport: 'stdio', argv: ['npx', '-y', 'some-mcp@1.0.0'] })]), null);
  }
});

void test('the table comes before a mark: only an A0 or A1 row lets a mark make a call A0', async () => {
  const index = await riskIndex(table);
  const call = async (tool: string, marked: boolean) => {
    const { level, byMark } = mcpRiskLevel(index, { server_key: await mcpServerKey('http', remote), tool }, marked);
    return [level, byMark];
  };
  assert.deepEqual(await call('search', false), ['A0', false]);
  assert.deepEqual(await call('search', true), ['A0', true]);
  assert.deepEqual(await call('draft', false), ['A1', false]);
  assert.deepEqual(await call('draft', true), ['A0', true]);
  for (const marked of [false, true]) {
    assert.deepEqual(await call('share', marked), ['A2', false]);
    assert.deepEqual(await call('write', marked), ['A3', false]);
    assert.deepEqual(await call('delete', marked), ['deny', false]);
    assert.deepEqual(await call('unlisted', marked), ['A3', false], 'a tool the table does not know is A3, marked or not');
  }
});

void test('the same tool on another server is not in the table', async () => {
  const index = await riskIndex(table);
  for (const target of ['https://mcp.example.test:443/mcp/', 'https://mcp.example.test:8443/mcp', 'https://other.test:443/mcp']) {
    const server_key = await mcpServerKey('http', target);
    assert.deepEqual(mcpRiskLevel(index, { server_key, tool: 'search' }, true).level, 'A3', target);
    assert.equal(mcpCanMark(index, { server_key, tool: 'search' }), false, target);
  }
  const sse = await mcpServerKey('sse', remote);
  assert.equal(mcpRiskLevel(index, { server_key: sse, tool: 'search' }, true).level, 'A3', 'another transport');
});

void test('only a tool the table puts at A0 or A1 can be marked', async () => {
  const index = await riskIndex(table);
  const server_key = await mcpServerKey('http', remote);
  const markable = table.map(({ tool }) => tool).concat('unlisted').filter(tool => mcpCanMark(index, { server_key, tool }));
  assert.deepEqual(markable, ['search', 'draft']);
});

void test('a row with a target field of its own: only that field, of its kind, says what the call acts on', () => {
  const page = { ...row('fetch', 'A0'), target: { field: 'page', kind: 'url' } } satisfies McpRiskRule;
  const target = (args: unknown) => mcpCallTarget(page, JSON.stringify(args));
  assert.deepEqual(target({ page: 'https://www.notion.so/p-1', id: 'x' }), [{ field: 'page', value: 'https://www.notion.so/p-1' }]);
  assert.deepEqual(target({ page: ['https://a.test/1', 'http://b.test/2'] }),
    [{ field: 'page', value: 'https://a.test/1' }, { field: 'page', value: 'http://b.test/2' }]);
  for (const args of [{}, { id: 'p-1' }, { url: 'https://a.test/1' }, { page: '' }, { page: ' ' }, { page: 'not an address' },
    { page: 'javascript:alert(1)' }, { page: 'file:///etc/hosts' }, { page: [] }, { page: ['https://a.test/1', ''] },
    { page: ['https://a.test/1', 2] }, { page: 3 }, { page: null }, { page: { url: 'https://a.test/1' } }]) {
    assert.equal(target(args), null, JSON.stringify(args));
  }
  const id = { ...row('get', 'A0'), target: { field: 'page_ref', kind: 'id' } } satisfies McpRiskRule;
  assert.deepEqual(mcpCallTarget(id, '{"page_ref":"p-1"}'), [{ field: 'page_ref', value: 'p-1' }]);
  assert.equal(mcpCallTarget(id, '{"page_id":"p-1"}'), null, 'only the row\'s own field, not the general ones');
});

void test('with no field of the row\'s own, the general argument names; one of them of the wrong kind is no target', () => {
  for (const rule of [null, row('search', 'A0')]) {
    const target = (args: unknown) => mcpCallTarget(rule, JSON.stringify(args));
    assert.deepEqual(target({ query: '假資料', page_id: 'p-1' }), [{ field: 'page_id', value: 'p-1' }]);
    assert.deepEqual(target({ to: ['a@example.test', 'b@example.test'], url: 'https://a.test/x?q=[secret]' }), [
      { field: 'url', value: 'https://a.test/x?q=[secret]' },
      { field: 'to', value: 'a@example.test' }, { field: 'to', value: 'b@example.test' }]);
    for (const args of [{}, { query: '假資料' }, { url: 'not an address' }, { url: 'ftp://a.test/x' }, { page_id: '' },
      { page_id: 'p-1', url: 'nope' }, { page_id: 'p-1', to: [] }, { recipients: [3] }, { Page_Id: 'p-1' },
      { nested: { page_id: 'p-1' } }]) {
      assert.equal(target(args), null, JSON.stringify(args));
    }
  }
});

void test('arguments that are not one JSON object have no target', () => {
  for (const text of ['', 'not json', '[]', '["https://a.test/1"]', 'null', '"https://a.test/1"', '3', '{"page_id":"p-1"']) {
    assert.equal(mcpCallTarget(null, text), null, text);
  }
});
