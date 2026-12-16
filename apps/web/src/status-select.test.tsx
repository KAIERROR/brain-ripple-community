import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { workItemTransitions } from '@brain-ripple/contracts/work-graph';
import type { WorkStatus } from '@brain-ripple/contracts/work-graph';

import { StatusSelect } from './status-select.tsx';

const names: Record<WorkStatus, string> = {
  open: '待接', in_progress: '進行中', waiting: '等待中', in_review: '待審', done: '完成', cancelled: '取消',
};

test('opens only the next states listed in the contract', () => {
  const open = renderToStaticMarkup(<StatusSelect id="wi_test" label="改狀態" options={workItemTransitions.open}
    names={names} onChange={() => { /* Rendering only. */ }} />);
  expect(open.match(/<option[^>]*value="[^"]*"/g)).toEqual([
    '<option value=""', '<option value="in_progress"', '<option value="cancelled"',
  ]);
  const closed = renderToStaticMarkup(<StatusSelect id="wi_test" label="改狀態" options={workItemTransitions.done}
    names={names} onChange={() => { /* Rendering only. */ }} />);
  expect(closed).not.toContain('<select');
});
