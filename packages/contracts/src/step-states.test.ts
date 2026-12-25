import { describe, expect, test } from 'vitest';

import { bridgeEvent, eventsRequest, heartbeatResponse, stepReason, stepState } from './bridge.ts';
import { shownStepState, stepReasonLabels, taskStreamEvent } from './dm.ts';

const id = 'stp_0123456789abcdef';
const at = '2026-12-06T08:00:00.000Z';

describe('what a Bridge may say about a step', () => {
  test('a state is codes and ids only: a label or any other text refuses it', () => {
    const state = { type: 'step_state', step_id: id, state: 'failed', reason: 'tool_error' };
    expect(bridgeEvent.parse(state)).toEqual(state);
    expect(bridgeEvent.parse({ type: 'step_state', step_id: id, state: 'waiting', waiting_for: 'approval', approval_id: 'apr_1' }))
      .toMatchObject({ waiting_for: 'approval', approval_id: 'apr_1' });
    for (const extra of [{ label: '讀取檔案' }, { text: 'x' }, { error: 'x' }, { detail: 'x' }, { path: '/tmp/x' }]) {
      expect(bridgeEvent.safeParse({ ...state, ...extra }).success, Object.keys(extra)[0]).toBe(false);
      expect(eventsRequest.safeParse({ events: [{ ...state, ...extra }] }).success).toBe(false);
    }
  });

  test('a state, a reason or a wait outside the fixed codes is refused', () => {
    expect(stepState.options).toEqual(['running', 'done', 'denied', 'failed', 'interrupted', 'waiting']);
    expect(stepReason.options).toEqual(['rejected', 'not_allowed', 'too_long', 'taken_over', 'tool_error']);
    for (const wrong of [{ state: 'ended' }, { state: 'failed', reason: 'admin_setting' }, { state: 'waiting', waiting_for: 'someone' }]) {
      expect(bridgeEvent.safeParse({ type: 'step_state', step_id: id, ...wrong }).success).toBe(false);
    }
  });

  test('a step id has one shape, so no text fits in it', () => {
    expect(bridgeEvent.parse({ type: 'step', label: '讀取檔案', step_id: id })).toMatchObject({ step_id: id });
    for (const wrong of ['', 'stp_', 'toolu_01', 'stp_0123456789ABCDEF', id + '0', '/tmp/' + id, id + '\n']) {
      expect(bridgeEvent.safeParse({ type: 'step', label: 'x', step_id: wrong }).success, JSON.stringify(wrong)).toBe(false);
      expect(bridgeEvent.safeParse({ type: 'step_state', step_id: wrong, state: 'done' }).success, JSON.stringify(wrong)).toBe(false);
    }
  });

  test('an older Bridge and an older service are still understood', () => {
    const step = { type: 'step', label: '讀取檔案' };
    expect(bridgeEvent.safeParse(step)).toEqual({ success: true, data: step });
    const answer = { cancel_task_ids: [], approvals: [] };
    expect(heartbeatResponse.safeParse(answer)).toEqual({ success: true, data: answer });
    expect(heartbeatResponse.parse({ cancel_task_ids: [], approvals: [], step_state_protocol: 1 }).step_state_protocol).toBe(1);
  });

  test('a no may say that the approval lapsed on its way, and an answer without it is as good as before', () => {
    const no = { task_id: 'tsk_1', decision: 'reject', approval_id: 'apr_1' };
    const read = (answer: object) => heartbeatResponse.parse({ cancel_task_ids: [], approvals: [answer] }).approvals;
    expect(read(no)).toEqual([no]);
    expect(read({ ...no, delivery_refused: true })).toEqual([{ ...no, delivery_refused: true }]);
    // What an older Bridge does with a field it does not know: it reads the answer without it.
    expect(read({ ...no, a_later_field: true })).toEqual([no]);
  });
});

describe('what the asker reads', () => {
  test('the catch-up page has the latest state on the step itself, and a step without one stays as it was', () => {
    const plain = { type: 'step', seq: 1, label: '讀取檔案', at };
    expect(taskStreamEvent.safeParse(plain)).toEqual({ success: true, data: plain });
    const waiting = { ...plain, step_id: id, state: 'waiting', waiting_for: 'approval', approval_id: 'apr_1', state_at: at, state_seq: 4 };
    expect(taskStreamEvent.parse(waiting)).toEqual(waiting);
  });

  test('a step is never shown as done unless its Bridge said so', () => {
    expect(shownStepState(undefined, 'succeeded')).toBeNull();
    expect(shownStepState(undefined, 'failed')).toBeNull();
    for (const state of ['running', 'waiting'] as const) {
      expect(shownStepState(state, 'running')).toBe(state);
      expect(shownStepState(state, 'succeeded')).toBeNull();
      expect(shownStepState(state, 'cancelled')).toBe('interrupted');
      expect(shownStepState(state, 'failed')).toBe('interrupted');
    }
    for (const state of ['done', 'denied', 'failed', 'interrupted'] as const) expect(shownStepState(state, 'cancelled')).toBe(state);
  });

  test('every reason has its sentence, and not_allowed blames no setting', () => {
    expect(Object.keys(stepReasonLabels).sort()).toEqual([...stepReason.options].sort());
    expect(stepReasonLabels.not_allowed).toBe('目前的權限或設定不允許這個動作。');
    expect(stepReasonLabels.tool_error).toBe('工具執行失敗，詳細訊息只留在執行工作的那台電腦。');
  });
});
