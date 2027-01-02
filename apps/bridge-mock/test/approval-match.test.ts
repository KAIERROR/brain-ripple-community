import { startBridge } from '@brain-ripple/bridge-mock/transport';
import type { BridgeExecution, RunningBridge } from '@brain-ripple/bridge-mock/transport';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService } from './fake-service.ts';
import type { FakeService } from './fake-service.ts';

type Tools = Parameters<BridgeExecution>[1];

describe('an answer counts only for the card it names', () => {
  let fake: FakeService;
  let bridge: RunningBridge;
  /** What each action was told, by its detail. */
  let told: Record<string, boolean>;
  let run: (tools: Tools) => Promise<void>;
  const ask = async (tools: Tools, detail: string) => {
    told[detail] = await tools.requestAction({ type: 'action_request', level: 'A3', action: 'mail.send', detail });
  };
  const gate = () => {
    let open = () => { /* replaced at once */ };
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { open, opened };
  };
  const start = (task: string, steps: (tools: Tools) => Promise<void>) => {
    run = steps;
    fake.push({ task_id: task, prompt: 'x' });
  };
  const done = (task: string) => () => fake.completions.has(task);
  const carded = (task: string, count = 1) => () => (fake.cards.get(task)?.length ?? 0) >= count;
  const cardOf = (task: string, index: number) => {
    const card = fake.cards.get(task)?.[index];
    if (!card) throw new Error('no card for ' + task);
    return { approval_id: card.approval_id };
  };
  /** The answer given before this has reached the Bridge. */
  const beats = async () => {
    const seen = fake.heartbeats.length;
    await fake.waitFor(() => fake.heartbeats.length >= seen + 3);
  };

  beforeEach(async () => {
    fake = await startFakeService();
    told = {};
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, heartbeatMs: 50, accounts: [], backoff: () => Promise.resolve(),
      execute: async (_task, tools) => {
        await run(tools);
        return { status: 'succeeded', text: 'ok', summary: '', engine: 'mock', account: 'personal', model_used: '' };
      },
    });
  });
  afterEach(async () => {
    await bridge.stop();
    await fake.close();
    expect(fake.violations).toEqual([]);
  });

  it('after a lost reply, the late yes to one action never lets the next one through', async () => {
    const next = gate();
    let replies = 0;
    // The service opened the card, its reply was lost, and the same request sent again is denied.
    fake.beforeActionReply = () => {
      replies += 1;
      fake.outcomes.action = 'denied';
      return Promise.resolve(replies === 1 ? 503 : undefined);
    };
    start('tsk_lost', async (tools) => {
      await ask(tools, 'first');
      await next.opened;
      await ask(tools, 'second');
    });
    await fake.waitFor(() => 'first' in told);
    expect(replies).toBe(2);
    expect(told).toEqual({ first: false });

    delete fake.beforeActionReply;
    fake.outcomes.action = 'pending';
    fake.decide('tsk_lost', 'approve', cardOf('tsk_lost', 0));
    await beats();
    next.open();
    await fake.waitFor(carded('tsk_lost', 2));
    await beats();
    expect(told).toEqual({ first: false }); // the second still waits for a person
    fake.decide('tsk_lost', 'reject', cardOf('tsk_lost', 1));
    await fake.waitFor(done('tsk_lost'));
    expect(told).toEqual({ first: false, second: false });
  });

  it('an answer that comes before the reply is kept for its own card', async () => {
    fake.beforeActionReply = async () => {
      fake.decide('tsk_early', 'approve', cardOf('tsk_early', 0));
      await beats();
      return undefined;
    };
    start('tsk_early', tools => ask(tools, 'early'));
    await fake.waitFor(done('tsk_early'));
    expect(told).toEqual({ early: true });
  });

  it('an early answer is gone when the run ends', async () => {
    const end = gate();
    start('tsk_again', async (tools) => {
      await ask(tools, 'one');
      await end.opened;
    });
    await fake.waitFor(carded('tsk_again'));
    fake.decide('tsk_again', 'approve');
    await fake.waitFor(() => 'one' in told);
    // The fake service numbers its cards: this is the id of the next one.
    const { approval_id } = cardOf('tsk_again', 0);
    const following = { approval_id: approval_id.replace(/\d+$/, digits => String(Number(digits) + 1)) };
    fake.decide('tsk_again', 'approve', following);
    await beats();
    end.open();
    await fake.waitFor(done('tsk_again'));
    await fake.waitFor(() => bridge.runningTaskIds().length === 0);

    fake.completions.delete('tsk_again');
    start('tsk_again', tools => ask(tools, 'two'));
    await fake.waitFor(carded('tsk_again', 2));
    expect(cardOf('tsk_again', 1)).toEqual(following);
    await beats();
    expect(told).toEqual({ one: true });
    fake.decide('tsk_again', 'reject');
    await fake.waitFor(done('tsk_again'));
    expect(told).toEqual({ one: true, two: false });
  });

  it('an answer without a card id approves nothing, now or later', async () => {
    const next = gate();
    start('tsk_unnamed', async (tools) => {
      await ask(tools, 'waiting');
      await next.opened;
      await ask(tools, 'later');
    });
    await fake.waitFor(carded('tsk_unnamed'));
    fake.decide('tsk_unnamed', 'approve', {});
    await fake.waitFor(() => 'waiting' in told);
    expect(told).toEqual({ waiting: false });
    fake.decide('tsk_unnamed', 'approve', {}); // nothing waits: dropped
    await beats();
    next.open();
    await fake.waitFor(carded('tsk_unnamed', 2));
    await beats();
    expect(told).toEqual({ waiting: false });
    fake.decide('tsk_unnamed', 'approve');
    await fake.waitFor(done('tsk_unnamed'));
    expect(told).toEqual({ waiting: false, later: true });
  });

  it('a service that does not name the card: the action is not done', async () => {
    fake.namesCards.events = false;
    start('tsk_older', tools => ask(tools, 'older'));
    await fake.waitFor(done('tsk_older'));
    expect(told).toEqual({ older: false });
  });

  it('two actions that wait together each hear their own answer', async () => {
    start('tsk_two', async (tools) => {
      const first = ask(tools, 'first');
      await fake.waitFor(carded('tsk_two'));
      await Promise.all([first, ask(tools, 'second')]);
    });
    await fake.waitFor(carded('tsk_two', 2));
    fake.decide('tsk_two', 'approve', cardOf('tsk_two', 1));
    await fake.waitFor(() => 'second' in told);
    expect(told).toEqual({ second: true });
    fake.decide('tsk_two', 'reject', cardOf('tsk_two', 0));
    await fake.waitFor(done('tsk_two'));
    expect(told).toEqual({ first: false, second: true });
  });

  it('a request no card could show is told apart from one that was refused', async () => {
    fake.outcomes.action = 'denied';
    const heard: string[] = [];
    const asks = async (tools: Tools, detail: string) => {
      told[detail] = await tools.requestAction({ type: 'action_request', level: 'A3', action: 'mail.send', detail }, undefined,
        () => { heard.push(detail); });
    };
    start('tsk_refused', tools => asks(tools, 'refused'));
    await fake.waitFor(done('tsk_refused'));
    fake.noCard.tooLong = true;
    start('tsk_long', tools => asks(tools, 'long'));
    await fake.waitFor(done('tsk_long'));
    expect(told).toEqual({ refused: false, long: false });
    expect(heard).toEqual(['long']);
  });
});
