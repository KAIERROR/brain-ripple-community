import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mcpServerKey } from '@brain-ripple/contracts/mcp-identity';
import {
  mcpCanMark, mcpRiskLevel, mcpRiskTable, riskIndex, riskTableProblem, type McpRiskRule,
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

void test('the shipped Notion rows: only tools that read are below A3, at both addresses, and each says it is not measured', async () => {
  const notion = ['https://mcp.notion.com:443/mcp', 'https://mcp.notion.com:443/sse'];
  assert.ok(mcpRiskTable.length > 0);
  for (const rule of mcpRiskTable) {
    assert.ok(rule.server.transport !== 'stdio' && notion.includes(rule.server.target), rule.tool);
    assert.ok(rule.level === 'A0' || rule.level === 'A3', rule.tool);
    assert.equal(rule.level === 'A0', /^notion-(search|connector-search|fetch|list-|query-|get-|view-version$)/.test(rule.tool), rule.tool);
    assert.match(rule.note, /not measured yet\.$/);
  }
  const http = mcpRiskTable.filter(rule => rule.server.transport === 'http').map(rule => rule.tool).sort();
  const sse = mcpRiskTable.filter(rule => rule.server.transport === 'sse').map(rule => rule.tool).sort();
  assert.deepEqual(sse, http);
  const index = await riskIndex();
  const key = await mcpServerKey('http', notion[0]!);
  assert.equal(mcpRiskLevel(index, { server_key: key, tool: 'notion-search' }, false).level, 'A0');
  assert.equal(mcpRiskLevel(index, { server_key: key, tool: 'notion-delete-pages' }, true).level, 'A3');
  assert.equal(mcpRiskLevel(index, { server_key: key, tool: 'notion-not-listed' }, true).level, 'A3');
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
