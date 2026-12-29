import type { AgentAskAnswer, BridgeEvent, eventsResponse } from '@brain-ripple/contracts/bridge';
import type { z } from 'zod';

import type { BridgeTask } from './scenario.ts';

type EventResult = z.infer<typeof eventsResponse>['results'][number];
/** What an Agent sends to other Agents: a question in its own words, a fixed question, or its answer to one. */
export type AgentSpeech = Extract<BridgeEvent, { type: 'agent_message' | 'agent_ask' }>;
/**
 * What came of it, sent once. posted: it is in the channel; `refused` is how many of the asked Agents it did not reach.
 * approved: its owner approved it, and whom it reached is not said. rewrite: the owner wants other words. dropped: the
 * owner did not agree, or did not answer in time. unsure: no clear answer came, so it may or may not be there.
 */
export type AgentSpeechResult =
  | { outcome: 'posted'; refused: number; answer?: AgentAskAnswer }
  | { outcome: 'denied'; reason: EventResult['error_kind'] }
  | { outcome: 'approved' | 'dropped' | 'unsure' }
  | { outcome: 'rewrite'; note: string };

/** A little over the 24 hours of the owner's card: when this ends, the card has ended too and can no longer send anything. */
export const ownerAnswerMaxMs = (24 * 60 + 10) * 60_000;

/**
 * The Agents this task may ask, or undefined. The one place that decides it on this side. The service offers a list only to
 * work a person started by naming the Agent in a channel. Work that carries a mark of another kind (a private message, the
 * owner's computer or Drive, a change to prepare, a dispatch card) is refused here even if a list comes with it. The
 * service decides the rest, and checks again when a question is sent.
 */
export function askableAgents(task: BridgeTask) {
  if (task.a2a?.role !== 'ask') return undefined;
  const elsewhere = [task.staff_plan, task.stream, task.local, task.drive, task.change_drafts, task.conversation_id,
    task.history?.length, task.dispatch_card];
  return elsewhere.some(Boolean) ? undefined : task.a2a.agents;
}

/** Work that answers another Agent's question, or sums up the answers. It only reads and writes text. */
export const answersOnly = (task: Pick<BridgeTask, 'a2a'>) => task.a2a?.role === 'reply' || task.a2a?.role === 'merged';

/** Such a task without anything that acts or reaches the owner's other sources, also when the service sent it. */
export function withoutActions(task: BridgeTask): BridgeTask {
  if (!answersOnly(task)) return task;
  const { task_id, agent, prompt, context, data_level, allowed_accounts, attachments, a2a } = task;
  return { task_id, agent, prompt, context, action_level: 'A0', data_level, allowed_accounts, ...(attachments && { attachments }), a2a };
}

