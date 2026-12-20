import type { AgentTask, Approval, DecisionCard, TaskStatus } from '@brain-ripple/contracts/a2a';
import type { LevelRaise } from '@brain-ripple/contracts/dm';
import type { Tier } from '@brain-ripple/contracts/members';
import type { WorkItem, WorkStatus } from '@brain-ripple/contracts/work-graph';

import { canDecideRaise } from './agent-thread/thread-model.ts';

export type HomeColumn = 'needs-me' | 'doing' | 'waiting';

/** The home page's columns, in order. The ids are the headings jumpToColumn scrolls to (from the run status on the rail, or
 *  back to 要你處理 from what the staff did today). */
export const homeColumns = [
  { key: 'needs-me', id: 'home-needs-me', label: '要你處理' },
  { key: 'doing', id: 'home-doing', label: '進行中' },
  { key: 'waiting', id: 'home-waiting', label: '等待中' },
] as const satisfies readonly { key: HomeColumn; id: string; label: string }[];

/** On a phone only one column is shown, so it has to be picked before the page can scroll to it. */
export function jumpToColumn(key: HomeColumn) {
  requestAnimationFrame(() => { document.getElementById('home-' + key)?.scrollIntoView({ block: 'start' }); });
}

/**
 * The tasks that 要你處理 shows as a card, so the other two columns neither list nor count them. A decision card counts
 * only while it waits for an answer, as in needsMeCount: an answered, expired or stopped one stays on the page until
 * the next reload, and its work is listed and counted where it is now.
 */
export function tasksWithCard(parts: {
  approvals: readonly Pick<Approval, 'task_id'>[]; kept: readonly Pick<Approval, 'task_id'>[];
  cards: readonly Pick<DecisionCard, 'task_id' | 'status'>[]; raises: readonly Pick<LevelRaise, 'task_id'>[];
}): ReadonlySet<string> {
  return new Set([
    ...parts.approvals.map(card => card.task_id), ...parts.kept.map(card => card.task_id),
    ...parts.cards.filter(card => card.status === 'pending').map(card => card.task_id), ...parts.raises.map(card => card.task_id),
  ]);
}

const moving: readonly TaskStatus[] = ['queued', 'waiting_bridge', 'waiting_quota', 'running'];

/**
 * Where the unfinished tasks of one request are listed: together, so 「全部取消」 always means the whole request, under
 * 進行中 while any of them moves. A request that only waits for me is already there as its cards (an approval, a
 * decision, a kept draft, a raised limit) and is not listed a second time; without a card it is listed, never dropped.
 */
export function requestColumn(tasks: readonly Pick<AgentTask, 'id' | 'status'>[], withCard: ReadonlySet<string>): 'doing' | 'waiting' | undefined {
  if (tasks.some(task => moving.includes(task.status))) return 'doing';
  return tasks.every(task => withCard.has(task.id)) ? undefined : 'waiting';
}

const workColumns: Readonly<Record<WorkStatus, 'doing' | 'waiting' | undefined>> = {
  open: 'doing', in_progress: 'doing', waiting: 'waiting', in_review: 'waiting', done: undefined, cancelled: undefined,
};

/** My own unfinished work items of one column, the last changed first. */
export function workInColumn(work: readonly WorkItem[], me: string, column: 'doing' | 'waiting') {
  return work.filter(item => item.owner_id === me && workColumns[item.status] === column)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/** How much open work to point at under 進行中. Only core and inner members may claim work (the server refuses
 *  the others), so nobody else is told about it. */
export function claimableCount(tier: Tier | undefined, work: readonly Pick<WorkItem, 'status'>[] | undefined) {
  if (tier !== 'core' && tier !== 'inner') return 0;
  return work?.filter(item => item.status === 'open').length ?? 0;
}

/** Raised limits that I have to answer, of work that is not over yet. */
export function waitingRaises(raises: ReadonlyMap<string, readonly LevelRaise[]>, open: readonly Pick<AgentTask, 'id'>[], me: string) {
  return open.flatMap(task => raises.get(task.id) ?? []).filter(raise => canDecideRaise(raise, me));
}
