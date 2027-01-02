// 「它幫我做的事」 on an Agent's page: the work I asked this Agent for and the schedules I set for it, in groups by who has
// to act next. Read here, because the live list has only unfinished work; what the live list has is added to it.
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { LevelRaise } from '@brain-ripple/contracts/dm';

import type { AgentTask } from './agents-api.ts';
import { when } from './cards/card-rules.ts';
import type { Inbox } from './cards/use-inbox.ts';
import { useNow } from './cards/use-now.ts';
import { createLoader } from './hooks/core.ts';
import type { Loader } from './hooks/core.ts';
import { routeHash } from './route.ts';
import type { S5aApi, Schedule } from './s5a-api.ts';
import { cronWords } from './schedule-time.tsx';
import { scheduleStateWords, startWords } from './schedule-words.ts';
import { Skeleton } from './ui/skeleton.tsx';
import type { AgentsState } from './use-agents.ts';
import { agentWork, workGroup, workWaitingOnMe } from './work-groups.ts';
import type { WorkGroup } from './work-groups.ts';

const shownRows = 5;
const nowGroups = [['needs-me', '要你處理'], ['running', '執行中'], ['planned', '已排定']] as const satisfies [WorkGroup, string][];
const pastGroups = [['done', '完成'], ['stopped', '已停止'], ['failed', '失敗']] as const satisfies [WorkGroup, string][];

/** One of the three lists. 'loading' until its first answer, also while it has not been asked for; a later read that
 *  fails keeps what was read before. */
interface Read<T> { list: readonly T[]; state: 'loading' | 'ok' | 'failed' }
const notRead: Read<never> = { list: [], state: 'loading' };
const started = <T,>(before: Read<T>): Read<T> => before.state === 'ok' ? before : { ...before, state: 'loading' };
const failed = <T,>(before: Read<T>): Read<T> => ({ ...before, state: 'failed' });

/** The three lists, all read again after a reconnect: what finished while the line was down is not in the live list. */
function useAgentWork(agents: Pick<AgentsState, 'api' | 'resync'>, schedulesApi: Pick<S5aApi, 'schedules'>, agentId: string) {
  const { api, resync } = agents;
  const [open, setOpen] = useState<Read<AgentTask>>(notRead);
  const [final, setFinal] = useState<Read<AgentTask>>(notRead);
  const [schedules, setSchedules] = useState<Read<Schedule>>(notRead);
  const readers = useRef<{ open?: Loader; final?: Loader; schedules?: Loader }>({});
  useEffect(() => {
    const finished = createLoader({
      load: () => api.agentTasks(agentId, 'final'),
      onStart: () => { setFinal(started); },
      onData: list => { setFinal({ list, state: 'ok' }); },
      onError: () => { setFinal(failed); },
    });
    // The finished work is always read after the unfinished work: a task that ends in between is then in both, never in neither.
    const unfinished = createLoader({
      load: () => api.agentTasks(agentId, 'open'),
      onStart: () => { setOpen(started); },
      onData: list => { setOpen({ list, state: 'ok' }); finished.run(); },
      onError: () => { setOpen(failed); finished.run(); },
    });
    readers.current = { ...readers.current, open: unfinished, final: finished };
    unfinished.run();
    return () => { unfinished.stop(); finished.stop(); };
  }, [api, agentId, resync]);
  useEffect(() => {
    const loader = createLoader({
      load: () => schedulesApi.schedules(),
      onStart: () => { setSchedules(started); },
      onData: list => { setSchedules({ list, state: 'ok' }); },
      onError: () => { setSchedules(failed); },
    });
    readers.current = { ...readers.current, schedules: loader };
    loader.run();
    return () => { loader.stop(); };
  }, [schedulesApi, resync]);
  return { open, final, schedules, retry: (which: 'open' | 'final' | 'schedules') => { readers.current[which]?.run(); } };
}

/** When it runs next, or what starts it, or that it is off and why. */
export function scheduleLine(schedule: Schedule): string {
  if (!schedule.enabled) {
    const why = scheduleStateWords(schedule, true);
    return why === '已關閉' ? why : '已關閉：' + why;
  }
  if (schedule.trigger.kind !== 'cron') return startWords(schedule.trigger);
  return schedule.next_run_at ? '下次 ' + when(schedule.next_run_at) : cronWords(schedule.trigger.cron, schedule.trigger.timezone);
}

/** One group: its line opens and closes it. The first five are listed, the rest after a press. Nothing when it is empty. */
function Group({ label, open = false, items }: { label: string; open?: boolean; items: readonly ReactNode[] }) {
  const [all, setAll] = useState(false);
  const rest = items.length - shownRows;
  if (items.length === 0) return null;
  return (
    <details className="agent-work-group" open={open}>
      <summary><h3>{label}（{items.length}）</h3></summary>
      <div className="task-grid">{all ? items : items.slice(0, shownRows)}</div>
      {!all && rest > 0 && <button type="button" className="link" onClick={() => { setAll(true); }}>再看 {rest} 件</button>}
    </details>
  );
}

/** What a list says of itself while it is read for the first time, or when it could not be read. */
function ReadState({ read, loading, problem, onRetry }: {
  read: Read<unknown>; loading: string; problem: string; onRetry: () => void;
}) {
  if (read.state === 'loading') {
    return <div className="ui-scope agent-work-loading" role="status" aria-label={loading}><Skeleton /><Skeleton /></div>;
  }
  if (read.state === 'ok') return null;
  return <p className="muted" role="status">{problem}<button type="button" className="link" onClick={onRetry}>再試一次</button></p>;
}

export function AgentWorkGroups({ agents, agentId, me, inbox, raises, schedulesApi, card }: {
  agents: Pick<AgentsState, 'api' | 'resync' | 'tasks' | 'approvals'>; agentId: string; me: string;
  inbox: Pick<Inbox, 'cards' | 'kept' | 'takeovers'>;
  /** Raised limits still to be answered (waitingRaises), not every one there is. */
  raises: readonly LevelRaise[];
  schedulesApi: Pick<S5aApi, 'schedules'>;
  /** The card of one task, as on every other page. */
  card: (task: AgentTask) => ReactNode;
}) {
  const { open, final, schedules, retry } = useAgentWork(agents, schedulesApi, agentId);
  const waitsOnMe = workWaitingOnMe({ approvals: agents.approvals, ...inbox, raises }, useNow());
  const work = agentWork({ open: open.list, final: final.list }, agents.tasks.values(), agentId, me);
  // The list also brings the company schedules of others to the core tier; only my own for this Agent belong here.
  const fixed = schedules.list.filter(item => item.owner_id === me && item.agent_id === agentId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  const inGroup = (group: WorkGroup) => work.filter(task => workGroup(task, waitsOnMe) === group);
  const past = pastGroups.map(([group, label]) => ({ group, label, tasks: inGroup(group) }));
  const allRead = [open, final, schedules].every(read => read.state === 'ok');
  return (
    <section className="agent-work" aria-label="它幫我做的事">
      <h2>它幫我做的事</h2>
      {allRead && work.length === 0 && fixed.length === 0 && <p className="muted">目前沒有。</p>}
      <ReadState read={open} loading="正在讀取目前的工作" problem="目前的工作暫時讀不到。" onRetry={() => { retry('open'); }} />
      {nowGroups.map(([group, label]) => <Group key={group} label={label} open items={inGroup(group).map(card)} />)}
      <ReadState read={final} loading="正在讀取過去的工作" problem="過去的工作暫時讀不到。" onRetry={() => { retry('final'); }} />
      {past.map(({ group, label, tasks }) => <Group key={group} label={label} items={tasks.map(card)} />)}
      <ReadState read={schedules} loading="正在讀取固定工作" problem="固定工作暫時讀不到。" onRetry={() => { retry('schedules'); }} />
      <Group label="固定工作" items={fixed.map(schedule => (
        <a key={schedule.id} className="agent-work-schedule" href={routeHash({ view: 'schedules' })}>
          <span>{schedule.title}</span><span className="muted">{scheduleLine(schedule)}</span>
        </a>
      ))} />
      {past.some(({ tasks }) => tasks.length > 0) && <p className="muted">完成、已停止、失敗只列最近的工作。</p>}
    </section>
  );
}
