// The files under a message to an Agent, in the open conversation and in an older one. FAKE data only.
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { Attachment } from '@brain-ripple/contracts/dm';
import { messageRemovedLabel } from '@brain-ripple/contracts/chat';

import type { Agent, AgentsApi, StaffMessage } from '../agents-api.ts';
import type { AgentsState } from '../use-agents.ts';
import { Turn } from './agent-dm.tsx';
import type { DmApi } from './dm-api.ts';
import { PastThread } from './past-agent-dm.tsx';

const at = '2026-12-01T03:00:00.000Z';
const item: StaffMessage = {
  id: 'stm_1', owner_id: 'usr_alice', agent_id: 'agt_writer', role: 'user', body: '整理名單', task_id: null, approval_id: null, created_at: at,
};
const file = (over: Partial<Attachment> = {}) => ({
  id: 'att_fake', name: '筆記.md', mime_type: 'text/markdown', size: 12, data_level: 'internal', status: 'ready', task_id: null, created_at: at, ...over,
} as Attachment);
const nothing = vi.fn();
const inTurn = (sent: Attachment) => renderToStaticMarkup(
  <Turn item={item} agent={{ id: 'agt_writer', name: '寫作助理', kind: 'personal', owner_id: 'usr_alice' } as Agent} me="usr_alice"
    dm={{} as DmApi} stoppedHere={false} shown={[item]} agents={{ api: {}, tier: 'inner', tasks: new Map(), approvals: [] } as unknown as AgentsState}
    live={new Map()} extra={{ attachments: [sent] }} decided={new Map()} onDecided={nothing} onRetry={nothing} onCopy={nothing} onGrow={nothing} />);
const inPast = (sent: Attachment) => renderToStaticMarkup(
  <PastThread more={false} agents={{ api: {} as AgentsApi, tier: 'inner' }} items={[{ ...item, attachments: [sent] }]} />);

/** Each link of the page: its words, where it leads, the name it saves as, and what pressing it opens. */
const links = (html: string) => [...html.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map(([, marks = '', words]) => {
  const mark = (name: string) => new RegExp(`(?:^| )${name}="([^"]*)"`).exec(marks)?.[1];
  return [words, mark('href'), mark('download'), mark('aria-haspopup')];
});
const opens = [
  ['📎 筆記.md', '/api/attachments/att_fake', '筆記.md', 'dialog'],
  ['下載', '/api/attachments/att_fake', '筆記.md', undefined],
];

test('a file sent in the open conversation with an Agent can be opened and downloaded', () => {
  expect(links(inTurn(file()))).toEqual(opens);
});

test('a file sent in an older conversation with an Agent can be opened and downloaded', () => {
  expect(links(inPast(file()))).toEqual(opens);
});

test('a PDF sent to an Agent downloads when pressed', () => {
  const pdf = file({ name: '報價單.pdf', mime_type: 'application/pdf' });
  for (const html of [inTurn(pdf), inPast(pdf)]) {
    expect(links(html)).toEqual([['📎 報價單.pdf', '/api/attachments/att_fake', '報價單.pdf', undefined]]);
  }
});

test('a file that is no longer there keeps its place in the list and leads nowhere', () => {
  for (const show of [inTurn, inPast]) {
    const removed = show(file({ status: 'removed' }));
    expect(removed).toContain('📎 ' + messageRemovedLabel);
    expect(removed).not.toContain('att_fake');
    expect(links(removed)).toEqual([]);
    const refused = show(file({ status: 'rejected' }));
    expect(refused).toContain('📎 筆記.md');
    expect(links(refused)).toEqual([]);
  }
});
