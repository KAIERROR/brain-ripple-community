import { ApiFailure } from './api.ts';
import type { AgentsApi, AgentTask, StaffMessage } from './agents-api.ts';
import { isOpen } from './use-agents.ts';

export interface RequestGroup { requestId: string; tasks: AgentTask[] }

/** Parent before child (by hop), then oldest first: the order the request fanned out in. */
export function requestOrder(a: AgentTask, b: AgentTask) {
  return a.handoff.hop - b.handoff.hop || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
}

/** Groups keep the order of their newest task in `tasks` (already newest first on home). */
export function groupByRequest(tasks: readonly AgentTask[]): RequestGroup[] {
  const groups = new Map<string, AgentTask[]>();
  for (const task of tasks) groups.set(task.request_id, [...(groups.get(task.request_id) ?? []), task]);
  return [...groups].map(([requestId, items]) => ({ requestId, tasks: items.sort(requestOrder) }));
}

/** Only the person who asked (chain[0]) may cancel; GET /api/tasks already returns only theirs. */
export function isAsker(task: AgentTask, me: string) {
  const first = task.handoff.chain[0];
  return first?.kind === 'user' && first.id === me;
}

/**
 * 「全部取消」: cancel each open task of the request, parents first. Cancelling a parent also cancels its
 * sub-tasks, so a later call for one of them answers 409; that, like any task that already ended, is skipped
 * quietly and its record re-read. Other failures do not stop the rest; the first one is rethrown at the end.
 */
export async function cancelAll(api: Pick<AgentsApi, 'cancelTask' | 'task'>, tasks: readonly AgentTask[],
  remember: (task: AgentTask) => void, human: Promise<void>) {
  await human;
  let problem: Error | null = null;
  for (const task of tasks.filter(isOpen).sort(requestOrder)) {
    try {
      remember(await api.cancelTask(task.id));
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 409) {
        await api.task(task.id).then(remember, () => { /* gone or hidden: keep the card as is */ });
      } else {
        problem ??= error instanceof Error ? error : new Error(String(error));
      }
    }
  }
  if (problem) throw problem;
}

export async function cancelOne(api: Pick<AgentsApi, 'cancelTask'>, taskId: string, remember: (task: AgentTask) => void,
  human: Promise<void>) {
  await human;
  remember(await api.cancelTask(taskId));
}


export interface SummaryEntry { agentId: string; name: string; status: string; detail: string }
export interface StaffSummary { heading: string; entries: SummaryEntry[] }

const headingPattern = /^這次交辦的 \d+ 項工作都結束了/;
const entryPattern = /^- @\[([^\]]*)\]\((agt_[A-Za-z0-9_-]{1,64})\)：([^。]+)(?:。([\s\S]*))?$/;

export function parseSummary(
  message: Pick<StaffMessage, 'role' | 'body' | 'task_id' | 'request_id' | 'is_summary'>,
): StaffSummary | null {
  if (message.is_summary === false) return null;
  const guess = message.is_summary === undefined;
  if (guess && (message.role !== 'staff' || !message.request_id || message.task_id !== null)) return null;
  const [heading = '', ...lines] = message.body.split('\n');
  if (guess && !headingPattern.test(heading)) return null;
  const entries: SummaryEntry[] = [];
  for (const line of lines) {
    const match = entryPattern.exec(line);
    if (!match) return null;
    entries.push({ name: match[1] ?? '', agentId: match[2] ?? '', status: match[3] ?? '', detail: match[4] ?? '' });
  }
  return entries.length > 0 ? { heading, entries } : null;
}
