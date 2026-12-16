import { describe, expect, it } from 'vitest';

import { claudeOptions, decisionAnswers, decisionHandler, permissionGate } from '../src/claude.ts';
import type { LocalEngine } from '../src/engine.ts';
import { fakeEngines } from '../src/fake.ts';

type Task = Parameters<LocalEngine['run']>[0]['task'];
type Tools = Parameters<LocalEngine['run']>[0]['tools'];
type Decide = NonNullable<Tools['requestDecision']>;
const task = (extra: Partial<Task> = {}): Task => ({
  task_id: 'tsk_decide', agent: { name: '產品經理', system_prompt: '你是產品經理。', model: { engine: 'claude', model: '' } },
  prompt: '排第三季活動', context: [], action_level: 'A2', data_level: 'internal', allowed_accounts: ['personal'], ...extra,
});
function tools(decide?: Decide): Tools {
  return {
    signal: new AbortController().signal,
    emit: () => Promise.resolve({ results: [] }),
    requestAction: () => Promise.resolve(true),
    ...(decide && { requestDecision: decide }),
  };
}
const options = [{ id: 'first', label: '先做 A' }, { id: 'second', label: '先做 B' }];

describe('Claude decision cards', () => {
  it('any task with requestDecision gets the task server; the gate allows the card tool at every level', async () => {
    const input = { model: '', cwd: '/tmp', task: task({ action_level: 'A0', stream: undefined }), tools: tools(() => Promise.resolve(null)) };
    const sdk = await claudeOptions(input, new AbortController());
    expect(Object.keys(sdk.mcpServers ?? {})).toEqual(['task']);
    expect(sdk.tools).toEqual([]);
    const gate = permissionGate(input);
    const call = { signal: new AbortController().signal } as unknown as Parameters<typeof gate>[2];
    expect((await gate('mcp__task__request_decision', { question: '?', options }, call))?.behavior).toBe('allow');
    expect((await gate('mcp__task__request_level_raise', { to_level: 'A2', reason: 'x' }, call))?.behavior).toBe('allow');
    expect((await gate('Write', { file_path: 'a.md' }, call))?.behavior).toBe('deny');
    // Without the tool (an older transport) there is no task server.
    const plain = await claudeOptions({ ...input, tools: tools() }, new AbortController());
    expect(plain.mcpServers).toBeUndefined();
  });

  it('the tool sends the card and tells the model how it ended', async () => {
    const asked: Parameters<Decide>[0][] = [];
    const answer = (result: Awaited<ReturnType<Decide>>): Decide => card => { asked.push(card); return Promise.resolve(result); };
    const text = async (decide: Decide) => (await decisionHandler(decide)({
      question: '先做哪一個？', options, recommended_option_id: 'first', recommended_reason: '比較快', risk: '晚一天',
    })).content[0]?.text;
    expect(await text(answer({ option_id: 'second', note: '先 B', outcome: 'answered' }))).toBe(decisionAnswers.answered('先做 B', '先 B'));
    expect(asked[0]).toEqual({
      question: '先做哪一個？', options: [{ id: 'first', label: '先做 A', detail: '' }, { id: 'second', label: '先做 B', detail: '' }],
      recommended: { option_id: 'first', reason: '比較快' }, risk: '晚一天',
    });
    expect(await text(answer({ option_id: 'first', note: '', outcome: 'timeout_recommended' }))).toBe(decisionAnswers.recommended('先做 A'));
    expect(await text(answer({ option_id: null, note: '', outcome: 'timeout_cancel' }))).toBe(decisionAnswers.cancelled);
    expect(await text(answer(null))).toBe(decisionAnswers.refused);
  });
});

describe('fake engine', () => {
  it('[決定] asks on a card and names the answer', async () => {
    const [engine] = fakeEngines(['claude:personal:sonnet']);
    if (!engine) throw new Error('no fake engine');
    const asked: string[] = [];
    const result = await engine.run({
      model: 'sonnet', cwd: '/tmp', task: task({ prompt: '[決定] 排程' }),
      tools: tools(card => { asked.push(card.question); return Promise.resolve({ option_id: 'second', note: '', outcome: 'answered' }); }),
    });
    expect(asked).toHaveLength(1);
    expect(result.text).toContain('決定卡：answered，選項 second');
  });
});
