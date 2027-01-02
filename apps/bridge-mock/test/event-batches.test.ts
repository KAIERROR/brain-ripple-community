import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { sleep, startBridge, type BridgeExecution, type RunningBridge } from '../src/bridge.ts';
import { defaultAccounts, parseAccounts } from '../src/scenario.ts';
import { startFakeService, type FakeService } from './fake-service.ts';

const accounts = parseAccounts(defaultAccounts);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('the number of a batch of task events', () => {
  let fake: FakeService;
  let bridge: RunningBridge;
  const logs: string[] = [];
  /** A wait between two tries takes 1 ms: no test depends on real backoff time. */
  function start(extra: { slowSteps?: number; slowStepMs?: number; execute?: BridgeExecution } = {}) {
    bridge = startBridge({ apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 100, log: line => { logs.push(line); },
      backoff: (_ms: number, _what: string, signal: AbortSignal) => sleep(1, signal), ...extra });
  }
  const eventsPath = (id: string) => `/api/bridge/tasks/${id}/events`;
  const tries = (id: string) => fake.batches.filter(batch => batch.task === id);

  beforeEach(async () => {
    fake = await startFakeService();
    logs.length = 0;
  });
  afterEach(async () => {
    await bridge.stop();
    await fake.close();
    expect(fake.violations).toEqual([]);
  });

  it('stays the same for every try of one batch and is new for the next batch', async () => {
    let asked = 0;
    // Of three requests, one gets an error, one gets no answer at all and one is taken.
    fake.fault = path => (path === eventsPath('tsk_batch') ? ([503, 'drop', undefined] as const)[asked++ % 3] : undefined);
    start({ slowSteps: 4, slowStepMs: 10 });
    fake.push({ task_id: 'tsk_batch', prompt: '[慢] x' });
    await fake.waitFor(() => fake.completions.has('tsk_batch'));
    const taken = fake.answers.filter(answer => answer.path === eventsPath('tsk_batch') && answer.status === 200).length;
    expect(taken).toBeGreaterThan(1);
    expect(tries('tsk_batch').length).toBeGreaterThan(taken);
    for (const { number } of tries('tsk_batch')) expect(number).toMatch(uuid);
    const contents = new Map<string | undefined, Set<string>>();
    for (const { number, body } of tries('tsk_batch')) contents.set(number, (contents.get(number) ?? new Set<string>()).add(body));
    expect(contents.size).toBe(taken);
    expect([...contents.values()].map(bodies => bodies.size)).toEqual(Array<number>(taken).fill(1));
  });

  it('is left out for a message to another Agent', async () => {
    start({ execute: () => Promise.resolve({ status: 'succeeded', text: '規格昨天定了。', summary: '', engine: 'claude', account: 'personal',
      model_used: 'sonnet' }) });
    fake.push({ task_id: 'tsk_answer', prompt: 'x', a2a: { role: 'reply' } });
    await fake.waitFor(() => fake.completions.has('tsk_answer'));
    expect(tries('tsk_answer').filter(({ body }) => body.includes('agent_message')).map(({ number }) => number)).toEqual([undefined]);
  });

  it('that the service has for another batch stops the task with its own line, and the Bridge keeps running', async () => {
    start({ slowSteps: 50, slowStepMs: 30 });
    fake.push({ task_id: 'tsk_other', prompt: '[慢] x' });
    await fake.waitFor(() => (fake.events.get('tsk_other')?.length ?? 0) >= 2);
    fake.faultBody = { error: { code: 'BATCH_MISMATCH', message: 'made up', retryable: false } };
    fake.fault = path => (path === eventsPath('tsk_other') ? 409 : undefined);
    await fake.waitFor(() => !bridge.runningTaskIds().includes('tsk_other'));
    expect(logs).toContain('tsk_other: the service has another batch of events under this number (409); stopped');
    expect(logs.filter(line => line.includes('already final'))).toEqual([]);
    fake.fault = null;
    fake.push({ task_id: 'tsk_next', prompt: '下一個' });
    await fake.waitFor(() => fake.completions.has('tsk_next'));
    expect(fake.completions.get('tsk_next')?.body.status).toBe('succeeded');
  });
});
