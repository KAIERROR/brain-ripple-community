// An hourly schedule starts no new run while its last one has not ended. Later firings are only counted on that run. This
// says which run it is, what its work waits for, and opens that work.
import { useState } from 'react';
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';
import { cronShape } from '@brain-ripple/contracts/schedules';

import { when } from './cards/card-rules.ts';
import { useLoad } from './hooks/use-resource.ts';
import type { Route } from './route.ts';
import type { S5aApi, Schedule, ScheduleRun } from './s5a-api.ts';

export type OpenTasks = ReadonlyMap<string, Pick<AgentTask, 'status'>>;

export const isHourly = (trigger: Schedule['trigger']) => trigger.kind === 'cron' && cronShape(trigger.cron)?.kind === 'hourly';

/** The run that later firings were counted on, or undefined when none is held back. `runs` is newest first. The same run the
 *  server picks: the last real one until its task has ended, then the oldest that waits for the owner's computer. */
export function heldRun(runs: readonly ScheduleRun[], tasks: OpenTasks): ScheduleRun | undefined {
  const open = (run: ScheduleRun) => {
    const task = run.task_id === null ? undefined : tasks.get(run.task_id);
    return task ? !finalTaskStatuses.includes(task.status) : ['queued', 'running', 'waiting_owner'].includes(run.status);
  };
  const real = runs.filter(run => !run.test);
  const last = real.at(0);
  const held = last && open(last) ? last : real.findLast(run => run.status === 'waiting_owner' && open(run));
  return held && held.folded > 0 ? held : undefined;
}

const taskWaits: Partial<Record<TaskStatus, string>> = {
  queued: '還在排隊', waiting_bridge: '在等你的電腦上線', waiting_quota: '在等 AI 額度', running: '還在執行',
  awaiting_approval: '在等你核准', awaiting_decision: '在等你決定', on_hold: '先暫停了，要你選繼續或取消',
};
/** What a run waits for. Its own status puts several waits together, so the task's comes first. */
export function heldRunWords(run: ScheduleRun, task: Pick<AgentTask, 'status'> | undefined): string {
  const wait = task && taskWaits[task.status];
  if (wait) return wait;
  if (run.status === 'waiting_owner') return '在等你的電腦上線';
  return run.status === 'queued' ? '還在排隊或等 AI 額度' : '還在執行，或在等你處理';
}

export function HeldRunNote({ run, task, onOpen }: {
  run: ScheduleRun; task: Pick<AgentTask, 'status'> | undefined; onOpen: (taskId: string) => void;
}) {
  const { task_id: taskId } = run;
  return (
    <div className="notice" role="group" aria-label="還沒結束的那一次">
      <p><strong>卡在 {when(run.started_at)} 開始的那一次：{heldRunWords(run, task)}。</strong></p>
      <p>之後又觸發 {run.folded} 次，都併進那一次，沒有另外開新的。</p>
      {taskId !== null && <button type="button" className="link" onClick={() => { onOpen(taskId); }}>打開這件工作</button>}
    </div>
  );
}

export function HeldRun({ schedule, api, tasks, onNavigate }: {
  schedule: Schedule; api: S5aApi; tasks: OpenTasks; onNavigate: (route: Route) => void;
}) {
  const latest = schedule.last_run;
  const [runs, setRuns] = useState<readonly ScheduleRun[]>();
  const [failed, setFailed] = useState(false);
  // The list has only the newest run, which can be a test run. The run held back can be an earlier one.
  useLoad(latest ? `schedule-runs:${schedule.id}:${latest.id}` : null, () => api.scheduleRuns(schedule.id),
    items => { setRuns(items); setFailed(false); }, () => { setFailed(true); });
  const run = heldRun(runs ?? (latest ? [latest] : []), tasks);
  if (!run) return failed ? <p className="muted">讀不到之前的執行紀錄，沒辦法確認有沒有卡在哪一次。請重新整理再試。</p> : null;
  return <HeldRunNote run={run} task={run.task_id === null ? undefined : tasks.get(run.task_id)} onOpen={taskId => {
    onNavigate({ view: 'work-items', list: 'waiting' });
    // The list of my unfinished work is drawn first, then the page moves to the card of this one.
    requestAnimationFrame(() => { document.querySelector(`[data-task="${CSS.escape(taskId)}"]`)?.scrollIntoView({ block: 'center' }); });
  }} />;
}
