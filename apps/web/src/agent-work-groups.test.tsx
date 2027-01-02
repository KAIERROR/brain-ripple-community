// 「它幫我做的事」 on an Agent's page: what is asked for and when, what is listed where, and what it says when it cannot be
// read. On a fake DOM (agent-thread/fake-dom.ts) with FAKE data.
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import type { AgentTask } from '@brain-ripple/contracts/a2a';

import { button, installFakeDom, press } from './agent-thread/fake-dom.ts';
import type { FakeElement } from './agent-thread/fake-dom.ts';
import { AgentWorkGroups } from './agent-work-groups.tsx';
import type { Schedule } from './s5a-api.ts';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');

const me = 'usr_me';
const agentId = 'agt_writer';
const time = '2026-12-20T01:00:00.000Z';
const nothing = '目前沒有。';
type Props = Parameters<typeof AgentWorkGroups>[0];
type Which = 'open' | 'final' | 'schedules';
const lists: readonly Which[] = ['open', 'final', 'schedules'];
/** What each list says when it cannot be read. */
const problems: Record<Which, string> = { open: '目前的工作暫時讀不到。', final: '過去的工作暫時讀不到。', schedules: '固定工作暫時讀不到。' };

/** A task whose title is its id. */
const task = (id: string, status: AgentTask['status'] = 'running', extra: Partial<AgentTask> = {}) => ({
  id, agent_id: agentId, status, created_at: time, updated_at: time,
  handoff: { chain: [{ kind: 'user', id: me }, { kind: 'agent', id: agentId }], task: { title: id } }, ...extra,
}) as unknown as AgentTask;
const schedule = (id: string, extra: Partial<Schedule> = {}): Schedule => ({
  id, owner_id: me, agent_id: agentId, title: id, instructions: '假資料', trigger: { kind: 'webhook' }, completion: { kind: 'never' },
  action_level: 'A1', data_level: 'internal', enabled: true, disabled_reason: null, completed_at: null, next_run_at: null, last_run: null,
  has_webhook_token: true, created_at: time, updated_at: time, ...extra,
});

let close = () => { /* set by workPage */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; });

/** The page's part on screen, with each list answered as the test says; an answer can be changed before the next read. */
function workPage(first: { open?: AgentTask[]; final?: AgentTask[]; schedules?: Schedule[] } = {}) {
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  const answers = {
    open: () => Promise.resolve(first.open ?? []), final: () => Promise.resolve(first.final ?? []),
    schedules: () => Promise.resolve(first.schedules ?? []),
  };
  /** Every read, in the order it was sent. */
  const asked: Which[] = [];
  const api = {
    agentTasks: (agent: string, state: 'open' | 'final') => {
      expect(agent).toBe(agentId);
      asked.push(state);
      return answers[state]();
    },
  } as unknown as Props['agents']['api'];
  const schedulesApi = { schedules: () => { asked.push('schedules'); return answers.schedules(); } };
  const inbox: Props['inbox'] = { cards: [], kept: [], takeovers: [] };
  const show = async ({ live = [], resync = 0, approvals = [], ...props }: {
    live?: AgentTask[]; resync?: number; approvals?: Props['agents']['approvals']; inbox?: Props['inbox']; raises?: Props['raises'];
  } = {}) => {
    act(() => {
      root.render(<AgentWorkGroups agents={{ api, resync, approvals, tasks: new Map(live.map(item => [item.id, item])) }} agentId={agentId} me={me}
        inbox={inbox} raises={[]} {...props} schedulesApi={schedulesApi} card={item => <article key={item.id}>{item.handoff.task.title}</article>} />);
    });
    await settled();
  };
  return { box, answers, asked, show };
}
const settled = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 10); }); });
/** Each group on screen: its line, then its rows. */
const groups = (box: FakeElement) => box.all(node => node.tagName === 'DETAILS').map(group => [
  group.all(node => node.tagName === 'SUMMARY').map(node => node.textContent).join(),
  ...group.all(node => node.tagName === 'ARTICLE' || node.tagName === 'A').map(node => node.textContent)]);
const fails = <T,>(): Promise<T> => Promise.reject(new Error('假的失敗'));
const never = <T,>() => new Promise<T>(() => { /* no answer */ });

test('nothing asked for and no schedule: it says so once all three lists are read', async () => {
  const { box, show } = workPage();
  await show();
  expect(groups(box)).toEqual([]);
  expect(box.textContent).toBe('它幫我做的事' + nothing);
});

test('each task is in one group, also with two cards on it, and the groups come in the order of who acts next', async () => {
  const { box, show } = workPage({
    open: [task('決定', 'awaiting_decision'), task('在跑'), task('排隊', 'queued')],
    final: [task('做完', 'succeeded'), task('停了', 'cancelled'), task('沒成功', 'failed')], schedules: [schedule('每週整理')],
  });
  await show({
    approvals: [{ task_id: '決定' }] as Props['agents']['approvals'],
    inbox: { cards: [{ task_id: '決定', status: 'pending' }] as Props['inbox']['cards'], kept: [], takeovers: [] },
  });
  expect(groups(box)).toEqual([
    ['要你處理（1）', '決定'], ['執行中（1）', '在跑'], ['已排定（1）', '排隊'], ['完成（1）', '做完'], ['已停止（1）', '停了'], ['失敗（1）', '沒成功'],
    ['固定工作（1）', '每週整理收到 Webhook 時'],
  ]);
  const open = box.all(node => node.tagName === 'DETAILS' && node.hasAttribute('open'));
  expect(open.map(node => node.textContent.slice(0, 2))).toEqual(['要你', '執行', '已排']);
  expect(box.textContent).not.toContain(nothing);
  expect(box.textContent).toContain('完成、已停止、失敗只列最近的工作。');
});

test('only this Agent\'s work, and only the schedules I set for it', async () => {
  const { box, show } = workPage({
    open: [task('我的工作')],
    schedules: [schedule('我的排程'), schedule('別人設的', { owner_id: 'usr_other' }), schedule('別的 Agent 的', { agent_id: 'agt_other' })],
  });
  await show({ live: [task('別的 Agent 的工作', 'running', { agent_id: 'agt_other' })] });
  expect(groups(box)).toEqual([['執行中（1）', '我的工作'], ['固定工作（1）', '我的排程收到 Webhook 時']]);
});

test('a group lists five, and the rest after a press', async () => {
  const seven = Array.from({ length: 7 }, (_, index) => task('工作' + String(7 - index)));
  const { box, show } = workPage({ open: seven });
  await show();
  expect(groups(box)).toEqual([['執行中（7）', '工作7', '工作6', '工作5', '工作4', '工作3']]);
  act(() => { press(button(box, '再看 2 件')); });
  expect(groups(box)).toEqual([['執行中（7）', ...seven.map(item => item.id)]]);
  expect(box.all(node => node.tagName === 'BUTTON')).toEqual([]);
});

test('a list still being read is not an empty one: the page does not say there is nothing', async () => {
  for (const which of lists) {
    const { box, answers, asked, show } = workPage();
    answers[which] = never;
    await show();
    // The finished work is asked for after the unfinished work, so it has not been asked for yet in the first case.
    expect(asked.includes('final'), which).toBe(which !== 'open');
    expect(box.textContent, which).toBe('它幫我做的事');
    expect(box.all(node => node.getAttribute('role') === 'status').map(node => node.getAttribute('aria-label')), which)
      .toEqual({ open: ['正在讀取目前的工作', '正在讀取過去的工作'], final: ['正在讀取過去的工作'], schedules: ['正在讀取固定工作'] }[which]);
    act(() => { close(); });
    close = () => { /* closed */ };
  }
});

test('a list that cannot be read says so and can be asked for again: the page does not say there is nothing', async () => {
  for (const which of lists) {
    const { box, answers, asked, show } = workPage();
    const before = { ...answers };
    answers[which] = fails;
    await show();
    expect(box.textContent, which).toBe('它幫我做的事' + problems[which] + '再試一次');
    const times = asked.filter(item => item === which).length;
    Object.assign(answers, before);
    act(() => { press(button(box, '再試一次')); });
    await settled();
    expect(asked.filter(item => item === which), which).toHaveLength(times + 1);
    expect(box.textContent, which).toBe('它幫我做的事' + nothing);
    act(() => { close(); });
    close = () => { /* closed */ };
  }
});

test('after a reconnect all three lists are read again: what ended meanwhile is no longer listed as running', async () => {
  const { box, answers, asked, show } = workPage({ open: [task('月報')], schedules: [schedule('舊的')] });
  await show({ live: [task('月報')] });
  expect(groups(box)).toEqual([['執行中（1）', '月報'], ['固定工作（1）', '舊的收到 Webhook 時']]);
  expect([...asked].sort()).toEqual(['final', 'open', 'schedules']);
  answers.open = () => Promise.resolve([]);
  answers.final = () => Promise.resolve([task('月報', 'succeeded')]);
  answers.schedules = () => Promise.resolve([schedule('新的')]);
  await show({ resync: 1 });
  expect(groups(box)).toEqual([['完成（1）', '月報'], ['固定工作（1）', '新的收到 Webhook 時']]);
  expect([...asked].sort()).toEqual(['final', 'final', 'open', 'open', 'schedules', 'schedules']);
});

test('a later read that fails keeps the rows of the last one and says that it could not be read', async () => {
  const full = { open: [task('在跑')], final: [task('做完', 'succeeded')], schedules: [schedule('每週整理')] };
  for (const which of lists) {
    const { box, answers, show } = workPage(full);
    await show();
    const before = groups(box);
    expect(before, which).toHaveLength(3);
    answers[which] = fails;
    await show({ resync: 1 });
    expect(groups(box), which).toEqual(before);
    expect(box.textContent, which).toContain(problems[which]);
    act(() => { close(); });
    close = () => { /* closed */ };
  }
});

test('the finished work is asked for only when the unfinished work has answered, also when that failed', async () => {
  for (const outcome of ['read', 'failed'] as const) {
    const { answers, asked, show } = workPage();
    let answer = () => { /* set below */ };
    answers.open = () => new Promise((resolve, reject) => {
      answer = () => { if (outcome === 'read') resolve([]); else reject(new Error('假的失敗')); };
    });
    await show();
    expect(asked, outcome).not.toContain('final');
    act(() => { answer(); });
    await settled();
    expect(asked.filter(item => item === 'final'), outcome).toHaveLength(1);
    act(() => { close(); });
    close = () => { /* closed */ };
  }
});

test('asking again for the unfinished work also brings what ended since the finished work was read', async () => {
  const { box, answers, show } = workPage();
  answers.open = fails;
  await show();
  expect(groups(box)).toEqual([]);
  answers.open = () => Promise.resolve([]);
  answers.final = () => Promise.resolve([task('剛做完', 'succeeded')]);
  act(() => { press(button(box, '再試一次')); });
  await settled();
  expect(groups(box)).toEqual([['完成（1）', '剛做完']]);
});

test('a schedule says when it runs next, what starts it, or that it is off and why', async () => {
  const cron = { kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' } as const;
  const { box, show } = workPage({ schedules: [
    schedule('g', { trigger: cron, next_run_at: '2026-12-21T01:00:00.000Z' }), schedule('f', { trigger: cron }),
    schedule('e', { trigger: { kind: 'event', event: 'task.succeeded' } }),
    schedule('d', { trigger: { kind: 'condition', condition: 'work_item.done', object_id: 'wki_1', every_minutes: 15 } }),
    schedule('c', { enabled: false, disabled_reason: 'by_person' }), schedule('b', { trigger: cron, enabled: false, disabled_reason: 'emergency_stop' }),
  ] });
  await show();
  act(() => { press(button(box, '再看 1 件')); });
  const [, ...rows] = groups(box)[0] ?? [];
  expect(rows[0]).toMatch(/^g下次 .*12\/21/);
  expect(rows.slice(1)).toEqual(['f每週一 09:00', 'eAgent 工作完成時', 'd指定的工作項完成時', 'c已關閉', 'b已關閉：按停止時暫停，需要你按恢復']);
});

test('hourly and monthly schedules without a next time say when they run, in their own time zone', async () => {
  const cron = (rule: string, timezone = 'Asia/Taipei') => ({ kind: 'cron', cron: rule, timezone }) as const;
  const { box, show } = workPage({ schedules: [
    schedule('c', { trigger: cron('5 * * * *') }), schedule('b', { trigger: cron('15 8 28 * *') }),
    schedule('a', { trigger: cron('0 9 * * *', 'America/New_York') }),
  ] });
  await show();
  const [, ...rows] = groups(box)[0] ?? [];
  expect(rows).toEqual(['c每小時的第 5 分', 'b每月 28 日 08:15', 'a每天 09:00（America/New_York 時間）']);
});
