// What the tables client sends and reports, and which controls each person gets.
import { tableColumnKind, tableRefusal, tableRefusalMessages, tableRowFilter, tableUpdate } from '@brain-ripple/contracts/tables';
import { afterEach, expect, test, vi } from 'vitest';

import { onUnauthorized } from './api.ts';
import {
  accessOf, canCreate, filterOps, httpDataTablesApi, levelChoices, levelUpdate, makeFilter, openedLevel, readsOnly, StaleRow,
} from './data-tables-api.ts';
import type { Cell } from './data-tables-api.ts';

afterEach(() => { vi.unstubAllGlobals(); });
const answer = (status: number, body: unknown) => {
  const fetch = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(() => Promise.resolve(new Response(JSON.stringify(body), { status })));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

const row = {
  id: 'drw_1', cells: { dc_1: '別人寫的' }, version: 4, created_by: 'usr_a', updated_by: 'usr_b', by_agent: false,
  created_at: '2026-12-12T09:00:00.000Z', updated_at: '2026-12-12T09:00:00.000Z',
};

test('every refusal of the server reads as the contract sentence and keeps its code', async () => {
  for (const code of tableRefusal.options) {
    answer(code.startsWith('invalid') ? 400 : 409, { error: { code, message: 'x', retryable: false } });
    await expect(httpDataTablesApi.addColumn('dt_1', { name: 'a', position: 0, kind: 'text', required: false }), code).rejects
      .toMatchObject({ code, message: tableRefusalMessages[code] });
  }
});

test('other failures say what happened; creating a table has its own words', async () => {
  const input = { name: 'a', data_level: 'internal' as const, scope: 'personal' as const, columns: [] };
  for (const [status, changed, created] of [
    [403, '你沒有權限做這項變更。這張表的設定或你的職等可能剛改過，請重新整理。', '你不能建立這個等級的資料表。'],
    [404, '找不到這張資料表、欄位或這一列：可能剛被刪除，或你已經沒有權限。', '找不到這個頻道，或你已經不在裡面。'],
    [413, '這一列的內容太多，請縮短後再試。', '這一列的內容太多，請縮短後再試。'],
  ] as const) {
    answer(status, { error: { code: 'X', message: 'x' } });
    await expect(httpDataTablesApi.updateRow('dt_1', 'drw_1', {}, 1)).rejects.toMatchObject({ status, message: changed });
    await expect(httpDataTablesApi.create(input)).rejects.toMatchObject({ status, message: created });
  }
});

test('stale_row: the edit names its version, and the failure carries the row as it is now', async () => {
  const fetch = answer(409, { error: { code: 'stale_row', message: 'x', retryable: false }, row });
  const failure: unknown = await httpDataTablesApi.updateRow('dt_1', 'drw_1', { dc_1: 'a' }, 3).catch((problem: unknown) => problem);
  expect(failure).toBeInstanceOf(StaleRow);
  expect(failure).toMatchObject({ status: 409, code: 'stale_row', message: '這一列剛被別人改過，已換成最新內容。', row });
  expect(fetch.mock.calls[0]?.[0]).toBe('/api/tables/dt_1/rows/drw_1');
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'PATCH', body: JSON.stringify({ cells: { dc_1: 'a' }, version: 3 }) });
});

test('a cell saved after the session ended tells the sign-in page', async () => {
  const expired = vi.fn();
  const unregister = onUnauthorized(expired);
  answer(401, { error: { code: 'UNAUTHENTICATED', message: 'x' } });
  await expect(httpDataTablesApi.updateRow('dt_1', 'drw_1', { dc_1: 'a' }, 3)).rejects.toMatchObject({ status: 401 });
  unregister();
  expect(expired).toHaveBeenCalledTimes(1);
});

const place = (scope: 'personal' | 'channel' | 'tenant') => ({ scope, owner_id: 'usr_a', channel_id: scope === 'channel' ? 'chn_1' : null });
const none = { write: false, manage: false };

test('a guest gets no write control, on any table', () => {
  expect(canCreate({ userId: 'usr_b', tier: 'guest' })).toBe(false);
  expect(accessOf(place('channel'), { userId: 'usr_b', tier: 'guest' }, [])).toEqual(none);
});

test('no control shows before the server has said who this is', () => {
  expect(canCreate({ userId: 'usr_a' })).toBe(false);
  expect(accessOf(place('personal'), { userId: 'usr_a' }, [])).toEqual(none);
});

test('the read-only line waits until the server has said who this is, and never shows to someone who may change the table', () => {
  for (const scope of ['personal', 'channel', 'tenant'] as const) expect(readsOnly(place(scope), { userId: 'usr_a' }), scope).toBe(false);
  expect(readsOnly(place('personal'), { userId: 'usr_a', tier: 'inner' })).toBe(false);
  expect(readsOnly(place('tenant'), { userId: 'usr_b', tier: 'core' })).toBe(false);
  expect(readsOnly(place('tenant'), { userId: 'usr_b', tier: 'inner' })).toBe(true);
  expect(readsOnly(place('channel'), { userId: 'usr_b', tier: 'guest' })).toBe(true);
});

test('a company table changes only for its creator and the core tier', () => {
  expect(accessOf(place('tenant'), { userId: 'usr_b', tier: 'inner' }, [])).toEqual(none);
  expect(accessOf(place('tenant'), { userId: 'usr_b', tier: 'core' }, [])).toEqual({ write: true, manage: true });
  expect(accessOf(place('tenant'), { userId: 'usr_a', tier: 'outer' }, [])).toEqual({ write: true, manage: true });
});

test('a channel table: members write; its creator, an owner of that channel and core manage', () => {
  const channel = (id: string, my_role: 'owner' | 'member') => ({ id, name: id, my_role, archived: false });
  const inner = { userId: 'usr_b', tier: 'inner' as const };
  expect(accessOf(place('channel'), inner, [channel('chn_1', 'member'), channel('chn_2', 'owner')])).toEqual({ write: true, manage: false });
  expect(accessOf(place('channel'), inner, [channel('chn_1', 'owner')])).toEqual({ write: true, manage: true });
  expect(accessOf(place('channel'), { userId: 'usr_a', tier: 'inner' }, [channel('chn_1', 'member')])).toEqual({ write: true, manage: true });
  expect(accessOf(place('channel'), { userId: 'usr_b', tier: 'core' }, [channel('chn_1', 'member')])).toEqual({ write: true, manage: true });
});

test('levels stop at the person\'s own, and only core may lower one', () => {
  expect(levelChoices({ userId: 'usr_b', tier: 'outer' })).toEqual(['public', 'internal']);
  expect(levelChoices({ userId: 'usr_b', tier: 'inner' }, 'internal')).toEqual(['internal', 'confidential']);
  expect(levelChoices({ userId: 'usr_b', tier: 'core' }, 'confidential')).toEqual(['public', 'internal', 'confidential', 'secret']);
});

test('a changed level is saved with the level the form opened with; an unchanged one sends neither', () => {
  const opened = openedLevel({ userId: 'usr_b', tier: 'core' }, 'internal');
  expect(opened).toEqual({ seen: 'internal', level: 'internal', levels: ['public', 'internal', 'confidential', 'secret'] });
  const changed = levelUpdate(opened, 'confidential');
  expect(changed).toEqual({ data_level: 'confidential', expected_data_level: 'internal' });
  expect(tableUpdate.safeParse(changed).success).toBe(true);
  expect(levelUpdate(opened, 'internal')).toEqual({});
  // Someone who may not change the level has no choice in the form.
  expect(levelUpdate(opened, '')).toEqual({});
});

test('every comparison offered for a column kind makes a filter the contract takes', () => {
  const values: Record<string, Cell> = { number: 3, date: '2026-12-16' };
  for (const kind of tableColumnKind.options) {
    for (const op of filterOps(kind)) {
      const filter = makeFilter({ id: 'dc_1', kind }, op.key, op.value ? values[kind] ?? 'x' : null);
      expect(tableRowFilter.safeParse(filter).success, `${kind} ${op.key}`).toBe(true);
      for (const unfinished of [null, Number.NaN]) if (op.value) expect(makeFilter({ id: 'dc_1', kind }, op.key, unfinished)).toBeNull();
    }
  }
  expect(makeFilter({ id: 'dc_1', kind: 'checkbox' }, 'neq', null)).toEqual({ column_id: 'dc_1', op: 'neq', value: true });
});
