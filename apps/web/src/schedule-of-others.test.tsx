// Which hourly schedules on the page have the note on the run they wait for. Mine has it while it is on. One of mine that
// is off, and one that someone else set for a company agent, do not. On a fake DOM (fake-dom.ts). FAKE data only.
import { act } from 'react';
import { expect, test, vi } from 'vitest';

import { installFakeDom } from './agent-thread/fake-dom.ts';
import type { S5aApi, Schedule, ScheduleRun } from './s5a-api.ts';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { SchedulesPage } = await import('./schedules-views.tsx');

const at = '2026-12-25T01:00:00.000Z';
const hourly = (id: string, owner: string, title: string): Schedule => ({
  id, owner_id: owner, agent_id: 'agt_company', title, instructions: '整理新的詢問（假資料）',
  trigger: { kind: 'cron', cron: '5 * * * *', timezone: 'Asia/Taipei' }, completion: { kind: 'never' },
  action_level: 'A0', data_level: 'internal', enabled: true, disabled_reason: null, completed_at: null, next_run_at: at,
  last_run: { id: 'run_' + id, schedule_id: id, task_id: 'tsk_' + id, test: false, status: 'running', location: null, folded: 3,
    started_at: at, finished_at: null },
  has_webhook_token: false, created_at: at, updated_at: at,
});

async function open(...schedules: Schedule[]) {
  const scheduleRuns = vi.fn<(id: string) => Promise<ScheduleRun[]>>()
    .mockImplementation(id => Promise.resolve(schedules.flatMap(item => item.id === id && item.last_run ? [item.last_run] : [])));
  const api = { schedules: () => Promise.resolve(schedules), scheduleRuns } as unknown as S5aApi;
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  await act(async () => {
    root.render(<SchedulesPage api={api} agents={[]} tasks={new Map()} me="usr_me" tier="core" onNavigate={() => undefined} />);
    await Promise.resolve();
  });
  const card = (title: string) => box.all(node => node.getAttribute('aria-label') === '排程：' + title)[0]?.textContent ?? '';
  return { card, read: () => scheduleRuns.mock.calls.map(([id]) => id), close: () => { act(() => { root.unmount(); }); } };
}

test('an hourly company schedule of someone else has no note on the run it waits for, and cannot be edited', async () => {
  const { card, read, close } = await open(hourly('sch_mine', 'usr_me', '我的'), hourly('sch_other', 'usr_other', '別人的'));

  await vi.waitFor(() => { expect(card('我的')).toContain('卡在 '); });
  expect(card('我的')).toContain('打開這件工作');
  expect(card('我的')).toContain('編輯');

  expect(card('別人的')).toContain('每小時的第 5 分');
  expect(card('別人的')).not.toContain('卡在 ');
  expect(card('別人的')).not.toContain('打開這件工作');
  expect(card('別人的')).not.toContain('編輯');
  expect(read()).toEqual(['sch_mine']);
  close();
});

test('an hourly schedule of mine that is off has no note on the run it waits for', async () => {
  const off = { ...hourly('sch_off', 'usr_me', '關掉的'), enabled: false, disabled_reason: 'by_person' as const, next_run_at: null };
  const { card, read, close } = await open(hourly('sch_on', 'usr_me', '開著的'), off);

  await vi.waitFor(() => { expect(card('開著的')).toContain('卡在 '); });

  expect(card('關掉的')).toContain('每小時的第 5 分');
  expect(card('關掉的')).toContain('編輯');
  expect(card('關掉的')).not.toContain('卡在 ');
  expect(card('關掉的')).not.toContain('打開這件工作');
  expect(read()).toEqual(['sch_on']);
  close();
});
