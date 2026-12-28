import { describe, expect, test } from 'vitest';

import { staffMessageRecord, staffPlanProposal, staffPlanRecord, staffRequestResult } from './a2a.ts';
import { bridgeTask, heartbeatRequest } from './bridge.ts';
import { serverEvent } from './realtime.ts';

const at = '2026-12-11T08:00:00.000Z';
const agentId = 'agt_writer';

describe('staffPlanProposal (AI-1)', () => {
  test('keeps only targets, level and summary; other fields are dropped', () => {
    const parsed = staffPlanProposal.parse({
      targets: [{ agentId, instructions: '整理這週的活動企劃', owner: 'usr_x', tools: ['bash'] }],
      level: 'A1', summary: '交給寫稿小幫手', owner: 'usr_x', tools: ['bash'],
    });
    expect(parsed).toEqual({ targets: [{ agentId, instructions: '整理這週的活動企劃' }], level: 'A1', summary: '交給寫稿小幫手' });
  });

  test('cuts long text to the limits instead of refusing it, never splitting a character', () => {
    const parsed = staffPlanProposal.parse({
      targets: [{ agentId, instructions: 'x'.repeat(7999) + '😀' + 'y' }], summary: 's'.repeat(300),
    });
    expect(parsed.targets[0]?.instructions).toBe('x'.repeat(7999));
    expect(parsed.summary).toBe('s'.repeat(200));
  });

  test('reads up to 15 targets: the server sends at most 5 and counts the rest', () => {
    const targets = Array.from({ length: 15 }, (_, index) => ({ agentId: 'agt_' + String(index), instructions: '做' }));
    expect(staffPlanProposal.parse({ targets }).targets).toEqual(targets);
  });

  test('refuses what is not a plan: no targets, more than 15, empty instructions, an id that is no agent, a level that is none', () => {
    const target = { agentId, instructions: '做' };
    for (const input of [
      {}, { targets: [] }, { targets: Array.from({ length: 16 }, () => target) }, { targets: [{ agentId, instructions: '   ' }] },
      { targets: [{ agentId: 'usr_x', instructions: '做' }] }, { targets: [target], level: 'A9' }, 'not json', null,
    ]) {
      expect(staffPlanProposal.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
  });
});

describe('plan record, routing, Bridge features', () => {
  const plan = {
    id: 'spl_1', request_id: 'req_1', status: 'fallback', items: [], level: null, summary: null,
    fallback_reason: 'offline', created_at: at, expires_at: at, decided_at: null, task_ids: [],
  };

  test('a plan record and its realtime event; never the candidates or the input', () => {
    expect(staffPlanRecord.parse({ ...plan, candidate_ids: [agentId], input: {} })).toEqual(plan);
    expect(serverEvent.parse({ type: 'staff_plan.updated', plan })).toEqual({ type: 'staff_plan.updated', plan });
    expect(staffPlanRecord.safeParse({ ...plan, fallback_reason: 'other' }).success).toBe(false);
    expect(staffPlanRecord.safeParse({ ...plan, id: 'pln_1' }).success).toBe(false);
  });

  test("routing 'planning' and a staff message's plan_id; older shapes still parse", () => {
    const message = { id: 'stm_1', owner_id: 'usr_1', role: 'user', body: 'hi', task_id: null, approval_id: null, created_at: at };
    expect(staffMessageRecord.parse({ ...message, plan_id: 'spl_1' }).plan_id).toBe('spl_1');
    expect(staffMessageRecord.parse(message).plan_id).toBeUndefined();
    expect(staffRequestResult.parse({ message, task: null, tasks: [], routing: 'planning' }).routing).toBe('planning');
  });

  test('a heartbeat announces only known features, at most 8; older Bridges send none', () => {
    const beat = { accounts: [], running_task_ids: [] };
    expect(heartbeatRequest.parse(beat).features).toBeUndefined();
    expect(heartbeatRequest.parse({ ...beat, features: ['staff_plan_v1'] }).features).toEqual(['staff_plan_v1']);
    expect(heartbeatRequest.parse({ ...beat, features: ['staff_plan_v1', 'change_drafts_v1'] }).features).toEqual(['staff_plan_v1', 'change_drafts_v1']);
    expect(heartbeatRequest.safeParse({ ...beat, features: ['tools_v1'] }).success).toBe(false);
    expect(heartbeatRequest.safeParse({ ...beat, features: Array.from({ length: 9 }, () => 'staff_plan_v1') }).success).toBe(false);
    expect(bridgeTask.shape.staff_plan.safeParse(false).success).toBe(false);
    expect(bridgeTask.shape.staff_plan.parse(true)).toBe(true);
  });
});
