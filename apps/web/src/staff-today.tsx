import { useEffect, useMemo, useState } from 'react';
import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';

import { agentLabel } from './agents-views.tsx';
import { shownTask } from './removal-words.ts';
import type { Route } from './route.ts';
import type { AgentsState } from './use-agents.ts';

/** Paused on me: an A3 approval card, a decision card, or an approval I kept as a draft. */
const waitingOnMe: readonly TaskStatus[] = ['awaiting_approval', 'awaiting_decision', 'on_hold'];
const titleLength = 30;
const shownRows = 5;
const realNow = () => new Date();

const statusWords: Record<TaskStatus, string> = {
  queued: '排隊中', waiting_bridge: '等 Bridge', waiting_quota: '等額度', running: '進行中',
  awaiting_approval: '等你決定', awaiting_decision: '等你決定', on_hold: '等你決定', blocked_policy: '被規則擋下',
  succeeded: '完成', failed: '失敗', cancelled: '已取消', stopped: '已停止',
};

function sameLocalDay(stamp: string, now: Date) {
  const day = new Date(stamp);
  return day.getFullYear() === now.getFullYear() && day.getMonth() === now.getMonth() && day.getDate() === now.getDate();
}

/** The title only, cut short: never the instructions (AI-9). */
export function shortTitle(task: AgentTask) {
  const title = task.handoff.task.title.trim();
  return title.length > titleLength ? title.slice(0, titleLength) + '…' : title;
}

export interface StaffToday { dispatched: AgentTask[]; done: number; waiting: number }

/**
 * What my own 幕僚 handed to other Agents today: hop-2 tasks with no parent whose chain is me → my 幕僚 → an Agent
 * (staff.ts handTo; the 幕僚's own task is hop 1). Tasks I gave an Agent myself (its DM), the 幕僚's own answers and
 * the sub-tasks an Agent handed on are not counted.
 */
export function staffToday(tasks: Iterable<AgentTask>, me: string, staffId: string | undefined, now: Date): StaffToday {
  if (!staffId) return { dispatched: [], done: 0, waiting: 0 };
  const dispatched = [...tasks].filter(task => {
    const [asker, staff] = task.handoff.chain;
    return task.handoff.origin_user_id === me && asker?.kind === 'user' && asker.id === me
      && staff?.kind === 'agent' && staff.id === staffId && task.handoff.hop === 2 && task.handoff.parent_task_id === null
      && task.agent_id !== staffId && task.handoff.entry?.kind !== 'agent_dm' && sameLocalDay(task.created_at, now);
  }).sort((a, b) => b.created_at.localeCompare(a.created_at));
  return {
    dispatched,
    done: dispatched.filter(task => task.status === 'succeeded').length,
    waiting: dispatched.filter(task => waitingOnMe.includes(task.status)).length,
  };
}

/** Newer wins: the live list (realtime updates) over the read on mount. */
function merged(read: readonly AgentTask[], live: ReadonlyMap<string, AgentTask>) {
  const all = new Map(read.map(task => [task.id, task]));
  for (const task of live.values()) {
    const before = all.get(task.id);
    if (!before || before.updated_at <= task.updated_at) all.set(task.id, task);
  }
  return all.values();
}

/** What the card read last. A failed read keeps the earlier list (never an empty one: that would say 「沒有」). */
export interface StaffRead { list: AgentTask[] | undefined; failed: boolean }
export function afterRead(before: StaffRead, outcome: { ok: true; list: AgentTask[] } | { ok: false }): StaffRead {
  return outcome.ok ? { list: outcome.list, failed: false } : { list: before.list, failed: true };
}

export function StaffTodayCard({ agents, me, onNavigate, now = realNow }: {
  agents: AgentsState;
  me: string;
  onNavigate: (route: Route) => void;
  now?: () => Date;
}) {
  const { api, resync } = agents;
  const [read, setRead] = useState<StaffRead>({ list: undefined, failed: false });
  const [attempt, setAttempt] = useState(0);
  // Read again after a reconnect (resync): tasks that finished or were cancelled while the line was down are not in
  // the live list, which only refreshes unfinished ones.
  useEffect(() => {
    let active = true;
    const load = api.recentTasks?.bind(api) ?? api.tasks.bind(api);
    load().then(list => { if (active) setRead(before => afterRead(before, { ok: true, list: list.map(shownTask) })); },
      () => { if (active) setRead(before => afterRead(before, { ok: false })); });
    return () => { active = false; };
  }, [api, resync, attempt]);
  const staffId = agents.agents.find(agent => agent.kind === 'staff' && agent.owner_id === me)?.id;
  const today = useMemo(() => staffToday(merged(read.list ?? [], agents.tasks), me, staffId, now()),
    [read.list, agents.tasks, me, staffId, now]);
  return <StaffTodayView today={read.list === undefined ? undefined : today} failed={read.failed}
    onRetry={() => { setAttempt(value => value + 1); }} agentName={id => agentLabel(agents, id)} onNavigate={onNavigate} />;
}

/** The card itself; `today` undefined while the first read is on its way. */
export function StaffTodayView({ today, failed = false, onRetry, agentName, onNavigate }: {
  today: StaffToday | undefined;
  /** The last read failed: with no earlier list say so (never 「還沒有」); with one, keep it and say it may be old. */
  failed?: boolean;
  onRetry?: () => void;
  agentName: (agentId: string) => string;
  onNavigate: (route: Route) => void;
}) {
  const toNeedsMe = () => { document.getElementById('home-needs-me')?.scrollIntoView({ block: 'start' }); };
  const toStaff = () => { onNavigate({ view: 'staff' }); };
  const count = today?.dispatched.length ?? 0;
  return (
    <section className="staff-today content home-section" aria-labelledby="home-staff-today">
      <header className="section-header"><h2 id="home-staff-today">幕僚今天替我做了</h2></header>
      {failed && <p className="muted" role="status">
        {today === undefined ? '讀不到今天的工作。' : '讀不到最新的工作，下面是上次讀到的。'}
        <button type="button" className="link" onClick={onRetry}>重試</button></p>}
      {today === undefined ? !failed && <p className="muted" role="status">正在讀取今天的工作…</p> : count === 0
        ? <p className="muted">今天還沒有請幕僚交辦工作。<button type="button" className="link" onClick={toStaff}>跟幕僚說</button></p>
        : <>
          <p className="staff-today-numbers">
            今天派了 <strong>{count}</strong> 件、完成 <strong>{today.done}</strong> 件
            {today.waiting > 0 && <>、<button type="button" className="link" onClick={toNeedsMe}>
              <strong>{today.waiting}</strong> 件等你決定</button></>}
          </p>
          <ul className="status-list" aria-label="今天派出的工作">
            {today.dispatched.slice(0, shownRows).map(task => (
              <li key={task.id}>
                <button type="button" className="link" onClick={waitingOnMe.includes(task.status) ? toNeedsMe : toStaff}>
                  {shortTitle(task)}</button>
                <span className="muted">交給 {agentName(task.agent_id)} · {statusWords[task.status]}</span>
              </li>
            ))}
          </ul>
          {count > shownRows && <button type="button" className="link" onClick={toStaff}>看全部 {count} 件（幕僚對話）</button>}
        </>}
    </section>
  );
}
