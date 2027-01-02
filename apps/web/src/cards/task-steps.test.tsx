// 「展開步驟」 on a task card: the steps are read to the end, page by page, and read on from there later. FAKE data, no server.
import type { AgentTask } from '@brain-ripple/contracts/a2a';
import { dmApiPaths } from '@brain-ripple/contracts/dm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { S5aApi, TaskStepsRead } from '../s5a-api.ts';
import { openPage } from '../test-page.ts';

// React looks for a page when it loads, so the test with a page loads it after openPage.
beforeEach(() => { vi.resetModules(); });
let close: (() => void) | undefined;
// The page and the server stay until the next test puts its own in place: React may still finish work for the closed one.
afterEach(() => { close?.(); close = undefined; });

/** A page as the server gives it: the steps with these numbers, and whether more come after them. */
const steps = (numbers: number[], has_more: boolean) => Response.json({
  items: numbers.map(seq => ({ type: 'step', seq, label: `步驟〔${String(seq)}〕`, at: '2026-12-27T00:00:00.000Z' })), has_more,
});

/** The server gives these answers one by one. The addresses that were read, in order. */
function serve(...answers: Response[]) {
  const read: string[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string) => {
    read.push(path);
    const answer = answers.shift();
    return answer ? Promise.resolve(answer) : Promise.reject(new Error(`no answer for ${path}`));
  }));
  return read;
}
/** The server keeps every answer until the test gives it, the oldest question first. */
function keep() {
  const read: string[] = [];
  const waiting: ((answer: Response) => void)[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string) => {
    read.push(path);
    return new Promise<Response>(resolve => { waiting.push(resolve); });
  }));
  return { read, waiting };
}
const from = (after: number, task = 'tsk_1') => `${dmApiPaths.events(task)}?after=${String(after)}&limit=500`;
const broken = () => Response.json({ error: { code: 'INTERNAL', message: 'FAKE', retryable: false } }, { status: 500 });
const nothing = (): TaskStepsRead => ({ after: 0, steps: [] });
const numbers = (read: TaskStepsRead) => read.steps.map(step => step.seq);
const always = () => true;

/** The card of my task with its steps opened. `show` gives the card the task as it is later. */
async function openCard(other?: Pick<S5aApi, 'taskSteps'>) {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { httpS5aApi, S5aContext } = await import('../s5a-api.ts');
  const { TaskSteps } = await import('./task-progress.tsx');
  const api = { ...httpS5aApi, ...other };
  const root = createRoot(page.root);
  close = () => { root.unmount(); };
  const show = (later: Partial<AgentTask> = {}) => {
    const first = { id: 'tsk_1', progress: 'FAKE 1', status: 'running', handoff: { origin_user_id: 'usr_me' } };
    const task = { ...first, ...later } as unknown as AgentTask;
    root.render(<S5aContext value={{ api, me: 'usr_me' }}><TaskSteps task={task} /></S5aContext>);
  };
  show();
  await vi.waitFor(() => { page.press('展開步驟'); });
  return { page, show, leave: () => { root.render(null); } };
}


test('the steps of a task are read to the end, each page after the last number of the one before', async () => {
  const asked = serve(steps([1, 2, 5], true), steps([6, 9], true), steps([12], false));
  const { httpS5aApi } = await import('../s5a-api.ts');
  const read = nothing();
  await httpS5aApi.taskSteps('tsk_1', read, always);
  expect(numbers(read)).toEqual([1, 2, 5, 6, 9, 12]);
  expect(asked).toEqual([from(0), from(5), from(9)]);
});

test('a page without a later number ends the reading, also when it says that more comes', async () => {
  const { httpS5aApi } = await import('../s5a-api.ts');
  for (const again of [[], [1, 2]]) {
    const asked = serve(steps([1, 2], true), steps(again, true), steps([3], false));
    const read = nothing();
    await httpS5aApi.taskSteps('tsk_1', read, always);
    expect(numbers(read)).toEqual([1, 2]);
    expect(asked).toEqual([from(0), from(2)]);
  }
});

test('the reading stops before the next page when nobody wants it, and goes on there the next time', async () => {
  const asked = serve(steps([1, 2], true), steps([5], false));
  const { httpS5aApi } = await import('../s5a-api.ts');
  const read = nothing();
  let looks = 0;
  await httpS5aApi.taskSteps('tsk_1', read, () => { looks += 1; return looks === 1; });
  expect(asked).toEqual([from(0)]);
  expect(numbers(read)).toEqual([1, 2]);
  await httpS5aApi.taskSteps('tsk_1', read, always);
  expect(asked).toEqual([from(0), from(2)]);
  expect(numbers(read)).toEqual([1, 2, 5]);
});

test('two readings of the same steps at the same time give each step once', async () => {
  const asked = serve(steps([1, 2], false), steps([1, 2, 5], false));
  const { httpS5aApi } = await import('../s5a-api.ts');
  const read = nothing();
  await Promise.all([httpS5aApi.taskSteps('tsk_1', read, always), httpS5aApi.taskSteps('tsk_1', read, always)]);
  expect(asked).toEqual([from(0), from(0)]);
  expect(numbers(read)).toEqual([1, 2, 5]);
});

test('a reading that comes back late does not turn a further one back', async () => {
  const { read: asked, waiting } = keep();
  const { httpS5aApi } = await import('../s5a-api.ts');
  const read = nothing();
  const late = httpS5aApi.taskSteps('tsk_1', read, always);
  const further = httpS5aApi.taskSteps('tsk_1', read, always);
  await vi.waitFor(() => { expect(asked).toEqual([from(0), from(0)]); });
  waiting[1]?.(steps([1, 2, 5], false));
  await further;
  waiting[0]?.(steps([1, 2], false));
  await late;
  expect(read.after).toBe(5);
  expect(numbers(read)).toEqual([1, 2, 5]);
});

test('when a later page cannot be read, the card says so and shows none of the steps', async () => {
  const asked = serve(steps([1, 2], true), broken());
  const { page } = await openCard();
  await vi.waitFor(() => { expect(page.shown()).not.toContain('正在讀取步驟…'); expect(asked).toEqual([from(0), from(2)]); });
  expect(page.shown()).toContain('步驟暫時讀不到。');
  expect(page.shown()).not.toContain('步驟〔1〕');
});

test('after a page that could not be read, the card goes on from the last step it has and shows them all', async () => {
  const asked = serve(steps([1, 2], true), broken(), steps([5], false));
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(page.shown()).toContain('步驟暫時讀不到。'); });
  show({ progress: 'FAKE 2' });
  await vi.waitFor(() => { expect(page.shown()).toContain('步驟〔5〕'); });
  expect(page.shown()).toContain('步驟〔1〕');
  expect(asked).toEqual([from(0), from(2), from(2)]);
});

test('when the task moves on, the card reads only what comes after the last step', async () => {
  const asked = serve(steps([1, 2], false), steps([5], false));
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(page.shown()).toContain('步驟〔2〕'); });
  show({ progress: 'FAKE 2' });
  await vi.waitFor(() => { expect(asked).toHaveLength(2); });
  expect(asked).toEqual([from(0), from(2)]);
  await vi.waitFor(() => { expect(page.shown()).toContain('步驟〔5〕'); });
  expect(page.shown()).toContain('步驟〔1〕');
});

test('a reading is no longer wanted when the steps are closed, read again or gone', async () => {
  const wanted: (() => boolean)[] = [];
  const { page, show, leave } = await openCard({
    taskSteps: (_task, _read, still) => { wanted.push(still); return new Promise(() => undefined); },
  });
  const now = () => wanted.map(still => still());
  await vi.waitFor(() => { expect(now()).toEqual([true]); });
  page.press('收起步驟');
  await vi.waitFor(() => { expect(now()).toEqual([false]); });
  page.press('展開步驟');
  await vi.waitFor(() => { expect(now()).toEqual([false, true]); });
  show({ progress: 'FAKE 2' });
  await vi.waitFor(() => { expect(now()).toEqual([false, false, true]); });
  leave();
  await vi.waitFor(() => { expect(now()).toEqual([false, false, false]); });
});

test('another task in the same place starts from its own first step', async () => {
  const asked = serve(steps([1, 2], false), steps([7], false));
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(page.shown()).toContain('步驟〔2〕'); });
  show({ id: 'tsk_2' });
  await vi.waitFor(() => { expect(asked).toHaveLength(2); });
  expect(asked).toEqual([from(0), from(0, 'tsk_2')]);
  await vi.waitFor(() => { expect(page.shown()).toContain('步驟〔7〕'); });
  expect(page.shown()).not.toContain('步驟〔2〕');
});

test('after the output of a task was removed, the list of its steps is empty', async () => {
  const asked = serve(steps([1, 2], false), steps([], false));
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(page.shown()).toContain('步驟〔2〕'); });
  show({ progress: '', output_removed: true });
  await vi.waitFor(() => { expect(page.shown()).toContain('還沒有步驟。'); });
  expect(page.shown()).not.toContain('步驟〔');
  expect(asked).toEqual([from(0), from(0)]);
});

test('the removed steps are off the page before the list is read again', async () => {
  const { read: asked, waiting } = keep();
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(asked).toHaveLength(1); });
  waiting[0]?.(steps([1, 2], false));
  await vi.waitFor(() => { expect(page.shown()).toContain('步驟〔2〕'); });
  show({ progress: '', output_removed: true });
  await vi.waitFor(() => { expect(asked).toHaveLength(2); });
  expect(page.shown()).not.toContain('步驟〔');
  expect(page.shown()).toContain('正在讀取步驟…');
});

test('a page still on its way when the output is removed is not taken', async () => {
  const { read: asked, waiting } = keep();
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(asked).toHaveLength(1); });
  show({ progress: '', output_removed: true });
  await vi.waitFor(() => { expect(asked).toHaveLength(2); });
  const late = steps([1, 2], false);
  waiting[0]?.(late);
  await vi.waitFor(() => { expect(late.bodyUsed).toBe(true); });
  waiting[1]?.(steps([], false));
  await vi.waitFor(() => { expect(page.shown()).not.toContain('正在讀取步驟…'); });
  expect(page.shown()).toContain('還沒有步驟。');
  expect(page.shown()).not.toContain('步驟〔');
});

/** One page with a single step that stands like this. */
const one = (state: string, label = '搜尋網路') => Response.json({
  items: [{ type: 'step', seq: 3, label, at: '2026-12-27T00:00:00.000Z', step_id: 'stp_0000000000000003', state, state_seq: 4 }], has_more: false,
});

test('the card says of a step how it stands', async () => {
  serve(one('failed'));
  const { page } = await openCard();
  await vi.waitFor(() => { expect(page.root.textContent).toContain('搜尋網路'); });
  expect(page.root.textContent).toContain('✕搜尋網路失敗');
});

test('a step that was going on is read again when the task moves on, and is shown as it ended', async () => {
  const asked = serve(one('running'), one('failed'));
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(page.root.textContent).toContain('搜尋網路進行中'); });
  show({ progress: 'FAKE 2' });
  await vi.waitFor(() => { expect(asked).toEqual([from(0), from(2)]); expect(page.root.textContent).toContain('搜尋網路失敗'); });
  expect(page.root.textContent).not.toContain('進行中');
});

test('a step that was waiting is read again when the task moves on, and is shown as it ended', async () => {
  const asked = serve(one('waiting'), one('denied'));
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(page.root.textContent).toContain('搜尋網路等待中'); });
  show({ progress: 'FAKE 2' });
  await vi.waitFor(() => { expect(asked).toEqual([from(0), from(2)]); expect(page.root.textContent).toContain('搜尋網路被拒絕'); });
});

test('the steps on the card stay when they cannot be read again', async () => {
  serve(steps([1, 2], false), broken());
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(page.root.textContent).toContain('步驟〔2〕'); });
  show({ progress: 'FAKE 2' });
  await vi.waitFor(() => { expect(page.root.textContent).toContain('步驟暫時讀不到。'); });
  expect(page.root.textContent).toContain('步驟〔2〕');
});

test('「重試」 on the card reads the steps that could not be read', async () => {
  const asked = serve(steps([1, 2], false), broken(), steps([5], false));
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(page.root.textContent).toContain('步驟〔2〕'); });
  show({ progress: 'FAKE 2' });
  await vi.waitFor(() => { expect(page.root.textContent).toContain('步驟暫時讀不到。'); });
  page.press('重試');
  await vi.waitFor(() => { expect(asked).toHaveLength(3); expect(page.root.textContent).toContain('步驟〔5〕'); });
  expect(page.root.textContent).not.toContain('步驟暫時讀不到。');
});

test('on the card, a step that never said how it ended is no longer going on once the work is over', async () => {
  serve(one('running'), one('running'), one('running'));
  const { page, show } = await openCard();
  await vi.waitFor(() => { expect(page.root.textContent).toContain('搜尋網路進行中'); });
  show({ status: 'failed' });
  await vi.waitFor(() => { expect(page.root.textContent).toContain('搜尋網路被中斷'); });
  show({ status: 'succeeded' });
  await vi.waitFor(() => { expect(page.root.textContent).toContain('·搜尋網路'); });
  expect(page.root.textContent).not.toContain('被中斷');
});
