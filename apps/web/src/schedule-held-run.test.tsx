import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { TaskStatus } from '@brain-ripple/contracts/a2a';

import type { S5aApi, Schedule, ScheduleRun } from './s5a-api.ts';
import { heldRun, HeldRunNote, heldRunWords, isHourly } from './schedule-held-run.tsx';
import { openPage } from './test-page.ts';

const run = (id: string, part: Partial<ScheduleRun> = {}): ScheduleRun => ({
  id, schedule_id: 'sch_1', task_id: 'tsk_' + id, test: false, status: 'running', location: null, folded: 0,
  started_at: '2026-12-25T01:00:00.000Z', finished_at: null, ...part,
});
const tasks = (entries: Record<string, TaskStatus> = {}) => new Map(Object.entries(entries).map(([id, status]) => [id, { status }]));

test('only an hourly time counts as hourly', () => {
  expect(isHourly({ kind: 'cron', cron: '5 * * * *', timezone: 'Asia/Taipei' })).toBe(true);
  expect(isHourly({ kind: 'cron', cron: '5 9 * * *', timezone: 'Asia/Taipei' })).toBe(false);
  expect(isHourly({ kind: 'webhook' })).toBe(false);
});

test('the run that later firings were counted on is named, also below a newer test run', () => {
  const held = run('b', { folded: 3 });
  expect(heldRun([run('c', { test: true }), held, run('a', { status: 'succeeded' })], tasks({ tsk_b: 'awaiting_approval' }))).toBe(held);
  expect(heldRun([run('b')], tasks({ tsk_b: 'running' }))).toBeUndefined();
});

test('a run whose work has ended holds nothing back', () => {
  expect(heldRun([run('b', { folded: 3 })], tasks({ tsk_b: 'succeeded' }))).toBeUndefined();
  expect(heldRun([run('b', { folded: 3, status: 'failed' })], tasks())).toBeUndefined();
});

test('after the last run ended, the oldest one waiting for the computer is named', () => {
  const older = run('a', { folded: 2, status: 'waiting_owner' });
  const runs = [run('c', { status: 'succeeded' }), run('b', { folded: 1, status: 'waiting_owner' }), older];
  expect(heldRun(runs, tasks())).toBe(older);
});

test('what the work waits for is said by its own status first', () => {
  expect(heldRunWords(run('a'), { status: 'awaiting_approval' })).toBe('在等你核准');
  expect(heldRunWords(run('a'), { status: 'awaiting_decision' })).toBe('在等你決定');
  expect(heldRunWords(run('a', { status: 'queued' }), { status: 'waiting_quota' })).toBe('在等 AI 額度');
  expect(heldRunWords(run('a', { status: 'waiting_owner' }), undefined)).toBe('在等你的電腦上線');
  expect(heldRunWords(run('a', { status: 'queued' }), undefined)).toBe('還在排隊或等 AI 額度');
});

test('the note says how many firings were counted, and opens the work', () => {
  const note = (held: ScheduleRun) => renderToStaticMarkup(<HeldRunNote run={held} task={{ status: 'awaiting_approval' }} onOpen={() => undefined} />);
  expect(note(run('a', { folded: 3 }))).toContain('之後又觸發 3 次，都併進那一次，沒有另外開新的。');
  expect(note(run('a', { folded: 3 }))).toContain('打開這件工作');
  expect(note(run('a', { folded: 3, task_id: null }))).not.toContain('打開這件工作');
});

test('when the earlier runs cannot be read, the page says that it cannot tell', async () => {
  // React looks for a page when it loads, so it is loaded after openPage.
  vi.resetModules();
  const page = openPage('#/schedules');
  const { createRoot } = await import('react-dom/client');
  const { HeldRun } = await import('./schedule-held-run.tsx');
  const api = { scheduleRuns: () => Promise.reject(new Error('no answer')) } as unknown as S5aApi;
  // The newest run is a test run that has ended, so it alone names no run that is held back.
  const schedule = { id: 'sch_1', last_run: run('c', { test: true, status: 'succeeded' }) } as Schedule;
  const root = createRoot(page.root);
  try {
    root.render(<HeldRun schedule={schedule} api={api} tasks={tasks()} onNavigate={() => undefined} />);
    await vi.waitFor(() => { expect(page.shown()).toContain('讀不到之前的執行紀錄，沒辦法確認有沒有卡在哪一次。請重新整理再試。'); });
  } finally {
    root.unmount();
  }
});
