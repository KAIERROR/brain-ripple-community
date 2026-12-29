import { generateKeyPairSync } from 'node:crypto';

import { startBridge } from '@brain-ripple/bridge-mock/transport';
import type { BridgeExecution, RunningBridge } from '@brain-ripple/bridge-mock/transport';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService } from './fake-service.ts';
import type { FakeService } from './fake-service.ts';

type Tools = Parameters<BridgeExecution>[1];
type Action = Parameters<Tools['requestAction']>[0];

const id = 'stp_0123456789abcdef';
const other = 'stp_fedcba9876543210';
const mail: Action = { type: 'action_request', level: 'A3', action: 'mail.send', detail: '{}' };
const click: Action = { type: 'action_request', level: 'A3', action: 'computer_use.click', detail: '{}',
  computer_use: { app: { bundle_id: 'com.apple.Safari', name: 'Safari' }, act: 'click', target: '下一頁', text_preview: null } };
const desktop = {
  desktop_public_key: generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x ?? '',
  bridge_id: 'brg_mac', tenant_id: 'tnt_1', user_id: 'usr_me',
};

let fake: FakeService;
let bridge: RunningBridge;
let run: (tools: Tools) => Promise<void>;
const start = (task: string, steps: (tools: Tools) => Promise<void>) => {
  run = steps;
  fake.push({ task_id: task, prompt: 'x', local: true });
};
const done = (task: string) => () => fake.completions.has(task);
/** What the service said before this has reached the Bridge. */
const beats = async () => {
  const seen = fake.heartbeats.length;
  await fake.waitFor(() => fake.heartbeats.length >= seen + 3);
};

beforeEach(async () => {
  fake = await startFakeService();
  bridge = startBridge({
    apiUrl: fake.url, token: fake.token, heartbeatMs: 50, accounts: [], backoff: () => Promise.resolve(), desktop,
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

describe('step states go only to a service that takes them', () => {
  const send = async (tools: Tools) => {
    await tools.emit([{ type: 'step', label: '讀取檔案', step_id: id }, { type: 'step_state', step_id: id, state: 'done' }]);
    await tools.emit([{ type: 'step_state', step_id: id, state: 'failed' }]);
  };
  const requests = (task: string) => fake.answers.filter(answer => answer.path === `/api/bridge/tasks/${task}/events`).length;

  it('an older service gets the step as before: no step_id, no state, and no request that would be empty', async () => {
    await beats();
    start('tsk_old', send);
    await fake.waitFor(done('tsk_old'));
    expect(fake.events.get('tsk_old')).toEqual([{ type: 'step', label: '讀取檔案' }]);
    expect(requests('tsk_old')).toBe(1);
    expect(fake.completions.get('tsk_old')?.body.status).toBe('succeeded');
  });

  it('a service that says so gets both', async () => {
    fake.stepStates.service = 'on';
    await beats();
    start('tsk_new', send);
    await fake.waitFor(done('tsk_new'));
    expect(fake.events.get('tsk_new')).toEqual([
      { type: 'step', label: '讀取檔案', step_id: id }, { type: 'step_state', step_id: id, state: 'done' },
      { type: 'step_state', step_id: id, state: 'failed' },
    ]);
  });

  it('a service that was put back to an older version gets no more of them, from its next answer on', async () => {
    fake.stepStates.service = 'on';
    await beats();
    fake.stepStates.service = 'off';
    await beats();
    start('tsk_back', send);
    await fake.waitFor(done('tsk_back'));
    expect(fake.events.get('tsk_back')).toEqual([{ type: 'step', label: '讀取檔案' }]);
  });

  it('a heartbeat the service refuses as unknown stops them too', async () => {
    fake.stepStates.service = 'on';
    await beats();
    let refused = 0;
    fake.fault = path => {
      if (path !== '/api/bridge/heartbeat') return undefined;
      refused += 1;
      return 400;
    };
    await fake.waitFor(() => refused >= 2);
    start('tsk_refused', send);
    await fake.waitFor(done('tsk_refused'));
    expect(fake.events.get('tsk_refused')).toEqual([{ type: 'step', label: '讀取檔案' }]);
  });
});

describe('what a runner hears of its own card', () => {
  /** What the card of one action said, in order, and what the action was told. */
  async function asked(task: string, action: Action, answer?: () => void) {
    const heard: string[] = [];
    let told: boolean | undefined;
    start(task, async tools => {
      told = await tools.requestAction(action, () => { heard.push('taken over'); }, undefined, {
        waiting: approvalId => { heard.push('waiting ' + (approvalId ?? 'without an id')); },
        rejected: () => { heard.push('rejected'); },
      });
    });
    if (answer) {
      await fake.waitFor(() => heard.length > 0);
      answer();
    }
    await fake.waitFor(done(task));
    return { heard, told };
  }
  const card = (task: string) => fake.cards.get(task)?.at(-1)?.approval_id ?? '';

  it('an action: an open card is named, and a plain no is a rejection', async () => {
    const { heard, told } = await asked('tsk_no', mail, () => { fake.decide('tsk_no', 'reject'); });
    expect(card('tsk_no')).toMatch(/^apr_cu/);
    expect([heard, told]).toEqual([['waiting ' + card('tsk_no'), 'rejected'], false]);
  });

  it('a Computer Use step: the same for its card', async () => {
    const { heard, told } = await asked('tsk_no_click', click, () => { fake.decide('tsk_no_click', 'reject'); });
    expect([heard, told]).toEqual([['waiting ' + card('tsk_no_click'), 'rejected'], false]);
  });

  it('a card that a takeover ended was not rejected', async () => {
    for (const [task, action] of [['tsk_taken', mail], ['tsk_taken_click', click]] as const) {
      const { heard, told } = await asked(task, action, () => {
        fake.decide(task, 'reject', { approval_id: card(task), reason: 'takeover' });
      });
      expect([heard, told]).toEqual([['waiting ' + card(task), 'taken over'], false]);
    }
  });

  it('an approval that lapsed on its way is a no, but the person did not reject it', async () => {
    for (const [task, action] of [['tsk_lapsed', mail], ['tsk_lapsed_click', click]] as const) {
      const { heard, told } = await asked(task, action, () => {
        fake.decide(task, 'reject', { approval_id: card(task), delivery_refused: true });
      });
      expect([heard, told]).toEqual([['waiting ' + card(task)], false]);
    }
  });

  it('a yes is no rejection', async () => {
    const { heard, told } = await asked('tsk_yes', mail, () => { fake.decide('tsk_yes', 'approve'); });
    expect([heard, told]).toEqual([['waiting ' + card('tsk_yes')], true]);
  });

  it('an action the service refuses at once has no card: nobody waited and nobody rejected it', async () => {
    fake.outcomes.action = 'denied';
    expect(await asked('tsk_denied', mail)).toEqual({ heard: [], told: false });
  });

  it('a card the service did not name was not rejected by the asker: the Bridge gave that no itself', async () => {
    fake.namesCards.events = false;
    expect(await asked('tsk_unnamed', mail)).toEqual({ heard: ['waiting without an id'], told: false });
  });

  it('a state sent while the action waits arrives before its answer', async () => {
    fake.stepStates.service = 'on';
    await beats();
    start('tsk_order', async tools => {
      await tools.emit([{ type: 'step', label: '執行指令', step_id: other }]);
      const states: Promise<unknown>[] = [];
      await tools.requestAction(mail, undefined, undefined, { waiting: approvalId => {
        states.push(tools.emit([{ type: 'step_state', step_id: other, state: 'waiting', waiting_for: 'approval', approval_id: approvalId }]));
      } });
      await Promise.all(states);
    });
    await fake.waitFor(() => (fake.events.get('tsk_order')?.length ?? 0) === 3);
    expect(fake.events.get('tsk_order')?.at(-1)).toEqual({ type: 'step_state', step_id: other, state: 'waiting', waiting_for: 'approval',
      approval_id: card('tsk_order') });
    fake.decide('tsk_order', 'approve');
    await fake.waitFor(done('tsk_order'));
  });
});
