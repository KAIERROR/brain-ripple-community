import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { taskTimeline } from '@brain-ripple/contracts/a2a';
import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';

import { TaskTimelinePanel, TimelineList } from './task-timeline.tsx';
import type { TimelineNames } from './task-timeline.tsx';

const names: TimelineNames = {
  party: party => ({ usr_me: '你', agt_staff: '幕僚', agt_writer: '寫手', agt_after: '校對' } as Record<string, string>)[party.id] ?? '?',
  status: status => ({ succeeded: '完成', running: '執行中' } as Record<string, string>)[status] ?? status,
};
const at = '2026-12-06T09:00:00.000Z';
const timeline = taskTimeline.parse({
  task_id: 'tsk_writer',
  items: [
    { task_id: 'tsk_writer', hop: 2, from: { kind: 'agent', id: 'agt_staff' }, to: { kind: 'agent', id: 'agt_writer' },
      status: 'succeeded', created_at: at, finished_at: at, summary: '草稿寫好了。', current: true },
    { task_id: null, hop: 3, from: { kind: 'agent', id: 'agt_writer' }, to: { kind: 'hidden' },
      status: 'running', created_at: at, finished_at: null, summary: null, current: false },
  ],
});

test('each hop: who → whom, the time and status, the sentence; the task itself is marked', () => {
  const html = renderToStaticMarkup(<TimelineList timeline={timeline} names={names} />);
  expect(html).toContain('幕僚 → 寫手');
  expect(html).toContain('（這項工作）');
  expect(html).toContain('aria-current="true"');
  expect(html).toContain('完成');
  expect(html).toContain('「草稿寫好了。」');
  expect(html).toContain('class="hop-3"');
});

test('a hop whose output was removed reads 「已由管理員移除」, also in the middle of a sentence', () => {
  for (const summary of [taskRemovedLabel, '做完了：' + taskRemovedLabel]) {
    const html = renderToStaticMarkup(<TimelineList names={names} timeline={{ ...timeline, items: timeline.items.map(item => ({ ...item, summary })) }} />);
    expect(html).toContain('「' + summary.replace(taskRemovedLabel, messageRemovedLabel) + '」');
    expect(html).not.toContain(taskRemovedLabel);
  }
});

test('a hop to an Agent the reader cannot use: 「交給一位你看不到的 Agent」, no name and no sentence', () => {
  const html = renderToStaticMarkup(<TimelineList timeline={timeline} names={names} />);
  expect(html).toContain('寫手 交給一位你看不到的 Agent');
  expect(html).toContain('執行中');
  expect(html.match(/class="sentence"/g)).toHaveLength(1);
});

test('a hop handed on by another person reads 「一位成員」', () => {
  const html = renderToStaticMarkup(<TimelineList timeline={taskTimeline.parse({ task_id: 'tsk_x', items: [
    { task_id: 'tsk_x', hop: 1, from: { kind: 'member' }, to: { kind: 'agent', id: 'agt_writer' },
      status: 'running', created_at: at, finished_at: null, summary: null, current: true },
  ] })} names={names} />);
  expect(html).toContain('一位成員 → 寫手');
});

test('collapsed until opened: nothing is read before 派工經過 is opened', () => {
  let calls = 0;
  const html = renderToStaticMarkup(<TaskTimelinePanel api={{ taskTimeline: () => { calls += 1; return Promise.resolve(timeline); } }}
    taskId="tsk_writer" version="1" names={names} />);
  expect(html).toContain('<summary>派工經過</summary>');
  expect(html).not.toContain('task-timeline"');
  expect(calls).toBe(0);
});
