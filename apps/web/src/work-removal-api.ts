import { dmApiPaths, taskRemovalCreate, taskRemovalRecord } from '@brain-ripple/contracts/dm';
import type { TaskRemoval } from '@brain-ripple/contracts/dm';
import type { MessageRemovalReason } from '@brain-ripple/contracts/chat';

import { apiFailure, fetchWithLimits, knownSentence } from './api.ts';
import { tierName } from './tier-names.ts';

export type WorkTarget = TaskRemoval['target'];
export type RemoveWork = (target: WorkTarget, id: string, reason: MessageRemovalReason) => Promise<TaskRemoval>;

/** apps/api task-removal.ts: the two reasons of a 409. Shown as they came; any other text reads as `messages`. */
export const removalRefusals = { removed: '這項已經移除。', open: '工作還沒結束，結束後才能移除它的成果。' } as const;
const known: ReadonlySet<string> = new Set(Object.values(removalRefusals));
const messages = {
  get 403() { return `只有${tierName('core')}能移除。`; },
  404: '找不到這個編號，請向給你連結的人確認。',
  409: '這項已經移除，或工作還沒結束。',
};

export const httpRemoveWork: RemoveWork = async (target, id, reason) => {
  const path = target === 'output' ? dmApiPaths.removeOutput : dmApiPaths.removeAttachment;
  const response = await fetchWithLimits(path(encodeURIComponent(id)), {
    credentials: 'include', cache: 'no-store', method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(taskRemovalCreate.parse({ reason })),
  });
  if (response.ok) return taskRemovalRecord.parse(await response.json());
  const sentence = response.status === 409 ? await knownSentence(response, known) : undefined;
  throw apiFailure(response.status, sentence ? { ...messages, 409: sentence } : messages);
};
