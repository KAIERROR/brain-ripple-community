import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';

import { ApiFailure } from './api.ts';
import type { AgentTask } from './agents-api.ts';
import { mergeRead, rereadRunning, runningReadMs } from './use-agents.ts';

const task = (over: Partial<AgentTask> = {}) => ({
  id: 'tsk_1', status: 'running', updated_at: '2026-12-17T01:00:00.000Z', computer_use_possible: false,
  handoff: { task: { title: '整理訪談（假資料）', instructions: '整理訪談（假資料）' } }, ...over,
}) as AgentTask;
const mapOf = (item: AgentTask) => new Map([[item.id, item]]);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test('running work is read again every few seconds until it is stopped, so a mark that came without an event shows', async () => {
  const tasks = vi.fn(() => Promise.resolve([task({ computer_use_possible: true })]));
  let shown = mapOf(task());
  const stop = rereadRunning(tasks, read => { shown = mergeRead(shown, read); }, vi.fn(), { hidden: () => false });
  expect(tasks).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(runningReadMs);
  expect(shown.get('tsk_1')?.computer_use_possible).toBe(true);
  await vi.advanceTimersByTimeAsync(runningReadMs);
  expect(tasks).toHaveBeenCalledTimes(2);
  stop();
  await vi.advanceTimersByTimeAsync(runningReadMs * 3);
  expect(tasks).toHaveBeenCalledTimes(2);
});

test('a read that fails is tried again at the next turn; only a session that ended is told', async () => {
  const ended = vi.fn(), read = vi.fn();
  const answers = [() => Promise.reject(new ApiFailure(503)), () => Promise.resolve([task()]), () => Promise.reject(new ApiFailure(401))];
  const stop = rereadRunning(() => (answers.shift() ?? (() => Promise.resolve([])))(), read, ended, { hidden: () => false });
  await vi.advanceTimersByTimeAsync(runningReadMs);
  expect(read).not.toHaveBeenCalled();
  expect(ended).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(runningReadMs);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(runningReadMs);
  expect(ended).toHaveBeenCalledTimes(1);
  stop();
});

test('what was read never moves a task back, and the same answer changes nothing', () => {
  const current = mapOf(task({ computer_use_possible: true }));
  expect(mergeRead(current, [task({ computer_use_possible: true })])).toBe(current);
  expect(mergeRead(current, [task()]).get('tsk_1')?.computer_use_possible).toBe(false);
  const stopped = mapOf(task({ status: 'stopped', updated_at: '2026-12-17T01:00:05.000Z' }));
  expect(mergeRead(stopped, [task({ computer_use_possible: true })]).get('tsk_1')?.status).toBe('stopped');
  const waiting = mapOf(task({ status: 'awaiting_approval', updated_at: '2026-12-17T01:00:05.000Z' }));
  expect(mergeRead(waiting, [task({ computer_use_possible: true })]).get('tsk_1')?.status).toBe('awaiting_approval');
});

test('work whose output was removed reads the same each time, so a repeated read changes nothing', () => {
  const removed = task({ summary: taskRemovedLabel });
  const current = mergeRead(mapOf(task()), [removed]);
  expect(current.get('tsk_1')?.summary).toBe(messageRemovedLabel);
  expect(mergeRead(current, [removed])).toBe(current);
});
