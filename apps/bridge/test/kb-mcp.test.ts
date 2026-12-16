import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';

import type { BridgeDriveTools, BridgeKbTools } from '@brain-ripple/bridge-mock/src/bridge.ts';

import { kbMcpServer } from '../src/claude.ts';
import { kbCallLimit, kbLimitReached, kbNoHits, readSlice, readSliceChars } from '../src/kb-qa.ts';

const file = { id: 'fileA1', name: '假資料預算', mime_type: 'text/plain', web_view_link: null, modified_time: null };

async function connect(kb: BridgeKbTools, drive?: BridgeDriveTools) {
  const server = kbMcpServer(kb, drive) as unknown as { instance: McpServer };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverSide);
  const client = new Client({ name: 's5a-10-test', version: '1.0.0' });
  await client.connect(clientSide);
  return client;
}
const textOf = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text ?? '';

describe('knowledge MCP tools', () => {
  it('lists the knowledge tools, and Drive tools only when the task has them', async () => {
    const kb: BridgeKbTools = {
      list: () => Promise.resolve({ items: [] }),
      search: () => Promise.resolve({ items: [], total: 0 }),
      read: () => Promise.reject(new Error('not used')),
    };
    const withoutDrive = await connect(kb);
    expect((await withoutDrive.listTools()).tools.map((tool) => tool.name).sort()).toEqual(['kb_list', 'kb_read', 'kb_search']);
    const drive: BridgeDriveTools = {
      search: () => Promise.resolve({ status: 'ok', items: [file] }),
      read: () => Promise.resolve({ status: 'ok', file, text: '假資料' }),
    };
    const withDrive = await connect(kb, drive);
    expect((await withDrive.listTools()).tools.map((tool) => tool.name).sort())
      .toEqual(['drive_read', 'drive_search', 'kb_list', 'kb_read', 'kb_search']);
  });

  it('every tool shares one limit per run; past it no call reaches the service', async () => {
    let reached = 0;
    const kb: BridgeKbTools = {
      list: () => { reached += 1; return Promise.resolve({ items: [] }); },
      search: () => { reached += 1; return Promise.resolve({ items: [], total: 0 }); },
      read: () => Promise.reject(new Error('not used')),
    };
    const drive: BridgeDriveTools = {
      search: () => { reached += 1; return Promise.resolve({ status: 'ok', items: [] }); },
      read: () => Promise.reject(new Error('not used')),
    };
    const client = await connect(kb, drive);
    const answers: string[] = [];
    for (let call = 0; call < kbCallLimit + 3; call += 1) {
      const name = ['kb_search', 'kb_list', 'drive_search'][call % 3] ?? 'kb_search';
      answers.push(textOf(await client.callTool({ name, arguments: name === 'kb_list' ? {} : { query: '假資料' } })));
    }
    expect(reached).toBe(kbCallLimit);
    expect(answers[0]).toBe(kbNoHits);
    expect(answers.slice(kbCallLimit)).toEqual([kbLimitReached, kbLimitReached, kbLimitReached]);
  });

  it('a long document is read 20,000 characters at a time; the model reads on with offset', async () => {
    const body = '甲'.repeat(readSliceChars) + '乙'.repeat(5);
    const doc = { id: 'doc_long', path: '長文件.md', title: '長文件', body, headings: [], data_level: 'internal' };
    const kb: BridgeKbTools = {
      list: () => Promise.resolve({ items: [] }),
      search: () => Promise.resolve({ items: [], total: 0 }),
      read: () => Promise.resolve(doc as unknown as Awaited<ReturnType<BridgeKbTools['read']>>),
    };
    const drive: BridgeDriveTools = {
      search: () => Promise.resolve({ status: 'ok', items: [] }),
      read: () => Promise.resolve({ status: 'ok', file, text: body }),
    };
    const client = await connect(kb, drive);
    const first = JSON.parse(textOf(await client.callTool({ name: 'kb_read', arguments: { doc_id: 'doc_long' } }))) as Record<string, unknown>;
    expect(first).toMatchObject({ offset: 0, next_offset: readSliceChars, total_chars: readSliceChars + 5 });
    expect(String(first['data'])).not.toContain('乙');
    expect(String(first['more'])).toContain('offset=' + String(readSliceChars));
    const rest = JSON.parse(textOf(await client.callTool({ name: 'kb_read', arguments: { doc_id: 'doc_long', offset: readSliceChars } }))) as Record<string, unknown>;
    expect(rest).toMatchObject({ offset: readSliceChars, next_offset: null });
    expect(String(rest['data'])).toContain('乙乙乙乙乙');
    expect(rest['more']).toBeUndefined();
    const driven = JSON.parse(textOf(await client.callTool({ name: 'drive_read', arguments: { file_id: 'fileA1', offset: readSliceChars + 3 } }))) as Record<string, unknown>;
    expect(driven).toMatchObject({ offset: readSliceChars + 3, next_offset: null, total_chars: readSliceChars + 5 });
    expect(readSlice('短', 99)).toEqual({ part: '', page: { offset: 1, next_offset: null, total_chars: 1 } });
  });

  it('a refusal from the service (its own per-task limit: HTTP 429) reaches the model as a tool error, not a crash', async () => {
    const kb: BridgeKbTools = {
      list: () => Promise.reject(new Error('kb tool → HTTP 429')),
      search: () => Promise.reject(new Error('kb tool → HTTP 429')),
      read: () => Promise.reject(new Error('kb tool → HTTP 429')),
    };
    const client = await connect(kb);
    const result = await client.callTool({ name: 'kb_search', arguments: { query: '假資料' } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('429');
    // Bad input is refused by the tool schema before anything is called.
    const invalid = await client.callTool({ name: 'kb_search', arguments: { query: '' } }).catch((error: unknown) => error);
    expect(invalid instanceof Error || (invalid as { isError?: boolean }).isError).toBe(true);
  });
});
