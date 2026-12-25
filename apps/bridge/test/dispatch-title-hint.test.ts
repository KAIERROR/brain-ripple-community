import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, it } from 'vitest';

import { dispatchMcpServer, dispatchRun, titleHint } from '../src/dispatch-tools.ts';
import type { LocalEngine } from '../src/engine.ts';

type Input = Parameters<LocalEngine['run']>[0];

/** What the model is told: the server's instructions and the fields of 「把一件工作派給另一個 Agent」, read as the CLI reads them. */
async function told(extra: Partial<Input['task']>) {
  const tools: Input['tools'] = {
    onDispatchUpdate: () => () => undefined,
    signal: new AbortController().signal,
    requestAction: () => Promise.resolve(true),
    emit: () => Promise.resolve({ results: [] }),
  };
  const run = dispatchRun({
    task_id: 'tsk_title', agent: { name: '業務', system_prompt: '', model: { engine: 'claude', model: '' } }, prompt: '請安排這件工作。',
    context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal', 'company'], ...extra,
  }, tools);
  if (!run) throw new Error('no dispatch run');
  const server = dispatchMcpServer(run) as unknown as { instance: McpServer };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverSide);
  const client = new Client({ name: 'dispatch-title-test', version: '1.0.0' });
  await client.connect(clientSide);
  const request = (await client.listTools()).tools.find(tool => tool.name === 'dispatch_request');
  const answer = { instructions: client.getInstructions() ?? '', title: request?.inputSchema.properties?.['title'] };
  await client.close();
  return answer;
}
const targets: Partial<Input['task']> = {
  dispatch_targets: { more: false, items: [{ id: 'agt_helper', kind: 'team', name: '財務', summary: '整理報價' }] },
};

it('the title field of a new card says who can see it and where the details go', async () => {
  expect(titleHint).toContain('標題只有讀得到這個等級的人看得到，細節寫在派工卡');
  expect(titleHint).toContain('（reason 和 expected_output），不要寫在標題');
  expect((await told(targets)).title).toMatchObject({ description: titleHint });
});

it('the instructions say it too, only to a run that can send work out', async () => {
  expect((await told(targets)).instructions.split('\n')).toContain('派工時，' + titleHint);
  const onlyCard = await told({ dispatch_card: { id: 'dsp_mine', version: 1 } });
  expect(onlyCard.instructions).toContain('dispatch_accept');
  expect(onlyCard.instructions).not.toContain(titleHint);
  expect(onlyCard.title).toBeUndefined();
});
