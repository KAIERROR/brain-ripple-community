import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';
import type { Attachment } from '@brain-ripple/contracts/dm';

import type { AgentTask, Approval, StaffMessage } from './agents-api.ts';

export const withRemovalWords = (text: string) => text.replaceAll(taskRemovedLabel, messageRemovedLabel);
const orNone = <T extends string | null | undefined>(text: T) => typeof text === 'string' ? withRemovalWords(text) : text;

export function shownTask(task: AgentTask): AgentTask {
  const { handoff } = task;
  return {
    ...task, summary: orNone(task.summary), result: orNone(task.result), error_message: orNone(task.error_message),
    handoff: {
      ...handoff,
      task: { ...handoff.task, title: withRemovalWords(handoff.task.title), instructions: withRemovalWords(handoff.task.instructions) },
    },
  };
}

export function shownStaffMessage<T extends Pick<StaffMessage, 'role' | 'body'>>(message: T): T {
  return message.role === 'user' ? message : { ...message, body: withRemovalWords(message.body) };
}

export const shownApproval = (approval: Approval): Approval => (
  { ...approval, action: withRemovalWords(approval.action), detail: withRemovalWords(approval.detail) });

/** A removed file's name is the label itself (dm.ts attachmentRecord). */
export const shownFileName = (file: Pick<Attachment, 'name' | 'status'>) => file.status === 'removed' ? messageRemovedLabel : file.name;
