// What the tests of a run's task folder share: a made-up task with one attachment, and an engine that looks at the folder.
import { join } from 'node:path';

import type { LocalEngine } from '../src/engine.ts';
import { pairingMark } from '../src/folders.ts';

export type Run = Parameters<LocalEngine['run']>[0];
export const task = (extra: Partial<Run['task']> = {}): Run['task'] => ({
  task_id: 'tsk_1', agent: { id: 'agt_mine', name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
  prompt: '整理', context: [], action_level: 'A3', data_level: 'internal', allowed_accounts: ['personal'],
  attachments: [{ id: 'att_pdf', name: '報價.pdf', mime_type: 'application/pdf', size: 15 }], ...extra,
});
export const tools = (): Run['tools'] => ({
  signal: new AbortController().signal,
  emit: () => Promise.resolve({ results: [] }),
  requestAction: () => Promise.resolve(true),
  attachment: () => Promise.resolve(new TextEncoder().encode('FAKE_ATTACHMENT')),
});
/** An engine that hands its run to `during`, while the task folder is there. */
export const engineDoing = (during: (input: Run) => Promise<void>): LocalEngine => ({
  id: 'claude', detect: () => Promise.resolve({ engine: 'claude', account: 'personal', models: ['sonnet'] }),
  run: async input => { await during(input); return { text: '好', model: 'sonnet' }; },
});
export const scopeOf = (key: string) => () => ({ key, conversationId: 'msg_conv1', agent: 'staff' as const });
export const rootsIn = (folder: string) =>
  ({ dataRoot: join(folder, 'data'), workRoot: join(folder, 'work'), projectsRoot: join(folder, 'projects') });
export const pairing = pairingMark('fake_pairing_token');
