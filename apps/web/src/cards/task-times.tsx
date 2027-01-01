import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';

import { useNow } from './use-now.ts';

const visibleTimes: Record<TaskStatus, 'both' | 'start' | 'none'> = {
  queued: 'none',
  running: 'both',
  waiting_bridge: 'both',
  waiting_quota: 'both',
  awaiting_approval: 'start',
  awaiting_decision: 'start',
  on_hold: 'start',
  succeeded: 'none',
  failed: 'none',
  cancelled: 'none',
  stopped: 'none',
  blocked_policy: 'none',
};

function duration(since: number, now: number) {
  const minutes = Math.floor((now - since) / 60_000);
  if (minutes < 1) return '不到 1 分鐘';
  if (minutes < 60) return `${String(minutes)} 分鐘`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${String(Math.floor(hours / 24))} 天`;
  const rest = minutes % 60;
  return rest ? `${String(hours)} 小時 ${String(rest)} 分鐘` : `${String(hours)} 小時`;
}

type Times = Pick<AgentTask, 'status' | 'started_at' | 'last_step_at'>;

export function TaskTimes({ task }: { task: Times }) {
  const visibility = visibleTimes[task.status];
  const started = task.started_at == null ? NaN : Date.parse(task.started_at);
  if (visibility === 'none' || !Number.isFinite(started)) return null;
  const lastStep = visibility === 'both' && task.last_step_at != null ? Date.parse(task.last_step_at) : NaN;
  return <TaskTimeLine started={started} lastStep={lastStep} showStep={visibility === 'both'} />;
}

function TaskTimeLine({ started, lastStep, showStep }: { started: number; lastStep: number; showStep: boolean }) {
  const now = useNow(60_000);
  return <span className="work-row-note task-times">
    <span>開始了 {duration(started, now)}</span>
    {showStep && <>
      <span className="task-times-separator">・</span>
      <span>{Number.isFinite(lastStep) ? `上次回報步驟 ${duration(lastStep, now)}前` : '沒有步驟紀錄'}</span>
    </>}
  </span>;
}

