import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { AgentTask } from '@brain-ripple/contracts/a2a';
import { afterRead, shortTitle, staffToday, StaffTodayView } from './staff-today.tsx';

const me = 'usr_me';
const staff = 'agt_staff';
const now = new Date(2026, 11, 10, 15, 0);
const todayAt = (hour: number) => new Date(2026, 11, 10, hour, 0).toISOString();

/** No card waits for my answer. */
const noCard: ReadonlySet<string> = new Set();

let serial = 0;
function task(extra: { status?: AgentTask['status']; created_at?: string; title?: string; agent_id?: string; hop?: number;
  chain?: AgentTask['handoff']['chain']; parent_task_id?: string | null; entry?: AgentTask['handoff']['entry']; origin?: string } = {}) {
  serial += 1;
  const agentId = extra.agent_id ?? 'agt_pm';
  return {
    id: `tsk_${String(serial)}`, status: extra.status ?? 'running', agent_id: agentId, request_id: 'req_1',
    created_at: extra.created_at ?? todayAt(9), updated_at: extra.created_at ?? todayAt(9),
    summary: '產出：機密的結果內文', result: '機密的結果內文',
    handoff: {
      origin_user_id: extra.origin ?? me, hop: extra.hop ?? 2, entry: extra.entry, parent_task_id: extra.parent_task_id ?? null,
      chain: extra.chain ?? [{ kind: 'user', id: me }, { kind: 'agent', id: staff }, { kind: 'agent', id: agentId }],
      task: { title: extra.title ?? '整理週報', instructions: '請讀完客戶合約第三條的內文再摘要', expected_output: '' },
    },
  } as unknown as AgentTask;
}

test('counts what my 幕僚 handed on today: dispatched, done, and waiting on me', () => {
  const approval = task({ status: 'awaiting_approval' });
  const tasks = [
    task({ status: 'succeeded' }), task({ status: 'succeeded' }), approval,
    task({ status: 'awaiting_decision' }), task({ status: 'on_hold' }), task({ status: 'failed' }),
  ];
  const result = staffToday(tasks, me, staff, now, new Set([approval.id]));
  expect(result.dispatched).toHaveLength(6);
  expect(result.done).toBe(2);
  expect(result.needsMe.size).toBe(3);
});

test('leaves out yesterday, my own Agent DMs, the 幕僚 answering itself, handed-on sub-tasks and other people', () => {
  const tasks = [
    task({ created_at: new Date(2026, 11, 9, 23, 59).toISOString() }),
    task({ entry: { kind: 'agent_dm', agent_id: 'agt_pm' }, chain: [{ kind: 'user', id: me }, { kind: 'agent', id: 'agt_pm' }] }),
    task({ agent_id: staff, hop: 1, chain: [{ kind: 'user', id: me }, { kind: 'agent', id: staff }] }),
    task({ parent_task_id: 'tsk_parent' }),
    task({ hop: 3, parent_task_id: 'tsk_parent',
      chain: [{ kind: 'user', id: me }, { kind: 'agent', id: staff }, { kind: 'agent', id: 'agt_pm' }, { kind: 'agent', id: 'agt_fin' }] }),
    task({ origin: 'usr_other', chain: [{ kind: 'user', id: 'usr_other' }, { kind: 'agent', id: staff }, { kind: 'agent', id: 'agt_pm' }] }),
    task({ chain: [{ kind: 'user', id: me }, { kind: 'agent', id: 'agt_someone_elses_staff' }, { kind: 'agent', id: 'agt_pm' }] }),
  ];
  expect(staffToday(tasks, me, staff, now, noCard).dispatched).toEqual([]);
  expect(staffToday([task()], me, undefined, now, noCard).dispatched).toEqual([]);
  // A channel @ of my own 幕僚 still counts.
  const fromChannel = task({ entry: { kind: 'channel', channel_id: 'chn_1', topic: '一般', message_id: 'msg_1' } });
  expect(staffToday([fromChannel], me, staff, now, noCard).dispatched).toEqual([fromChannel]);
});

test('the card shows title, Agent, status and numbers only; no instructions, no result, no approve button', () => {
  const approval = task({ status: 'awaiting_approval', title: '寄出驗收清單' });
  const tasks = [approval, task({ status: 'succeeded', created_at: todayAt(8) })];
  const html = renderToStaticMarkup(<StaffTodayView today={staffToday(tasks, me, staff, now, new Set([approval.id]))} agentName={() => '產品經理'}
    onNavigate={vi.fn()} />);
  expect(html).toContain('幕僚今天替我做了');
  expect(html).toMatch(/今天派了 <strong>2<\/strong> 件、完成 <strong>1<\/strong> 件/);
  expect(html).toContain('<strong>1</strong> 件等你決定');
  expect(html).toContain('寄出驗收清單');
  expect(html).toContain('交給 產品經理 · 等你決定');
  expect(html).not.toContain('客戶合約');
  expect(html).not.toContain('機密的結果內文');
  expect(html).not.toContain('核准');
});

test('long titles are cut short; more than five tasks link to the 幕僚 conversation; nothing today says so', () => {
  expect(shortTitle(task({ title: '一'.repeat(40) }))).toBe('一'.repeat(30) + '…');
  const many = Array.from({ length: 7 }, (_, index) => task({ title: `工作 ${String(index)}` }));
  const html = renderToStaticMarkup(<StaffTodayView today={staffToday(many, me, staff, now, noCard)} agentName={() => 'A'} onNavigate={vi.fn()} />);
  expect(html.match(/交給 A/g)).toHaveLength(5);
  expect(html).toContain('看全部 7 件（幕僚對話）');
  const empty = renderToStaticMarkup(<StaffTodayView today={staffToday([], me, staff, now, noCard)} agentName={() => 'A'} onNavigate={vi.fn()} />);
  expect(empty).toContain('今天還沒有請幕僚交辦工作。');
  expect(renderToStaticMarkup(<StaffTodayView today={undefined} agentName={() => 'A'} onNavigate={vi.fn()} />)).toContain('正在讀取今天的工作…');
});

test('a failed read never says 「還沒有」: it says it could not read and offers a retry; a failed re-read keeps the last list', () => {
  const nothing = renderToStaticMarkup(<StaffTodayView today={undefined} failed onRetry={vi.fn()} agentName={() => 'A'}
    onNavigate={vi.fn()} />);
  expect(nothing).toContain('讀不到今天的工作。');
  expect(nothing).toContain('重試');
  expect(nothing).not.toContain('今天還沒有請幕僚交辦工作。');
  expect(nothing).not.toContain('正在讀取今天的工作…');
  const first = [task({ status: 'succeeded' }), task()];
  const read = afterRead({ list: undefined, failed: false }, { ok: true, list: first });
  const again = afterRead(read, { ok: false });
  expect(again).toEqual({ list: first, failed: true });
  expect(afterRead({ list: undefined, failed: false }, { ok: false })).toEqual({ list: undefined, failed: true });
  expect(afterRead(again, { ok: true, list: [] })).toEqual({ list: [], failed: false });
  const old = renderToStaticMarkup(<StaffTodayView today={staffToday(again.list ?? [], me, staff, now, noCard)} failed onRetry={vi.fn()}
    agentName={() => 'A'} onNavigate={vi.fn()} />);
  expect(old).toContain('讀不到最新的工作，下面是上次讀到的。');
  expect(old).toMatch(/今天派了 <strong>2<\/strong> 件、完成 <strong>1<\/strong> 件/);
});

test('work that waits for an approval is mine to decide only with its card here; without it the row says what it waits for', () => {
  const approval = task({ status: 'awaiting_approval' });
  const shown = (waitsOnMe: ReadonlySet<string>) => renderToStaticMarkup(
    <StaffTodayView today={staffToday([approval], me, staff, now, waitsOnMe)} agentName={() => 'A'} onNavigate={vi.fn()} />);
  expect(shown(new Set([approval.id]))).toContain('· 等你決定');
  expect(shown(new Set([approval.id]))).toContain('件等你決定');
  expect(shown(noCard)).toContain('· 等待核准');
  expect(shown(noCard)).not.toContain('等你決定');
});

test('finished work is finished, also while a card of it is still here', () => {
  const finished = task({ status: 'succeeded' });
  const html = renderToStaticMarkup(<StaffTodayView today={staffToday([finished], me, staff, now, new Set([finished.id]))} agentName={() => 'A'}
    onNavigate={vi.fn()} />);
  expect(html).toContain('· 完成');
  expect(html).not.toContain('等你決定');
});
