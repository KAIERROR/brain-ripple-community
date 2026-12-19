import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { parseRoute, routeHash } from './route.ts';
import type { Route } from './route.ts';
import type { Channel } from '@brain-ripple/contracts/chat';
import type { MessageSearchResult } from '@brain-ripple/contracts/search';
import {
  apiParams, dayStart, formToQuery, Highlighted, hitRoute, hitsIn, queryToForm, resultAfter, SearchBox, searchRoute,
} from './search.tsx';

test('routes: search query and the message to show round-trip through the hash', () => {
  const routes: Route[] = [
    { view: 'search', query: 'q=%E9%A0%90%E7%AE%97&scope=dms' },
    { view: 'search', query: '' },
    { view: 'channel', id: 'chn_x', topic: 'S2 驗收', focus: 'msg_1' },
    { view: 'channel', id: 'chn_x', focus: 'msg_1' },
    { view: 'channel', id: 'chn_x', topic: 'a/b' },
    { view: 'dm', id: 'dm_y', focus: 'dmm_2' },
    { view: 'dm', id: 'dm_y' },
  ];
  for (const route of routes) expect(parseRoute(routeHash(route))).toEqual(route);
});

test('the form round-trips through the URL and maps days to the API range (the last day included)', () => {
  const form = { q: '預算 會議', scope: 'channels', channel_id: 'chn_a', person_id: 'usr_b', from_day: '2026-12-01', to_day: '2026-12-03' };
  expect(queryToForm(formToQuery(form))).toEqual(form);
  expect(formToQuery({ ...form, scope: 'all', channel_id: '', person_id: '', from_day: '', to_day: '' })).toBe('q=%E9%A0%90%E7%AE%97+%E6%9C%83%E8%AD%B0');
  const params = apiParams(form, 'c');
  expect(params.get('from')).toBe(dayStart('2026-12-01'));
  expect(params.get('to')).toBe(dayStart('2026-12-04'));
  expect(params.get('to')).toBe(dayStart('2026-12-03', 1));
  expect(params.get('cursor')).toBe('c');
  // A channel filter is not sent when searching DMs only.
  expect(apiParams({ ...form, scope: 'dms' }).has('channel_id')).toBe(false);
  expect(apiParams({ ...form, scope: 'all' }).has('scope')).toBe(false);
});

test('matches are marked, case-insensitively, and text is escaped', () => {
  const html = renderToStaticMarkup(<Highlighted text="<b>Budget</b> 預算" terms={['budget', '預算']} />);
  expect(html).toBe('&lt;b&gt;<mark>Budget</mark>&lt;/b&gt; <mark>預算</mark>');
});

test('the sidebar search box is a labelled search form', () => {
  const html = renderToStaticMarkup(<SearchBox onNavigate={() => undefined} />);
  expect(html).toContain('role="search"');
  expect(html).toContain('aria-label="搜尋訊息"');
});

const found: MessageSearchResult = {
  items: [
    { kind: 'channel', id: 'msg_a', channel_id: 'chn_x', topic: '一般', author_id: 'usr_a', via_agent_id: null,
      created_at: '2026-12-09T03:00:00.000Z', snippet: 'FAKE 密碼 hunter2 預算表' },
    { kind: 'dm', id: 'dmm_b', dm_id: 'dm_y', author_id: 'usr_b', created_at: '2026-12-09T02:00:00.000Z', snippet: '預算表在哪' },
    { kind: 'channel', id: 'msg_c', channel_id: 'chn_x', topic: '一般', author_id: 'usr_a', via_agent_id: null,
      created_at: '2026-12-09T01:00:00.000Z', snippet: '預算表我放雲端了' },
  ],
  next_cursor: null, total: 3, total_capped: false,
};
const ids = (result: MessageSearchResult) => result.items.map(hit => hit.id);

test('a removed or deleted message leaves the results and the count; its snippet is gone', () => {
  const after = resultAfter(found, [{ id: 'msg_a', body: '', removed: true }, { id: 'dmm_b', body: '', removed: true }], ['預算表']);
  expect(ids(after)).toEqual(['msg_c']);
  expect(after.total).toBe(1);
  expect(JSON.stringify(after)).not.toContain('hunter2');
});

test('an edited message shows its new text when it still has every term, and leaves when it does not', () => {
  const kept = resultAfter(found, [{ id: 'msg_a', body: '預算表改放 @[Bob](usr_b) 那邊', removed: false }], ['預算表']);
  expect(ids(kept)).toEqual(['msg_a', 'dmm_b', 'msg_c']);
  expect(kept.items[0]?.snippet).toBe('預算表改放 @Bob 那邊');
  expect(kept.total).toBe(3);
  const dropped = resultAfter(found, [{ id: 'msg_a', body: '貼錯了，請忽略', removed: false }], ['預算表']);
  expect(ids(dropped)).toEqual(['dmm_b', 'msg_c']);
  expect(dropped.total).toBe(2);
  expect(JSON.stringify(dropped)).not.toContain('hunter2');
  // Every term, as on the server: one of two is not enough.
  expect(ids(resultAfter(found, [{ id: 'msg_a', body: '預算表', removed: false }], ['預算表', '密碼']))).toEqual(['dmm_b', 'msg_c']);
});

test('a change to a message that is not a result changes nothing; a later page has no count to move', () => {
  expect(resultAfter(found, [{ id: 'msg_other', body: '', removed: true }], ['預算表'])).toBe(found);
  const page = { ...found, total: null };
  expect(resultAfter(page, [{ id: 'msg_c', body: '', removed: true }], ['預算表']).total).toBeNull();
});

const channelX: Channel = {
  id: 'chn_x', tenant_id: 'tnt_bell', name: '產品', description: '', visibility: 'private', data_level: 'internal', unit: null,
  archived: false, created_by: 'usr_a', created_at: '2026-12-09T00:00:00.000Z', updated_at: '2026-12-09T00:00:00.000Z',
  my_role: 'member', member_count: 3,
};

test('hits in a channel I am not in any more are not shown, also one I can still browse; DM hits stay', () => {
  const shown = (channels: Channel[]) => hitsIn(found.items, channels).map(hit => hit.id);
  expect(shown([channelX])).toEqual(['msg_a', 'dmm_b', 'msg_c']);
  expect(shown([{ ...channelX, visibility: 'public', my_role: null }])).toEqual(['dmm_b']);
  expect(shown([{ ...channelX, id: 'chn_other' }])).toEqual(['dmm_b']);
  expect(shown([])).toEqual(['dmm_b']);
});

test('a hit opens its conversation on that message; the search page opens with the text and no other condition', () => {
  expect(found.items.slice(0, 2).map(hitRoute)).toEqual([
    { view: 'channel', id: 'chn_x', topic: '一般', focus: 'msg_a' }, { view: 'dm', id: 'dm_y', focus: 'dmm_b' },
  ]);
  expect(searchRoute('預算 會議')).toEqual({ view: 'search', query: 'q=%E9%A0%90%E7%AE%97+%E6%9C%83%E8%AD%B0' });
  expect(parseRoute(routeHash(searchRoute('100% a/b')))).toEqual(searchRoute('100% a/b'));
});
