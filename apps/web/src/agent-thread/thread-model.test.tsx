import { expect, test } from 'vitest';
import type { LevelRaise } from '@brain-ripple/contracts/dm';

import type { DataLevel } from '@brain-ripple/contracts/policy';

import {
  actionPromise, answeredIn,
  applyCatchUp, applyEvent, attachmentProblem, busyScreens, canDecideRaise, emptyLive, historyChars, historyLevels,
  historyTurns, isApprovalWord, offeredActionLevels, offeredDataLevels, queueOutcome, screenFor, stoppedLine,
} from './thread-model.ts';

test('each task status maps to one screen (A1–A6, decision, kept draft)', () => {
  expect(screenFor(undefined, false)).toBe('A1');
  expect(screenFor(undefined, true)).toBe('A3');
  expect(screenFor('queued', true)).toBe('A2');
  expect(screenFor('running', true)).toBe('A2');
  expect(screenFor('awaiting_approval', true)).toBe('A4');
  expect(screenFor('awaiting_decision', true)).toBe('decide');
  expect(screenFor('waiting_bridge', true)).toBe('A5-waiting');
  expect(screenFor('waiting_quota', true)).toBe('A5-waiting');
  expect(screenFor('failed', true)).toBe('A5-failed');
  expect(screenFor('blocked_policy', true)).toBe('blocked');
  expect(screenFor('on_hold', true)).toBe('held');
  expect(screenFor('stopped', true)).toBe('A6');
  expect(screenFor('cancelled', true)).toBe('A6');
  expect(screenFor('succeeded', true)).toBe('A3');
  expect([...busyScreens].sort()).toEqual(['A2', 'A4', 'A5-waiting', 'decide']);
});

test('「進階」 only lowers: action levels up to the automatic one, none when ask-only; data up to the automatic level', () => {
  expect(offeredActionLevels({ mode: 'assign', action_level: 'A1' })).toEqual(['A0', 'A1']);
  expect(offeredActionLevels({ mode: 'assign', action_level: 'A0' })).toEqual(['A0']);
  expect(offeredActionLevels({ mode: 'ask', action_level: 'A0' })).toEqual([]);
  expect(offeredDataLevels('internal')).toEqual(['public', 'internal']);
  expect(offeredDataLevels('public')).toEqual(['public']);
});

test('the line of the A3 limit says how far it goes, and promises no question', () => {
  expect(actionPromise('A3')).toBe('可能改動公司內部資料，也可能對外');
  expect(actionPromise('A3')).not.toMatch(/先問你|不可逆/);
});

test('attachments: empty and too large are refused before uploading; the type is the server\'s call', () => {
  expect(attachmentProblem({ size: 0 })).toBe('檔案是空的。');
  expect(attachmentProblem({ size: 11 * 1024 * 1024 })).toBe('檔案超過單檔上限。');
  expect(attachmentProblem({ size: 12 })).toBeNull();
});

test('stream events build the live state once each, in seq order, and the catch-up page fills gaps', () => {
  let state = applyEvent(new Map(), { type: 'task.step', task_id: 'tsk_1', seq: 2, label: '整理回答' });
  state = applyEvent(state, { type: 'task.step', task_id: 'tsk_1', seq: 1, label: '讀取你的問題' });
  state = applyEvent(state, { type: 'task.text_delta', task_id: 'tsk_1', seq: 3, text: '你好' });
  state = applyEvent(state, { type: 'task.text_delta', task_id: 'tsk_1', seq: 3, text: '你好' });
  expect(state.get('tsk_1')?.steps.map(step => step.label)).toEqual(['讀取你的問題', '整理回答']);
  expect(state.get('tsk_1')?.text).toBe('你好');
  state = applyCatchUp(state, 'tsk_1', [
    { type: 'text_delta', seq: 3, text: '你好', at: '2026-12-05T00:00:00Z' },
    { type: 'text_delta', seq: 4, text: '，世界', at: '2026-12-05T00:00:01Z' },
  ]);
  expect(state.get('tsk_1')?.text).toBe('你好，世界');
  const unrelated = applyEvent(state, { type: 'agent.status', agent_id: 'agt_1', status: 'busy' } as never);
  expect(unrelated).toBe(state);
  expect(emptyLive.steps).toEqual([]);
});

const stepAt = '2026-12-05T00:00:00Z';
const live = (seq: number, label = '搜尋網路') => ({ type: 'task.step' as const, task_id: 'tsk_1', seq, label, step_id: 'stp_0000000000000001' });
const turned = (seq: number, state: 'done' | 'failed') => ({
  type: 'task.step_state' as const, task_id: 'tsk_1', seq, step_id: 'stp_0000000000000001', state, at: stepAt,
});
const listed = (state: 'running' | 'done' | 'failed', state_seq: number) => ({
  type: 'step' as const, seq: 1, label: '搜尋網路', at: stepAt, step_id: 'stp_0000000000000001', state, state_at: stepAt, state_seq,
});
const states = (state: ReturnType<typeof applyEvent>) => state.get('tsk_1')?.steps.map(step => step.state);

test('a step that arrives live is going on when it has an id, and has no state without one', () => {
  const state = applyEvent(new Map(), live(1));
  expect(states(state)).toEqual(['running']);
  expect(states(applyEvent(state, { type: 'task.step', task_id: 'tsk_1', seq: 2, label: '整理回答' }))).toEqual(['running', undefined]);
});

test('a live step has the time it arrived, until the server says when it began', () => {
  const state = applyEvent(new Map(), live(1), '2026-12-05T00:00:09Z');
  expect(state.get('tsk_1')?.steps[0]?.at).toBe('2026-12-05T00:00:09Z');
  expect(applyCatchUp(state, 'tsk_1', [listed('running', 1)]).get('tsk_1')?.steps[0]?.at).toBe(stepAt);
});

test('an older state of a step that comes late does not replace the newer one', () => {
  const state = applyEvent(applyEvent(new Map(), live(1)), turned(3, 'failed'));
  expect(states(state)).toEqual(['failed']);
  expect(states(applyEvent(state, turned(2, 'done')))).toEqual(['failed']);
});

test('a state that comes before its step is there once the step comes', () => {
  const state = applyEvent(new Map(), turned(2, 'failed'));
  expect(states(state)).toEqual([]);
  expect(states(applyEvent(state, live(1)))).toEqual(['failed']);
});

test('pieces of the reply are joined in the order of their numbers, not of their arrival', () => {
  const piece = (seq: number, text: string) => ({ type: 'task.text_delta' as const, task_id: 'tsk_1', seq, text });
  const state = [piece(1, '一'), piece(3, '三'), piece(2, '二')].reduce<ReturnType<typeof applyEvent>>((found, event) => applyEvent(found, event), new Map());
  expect(state.get('tsk_1')?.text).toBe('一二三');
});

test('reading a step that is already there brings its newer state', () => {
  const state = applyEvent(new Map(), live(1));
  expect(states(applyCatchUp(state, 'tsk_1', [listed('failed', 2)]))).toEqual(['failed']);
});

test('a reading older than what came live does not turn the state of a step back', () => {
  const state = applyEvent(applyEvent(new Map(), live(1)), turned(2, 'failed'));
  expect(states(applyCatchUp(state, 'tsk_1', [listed('running', 1)]))).toEqual(['failed']);
});

test('level raise cards: updated in place, only the asker decides, never above A2', () => {
  const raise: LevelRaise = {
    id: 'lvr_1', task_id: 'tsk_1', agent_id: 'agt_1', origin_user_id: 'usr_me', from_level: 'A1', to_level: 'A2',
    abilities: ['在頻道發文'], reason: '要發到頻道', status: 'pending', decided_at: null, created_at: '2026-12-05T00:00:00Z',
  };
  let state = applyEvent(new Map(), { type: 'task.level_raise_requested', task_id: 'tsk_1', level_raise: raise });
  state = applyEvent(state, { type: 'task.level_raise_decided', task_id: 'tsk_1', level_raise: { ...raise, status: 'approved' } });
  expect(state.get('tsk_1')?.raises.map(item => item.status)).toEqual(['approved']);
  expect(canDecideRaise(raise, 'usr_me')).toBe(true);
  expect(canDecideRaise(raise, 'usr_other')).toBe(false);
  expect(canDecideRaise({ ...raise, status: 'expired' }, 'usr_me')).toBe(false);
  expect(canDecideRaise({ ...raise, to_level: 'A3' }, 'usr_me')).toBe(false);
});

test('queued text: sent after a finished turn, back to the box after a stop or a kept draft, kept while open', () => {
  expect(queueOutcome('succeeded')).toBe('send');
  expect(queueOutcome('failed')).toBe('send');
  expect(queueOutcome('cancelled')).toBe('restore');
  expect(queueOutcome('stopped')).toBe('restore');
  expect(queueOutcome('on_hold')).toBe('restore');
  expect(queueOutcome('running')).toBe('keep');
  expect(queueOutcome('awaiting_decision')).toBe('keep');
});

test('typing 「好」 is never an approval, and only a stop pressed here says the asker did it', () => {
  expect(isApprovalWord(' 好 ')).toBe(true);
  expect(isApprovalWord('OK')).toBe(true);
  expect(isApprovalWord('好，順便列出負責人')).toBe(false);
  expect(stoppedLine('cancelled', true, true, null)).toBe('你停止了這項工作。');
  expect(stoppedLine('cancelled', true, false, null)).toBe('你取消了這項工作。');
  expect(stoppedLine('stopped', false, true, 'other')).not.toContain('你');
  expect(stoppedLine('cancelled', false, false, null)).not.toContain('你');
});

test('work the computer ended says where it stopped and gives no cause; an emergency stop and a cancelled task keep their own sentence', () => {
  expect(stoppedLine('stopped', false, true, null)).toBe('這項工作在你電腦上停了，沒有做完。');
  expect(stoppedLine('stopped', false, true, null)).not.toContain('連線程式');
  expect(stoppedLine('stopped', false, true, 'other')).toBe('這項工作已被停止。');
  expect(stoppedLine('cancelled', false, true, null)).toBe('這項工作已取消。');
});

const turn = (handoff: DataLevel, now?: DataLevel, instructions = '問', result: string | null = null) => ({
  handoff: { data_level: handoff, task: { instructions } }, data_level: now, status: result === null ? 'queued' : 'succeeded', result,
}) as never;

test('after a 機密 message, the next one in the same conversation carries it, until 「＋ 新對話」', () => {
  const tasks = new Map([['t1', turn('internal')], ['t2', turn('confidential')], ['t3', turn('internal', 'confidential')], ['t4', turn('internal')]]);
  expect(historyLevels([{ task_id: 't1' }, { task_id: 't2' }], tasks, 'confidential')).toEqual(['confidential', 'internal']);
  expect(historyLevels([{ task_id: 't1' }, { task_id: 't3' }], tasks, 'confidential')).toEqual(['confidential', 'internal']);
  // A 「＋ 新對話」 message starts the context: what came before it is not carried.
  expect(historyLevels([{ task_id: 't2' }, { task_id: 't4', context_start: true }, { task_id: 't1' }], tasks, 'confidential'))
    .toEqual(['internal', 'internal']);
  // Above the conversation's limit (or a lower 「進階」 level) a turn stays out, as on the server.
  expect(historyLevels([{ task_id: 't2' }, { task_id: 't1' }], tasks, 'internal')).toEqual(['internal']);
  // A task this screen has not loaded is left out.
  expect(historyLevels([{ task_id: 'gone' }, { task_id: null }], tasks, 'confidential')).toEqual([]);
});

test('only the newest 20 turns, and no further back than 20,000 characters (the answer counts once it succeeded)', () => {
  const tasks = new Map<string, never>([['secret', turn('confidential')]]);
  const asked = [{ task_id: 'secret' }];
  for (let index = 0; index < historyTurns; index += 1) {
    tasks.set('t' + String(index), turn('internal'));
    asked.push({ task_id: 't' + String(index) });
  }
  expect(historyLevels(asked, tasks, 'confidential')).not.toContain('confidential');
  expect(historyLevels(asked, tasks, 'confidential')).toHaveLength(historyTurns);

  const long = new Map([['old', turn('confidential')], ['new', turn('internal', undefined, '問', 'x'.repeat(historyChars))]]);
  expect(historyLevels([{ task_id: 'old' }, { task_id: 'new' }], long, 'confidential')).toEqual([]);
  const shorter = new Map([['old', turn('confidential')], ['new', turn('internal', undefined, '問', 'x'.repeat(historyChars - 10))]]);
  expect(historyLevels([{ task_id: 'old' }, { task_id: 'new' }], shorter, 'confidential')).toEqual(['internal', 'confidential']);
});

test('a 補充指示 is the same task again, counted once, so it does not push an older turn out', () => {
  // A was 機密; B was sent at 內部 with a ~7,000-character answer and got two 補充指示 (user messages with B's task).
  const tasks = new Map([['A', turn('confidential')], ['B', turn('internal', undefined, '問', 'x'.repeat(7_000))]]);
  const asked = [{ task_id: 'A' }, { task_id: 'B' }, { task_id: 'B' }, { task_id: 'B' }];
  expect(historyLevels(asked, tasks, 'confidential')).toEqual(['internal', 'confidential']);
  // Nor does it take one of the 20 places.
  const many = new Map<string, never>([['old', turn('confidential')]]);
  const turns = [{ task_id: 'old' }];
  for (let index = 0; index < historyTurns - 1; index += 1) {
    many.set('t' + String(index), turn('internal'));
    turns.push({ task_id: 't' + String(index) }, { task_id: 't' + String(index) });
  }
  expect(historyLevels(turns, many, 'confidential')).toContain('confidential');
});

test('notices about the work in the Agent DM do not end its streamed text; only the answer does', () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 8, 10, 0, seconds)).toISOString();
  const staff = (seconds: number, approval: string | null = null) =>
    ({ role: 'staff' as const, task_id: 'tsk_1', approval_id: approval, created_at: at(seconds) });
  const received = staff(1);
  const cardLine = staff(5, 'apr_1');
  // Running with 「已收到」 and the A3 card line: still streaming.
  expect(answeredIn({ id: 'tsk_1', status: 'running', updated_at: at(5) }, [received, cardLine])).toBe(false);
  // Succeeded: the answer written with the final status ends it.
  expect(answeredIn({ id: 'tsk_1', status: 'succeeded', updated_at: at(9) }, [received, cardLine, staff(9)])).toBe(true);
  // Final, but its answer has not arrived yet: keep the streamed text until it does.
  expect(answeredIn({ id: 'tsk_1', status: 'succeeded', updated_at: at(9) }, [received, cardLine])).toBe(false);
  // Stopped without an answer (an emergency stop): the partial text stays.
  expect(answeredIn({ id: 'tsk_1', status: 'stopped', updated_at: at(9) }, [received])).toBe(false);
  // Another task's answer does not count.
  expect(answeredIn({ id: 'tsk_1', status: 'succeeded', updated_at: at(9) }, [{ ...staff(9), task_id: 'tsk_2' }])).toBe(false);
});
