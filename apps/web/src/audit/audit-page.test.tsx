// What the audit page says about a record and about the list. Made-up records only.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { parseRoute, routeHash } from '../route.ts';
import { newQueryClient, QueryAndParts } from '../ui/query-and-parts.tsx';
import { httpAuditRecordsApi, parseAuditPage } from './audit-api.ts';
import type { AuditPageOfRecords, AuditRecord, AuditRecordsApi } from './audit-api.ts';
import { searchOf } from './audit-filter.ts';
import { AuditPage, listWords } from './audit-page.tsx';
import { namesOf, personChoices } from './audit-rows.ts';
import { AuditTable } from './audit-table.tsx';

const record = (id: string, extra: Partial<AuditRecord> = {}): AuditRecord => ({
  id, recorded_at: '2026-12-24T00:07:31.000Z', action: 'auth.login', actor_id: 'usr_bob', object: null, agent_id: null,
  conversation_id: null, result: 'other', reason: null, details: {}, ...extra,
});
const pageOf = (items: AuditRecord[], extra: Partial<AuditPageOfRecords> = {}) => parseAuditPage({
  items, people: [{ id: 'usr_bob', name: 'Bob', state: 'member' }, { id: 'usr_dana', name: 'Dana', state: 'left' }, { id: 'usr_gone', name: null, state: 'left' }],
  agents: [{ id: 'agt_qa', name: '測試助理' }], next_cursor: null, scan_stopped: false, ...extra,
});
afterEach(() => { vi.unstubAllGlobals(); });
const table = (...items: AuditRecord[]) => renderToStaticMarkup(
  <AuditTable records={items} names={namesOf([pageOf(items)], id => id === 'chn_site' ? '官網改版' : undefined, [])} />);

test('a blocked tool call says who, what, about what, with which Agent, that it was blocked, and why', () => {
  const markup = table(record('aud_1', { action: 'mcp.call_voided', object: { kind: 'task', id: 'tsk_1' }, agent_id: 'agt_qa',
    result: 'blocked', reason: 'tool_off' }));
  for (const words of ['Bob', '一次工具呼叫作廢，沒有執行', '工作：tsk_1', '測試助理', '擋下', '原因：工具已關閉']) expect(markup).toContain(words);
});

test('a record that was not blocked does not say it went well', () => {
  const markup = table(record('aud_1'));
  expect(markup).toContain('其他');
  expect(markup).not.toMatch(/擋下|成功|原因/);
});

test('an event and an object this page does not know get general words, and a detail it does not know does not hide the row', () => {
  const items = pageOf([record('aud_1', { action: 'robot.arrived', object: { kind: 'robot', id: 'rob_1' }, details: { wheels: 4 } })]).items;
  const markup = table(...items);
  expect(markup).toContain('其他事件');
  expect(markup).toContain('其他：rob_1');
  expect(markup).not.toContain('robot');
});

test('names that are missing are said, not guessed: a record that names no person, a failed sign-in, someone who left, a channel without a name here', () => {
  const nobody = table(record('aud_1', { actor_id: null, action: 'schedule.fired' }));
  expect(nobody).toContain('沒有對應的人');
  expect(nobody).not.toContain('系統');
  expect(table(record('aud_1', { actor_id: null, action: 'auth.login_failed' }))).toContain('還不知道是誰');
  expect(table(record('aud_1', { actor_id: 'usr_dana' }))).toContain('Dana（已離開）');
  expect(table(record('aud_1', { actor_id: 'usr_gone' }))).toContain('查不到的人');
  expect(table(record('aud_1', { conversation_id: 'chn_site' }))).toContain('官網改版');
  expect(table(record('aud_1', { conversation_id: 'chn_other' }))).toContain('查不到名稱的頻道');
});

test('the person whom a record is also about is named', () => {
  const markup = table(record('aud_1', { action: 'channel.member_added', object: { kind: 'channel', id: 'chn_site' }, details: { member_id: 'usr_dana' } }));
  expect(markup).toContain('頻道：官網改版');
  expect(markup).toContain('相關的人：Dana（已離開）');
});

test('a new primary admin is named, and the workspace is shown without its id', () => {
  const markup = table(record('aud_1', { action: 'workspace.admin_transferred', object: { kind: 'tenant', id: 'tnt_1' },
    details: { from_user_id: 'usr_bob', to_user_id: 'usr_dana', reason: 'handover' } }));
  expect(markup).toContain('工作區');
  expect(markup).not.toContain('tnt_1');
  expect(markup).toContain('相關的人：Dana（已離開）');
});

test('the id on a record of a payment is said to be that of its approval card', () => {
  const markup = table(record('aud_1', { action: 'payment.submitted', object: { kind: 'payment', id: 'apr_1' } }));
  expect(markup).toContain('付款，核准卡：apr_1');
  expect(markup).not.toContain('付款：apr_1');
});

test('there is a column for Agents only when a listed record has one', () => {
  expect(table(record('aud_1'))).not.toContain('Agent');
  expect(table(record('aud_1'), record('aud_2', { agent_id: 'agt_qa' }))).toMatch(/<th[^>]*>Agent<\/th>/);
});

test('whom the list can be narrowed to: members, people on the page, and the one chosen now; nobody without a name, nobody twice', () => {
  const members = [{ id: 'usr_bob', name: 'Bob' }, { id: 'usr_al', name: 'Al' }];
  expect(personChoices(members, [pageOf([])], undefined).map(person => person.name)).toEqual(['Al', 'Bob', 'Dana（已離開）']);
  expect(personChoices(members, [], { id: 'usr_dana', name: 'Dana（已離開）' }).map(person => person.id)).toEqual(['usr_al', 'usr_bob', 'usr_dana']);
});

test('the line above the list never calls an unfinished search finished', () => {
  const list = { pages: [], loading: false, loadingMore: false, problem: undefined, more: false, stopped: false, loadMore: vi.fn(), restart: vi.fn() };
  expect(listWords(list, 3, false)).toBe('3 筆');
  expect(listWords({ ...list, more: true }, 50, false)).toBe('目前列出 50 筆，可能還有更早的');
  expect(listWords({ ...list, more: true, stopped: true }, 5, true)).toBe('已查到 5 筆，還沒查完');
  expect(listWords({ ...list, more: true, stopped: true }, 0, true)).toBe('查到這裡還沒有符合的紀錄，可以繼續往前查。');
  expect(listWords({ ...list, stopped: true }, 0, true)).toBe('這段時間太長，沒有查完。請縮小時間範圍再查一次。');
  expect(listWords(list, 0, true)).toBe('沒有符合條件的紀錄。');
  expect(listWords(list, 0, false)).toBe('還沒有紀錄。');
  expect(listWords({ ...list, problem: '讀不到' }, 0, false)).toBe('');
});

test('the page says at once that it is reading, that private messages are not listed, and that not every refusal counts as blocked', () => {
  const api: AuditRecordsApi = { list: () => new Promise(() => undefined) };
  const markup = renderToStaticMarkup(<QueryAndParts><AuditPage api={api} members={[]} agents={[]} channelName={() => undefined} /></QueryAndParts>);
  expect(markup).toContain('正在讀稽核紀錄…');
  expect(markup).toContain('私訊的紀錄不會列在這裡');
  expect(markup).toContain('「被擋下」只列出一部分被拒絕、退回或作廢的事，找不到時可以再看「全部」。');
  expect(markup).not.toContain('還沒有紀錄');
});

test.each([
  [401, '登入已經失效，請重新登入。'], [403, '你現在不能看稽核紀錄。只有工作區的主要管理員可以看。'], [503, '現在查不了，或查太久。請縮小時間範圍再試一次。'],
])('after an answer of %i the page lists nothing any more and says why', async (status, why) => {
  const client = newQueryClient();
  // What is in the store is taken as it is, so that the page can be read without a browser.
  client.setDefaultOptions({ queries: { staleTime: Infinity, gcTime: Infinity } });
  const page = () => renderToStaticMarkup(
    <QueryAndParts><QueryClientProvider client={client}>
      <AuditPage api={httpAuditRecordsApi} members={[]} agents={[]} channelName={() => undefined} />
    </QueryClientProvider></QueryAndParts>);
  const queryKey = ['audit-records', searchOf({})];
  client.setQueryData(queryKey, { pages: [pageOf([record('aud_1', { object: { kind: 'task', id: 'tsk_1' } })])], pageParams: [undefined] });
  expect(page()).toContain('工作：tsk_1');

  vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}', { status })));
  const error = await httpAuditRecordsApi.list({}).then(() => undefined, (failure: unknown) => failure as Error);
  client.getQueryCache().find({ queryKey })?.setState({ status: 'error', error: error ?? null });
  const refused = page();
  expect(refused).toContain(why);
  expect(refused).toContain('再試一次');
  expect(refused).not.toMatch(/tsk_1|Bob|<table|1 筆|還沒有紀錄/);
});

test('the signal that gives a read up reaches the request', async () => {
  const sent: RequestInit[] = [];
  vi.stubGlobal('fetch', (_path: string, init: RequestInit) => { sent.push(init); return Promise.resolve(Response.json(pageOf([]))); });
  const { signal } = new AbortController();
  await httpAuditRecordsApi.list({}, signal);
  expect(sent.map(init => init.signal === signal)).toEqual([true]);
});

test('the 幕僚 is called 我的幕僚 in the records too, and any other Agent keeps the name that the server gives', () => {
  const client = newQueryClient();
  client.setDefaultOptions({ queries: { staleTime: Infinity, gcTime: Infinity } });
  const items = [record('aud_1', { agent_id: 'agt_staff' }), record('aud_2', { object: { kind: 'agent', id: 'agt_staff' } }), record('aud_3', { agent_id: 'agt_qa' })];
  // The server gives the name it keeps, and does not say which Agent is a 幕僚.
  const page = pageOf(items, { agents: [{ id: 'agt_staff', name: '幕僚 Agent' }, { id: 'agt_qa', name: '測試助理' }] });
  client.setQueryData(['audit-records', searchOf({})], { pages: [page], pageParams: [undefined] });
  const markup = renderToStaticMarkup(
    <QueryAndParts><QueryClientProvider client={client}>
      <AuditPage api={httpAuditRecordsApi} members={[]} agents={[{ id: 'agt_staff', kind: 'staff' }, { id: 'agt_qa', kind: 'team' }]} channelName={() => undefined} />
    </QueryClientProvider></QueryAndParts>);
  expect(markup).toContain('Agent：我的幕僚');
  expect(markup).toContain('測試助理');
  expect(markup).not.toContain('幕僚 Agent');
});

test('the page has an address of its own', () => {
  expect(parseRoute('#/audit')).toEqual({ view: 'audit' });
  expect(routeHash({ view: 'audit' })).toBe('#/audit');
});
