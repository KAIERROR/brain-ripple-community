import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { installFakeDom } from '../agent-thread/fake-dom.ts';
import { TaskTimes } from './task-times.tsx';

const document = installFakeDom();
const { createRoot } = await import('react-dom/client');
const now = Date.parse('2026-12-28T18:00:00.000Z');
const before = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const times = { started_at: before(12), last_step_at: before(3) };
const show = (status: TaskStatus, fields: Pick<AgentTask, 'started_at' | 'last_step_at'> = times) =>
  renderToStaticMarkup(<TaskTimes task={{ status, ...fields }} />);
const words = (html: string) => html.replace(/<[^>]*>/gu, '');

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
afterEach(() => { vi.useRealTimers(); });

test.each(['running', 'waiting_bridge', 'waiting_quota'] as const)('shows both times while work is %s', (status) => {
  expect(words(show(status))).toBe('開始了 12 分鐘・上次回報步驟 3 分鐘前');
});

test.each(['awaiting_approval', 'awaiting_decision', 'on_hold'] as const)('shows only the start while work is %s', (status) => {
  expect(words(show(status))).toBe('開始了 12 分鐘');
});

test.each(['queued', 'succeeded', 'failed', 'cancelled', 'stopped', 'blocked_policy'] as const)('omits the time row while work is %s', (status) => {
  expect(show(status)).toBe('');
});

test('omits the row without a start time', () => {
  expect(show('running', { last_step_at: before(3) })).toBe('');
  expect(show('running', { started_at: null, last_step_at: before(3) })).toBe('');
});

test('says there is no step record when its time is missing', () => {
  expect(words(show('running', { started_at: before(12), last_step_at: null }))).toBe('開始了 12 分鐘・沒有步驟紀錄');
});

test.each([
  [-5, '不到 1 分鐘'], [59 / 60, '不到 1 分鐘'], [1, '1 分鐘'], [59, '59 分鐘'], [60, '1 小時'],
  [65, '1 小時 5 分鐘'], [1439, '23 小時 59 分鐘'], [1440, '1 天'], [2820, '1 天'], [4320, '3 天'],
] as const)('rounds elapsed time down for %s minutes', (minutes, expected) => {
  expect(words(show('awaiting_approval', { started_at: before(minutes) }))).toBe(`開始了 ${expected}`);
});

test('refreshes the elapsed time each minute without a new task', () => {
  const box = document.createElement('div');
  const root = createRoot(box as unknown as HTMLElement);
  try {
    act(() => { root.render(<TaskTimes task={{ status: 'running', ...times }} />); });
    expect(box.textContent).toBe('開始了 12 分鐘・上次回報步驟 3 分鐘前');
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(box.textContent).toBe('開始了 13 分鐘・上次回報步驟 4 分鐘前');
  } finally {
    act(() => { root.unmount(); });
  }
});

test('the time row is ordinary text', () => {
  expect(show('running')).not.toMatch(/role=|aria-live=/u);
});
