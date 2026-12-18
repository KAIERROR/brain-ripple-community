// What each person sees in a table: cells as plain text, and only the controls they may use.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test } from 'vitest';

import type { Cell, Column, Row, TableDetail } from './data-tables-api.ts';
import { ColumnForm, scopeNote, TableSettings } from './data-tables-forms.tsx';
import { TableGrid, UnsavedEdits } from './data-tables-views.tsx';
import { rememberTierNames } from './tier-names.ts';

afterEach(() => { rememberTierNames(undefined); });

const nothing = () => undefined;
const stamp = '2026-12-12T09:00:00.000Z';
const column = (id: string, kind: Column['kind']): Column => ({ id, name: `欄位 ${id}`, kind, position: 0, required: false, options: null });
const table: TableDetail = {
  id: 'dt_1', name: '範例表', description: '', data_level: 'internal', scope: 'channel', channel_id: 'chn_1', owner_id: 'usr_a',
  by_agent: false, archived: false, created_at: stamp, updated_at: stamp, column_count: 3, row_count: 1,
  columns: [column('dc_text', 'text'), column('dc_url', 'url'), column('dc_person', 'person')],
};
const people = [{ id: 'usr_a', name: '範例甲' }, { id: 'usr_b', name: '範例乙' }];
const row = (cells: Record<string, Cell>, more: Partial<Row> = {}): Row =>
  ({ id: 'drw_1', cells, version: 1, created_by: 'usr_a', updated_by: 'usr_a', by_agent: false, created_at: stamp, updated_at: stamp, ...more });
const on = { sort: nothing, settings: nothing, open: nothing, close: nothing, typed: nothing, save: nothing, remove: nothing };
const grid = (item: Row, write: boolean, drafts: Parameters<typeof TableGrid>[0]['drafts'] = []) =>
  renderToStaticMarkup(<TableGrid table={table} rows={[item]} write={write} people={people} drafts={drafts} busy={false} on={on} />);

test('a cell shows HTML as text, for a reader and for a writer', () => {
  for (const write of [false, true]) {
    const html = grid(row({ dc_text: '<img src=x onerror=alert(1)>' }), write);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  }
});

test('only an http or https address becomes a link', () => {
  expect(grid(row({ dc_url: 'https://example.test/a' }), false)).toContain('href="https://example.test/a"');
  const html = grid(row({ dc_url: 'javascript:alert(1)' }), false);
  expect(html).toContain('javascript:alert(1)');
  expect(html).not.toContain('<a ');
});

test('someone who may only read gets no edit, column or row control', () => {
  const item = row({ dc_text: '內容' });
  expect(grid(item, true)).toMatch(/編輯第 1 列.*刪除第 1 列/);
  expect(grid(item, true)).toContain('的欄位設定');
  expect(grid(item, false)).not.toMatch(/編輯第|刪除|的欄位設定|列動作/);
});

test('a row an Agent wrote names the person it wrote for; other rows have no label', () => {
  const html = grid(row({ dc_text: '內容' }, { by_agent: true, created_by: 'usr_a', updated_by: 'usr_b' }), false);
  expect(html).toContain('title="由 範例乙 的 Agent 寫入"');
  expect(html).not.toContain('範例甲');
  expect(grid(row({ dc_text: '內容' }, { updated_by: 'usr_b' }), false)).not.toContain('Agent');
  expect(grid(row({ dc_person: 'usr_gone' }), false)).toContain('<td>成員</td>');
});

test('a cell being saved shows the typed value; a refused one shows the server value and the typed one stays listed', () => {
  const item = row({ dc_text: '伺服器的值' });
  const draft = { row: 'drw_1', column: 'dc_text', value: '我打的字', version: 1 };
  expect(grid(item, true, [draft])).toContain('>我打的字</button>');
  const refused = { ...draft, problem: '這一列剛被別人改過，已換成最新內容。' };
  expect(grid(item, true, [refused])).toContain('>伺服器的值</button>');
  const list = (drafts: typeof draft[]) => renderToStaticMarkup(
    <UnsavedEdits drafts={drafts} columns={table.columns} people={people} onRetry={nothing} onDrop={nothing} />);
  expect(list([draft])).toBe('');
  expect(list([refused])).toMatch(/這一列剛被別人改過，已換成最新內容。.*我打的字.*用我填的再存一次/);
});

test('level, archive and column removal show only to someone who manages the table', () => {
  const settings = (manage: boolean) => renderToStaticMarkup(<TableSettings table={table} viewer={{ userId: 'usr_b', tier: 'inner' }}
    manage={manage} busy={false} message="" onSave={nothing} onCancel={nothing} />);
  expect(settings(true)).toMatch(/資料等級.*封存資料表/);
  expect(settings(false)).toContain('儲存設定');
  expect(settings(false)).not.toMatch(/<select|封存資料表/);
  const form = (onRemove?: () => void) => renderToStaticMarkup(<ColumnForm column={column('dc_text', 'text')} busy={false} message=""
    onSave={nothing} onRemove={onRemove} onCancel={nothing} />);
  expect(form(nothing)).toContain('>刪除欄位</button>');
  expect(form()).toContain('儲存欄位');
  expect(form()).not.toContain('>刪除欄位</button>');
});

/** The four sentences that name a group, as someone who may not manage the table, or who makes a new one, reads them. */
const groupNotes = () => ({
  column: renderToStaticMarkup(<ColumnForm column={column('dc_text', 'text')} busy={false} message="" onSave={nothing} onCancel={nothing} />),
  settings: renderToStaticMarkup(<TableSettings table={table} viewer={{ userId: 'usr_b', tier: 'inner' }} manage={false} busy={false} message=""
    onSave={nothing} onCancel={nothing} />),
  channel: scopeNote('channel'),
  company: scopeNote('tenant'),
});

test('the notes on who may change a table use the group names of the workspace, also when they load after the module', () => {
  rememberTierNames({ tier_labels: { core: '總召', inner: '組長', outer: '組員', guest: '來賓' }, hidden_tiers: [], admin_user_id: null });
  const notes = groupNotes();
  expect(notes.column).toContain('<small>只有建立者、頻道擁有者和總召可以刪除欄位。</small>');
  expect(notes.settings).toContain('<small>只有建立者、頻道擁有者和總召可以改資料等級或封存。</small>');
  expect(notes.channel).toBe('頻道成員裡，職等看得到這個等級的人都能看和改；來賓只能看。');
  expect(notes.company).toBe('公司裡職等看得到這個等級的人都能看；只有你和總召能改。');
});

test('the notes on who may change a table use the default group names until the workspace has its own', () => {
  const notes = groupNotes();
  expect(notes.column).toContain('<small>只有建立者、頻道擁有者和管理員可以刪除欄位。</small>');
  expect(notes.settings).toContain('<small>只有建立者、頻道擁有者和管理員可以改資料等級或封存。</small>');
  expect(notes.channel).toBe('頻道成員裡，職等看得到這個等級的人都能看和改；外部人員只能看。');
  expect(notes.company).toBe('公司裡職等看得到這個等級的人都能看；只有你和管理員能改。');
});
