import type { Dm } from '@brain-ripple/contracts/chat';
import type { MessageSearchHit } from '@brain-ripple/contracts/search';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { peerLeft } from './conversation.tsx';
import { dmNames, dmTitle } from './dm-names.ts';
import { hitPlace } from './search.tsx';
import { Sidebar } from './sidebar.tsx';

const time = '2026-12-14T00:00:00.000Z';
const people = new Map([['usr_carol', 'Carol'], ['usr_grace', 'Grace'], ['usr_heidi', 'Heidi']].map(([id = '', name = '']) =>
  [id, { id, name, email: name + '@example.test' }] as const));
const base = { tenant_id: 'tnt_bell', created_at: time, last_message_at: null };
const pair: Dm = { ...base, id: 'dm_pair', kind: 'pair', member_ids: ['usr_carol', 'usr_grace'] };
const group: Dm = { ...base, id: 'dm_group', kind: 'group', member_ids: ['usr_carol', 'usr_grace', 'usr_heidi'] };

test('the column names everyone else in a group and how many people read it', () => {
  const html = renderToStaticMarkup(<Sidebar route={{ view: 'home' }} section="chat" me="usr_grace" channels={[]} dms={[pair, group]}
    members={people as never} unread={new Map()} companyAgents={[]} onNavigate={vi.fn()} />);
  expect(html).toContain('>Carol<');
  expect(html).toContain('>（3 人）Carol、Heidi<');
});

test('the page title names everyone else in a group; a pair reads as before', () => {
  expect(dmTitle(group, 'usr_grace', people)).toBe('私訊：（3 人）Carol、Heidi');
  expect(dmTitle(pair, 'usr_grace', people)).toBe('私訊：Carol');
  expect(dmTitle(pair, 'usr_grace', new Map())).toBe('私訊');
  expect(dmTitle(undefined, 'usr_grace', people)).toBe('私訊');
  // The number of people never depends on the member list or on the optional kind.
  expect(dmTitle(group, 'usr_grace', new Map())).toBe('私訊：（3 人）成員、成員');
  expect(dmNames({ ...group, kind: undefined }, 'usr_grace', people)).toBe('（3 人）Carol、Heidi');
});

test('a search result in a group names everyone else in it', () => {
  const hit = (dmId: string) => ({ kind: 'dm', id: 'dmm_1', dm_id: dmId } as MessageSearchHit);
  const chat = { channels: [], dms: [pair, group], me: 'usr_grace', memberMap: people as never };
  expect(hitPlace(hit('dm_group'), chat)).toBe('私訊：（3 人）Carol、Heidi');
  expect(hitPlace(hit('dm_pair'), chat)).toBe('私訊：Carol');
  expect(hitPlace(hit('dm_gone'), chat)).toBe('私訊：成員');
});

test('a group reads 「已離開」 only once every other person left, also when the server does not say', () => {
  const here = (...ids: string[]) => ids.map(id => ({ id }));
  expect(peerLeft(group.member_ids, 'usr_grace', here('usr_grace', 'usr_heidi'))).toBe(false);
  expect(peerLeft(group.member_ids, 'usr_grace', here('usr_grace'))).toBe(true);
});
