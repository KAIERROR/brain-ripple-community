// What one Agent does for me, sorted by who has to act next: which group a task is in, and which tasks wait on my answer.
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';
import type { TakeoverCard } from '@brain-ripple/contracts/takeover-payment';

import { tasksWithCard } from './home-columns.ts';
import { isAsker } from './request-groups.ts';
import { newerTask } from './use-agents.ts';

export type WorkGroup = 'needs-me' | 'running' | 'planned' | 'done' | 'stopped' | 'failed';

/** Without a card. A new status does not compile until it has a group. */
const byStatus: Readonly<Record<TaskStatus, WorkGroup>> = {
  queued: 'planned', waiting_bridge: 'planned', waiting_quota: 'planned',
  running: 'running', awaiting_approval: 'running',
  awaiting_decision: 'needs-me', on_hold: 'needs-me',
  succeeded: 'done', stopped: 'stopped', cancelled: 'stopped', failed: 'failed', blocked_policy: 'failed',
};

/** Finished work is never in 要你處理, also while its card is still on its way out: there is nothing left to answer. */
export function workGroup(task: Pick<AgentTask, 'id' | 'status'>, waitsOnMe: ReadonlySet<string>): WorkGroup {
  return !finalTaskStatuses.includes(task.status) && waitsOnMe.has(task.id) ? 'needs-me' : byStatus[task.status];
}

/**
 * The tasks that have a card for me to answer: an approval, a decision, a kept draft, a raised limit or a browser to take
 * over. `raises` are only the ones still to be answered (waitingRaises). `now` in milliseconds, as from useNow.
 */
export function workWaitingOnMe(cards: Parameters<typeof tasksWithCard>[0] & {
  takeovers: readonly Pick<TakeoverCard, 'task_id' | 'state' | 'expires_at'>[];
}, now: number): ReadonlySet<string> {
  return new Set([
    ...tasksWithCard(cards),
    ...cards.takeovers.filter(card => card.state === 'waiting' && Date.parse(card.expires_at) > now).map(card => card.task_id),
  ]);
}

/**
 * Each task once, whichever list has it: the two reads, and what the live list has of my work with this Agent. The newest
 * first, by when it was asked for, so that running work does not move about.
 */
export function agentWork(read: { open: readonly AgentTask[]; final: readonly AgentTask[] }, live: Iterable<AgentTask>, agentId: string, me: string) {
  const all = new Map<string, AgentTask>();
  const mine = [...live].filter(task => task.agent_id === agentId && isAsker(task, me));
  for (const task of [...read.open, ...read.final, ...mine]) all.set(task.id, newerTask(all.get(task.id), task));
  return [...all.values()].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
}
