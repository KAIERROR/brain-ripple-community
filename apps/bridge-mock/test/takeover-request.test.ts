// one 「請你接手」 card from the request to its end (requestTakeover), with the real runner loop against the
// in-memory contract service. FAKE DATA only. What this Mac does meanwhile is apps/bridge (takeover.ts).
import { startBridge } from '@brain-ripple/bridge-mock/transport';
import type { BridgeExecution, RunningBridge, TakeoverEnd } from '@brain-ripple/bridge-mock/transport';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService } from './fake-service.ts';
import type { FakeService } from './fake-service.ts';

const card = { reason: 'verification_code', site_origin: 'https://shop.example.test', note: '請輸入驗證碼' } as const;
// Fake identity: a made-up 43-character key, not a real one.
const desktop = { desktop_public_key: 'k'.repeat(43), bridge_id: 'brg_mac', tenant_id: 'tnt_1', user_id: 'usr_me' };

describe('requestTakeover', () => {
  let fake: FakeService;
  let bridge: RunningBridge;
  /** How each task's request ended; 'none' when it has no such tool, 'stopped' when the call was cut off. */
  const ends = new Map<string, TakeoverEnd | 'none' | 'stopped'>();
  const execute: BridgeExecution = async (task, tools) => {
    ends.delete(task.task_id);
    if (!tools.requestTakeover) ends.set(task.task_id, 'none');
    else {
      try {
        ends.set(task.task_id, await tools.requestTakeover(card));
      } catch (problem) {
        ends.set(task.task_id, 'stopped');
        throw problem;
      }
    }
    return { status: 'succeeded', text: 'ok', summary: '', engine: 'mock', account: 'personal', model_used: '' };
  };
  beforeEach(async () => {
    ends.clear();
    fake = await startFakeService();
    bridge = startBridge({ apiUrl: fake.url, token: fake.token, heartbeatMs: 50, accounts: [], execute, desktop });
  });
  afterEach(async () => {
    await bridge.stop();
    await fake.close();
    expect(fake.violations).toEqual([]);
  });
  const polls = () => fake.answers.filter(answer => answer.path === '/api/bridge/takeovers/tko_1').length;
  const run = async (id: string) => {
    fake.push({ task_id: id, prompt: 'x', local: true });
    await fake.waitFor(() => (fake.events.get(id)?.length ?? 0) > 0);
  };

  it('waits while the card is open, and goes on only on 「done」', async () => {
    await run('tsk_done');
    expect(fake.events.get('tsk_done')).toEqual([{ type: 'takeover_request', ...card }]);
    await fake.waitFor(() => polls() >= 3);
    expect([ends.has('tsk_done'), fake.completions.has('tsk_done')]).toEqual([false, false]);
    fake.takeoverCard.state = 'done';
    await fake.waitFor(() => fake.completions.has('tsk_done'));
    expect(ends.get('tsk_done')).toBe('done');
    expect(fake.completions.get('tsk_done')?.body.status).toBe('succeeded');
  });

  it('cancelled ends the run as stopped, expired leaves it on hold; neither goes on', async () => {
    for (const [state, status] of [['cancelled', 'stopped'], ['expired', 'on_hold']] as const) {
      fake.takeoverCard.state = 'waiting';
      await run('tsk_' + state);
      fake.takeoverCard.state = state;
      await fake.waitFor(() => ends.has('tsk_' + state));
      expect(ends.get('tsk_' + state)).toBe('stopped');
      await fake.waitFor(() => fake.completions.has('tsk_' + state));
      expect(fake.completions.get('tsk_' + state)?.body.status).toBe(status);
    }
  });

  it('nobody to ask, and another open card of this person: said as they are, the second only once that card is over', async () => {
    Object.assign(fake.takeoverCard, { denied: 'unattended', state: 'waiting' });
    await run('tsk_schedule');
    await fake.waitFor(() => fake.completions.has('tsk_schedule'));
    expect(ends.get('tsk_schedule')).toBe('unattended');
    Object.assign(fake.takeoverCard, { denied: 'takeover_waiting', state: 'waiting' });
    fake.takeover.waiting = true;
    await run('tsk_second');
    const beats = fake.heartbeats.length;
    await fake.waitFor(() => fake.heartbeats.length >= beats + 3);
    expect(ends.has('tsk_second')).toBe(false);
    fake.takeover.waiting = false;
    await fake.waitFor(() => fake.completions.has('tsk_second'));
    expect(ends.get('tsk_second')).toBe('waited');
    expect(polls()).toBe(0);
  });

  it('a card the service does not know any more never counts as done', async () => {
    fake.takeoverCard.state = 404;
    await run('tsk_lost');
    await fake.waitFor(() => ends.has('tsk_lost'));
    expect(ends.get('tsk_lost')).toBe('stopped');
  });

  it('only a local task of a Bridge with a desktop key can ask', async () => {
    fake.push({ task_id: 'tsk_company', prompt: 'x' });
    await fake.waitFor(() => fake.completions.has('tsk_company'));
    expect(ends.get('tsk_company')).toBe('none');
    await bridge.stop();
    await fake.close();
    fake = await startFakeService();
    bridge = startBridge({ apiUrl: fake.url, token: fake.token, heartbeatMs: 50, accounts: [], execute });
    fake.push({ task_id: 'tsk_nokey', prompt: 'x', local: true });
    await fake.waitFor(() => fake.completions.has('tsk_nokey'));
    expect(ends.get('tsk_nokey')).toBe('none');
  });
});
