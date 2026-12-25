import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { bridgeTask } from '@brain-ripple/contracts/bridge';
import type { z } from 'zod';

import { askableAgents, ownerAnswerMaxMs } from '../src/agent-part.ts';
import type { AgentSpeech, AgentSpeechResult } from '../src/agent-part.ts';
import { startBridge, type BridgeChangeDraftTools, type BridgeExecution, type BridgeKbTools, type BridgeTableTools, type RunningBridge } from '../src/bridge.ts';
import { defaultAccounts, parseAccounts } from '../src/scenario.ts';
import type { BridgeTask } from '../src/scenario.ts';
import { baseTask, startFakeService, type FakeService } from './fake-service.ts';

type Tools = Parameters<BridgeExecution>[1];
type Ended = Awaited<ReturnType<BridgeExecution>>;
const accounts = parseAccounts(defaultAccounts);
const mayAsk = { role: 'ask' as const, agents: [{ id: 'agt_other', name: '研發助理' }] };
const question: AgentSpeech = { type: 'agent_message', to_agent_ids: ['agt_other'], body: '規格定了嗎？', expects_reply: true };
const result = (text: string, status: Ended['status'] = 'succeeded'): Ended =>
  ({ status, text, summary: '', engine: 'claude', account: 'personal', model_used: 'sonnet' });

describe('Agents that ask each other', () => {
  let fake: FakeService;
  let bridge: RunningBridge;
  let lines: string[];

  function start(execute: BridgeExecution, extra: Partial<Parameters<typeof startBridge>[0]> = {}) {
    bridge = startBridge({ apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 50, log: line => { lines.push(line); }, execute, ...extra });
  }
  const done = (id: string) => () => fake.completions.has(id);
  const speech = (id: string) => (fake.events.get(id) ?? []).filter(event => event.type === 'agent_message' || event.type === 'agent_ask');
  /** Runs one task that asks `question` and keeps what the run was told. */
  async function ask(id: string, meanwhile?: () => Promise<void>, extra?: Parameters<typeof start>[1]) {
    const told: AgentSpeechResult[] = [];
    start(async (_task, tools) => {
      if (!tools.askAgents) throw new Error('no askAgents');
      told.push(await tools.askAgents(question));
      return result('問過了');
    }, extra);
    fake.push({ task_id: id, prompt: 'x', a2a: mayAsk });
    await meanwhile?.();
    await fake.waitFor(done(id));
    return told;
  }
  /** Runs one task that answers another Agent. */
  async function reply(id: string, ended: Ended, role: 'reply' | 'merged' = 'reply', meanwhile?: () => Promise<void>) {
    start(() => Promise.resolve(ended));
    fake.push({ task_id: id, prompt: 'x', a2a: { role } });
    await meanwhile?.();
    // Also over when the run broke off without a result: then the test says what is missing.
    await fake.waitFor(() => lines.includes(`${id}: done`));
  }
  /** Waits until the Bridge has said it is still on the task a few times: it is waiting for the owner. */
  async function waits(id: string) {
    await fake.waitFor(() => speech(id).length === 1);
    const seen = fake.heartbeats.length;
    await fake.waitFor(() => fake.completions.has(id)
      || fake.heartbeats.slice(seen).filter(beat => beat.body.running_task_ids.includes(id)).length >= 3);
    expect(fake.completions.has(id)).toBe(false);
  }

  beforeEach(async () => {
    lines = [];
    fake = await startFakeService();
  });
  afterEach(async () => {
    await bridge.stop();
    await fake.close();
    expect(fake.violations).toEqual([]);
  });

  describe('a question', () => {
    it('goes out as it is, and the run hears how many Agents it did not reach', async () => {
      fake.speech = [{ outcome: 'posted', message_id: 'msg_1', refused_count: 2 }];
      expect(await ask('tsk_sent')).toEqual([{ outcome: 'posted', refused: 2 }]);
      expect(speech('tsk_sent')).toEqual([question]);
    });

    it('an answer of the service itself comes back with it', async () => {
      const answer = {
        ask: 'ask_status' as const, work_item_id: 'wi_1', reply_message_id: 'msg_2', as_of: '2026-12-21T02:00:00.000Z', status: 'in_progress' as const,
      };
      fake.speech = [{ outcome: 'posted', message_id: 'msg_1', answer }];
      expect(await ask('tsk_answer')).toEqual([{ outcome: 'posted', refused: 0, answer }]);
    });

    for (const lost of ['drop', 503, 429, 500] as const) {
      it(`is not sent again when the answer is lost (${String(lost)})`, async () => {
        fake.speech = [lost];
        expect(await ask('tsk_lost')).toEqual([{ outcome: 'unsure' }]);
        expect(speech('tsk_lost')).toHaveLength(1);
      });
    }

    it('a task that ended meanwhile stops the run', async () => {
      fake.speech = [409];
      start(async (_task, tools) => {
        await tools.askAgents?.(question);
        return result('不該送出');
      });
      fake.push({ task_id: 'tsk_over', prompt: 'x', a2a: mayAsk });
      await fake.waitFor(() => speech('tsk_over').length === 1 && !bridge.runningTaskIds().includes('tsk_over'));
      expect(fake.completions.has('tsk_over')).toBe(false);
      expect(speech('tsk_over')).toHaveLength(1);
    });

    it('a refusal names the reason and does not wait', async () => {
      fake.speech = [{ outcome: 'denied', error_kind: 'not_accepting' }];
      expect(await ask('tsk_denied')).toEqual([{ outcome: 'denied', reason: 'not_accepting' }]);
    });

    const owner = [
      ['approve', '', { outcome: 'approved' }],
      ['revise', '不要寫客戶名稱', { outcome: 'rewrite', note: '不要寫客戶名稱' }],
      ['discard', '', { outcome: 'dropped' }],
    ] as const;
    for (const [option, note, told] of owner) {
      it(`waits for the owner's card before it says anything (${option})`, async () => {
        fake.speech = [{ outcome: 'confirm_card' }];
        expect(await ask('tsk_card', async () => {
          await waits('tsk_card');
          fake.answerDecision('tsk_card', { option_id: option, note });
        })).toEqual([told]);
        expect(speech('tsk_card')).toHaveLength(1);
      });
    }

    it('a card that ended without the owner counts as not agreed', async () => {
      fake.speech = [{ outcome: 'confirm_card' }];
      expect(await ask('tsk_ended', async () => {
        await waits('tsk_ended');
        fake.answerDecision('tsk_ended', { option_id: null, outcome: 'timeout_cancel' });
      })).toEqual([{ outcome: 'dropped' }]);
    });

    it('an owner who never answers does not hold the run for ever', async () => {
      fake.speech = [{ outcome: 'confirm_card' }];
      expect(await ask('tsk_silent', async () => {
        await fake.waitFor(done('tsk_silent'), 5_000).catch(() => undefined);
        expect(fake.completions.has('tsk_silent')).toBe(true);
      }, { ownerAnswerMs: 200 })).toEqual([{ outcome: 'dropped' }]);
      // The service ends the card after 24 hours. Until then it can still send the question, so the Bridge waits longer.
      expect(ownerAnswerMaxMs).toBeGreaterThan(24 * 60 * 60_000);
    });

    it('an answer to an earlier card of the task is not taken for this one', async () => {
      const told: AgentSpeechResult[] = [];
      let early = false;
      start(async (_task, tools) => {
        // Nothing waits for this one: it stays with the task until the next card.
        await fake.waitFor(() => early);
        const beats = fake.heartbeats.length;
        await fake.waitFor(() => fake.heartbeats.length >= beats + 3);
        if (tools.askAgents) told.push(await tools.askAgents(question));
        return result('問過了');
      }, { ownerAnswerMs: 400 });
      fake.speech = [{ outcome: 'confirm_card' }];
      fake.push({ task_id: 'tsk_stale', prompt: 'x', a2a: mayAsk });
      await fake.waitFor(() => bridge.runningTaskIds().includes('tsk_stale'));
      fake.answerDecision('tsk_stale', { option_id: 'approve' });
      early = true;
      await fake.waitFor(done('tsk_stale'));
      expect(told).toEqual([{ outcome: 'dropped' }]);
    });

    it('a stop while the owner has the card ends the task', async () => {
      fake.speech = [{ outcome: 'confirm_card' }];
      start(async (_task, tools) => {
        await tools.askAgents?.(question);
        return result('不該完成');
      });
      fake.push({ task_id: 'tsk_stop', prompt: 'x', a2a: mayAsk });
      await waits('tsk_stop');
      fake.cancel('tsk_stop');
      await fake.waitFor(done('tsk_stop'));
      expect(fake.completions.get('tsk_stop')?.body.status).toBe('stopped');
    });
  });

  describe('an answer to another Agent', () => {
    it('is the text of the finished run, sent before the task ends', async () => {
      await reply('tsk_reply', result('  規格昨天定了。\n'));
      expect(speech('tsk_reply')).toEqual([{ type: 'agent_message', to_agent_ids: [], body: '規格昨天定了。' }]);
      expect(fake.completions.get('tsk_reply')?.body).toMatchObject({ status: 'succeeded', text: '  規格昨天定了。\n' });
      expect(lines).toContain('tsk_reply: answer to another Agent: posted');
      expect(lines.join('\n')).not.toContain('規格昨天');
    });

    it('is sent whichever engine wrote it', async () => {
      await reply('tsk_codex', { ...result('規格昨天定了。'), engine: 'codex' });
      expect(speech('tsk_codex')).toHaveLength(1);
    });

    it('is cut to what the contract takes', async () => {
      await reply('tsk_long', result('長'.repeat(5000)));
      expect(speech('tsk_long').map(event => event.type === 'agent_message' && event.body)).toEqual(['長'.repeat(3999) + '…']);
    });

    for (const lost of ['drop', 503] as const) {
      it(`is not sent again when the answer of the service is lost (${String(lost)}); the text stays in the result`, async () => {
        fake.speech = [lost];
        await reply('tsk_unsure', result('規格昨天定了。'));
        expect(speech('tsk_unsure')).toHaveLength(1);
        expect(fake.completions.get('tsk_unsure')?.body).toMatchObject({ status: 'succeeded', text: '規格昨天定了。' });
      });
    }

    for (const status of ['failed', 'waiting_quota', 'cancelled'] as const) {
      it(`a run that ended as ${status} sends none of its text`, async () => {
        await reply('tsk_' + status, result('寫到一半', status));
        expect(speech('tsk_' + status)).toEqual([]);
      });
    }

    it('an empty text is not sent', async () => {
      await reply('tsk_empty', result('  \n'));
      expect(speech('tsk_empty')).toEqual([]);
    });

    it('the summary of the replies stays in the result: only the owner reads it', async () => {
      await reply('tsk_merged', result('兩邊都說好。'), 'merged');
      expect(speech('tsk_merged')).toEqual([]);
      expect(fake.completions.get('tsk_merged')?.body).toMatchObject({ status: 'succeeded', text: '兩邊都說好。' });
    });

    it('ordinary work sends nothing to other Agents', async () => {
      start(() => Promise.resolve(result('一般回覆')));
      fake.push({ task_id: 'tsk_plain', prompt: 'x' });
      fake.push({ task_id: 'tsk_asker', prompt: 'x', a2a: mayAsk });
      await fake.waitFor(() => fake.completions.has('tsk_plain') && fake.completions.has('tsk_asker'));
      expect([...speech('tsk_plain'), ...speech('tsk_asker')]).toEqual([]);
    });

    it('waits for the owner when the service shows the answer to them first, then ends', async () => {
      fake.speech = [{ outcome: 'confirm_card' }];
      await reply('tsk_shown', result('卡在報價。'), 'reply', async () => {
        await waits('tsk_shown');
        fake.answerDecision('tsk_shown', { option_id: 'approve' });
      });
      expect(speech('tsk_shown')).toHaveLength(1);
      expect(fake.completions.get('tsk_shown')?.body).toMatchObject({ status: 'succeeded', text: '卡在報價。' });
    });
  });

  describe('what such work gets', () => {
    const notCalled = () => Promise.reject(new Error('not called'));
    const drafts: BridgeChangeDraftTools = { people: notCalled, channels: notCalled, create: notCalled };

    /** What a run was given, when the service sends everything it can. */
    async function given(id: string, a2a: BridgeTask['a2a'], extra?: Parameters<typeof start>[1]) {
      const seen: { task: BridgeTask; tools: Tools; acted: boolean }[] = [];
      start(async (task, tools) => {
        const acted = await tools.requestAction({ type: 'action_request', level: 'A2', action: 'file.write', detail: 'x' });
        seen.push({ task, tools, acted });
        return result('');
      }, extra);
      fake.outcomes.action = 'allowed';
      fake.push({
        task_id: id, prompt: 'x', action_level: 'A2', stream: true, drive: true, local: true, conversation_id: 'agt_other',
        history: [{ role: 'user', text: '私訊' }], approved_actions: [{ approval_id: 'apr_old1', action: 'mail.send', detail: '寄出' }],
        dispatch_card: { id: 'dsp_1', version: 1 }, external_services: { web_search: true }, change_drafts: true, ...(a2a && { a2a }),
      });
      await fake.waitFor(done(id));
      const [run] = seen;
      if (!run) throw new Error('not run');
      return run;
    }

    for (const role of ['reply', 'merged'] as const) {
      it(`${role}: no tool that acts, asks or reaches the owner's other sources, also when the service sends one`, async () => {
        const { task, tools, acted } = await given('tsk_' + role, { role }, { changeDrafts: () => drafts });
        expect(acted).toBe(false);
        expect(fake.events.get('tsk_' + role)?.some(event => event.type === 'action_request') ?? false).toBe(false);
        expect(Object.keys(tools).sort()).toEqual(['emit', 'onDispatchUpdate', 'onInstruction', 'requestAction', 'signal']);
        expect(Object.keys(task).sort()).toEqual(['a2a', 'action_level', 'agent', 'allowed_accounts', 'context', 'data_level', 'prompt', 'task_id']);
        expect(task.action_level).toBe('A0');
      });
    }

    for (const role of ['reply', 'merged'] as const) {
      it(`${role}: knowledge and shared tables stay, at the level that only reads them`, async () => {
        const kb: BridgeKbTools = { list: notCalled, search: notCalled, read: notCalled };
        const tables: BridgeTableTools = { list: notCalled, query: notCalled, create: notCalled, insert: notCalled, update: notCalled };
        const { task, tools } = await given('tsk_read_' + role, { role }, { kb: () => kb, tables: () => tables });
        expect(Object.keys(tools).sort()).toEqual(['emit', 'kb', 'onDispatchUpdate', 'onInstruction', 'requestAction', 'signal', 'tables']);
        // Knowledge has no tool that writes; a table is written from A2 on (claude.ts, and the service again).
        expect(task.action_level).toBe('A0');
      });
    }

    it('other work keeps its tools, and none of them is the one that asks', async () => {
      const { task, tools, acted } = await given('tsk_other', undefined, { changeDrafts: () => drafts });
      expect(acted).toBe(true);
      expect(tools.requestDecision).toBeDefined();
      expect(tools.changeDrafts).toBeDefined();
      expect(tools.askAgents).toBeUndefined();
      expect(task.action_level).toBe('A2');
    });
  });
});

describe('which work may ask other Agents', () => {
  type Sent = Partial<z.input<typeof bridgeTask>>;
  const task = (extra: Sent = {}): BridgeTask =>
    bridgeTask.parse({ ...baseTask(), task_id: 'tsk_may', prompt: 'x', a2a: mayAsk, ...extra });

  it('work a person started in a channel gets the list of the service', () => {
    expect(askableAgents(task())).toEqual(mayAsk.agents);
    expect(askableAgents(task({ local: false, stream: false, history: [] }))).toEqual(mayAsk.agents);
    // This side does not go by a work item that has child work.
    expect(askableAgents(task({ dispatch_parent: { work_item_id: 'wi_1', version: 1 } }))).toEqual(mayAsk.agents);
  });

  it('without a list, or in a part that only answers, there is none', () => {
    for (const a2a of [undefined, { role: 'reply' }, { role: 'merged' }] as const) expect(askableAgents(task({ a2a }))).toBeUndefined();
  });

  const elsewhere = {
    'a private message': { stream: true },
    "the owner's own computer": { local: true },
    "the owner's Drive": { drive: true },
    'a change to prepare for a person': { change_drafts: true },
    'a private conversation': { conversation_id: 'agt_mine' },
    'earlier private messages': { history: [{ role: 'user', text: '私訊' }] },
    'a dispatch card': { dispatch_card: { id: 'dsp_1', version: 1 } },
    'a plan of the staff Agent': { staff_plan: true },
    'a private message whose first mark is off': { stream: false, local: true },
  } satisfies Record<string, Sent>;
  for (const [name, extra] of Object.entries(elsewhere)) {
    it(`work from elsewhere may not, even with a list: ${name}`, () => {
      expect(askableAgents(task(extra))).toBeUndefined();
    });
  }
});
