import type { AgentTask } from './agents-api.ts';
import { agentLabel, useRun } from './agents-views.tsx';
import { ApiFailure } from './api.ts';
import { pressedByHuman } from './human-press.ts';
import { cancelOne, isAsker, requestOrder } from './request-groups.ts';
import { isOpen } from './use-agents.ts';
import type { AgentsState } from './use-agents.ts';

/** What the rows need of the workspace's Agents; a channel passes it, a direct message does not. */
export type CalledAgentsState = Pick<AgentsState, 'agentMap' | 'api' | 'remember' | 'report' | 'tasks'>;

/**
 * This person's own work from channel messages, by message; work they took over stays with the message that asked for it.
 * Only the work the message itself started: a sub-task belongs to an Agent's plan, not to the message. Every row comes
 * from here, so a row, and the 停止 on it, is always the asker's own.
 */
export function calledTasks(tasks: Iterable<AgentTask>, me: string): ReadonlyMap<string, readonly AgentTask[]> {
  const called = new Map<string, AgentTask[]>();
  for (const task of [...tasks].sort(requestOrder)) {
    const { entry, parent_task_id: parent } = task.handoff;
    if (entry?.kind === 'channel' && parent === null && isAsker(task, me)) {
      called.set(entry.message_id, [...(called.get(entry.message_id) ?? []), task]);
    }
  }
  return called;
}

// The person waited for is always the reader. A finished answer is in the channel itself, so its row goes away.
const words: Record<AgentTask['status'], string | null> = {
  queued: '排隊', waiting_bridge: '等你的電腦上線', waiting_quota: '等額度', running: '執行中',
  awaiting_approval: '等你核准', awaiting_decision: '等你決定', on_hold: '等你決定',
  succeeded: null, failed: '失敗', blocked_policy: '失敗', cancelled: '已停止', stopped: '已停止',
};
const waitsForMe: readonly AgentTask['status'][] = ['waiting_bridge', 'awaiting_approval', 'awaiting_decision', 'on_hold'];

/** Work a colleague took over ends as cancelled, so that is asked first. */
const stateOf = (task: AgentTask) => task.taken_over_by ? '已由同事接手' : words[task.status];

/** Under a channel message: each of the reader's own tasks from it, how it stands, and 停止 while it has not ended. */
export function CalledAgents({ agents, tasks }: { agents: CalledAgentsState; tasks: readonly AgentTask[] }) {
  const { busy, error, run } = useRun(agents);
  const stop = async (task: AgentTask, human: Promise<undefined>) => {
    try {
      await cancelOne(agents.api, task.id, agents.remember, human);
    } catch (problem) {
      if (!(problem instanceof ApiFailure && problem.status === 409)) throw problem;
      // It ended before the press arrived: say how, not that the press failed.
      agents.remember(await agents.api.task(task.id));
    }
  };
  if (!error && !tasks.some(stateOf)) return null;
  return (
    <div className="called-agents">
      <ul aria-label="這則訊息叫到的 Agent">
        {/* The place in the list is the key: every Agent the reader may not see has the same id. */}
        {tasks.map((task, place) => {
          const state = stateOf(task);
          const name = agentLabel(agents, task.agent_id);
          return state && (
            <li key={place}>
              <span className="called-agent-name">{name}</span>
              <span className={'state' + (waitsForMe.includes(task.status) ? ' waiting' : '')}>{state}</span>
              {isOpen(task) && (
                <button type="button" disabled={busy} aria-label={'停止工作：' + name}
                  onClick={event => { const human = pressedByHuman('stop', event); void run(() => stop(task, human)); }}>停止</button>
              )}
            </li>
          );
        })}
      </ul>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

