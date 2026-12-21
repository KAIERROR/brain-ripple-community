import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import type { Attachment, DmThreadMessage } from '@brain-ripple/contracts/dm';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import type { AgentTask, StaffMessage } from './agents-api.ts';
import { ApiFailure } from './api.ts';
import { removalRefusals } from './work-removal-api.ts';
import type { RemoveWork } from './work-removal-api.ts';

interface Store {
  me: string;
  task: (id: string) => AgentTask | undefined;
  putTask: (task: AgentTask) => void;
  /** Every stored message list of this fake API; changed in place. */
  threads: () => Iterable<(StaffMessage | DmThreadMessage)[]>;
  files: Map<string, Attachment>;
  emit: (event: ServerEvent) => void;
}

const label = (text: string | null) => text === null ? null : taskRemovedLabel;
const refuse = (status: number, sentence?: string) => Promise.reject(new ApiFailure(status, sentence ? { [status]: sentence } : undefined));

export function mockRemoveWork(store: Store): RemoveWork {
  const change = (edit: (message: StaffMessage | DmThreadMessage) => StaffMessage | DmThreadMessage) => {
    for (const list of store.threads()) list.forEach((message, index) => { list[index] = edit(message); });
  };
  return (target, id, reason) => {
    const file = target === 'attachment' ? store.files.get(id) : undefined;
    const task = store.task(target === 'output' ? id : file?.task_id ?? '');
    if (!task) return refuse(404);
    const open = !finalTaskStatuses.includes(task.status);
    if (target === 'output') {
      if (task.output_removed) return refuse(409, removalRefusals.removed);
      if (open) return refuse(409, removalRefusals.open);
      const removed: AgentTask = {
        ...task, output_removed: true, summary: label(task.summary), result: label(task.result), error_message: label(task.error_message),
      };
      change(message => message.task_id === id && message.role !== 'user' ? { ...message, body: taskRemovedLabel } : message);
      store.putTask(removed);
      store.emit({ type: 'task.updated', task: removed });
    } else {
      if (!file || file.status === 'removed') return refuse(409, removalRefusals.removed);
      const removed: Attachment = { ...file, status: 'removed', name: taskRemovedLabel, size: 0 };
      store.files.set(id, removed);
      change(message => 'attachments' in message && message.attachments?.some(item => item.id === id)
        ? { ...message, attachments: message.attachments.map(item => item.id === id ? removed : item) } : message);
      store.emit({ type: 'task.updated', task });
    }
    return Promise.resolve({
      target, task_id: task.id, attachment_id: target === 'attachment' ? id : null, reason, removed_by: store.me,
      removed_at: new Date().toISOString(), sent_to_open_task: target === 'attachment' && open,
    });
  };
}
