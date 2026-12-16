import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startBridge, type BridgeExecution, type RunningBridge } from '../src/bridge.ts';
import { defaultAccounts, parseAccounts } from '../src/scenario.ts';
import { startFakeService, type FakeService } from './fake-service.ts';

const accounts = parseAccounts(defaultAccounts);
const mockDetail = '假 Bridge 劇本 [A3]：需要核准的外部動作。';

describe('Bridge transport', () => {
  let fake: FakeService;
  let bridge: RunningBridge;

  function start(execute?: BridgeExecution) {
    bridge = startBridge({ apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 100, ...(execute && { execute }) });
  }
  const done = (id: string) => () => fake.completions.has(id);
  const typesOf = (id: string) => fake.events.get(id)?.map(event => event.type) ?? [];
  const actions = (id: string) => (fake.events.get(id) ?? []).flatMap(event => event.type === 'action_request' ? [event] : []);

  beforeEach(async () => {
    fake = await startFakeService();
  });
  afterEach(async () => {
    await bridge.stop();
    await fake.close();
    expect(fake.violations).toEqual([]);
  });

  it('[決定]: opens a card, waits for the asker, and goes on with the answer', async () => {
    start();
    fake.push({ task_id: 'tsk_decide', prompt: '[決定] 排第三季活動' });
    await fake.waitFor(() => typesOf('tsk_decide').includes('decision_request'));
    const asked = fake.events.get('tsk_decide')?.find(event => event.type === 'decision_request');
    expect(asked).toMatchObject({ options: [{ id: 'first' }, { id: 'second' }], recommended: { option_id: 'first' } });
    const seen = fake.heartbeats.length;
    const stillListed = () => fake.heartbeats.slice(seen).filter(beat => beat.body.running_task_ids.includes('tsk_decide')).length;
    await fake.waitFor(() => stillListed() >= 3 || fake.completions.has('tsk_decide'));
    expect(fake.completions.has('tsk_decide')).toBe(false);
    fake.answerDecision('tsk_decide', { option_id: 'second', note: '先做 B' });
    await fake.waitFor(done('tsk_decide'));
    expect(fake.completions.get('tsk_decide')?.body).toMatchObject({ status: 'succeeded' });
    expect(fake.completions.get('tsk_decide')?.body.text).toContain('決定卡：answered，選項 second（先做 B）');
  });

  it('a timeout result reaches the run; a refused card does not wait', async () => {
    start();
    fake.push({ task_id: 'tsk_timeout', prompt: '[決定] 排程' });
    await fake.waitFor(() => typesOf('tsk_timeout').includes('decision_request'));
    fake.answerDecision('tsk_timeout', { option_id: 'first', outcome: 'timeout_recommended' });
    await fake.waitFor(done('tsk_timeout'));
    expect(fake.completions.get('tsk_timeout')?.body.text).toContain('決定卡：timeout_recommended，選項 first');
    fake.outcomes.decision = 'denied';
    fake.push({ task_id: 'tsk_refused', prompt: '[決定] 排程' });
    await fake.waitFor(done('tsk_refused'));
    expect(fake.completions.get('tsk_refused')?.body.text).toContain('決定卡沒有建立');
  });

  it('keep_draft while an A3 card waits: the run ends and completes on_hold, not cancelled', async () => {
    start();
    fake.push({ task_id: 'tsk_keep', prompt: '[A3] 寄信' });
    await fake.waitFor(() => typesOf('tsk_keep').includes('action_request'));
    fake.decide('tsk_keep', 'keep_draft');
    await fake.waitFor(done('tsk_keep'));
    expect(fake.completions.get('tsk_keep')?.body).toMatchObject({ status: 'on_hold' });
    // The service has the report before the Bridge has its answer; the task leaves the list only after that.
    await fake.waitFor(() => !bridge.runningTaskIds().includes('tsk_keep'));
  });

  it('runner tools: keep_draft completes on_hold with the output so far (engine-agnostic)', async () => {
    const execute: BridgeExecution = async (_task, tools) => {
      tools.streamText?.('草稿第一段。');
      await tools.emit([{ type: 'text', text: '信件草稿：第三季活動邀請。' }]);
      const approved = await tools.requestAction({ type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄給客戶' });
      return { status: approved ? 'succeeded' : 'cancelled', text: '已寄出', summary: '', engine: 'claude', account: 'personal', model_used: 'sonnet' };
    };
    start(execute);
    fake.push({ task_id: 'tsk_draft', prompt: 'x', stream: true });
    await fake.waitFor(() => typesOf('tsk_draft').includes('action_request'));
    fake.decide('tsk_draft', 'keep_draft');
    await fake.waitFor(done('tsk_draft'));
    expect(fake.completions.get('tsk_draft')?.body).toMatchObject({
      status: 'on_hold', text: '信件草稿：第三季活動邀請。', engine: 'mock',
    });
  });

  it('approved_actions: the matching A3 action carries its approval_id once, others none', async () => {
    fake.outcomes.action = 'allowed';
    const execute: BridgeExecution = async (_task, tools) => {
      const event = { type: 'action_request' as const, level: 'A3' as const, action: 'mail.send', detail: '寄給客戶' };
      await tools.requestAction(event);
      await tools.requestAction(event);
      await tools.requestAction({ ...event, detail: '寄給別人' });
      return { status: 'succeeded', text: 'ok', summary: '', engine: 'claude', account: 'personal', model_used: 'sonnet' };
    };
    start(execute);
    fake.push({
      task_id: 'tsk_hint', prompt: 'x',
      approved_actions: [{ approval_id: 'apr_resubmitted1', action: 'mail.send', detail: '寄給客戶' }],
    });
    await fake.waitFor(done('tsk_hint'));
    expect(actions('tsk_hint').map(event => event.approval_id)).toEqual(['apr_resubmitted1', undefined, undefined]);
  });

  it('the mock script uses a resubmitted approval for its [A3] action', async () => {
    fake.outcomes.action = 'allowed';
    start();
    fake.push({
      task_id: 'tsk_again', prompt: '[A3] 寄信',
      approved_actions: [{ approval_id: 'apr_resubmitted2', action: 'mock.external_action', detail: mockDetail }],
    });
    await fake.waitFor(done('tsk_again'));
    expect(actions('tsk_again')[0]?.approval_id).toBe('apr_resubmitted2');
    expect(fake.completions.get('tsk_again')?.body.text).toContain('A3 動作用重新送出後的核准（假裝）完成');
  });
});
