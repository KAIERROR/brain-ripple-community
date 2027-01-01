import { useEffect, useMemo, useState } from 'react';
import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';

import { notYetStatus } from './ai-device.ts';
import type { Route } from './route.ts';
import { newerTask } from './use-agents.ts';
import type { AgentsState } from './use-agents.ts';
import { workGroup } from './work-groups.ts';

const titleLength = 30;
const shownRows = 5;
const realNow = () => new Date();

/** What a row says when its task does not wait for my answer. */
const statusWords: Record<TaskStatus, string> = {
  queued: '排隊中', waiting_bridge: '等電腦連線', waiting_quota: '等額度', running: '進行中',
  awaiting_approval: '等待核准', awaiting_decision: '等你決定', on_hold: '等你決定', blocked_policy: '被規則擋下',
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

/** `needsMe`: the tasks of `dispatched` that wait for my answer, by id. The number, the press and the words all read it. */
export interface StaffToday { dispatched: AgentTask[]; done: number; needsMe: ReadonlySet<string> }

/**
 * What my own 幕僚 handed to other Agents today: hop-2 tasks with no parent whose chain is me → my 幕僚 → an Agent
 * (staff.ts handTo; the 幕僚's own task is hop 1). Tasks I gave an Agent myself (its DM), the 幕僚's own answers and
 * the sub-tasks an Agent handed on are not counted. `waitsOnMe`: the tasks with a card for me to answer (workWaitingOnMe).
 */
export function staffToday(tasks: Iterable<AgentTask>, me: string, staffId: string | undefined, now: Date, waitsOnMe: ReadonlySet<string>): StaffToday {
  if (!staffId) return { dispatched: [], done: 0, needsMe: new Set() };
  const dispatched = [...tasks].filter(task => {
    const [asker, staff] = task.handoff.chain;
    return task.handoff.origin_user_id === me && asker?.kind === 'user' && asker.id === me
      && staff?.kind === 'agent' && staff.id === staffId && task.handoff.hop === 2 && task.handoff.parent_task_id === null
      && task.agent_id !== staffId && task.handoff.entry?.kind !== 'agent_dm' && sameLocalDay(task.created_at, now);
  }).sort((a, b) => b.created_at.localeCompare(a.created_at));
  return {
    dispatched,
    done: dispatched.filter(task => task.status === 'succeeded').length,
    needsMe: new Set(dispatched.filter(task => workGroup(task, waitsOnMe) === 'needs-me').map(task => task.id)),
  };
}

/** The read on mount and the live list (realtime updates), each task once in its newest state. */
function merged(read: readonly AgentTask[], live: ReadonlyMap<string, AgentTask>) {
  const all = new Map(read.map(task => [task.id, task]));
  for (const task of live.values()) all.set(task.id, newerTask(all.get(task.id), task));
  return all.values();
}

/** What the card read last. A failed read keeps the earlier list (never an empty one: that would say 「沒有」). */
export interface StaffRead { list: AgentTask[] | undefined; failed: boolean }
export function afterRead(before: StaffRead, outcome: { ok: true; list: AgentTask[] } | { ok: false }): StaffRead {
  return outcome.ok ? { list: outcome.list, failed: false } : { list: before.list, failed: true };
}

/** Today's numbers for 「幕僚今天替我做了」; `today` is undefined while the first read is on its way. */
export function useStaffToday(agents: AgentsState, me: string, waitsOnMe: ReadonlySet<string>, now = realNow) {
  const { api, resync } = agents;
  const [read, setRead] = useState<StaffRead>({ list: undefined, failed: false });
  const [attempt, setAttempt] = useState(0);
  // Read again after a reconnect (resync): tasks that finished or were cancelled while the line was down are not in
  // the live list, which only refreshes unfinished ones.
  useEffect(() => {
    let active = true;
    const load = api.recentTasks?.bind(api) ?? api.tasks.bind(api);
    load().then(list => { if (active) setRead(before => afterRead(before, { ok: true, list })); },
      () => { if (active) setRead(before => afterRead(before, { ok: false })); });
    return () => { active = false; };
  }, [api, resync, attempt]);
  const staffId = agents.agents.find(agent => agent.kind === 'staff' && agent.owner_id === me)?.id;
  const today = useMemo(() => staffToday(merged(read.list ?? [], agents.tasks), me, staffId, now(), waitsOnMe),
    [read.list, agents.tasks, me, staffId, now, waitsOnMe]);
  return { today: read.list === undefined ? undefined : today, failed: read.failed, retry: () => { setAttempt(value => value + 1); } };
}

/** The card itself; `today` undefined while the first read is on its way. */
export function StaffTodayView({ today, unpaired = false, failed = false, onRetry, agentName, onNavigate, onNeedsMe }: {
  today: StaffToday | undefined;
  /** I have no computer connected (noComputer). Every task here is my own. */
  unpaired?: boolean;
  /** The last read failed: with no earlier list say so (never 「還沒有」); with one, keep it and say it may be old. */
  failed?: boolean;
  onRetry?: () => void;
  agentName: (agentId: string) => string;
  onNavigate: (route: Route) => void;
  onNeedsMe?: () => void;
}) {
  const toNeedsMe = () => { onNeedsMe?.(); };
  const toStaff = () => { onNavigate({ view: 'staff' }); };
  const count = today?.dispatched.length ?? 0;
  return (
    <section className="staff-today" aria-label="幕僚今天替我做了">
      {failed && <p className="muted" role="status">
        {today === undefined ? '讀不到今天的工作。' : '讀不到最新的工作，下面是上次讀到的。'}
        <button type="button" className="link" onClick={onRetry}>重試</button></p>}
      {today === undefined ? !failed && <p className="muted" role="status">正在讀取今天的工作…</p> : count === 0
        ? <p className="muted">今天還沒有請幕僚交辦工作。<button type="button" className="link" onClick={toStaff}>跟幕僚說</button></p>
        : <>
          <p className="staff-today-numbers">
            今天派了 <strong>{count}</strong> 件、完成 <strong>{today.done}</strong> 件
            {today.needsMe.size > 0 && <>、<button type="button" className="link" onClick={toNeedsMe}>
              <strong>{today.needsMe.size}</strong> 件等你決定</button></>}
          </p>
          <ul className="status-list" aria-label="今天派出的工作">
            {today.dispatched.slice(0, shownRows).map(task => (
              <li key={task.id}>
                <button type="button" className="link" onClick={today.needsMe.has(task.id) ? toNeedsMe : toStaff}>
                  {shortTitle(task)}</button>
                <span className="muted">交給 {agentName(task.agent_id)} · {today.needsMe.has(task.id) ? '等你決定'
                  : unpaired && task.status === 'waiting_bridge' ? notYetStatus : statusWords[task.status]}</span>
              </li>
            ))}
          </ul>
          {count > shownRows && <button type="button" className="link" onClick={toStaff}>看全部 {count} 件（幕僚對話）</button>}
        </>}
    </section>
  );
}
