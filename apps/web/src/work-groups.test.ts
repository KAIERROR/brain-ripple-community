import { expect, test } from 'vitest';
import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';

import { agentWork, workGroup, workWaitingOnMe } from './work-groups.ts';
import type { WorkGroup } from './work-groups.ts';

const me = 'usr_me';
const agentId = 'agt_writer';
const now = Date.parse('2026-12-20T04:00:00.000Z');
const nobody: ReadonlySet<string> = new Set();
type Cards = Parameters<typeof workWaitingOnMe>[0];
const none: Cards = { approvals: [], kept: [], cards: [], raises: [], takeovers: [] };
const takeover = { task_id: 'tsk_1', state: 'waiting', expires_at: '2026-12-20T04:05:00.000Z' } as const;
const task = (id: string, extra: Partial<AgentTask> = {}, asker = me) => ({
  id, agent_id: agentId, status: 'running', created_at: '2026-12-20T01:00:00.000Z', updated_at: '2026-12-20T01:00:00.000Z',
  handoff: { chain: [{ kind: 'user', id: asker }, { kind: 'agent', id: agentId }] }, ...extra,
}) as unknown as AgentTask;
const ids = (tasks: readonly AgentTask[]) => tasks.map(item => item.id);

test('every status has its group when no card waits for me', () => {
  const groups: Record<TaskStatus, WorkGroup> = {
    queued: 'planned', waiting_bridge: 'planned', waiting_quota: 'planned', running: 'running', awaiting_approval: 'running',
    awaiting_decision: 'needs-me', on_hold: 'needs-me', succeeded: 'done', stopped: 'stopped', cancelled: 'stopped',
    failed: 'failed', blocked_policy: 'failed',
  };
  for (const [status, group] of Object.entries(groups)) {
    expect(workGroup({ id: 'tsk_1', status: status as TaskStatus }, nobody), status).toBe(group);
  }
});

test('running work with a card for me needs me, whichever kind of card it is', () => {
  const kinds: Record<string, Partial<Cards>> = {
    'an approval': { approvals: [{ task_id: 'tsk_1' }] },
    'a kept draft': { kept: [{ task_id: 'tsk_1' }] },
    'a decision': { cards: [{ task_id: 'tsk_1', status: 'pending' }] },
    'a raised limit': { raises: [{ task_id: 'tsk_1' }] },
    'a browser to take over': { takeovers: [takeover] },
  };
  for (const [kind, cards] of Object.entries(kinds)) {
    const waits = workWaitingOnMe({ ...none, ...cards }, now);
    expect(workGroup({ id: 'tsk_1', status: 'running' }, waits), kind).toBe('needs-me');
    expect(workGroup({ id: 'tsk_2', status: 'running' }, waits), kind).toBe('running');
  }
});

test('a card that is answered or out of time does not wait for me', () => {
  const waits = (cards: Partial<Cards>) => [...workWaitingOnMe({ ...none, ...cards }, now)];
  expect(waits({ cards: [{ task_id: 'tsk_1', status: 'answered' }] })).toEqual([]);
  expect(waits({ takeovers: [{ ...takeover, state: 'done' }] })).toEqual([]);
  expect(waits({ takeovers: [{ ...takeover, expires_at: '2026-12-20T03:59:59.000Z' }] })).toEqual([]);
});

test('finished work stays in its own group while its card is still there', () => {
  const waits = new Set(['tsk_1']);
  expect(workGroup({ id: 'tsk_1', status: 'failed' }, waits)).toBe('failed');
  expect(workGroup({ id: 'tsk_1', status: 'succeeded' }, waits)).toBe('done');
});

test('work that waits for an approval needs me only when the card is mine to answer', () => {
  expect(workGroup({ id: 'tsk_1', status: 'awaiting_approval' }, new Set(['tsk_1']))).toBe('needs-me');
  expect(workGroup({ id: 'tsk_1', status: 'awaiting_approval' }, nobody)).toBe('running');
});

test('the same work in two lists is there once, in its newest state', () => {
  const early = '2026-12-20T01:00:00.000Z';
  const late = '2026-12-20T02:00:00.000Z';
  const running = (updated_at: string) => task('tsk_1', { status: 'running', updated_at });
  const done = (updated_at: string) => task('tsk_1', { status: 'succeeded', updated_at });
  const status = (read: { open?: AgentTask[]; final?: AgentTask[] }, live: AgentTask[] = []) =>
    agentWork({ open: read.open ?? [], final: read.final ?? [] }, live, agentId, me).map(item => item.status);
  const waiting = task('tsk_1', { status: 'waiting_quota', updated_at: early });
  expect(status({ open: [waiting] }, [running(late)]), 'the live one is newer').toEqual(['running']);
  expect(status({ open: [running(late)] }, [waiting]), 'the one read is newer').toEqual(['running']);
  expect(status({ open: [running(early)] }, [done(early)]), 'the same time, the live one is finished').toEqual(['succeeded']);
  expect(status({ final: [done(early)] }, [running(early)]), 'the same time, the one read is finished').toEqual(['succeeded']);
  expect(status({ open: [running(late)], final: [done(late)] }), 'finished between the two reads').toEqual(['succeeded']);
});

test('a result that was taken away does not come back from an older copy', () => {
  const kept = task('tsk_1', { status: 'succeeded', result: 'the words that were removed' });
  const removed = task('tsk_1', { status: 'succeeded', result: null, output_removed: true });
  for (const [read, live] of [[kept, removed], [removed, kept]] as const) {
    expect(agentWork({ open: [], final: [read] }, [live], agentId, me)).toEqual([removed]);
  }
});

test('of the live list, only what I asked this Agent for', () => {
  const live = [task('tsk_mine'), task('tsk_other_agent', { agent_id: 'agt_other' }), task('tsk_other_asker', {}, 'usr_other')];
  expect(ids(agentWork({ open: [], final: [] }, live, agentId, me))).toEqual(['tsk_mine']);
});

test('the newest is first; of two from the same moment, always the same one', () => {
  const old = task('tsk_c', { created_at: '2026-12-19T01:00:00.000Z', updated_at: '2026-12-20T03:00:00.000Z' });
  const [a, b] = [task('tsk_a'), task('tsk_b')];
  for (const open of [[old, a, b], [b, a, old]]) expect(ids(agentWork({ open, final: [] }, [], agentId, me))).toEqual(['tsk_b', 'tsk_a', 'tsk_c']);
});
