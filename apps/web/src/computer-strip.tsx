// Work that may control my computer, above the home page's columns: on a phone only one column shows, and this has to be
// seen whichever one it is. The server says that a task may, never that a step is happening now (a2a.ts
// computer_use_possible), so neither does the text; and nothing here says that no task can.
import { AgentAvatar } from './agent-avatar/agent-avatar.tsx';
import type { AgentTask } from './agents-api.ts';
import { agentLabel, computerText, mayUseComputer, useRun } from './agents-views.tsx';
import { pressedByHuman } from './human-press.ts';
import { cancelOne } from './request-groups.ts';
import type { AgentsState } from './use-agents.ts';

export function ComputerStrip({ agents }: { agents: AgentsState }) {
  const { busy, error, run } = useRun(agents);
  const tasks = agents.openTasks.filter(mayUseComputer);
  if (tasks.length === 0 && !error) return null;
  const stop = (task: AgentTask, human: Promise<void>) => { void run(() => cancelOne(agents.api, task.id, agents.remember, human)); };
  return (
    <section className="computer-strip" aria-label={computerText + '的工作'}>
      {tasks.map(task => {
        const agent = agents.agentMap.get(task.agent_id);
        const title = task.handoff.task.title;
        return (
          <div key={task.id}>
            {agent && <AgentAvatar agent={agent} size="md" />}
            <p><strong>{agentLabel(agents, task.agent_id)} {computerText}</strong><span><bdi>{title}</bdi></span></p>
            <button type="button" aria-label={'停止工作：' + title} disabled={busy}
              onClick={event => { stop(task, pressedByHuman('stop', event)); }}>停止</button>
          </div>
        );
      })}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

