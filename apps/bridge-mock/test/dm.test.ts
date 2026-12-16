import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { BridgeEvent } from '@brain-ripple/contracts/bridge';

import { startBridge, streamBatchChars, textPieces, type BridgeExecution, type RunningBridge } from '../src/bridge.ts';
import { defaultAccounts, parseAccounts } from '../src/scenario.ts';
import { startFakeService, type FakeService } from './fake-service.ts';

const accounts = parseAccounts(defaultAccounts);
type Tools = Parameters<BridgeExecution>[1];

describe('Bridge transport', () => {
  let fake: FakeService;
  let bridge: RunningBridge;
  const logs: string[] = [];

  function start(extra: { execute?: BridgeExecution; slowSteps?: number; slowStepMs?: number } = {}) {
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 100, slowSteps: extra.slowSteps ?? 30,
      slowStepMs: extra.slowStepMs ?? 1000, log: line => logs.push(line), ...(extra.execute && { execute: extra.execute }),
    });
  }
  const done = (id: string) => () => fake.completions.has(id);
  const typesOf = (id: string) => fake.events.get(id)?.map(event => event.type) ?? [];
  const deltas = (id: string) => (fake.events.get(id) ?? []).flatMap(event => event.type === 'text_delta' ? [event.text] : []);

  beforeEach(async () => {
    fake = await startFakeService();
    logs.length = 0;
  });
  afterEach(async () => {
    await bridge.stop();
    await fake.close();
    expect(fake.violations).toEqual([]);
  });

  it('[放寬]: asks for A2, waits for the asker on the card, and continues at the new limit', async () => {
    start();
    fake.push({ task_id: 'tsk_raise', prompt: '[放寬] 改一下檔案', action_level: 'A1', stream: true });
    await fake.waitFor(() => typesOf('tsk_raise').includes('level_raise_request'));
    expect(fake.events.get('tsk_raise')).toContainEqual(expect.objectContaining({ type: 'level_raise_request', to_level: 'A2' }));
    // No decision yet: the task waits.
    const seen = fake.heartbeats.length;
    await fake.waitFor(() => fake.heartbeats.length >= seen + 3);
    expect(fake.completions.has('tsk_raise')).toBe(false);
    fake.decideRaise('tsk_raise', 'approve', 'A2');
    await fake.waitFor(done('tsk_raise'));
    expect(fake.completions.get('tsk_raise')?.body).toMatchObject({ status: 'succeeded' });
    expect(fake.completions.get('tsk_raise')?.body.text).toContain('動作上限已放寬到 A2');
  });

  it('a raise the service refuses (above A2) or the asker rejects leaves the limit as it was', async () => {
    start();
    fake.outcomes.raise = 'denied';
    fake.push({ task_id: 'tsk_denied', prompt: '[放寬:A3] 寄信', action_level: 'A1', stream: true });
    await fake.waitFor(done('tsk_denied'));
    expect(fake.completions.get('tsk_denied')?.body.text).toContain('放寬沒有通過');
    fake.outcomes.raise = 'pending';
    fake.push({ task_id: 'tsk_rejected', prompt: '[放寬] 改檔案', action_level: 'A1', stream: true });
    await fake.waitFor(() => typesOf('tsk_rejected').includes('level_raise_request'));
    fake.decideRaise('tsk_rejected', 'reject', 'A1');
    await fake.waitFor(done('tsk_rejected'));
    expect(fake.completions.get('tsk_rejected')?.body.text).toContain('放寬沒有通過');
  });

  it('streams the reply in pieces before the full text, only for a DM task', async () => {
    start();
    fake.push({ task_id: 'tsk_dm', prompt: '整理需求', stream: true });
    fake.push({ task_id: 'tsk_channel', prompt: '整理需求' });
    await fake.waitFor(() => done('tsk_dm')() && done('tsk_channel')());
    const text = fake.completions.get('tsk_dm')?.body.text ?? '';
    expect(deltas('tsk_dm').join('')).toBe(text);
    const types = typesOf('tsk_dm');
    expect(types.lastIndexOf('text_delta')).toBeLessThan(types.indexOf('text'));
    expect(typesOf('tsk_channel')).not.toContain('text_delta');
  });

  it('a 補充指示 that arrives while the task runs reaches it, in order', async () => {
    start({ slowSteps: 6, slowStepMs: 100 });
    fake.push({ task_id: 'tsk_ins', prompt: '[慢] 寫週報', stream: true });
    await fake.waitFor(() => typesOf('tsk_ins').filter(type => type === 'step').length >= 2);
    fake.instruct('tsk_ins', '也看預算');
    fake.instruct('tsk_ins', '用表格');
    await fake.waitFor(done('tsk_ins'));
    expect(fake.completions.get('tsk_ins')?.body.text).toContain('已收到補充指示：也看預算；用表格');
  });

  it('names earlier turns and attachments, and downloads a PDF with the Bridge token', async () => {
    start();
    fake.attachments.set('tsk_att/att_pdf', new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]));
    fake.push({
      task_id: 'tsk_att', prompt: '那上一題的預算呢', stream: true,
      history: [{ role: 'user', text: '第三季的活動有哪些' }, { role: 'agent', text: '有三場' }],
      attachments: [
        { id: 'att_pdf', name: '報價.pdf', mime_type: 'application/pdf', size: 5 },
        { id: 'att_md', name: '筆記.md', mime_type: 'text/markdown', size: 6, text: '# 筆記' },
      ],
    });
    await fake.waitFor(done('tsk_att'));
    const text = fake.completions.get('tsk_att')?.body.text ?? '';
    expect(text).toContain('上一輪提問：「第三季的活動有哪些」');
    expect(text).toContain('附檔「筆記.md」（text/markdown）：# 筆記');
    expect(text).toContain('附檔 att_pdf 已下載（5 bytes）');
  });

  it('runner tools: batches text pieces, keeps their order with other events, and offers DM tools only to DM tasks', async () => {
    const offered = new Map<string, string[]>();
    const execute: BridgeExecution = async (task, tools: Tools) => {
      offered.set(task.task_id, ['requestLevelRaise', 'streamText', 'onInstruction', 'attachment'].filter(key => key in tools && tools[key as keyof Tools]));
      for (let index = 0; index < 100; index += 1) tools.streamText?.('字');
      await tools.emit([{ type: 'step', label: '中間' }]);
      tools.streamText?.('x'.repeat(streamBatchChars));
      const bytes = tools.attachment ? await tools.attachment('att_png') : new Uint8Array();
      const missing = tools.attachment ? await tools.attachment('att_none').then(() => 'found', () => 'missing') : 'none';
      return { status: 'succeeded', text: String(bytes.length) + ' ' + missing, summary: '', engine: 'claude', account: 'personal', model_used: 'sonnet' };
    };
    start({ execute });
    fake.attachments.set('tsk_tools/att_png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    fake.push({ task_id: 'tsk_tools', prompt: 'x', stream: true });
    fake.push({ task_id: 'tsk_plain', prompt: 'x' });
    await fake.waitFor(() => done('tsk_tools')() && done('tsk_plain')());
    expect(offered.get('tsk_tools')).toEqual(['requestLevelRaise', 'streamText', 'onInstruction', 'attachment']);
    expect(offered.get('tsk_plain')).toEqual(['onInstruction']);
    const events = fake.events.get('tsk_tools') ?? [];
    // 100 pieces written at once go out as one batch, before the step; the long piece goes out before complete.
    expect(events.map((event: BridgeEvent) => event.type)).toEqual(['text_delta', 'step', 'text_delta']);
    expect(deltas('tsk_tools')[0]).toBe('字'.repeat(100));
    expect(fake.completions.get('tsk_tools')?.body.text).toBe('4 missing');
  });

  it('splits long text without cutting a surrogate pair', () => {
    const text = 'a'.repeat(9) + '😀' + 'b';
    const pieces = textPieces(text, 10);
    expect(pieces.join('')).toBe(text);
    expect(pieces[0]).toBe('a'.repeat(9));
    expect(pieces.every(piece => piece.length <= 10)).toBe(true);
  });
});
