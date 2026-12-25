// Shared tables: the list (我的, each channel, 全公司) and one table with its columns and rows. Filtering, sorting and
// paging happen on the server. Every cell is text in React, never HTML.
import { useCallback, useEffect, useState } from 'react';

import { ApiFailure } from './api.ts';
import { accessOf, canCreate, filterOps, makeFilter, readsOnly, StaleRow } from './data-tables-api.ts';
import type {
  Cell, Column, DataTablesApi, Row, RowFilter, RowsPage, RowsQuery, TableChannel, TableDetail, TableSummary, Viewer,
} from './data-tables-api.ts';
import { cellSaver, keepDraft, newestRows, sameCell } from './data-tables-edits.ts';
import type { Draft } from './data-tables-edits.ts';
import {
  backToDelete, CellEditor, CellInput, ColumnForm, display, NewTable, Notice, personName, RowForm, TableSettings, useAction, useSecondPress,
} from './data-tables-forms.tsx';
import type { ColumnFields, Named } from './data-tables-forms.tsx';
import { errorMessage } from './home.tsx';
import { levelNames } from './kb-api.ts';
import './data-tables.css';

const pageSize = 50;
const maxFilters = 5;

function Filters({ columns, people, filters, onChange }: {
  columns: readonly Column[]; people: readonly Named[]; filters: readonly RowFilter[]; onChange: (next: RowFilter[]) => void;
}) {
  const [columnId, setColumnId] = useState('');
  const [op, setOp] = useState('');
  const [value, setValue] = useState<Cell>(null);
  const column = columns.find(item => item.id === columnId);
  const ops = column ? filterOps(column.kind) : [];
  const chosen = ops.find(item => item.key === op) ?? ops[0];
  const filter = column && chosen ? makeFilter(column, chosen.key, value) : null;
  const describe = (item: RowFilter) => {
    const target = columns.find(entry => entry.id === item.column_id);
    const found = target && filterOps(target.kind).find(entry => entry.key === item.op);
    if (!target || !found) return '已不存在的欄位';
    return `${target.name} ${found.label}${found.value && 'value' in item ? ' ' + display(item.value, target, people) : ''}`;
  };
  return <>
    <form className="data-table-toolbar" aria-label="篩選" onSubmit={event => {
      event.preventDefault();
      if (!filter) return;
      onChange([...filters, filter]);
      setColumnId('');
      setValue(null);
    }}>
      <label>依欄位篩選<select value={column?.id ?? ''} disabled={filters.length >= maxFilters} onChange={event => {
        setColumnId(event.currentTarget.value); setOp(''); setValue(null);
      }}><option value="">選擇欄位…</option>{columns.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      {column && chosen && <>
        <label>條件<select value={chosen.key} onChange={event => { setOp(event.currentTarget.value); }}>
          {ops.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}</select></label>
        {chosen.value && <label>內容<CellInput key={column.id} column={column} label="內容" value={value} people={people} onChange={setValue} /></label>}
        <button type="submit" disabled={!filter}>加入篩選</button>
      </>}
    </form>
    {filters.length > 0 && <ul className="data-table-filters" aria-label="使用中的篩選">{filters.map((item, index) =>
      <li key={`${item.column_id}-${item.op}-${String(index)}`}>{describe(item)}
        <button type="button" aria-label={`移除篩選：${describe(item)}`} onClick={() => { onChange(filters.filter((_, at) => at !== index)); }}>×</button>
      </li>)}</ul>}
  </>;
}

type Sort = NonNullable<RowsQuery['sort']>;
type CellPlace = Pick<Draft, 'row' | 'column'>;
interface GridActions {
  sort: (column: Column) => void;
  settings: (column: Column) => void;
  open: (cell: CellPlace) => void;
  close: (cell: CellPlace, byKey: boolean) => void;
  /** Something was typed into the open cell. */
  typed: () => void;
  save: (cell: CellPlace, value: Cell, version: number) => void;
  remove: (row: Row) => void;
}

/** The columns and rows. Without `write` it is text only: no cell, column or row control. */
export function TableGrid({ table, rows, write, people, sort, firstRow = 0, active, focused, drafts, busy, on }: {
  table: TableDetail; rows: readonly Row[]; write: boolean; people: readonly Named[]; sort?: Sort | undefined; firstRow?: number;
  active?: CellPlace | undefined; focused?: CellPlace | undefined; drafts: readonly Draft[]; busy: boolean; on: GridActions;
}) {
  const [removing, setRemoving] = useState<string>();
  const second = useSecondPress();
  return <div className={write ? 'data-table-scroll' : 'data-table-scroll data-table-read-only'} tabIndex={0} role="region" aria-label={`${table.name}資料格`} onChange={on.typed}>
    <table><caption className="sr-only">{table.name}</caption>
      <thead><tr>{table.columns.map(column => {
        const order = sort?.column_id === column.id ? sort.direction : undefined;
        return <th key={column.id} scope="col" aria-sort={order ? order === 'asc' ? 'ascending' : 'descending' : 'none'}>
          <span className="data-table-col-heading"><button type="button" onClick={() => { on.sort(column); }}>
            {column.name}{order ? order === 'asc' ? ' ↑' : ' ↓' : ''}</button>
          {write && <button type="button" aria-label={`${column.name}的欄位設定`} onClick={() => { on.settings(column); }}>⋯</button>}</span>
        </th>;
      })}{write && <th scope="col" className="data-table-row-actions-column">列動作</th>}</tr></thead>
      <tbody>{rows.map((row, index) => {
        const at = String(firstRow + index + 1);
        const agent = row.by_agent ? `由 ${personName(people, row.updated_by)} 的 Agent 寫入` : undefined;
        return <tr key={row.id} title={agent}>
          {table.columns.map((column, position) => {
            const cell = { row: row.id, column: column.id };
            const saved = { value: row.cells[column.id] ?? null, version: row.version };
            const draft = drafts.find(item => sameCell(item, cell));
            // While it is being saved the typed value shows; after a refusal the server's value does, and the draft is listed above.
            const text = display(draft && draft.problem === undefined ? draft.value : saved.value, column, people);
            return <td key={column.id}>
              {write && active && sameCell(active, cell)
                ? <CellEditor column={column} start={draft ?? saved} people={people} onClose={byKey => { on.close(cell, byKey); }}
                  onSave={(value, version) => { on.save(cell, value, version); }} />
                : write ? <button type="button" className="data-table-cell-button" aria-label={`編輯第 ${at} 列${column.name}`}
                  autoFocus={focused !== undefined && sameCell(focused, cell)} onClick={() => { on.open(cell); }}>{text || '空白'}</button> : text}
              {column.kind === 'url' && /^https?:\/\//i.test(text) && <a href={text} target="_blank" rel="noreferrer noopener"
                aria-label={`開啟第 ${at} 列${column.name}`}>開啟 ↗</a>}
              {position === 0 && agent && <small className="data-table-agent">{agent}</small>}
            </td>;
          })}
          {write && <td><span className="data-table-row-actions">
            <button type="button" className={removing === row.id ? 'danger' : undefined} disabled={busy} onKeyDown={second.held} onClick={event => {
              if (removing !== row.id) { second.asked(); setRemoving(row.id); return; }
              if (second.tooSoon(event)) return;
              setRemoving(undefined);
              on.remove(row);
            }} aria-label={removing === row.id ? `確定刪除第 ${at} 列，不能復原` : `刪除第 ${at} 列`}>
              {removing === row.id ? '確定刪除，不能復原' : '刪除'}</button>
            {removing === row.id && <button type="button" aria-label={`取消刪除第 ${at} 列`} onKeyDown={second.held} onClick={event => {
              backToDelete(event);
              setRemoving(undefined);
            }}>取消</button>}
          </span></td>}
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

/** Edits the server refused or never answered: what was typed stays readable until it is saved or given up. */
export function UnsavedEdits({ drafts, columns, people, onRetry, onDrop }: {
  drafts: readonly Draft[]; columns: readonly Column[]; people: readonly Named[];
  onRetry: (draft: Draft) => void; onDrop: (draft: Draft) => void;
}) {
  const refused = drafts.filter(draft => draft.problem !== undefined);
  if (!refused.length) return null;
  return <section className="data-table-unsaved" aria-label="還沒存到的修改"><h2>還沒存到的修改</h2>
    <ul>{refused.map(draft => {
      const column = columns.find(item => item.id === draft.column);
      const name = column?.name ?? '已不存在的欄位';
      return <li key={`${draft.row} ${draft.column}`}>
        <Notice text={draft.problem ?? ''} />
        <p>{name}，你填的是：<q>{column ? display(draft.value, column, people) || '空白' : String(draft.value ?? '')}</q></p>
        <div className="data-table-actions">
          <button type="button" aria-label={`用我填的再存一次：${name}`} onClick={() => { onRetry(draft); }}>用我填的再存一次</button>
          <button type="button" aria-label={`不要了：${name}`} onClick={() => { onDrop(draft); }}>不要了</button>
        </div>
      </li>;
    })}</ul>
  </section>;
}

/** How a table page with unsaved text holds a change to another page (app.tsx). */
export interface Leave {
  /** Another page was asked for, and waits. */
  asked: boolean;
  hold: (unsaved: boolean) => void;
  stay: () => void;
  go: () => void;
}
const leaveText = '有修改還沒存到，確定離開';
const levelChangedText = '這張表的等級剛被改過，這次沒有儲存。已換成最新的等級，你填的名稱和說明還在；要改等級請重新選，再按儲存。';

interface RowView { filters: RowFilter[]; sort?: Sort; cursors: string[] }

function TableView({ api, id, viewer, channels, people, leave, onBack }: {
  api: DataTablesApi; id: string; viewer: Viewer; channels: readonly TableChannel[]; people: readonly Named[]; leave: Leave;
  onBack: () => void;
}) {
  const [table, setTable] = useState<TableDetail>();
  const [page, setPage] = useState<RowsPage>();
  const [rowView, setRowView] = useState<RowView>({ filters: [], cursors: [] });
  const [problem, setProblem] = useState('');
  const [reloads, setReloads] = useState(0);
  const [active, setActive] = useState<CellPlace>();
  const [focused, setFocused] = useState<CellPlace>();
  const [panel, setPanel] = useState<'row' | 'column' | 'settings' | Column>();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [typedCell, setTypedCell] = useState(false);
  const [typedForm, setTypedForm] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const leavingPress = useSecondPress();
  const [save] = useState(() => cellSaver(api, id));
  const { busy, message, setMessage, run } = useAction();

  useEffect(() => {
    let current = true;
    const cursor = rowView.cursors.at(-1);
    Promise.all([api.get(id), api.query(id, {
      filters: rowView.filters, limit: pageSize, ...(rowView.sort && { sort: rowView.sort }), ...(cursor && { cursor }),
    })]).then(([detail, rows]) => {
      if (!current) return;
      setTable(detail);
      setPage(shown => ({ ...rows, items: newestRows(rows.items, shown?.items ?? []) }));
      setProblem('');
    }, (failure: unknown) => {
      if (!current) return;
      // Archived, or no longer this person's to read: the rows already shown go too.
      if (failure instanceof ApiFailure && failure.status === 404) setTable(undefined);
      setProblem(errorMessage(failure));
    });
    return () => { current = false; };
  }, [api, id, rowView, reloads]);

  const pending = drafts.length > 0 || (table !== undefined && (typedCell || typedForm));
  const { asked, hold, go } = leave;
  useEffect(() => {
    hold(pending);
    return () => { hold(false); };
  }, [hold, pending]);
  // The last save ended while the question was open: nothing is left to ask about.
  useEffect(() => { if (asked && !pending) go(); }, [asked, pending, go]);

  const showRow = (row: Row) => {
    setPage(current => current && { ...current, items: newestRows(current.items, [row]) });
  };
  const saveCell = (cell: CellPlace, value: Cell, version: number) => {
    const draft: Draft = { ...cell, value, version };
    setLeaving(false);
    setDrafts(current => [...current.filter(item => !sameCell(item, draft)), draft]);
    // Only this draft is settled: the person may have typed a newer one into the same cell meanwhile.
    const settle = (left: Draft | null) => { setDrafts(current => current.flatMap(item => item !== draft ? [item] : left ? [left] : [])); };
    void save(draft.row, { [draft.column]: value }, version).then(row => {
      showRow(row);
      settle(null);
    }, (failure: unknown) => {
      if (failure instanceof StaleRow) showRow(failure.row);
      settle(keepDraft(draft, failure));
    });
  };
  const unsaved = <UnsavedEdits drafts={drafts} columns={table?.columns ?? []} people={people}
    onRetry={draft => { saveCell({ row: draft.row, column: draft.column }, draft.value, draft.version); }}
    onDrop={draft => { setDrafts(current => current.filter(item => item !== draft)); }} />;
  // 「← 所有資料表」 with unsaved text asks the same question as another page does. It opens above the button, so the second half of a
  // double press, a press in its first half second or a held Enter does not answer it.
  const back = <>
    {(asked || (pending && leaving)) && <div className="confirm" role="alertdialog" aria-label="確認離開資料表">
      <button type="button" className="danger" onKeyDown={leavingPress.held} onClick={event => {
        if (asked) go();
        else if (!leavingPress.tooSoon(event)) onBack();
      }}>{leaveText}</button>
      <button type="button" autoFocus onKeyDown={leavingPress.held} onClick={() => {
        setLeaving(false);
        if (asked) leave.stay();
      }}>留下</button>
    </div>}
    <button type="button" onClick={() => {
      if (!pending) onBack();
      else if (!leaving) { leavingPress.asked(); setLeaving(true); }
    }}>← 所有資料表</button>
  </>;
  if (!table || !page) {
    return <section className="content data-tables">{back}{problem ? <Notice text={problem} /> : <p>載入中…</p>}{unsaved}</section>;
  }
  const access = accessOf(table, viewer, channels);
  const reload = () => { setReloads(count => count + 1); };
  const show = (next: Partial<RowView>) => { setFocused(undefined); setRowView(current => ({ ...current, cursors: [], ...next })); };
  const openPanel = (next: typeof panel) => {
    if (next !== panel) setTypedForm(false);
    setMessage('');
    setPanel(next);
  };
  const typedInForm = () => { setTypedForm(true); setLeaving(false); };
  const closePanel = () => { openPanel(undefined); };

  const forgetColumn = (columnId: string) => {
    setRowView(({ filters, sort }) => ({
      filters: filters.filter(filter => filter.column_id !== columnId), cursors: [], ...(sort && sort.column_id !== columnId && { sort }),
    }));
  };
  const saveColumn = ({ choices, ...fields }: ColumnFields) => {
    const column = typeof panel === 'object' ? panel : undefined;
    run(async () => {
      if (column) {
        await api.updateColumn(id, column.id, { ...fields, ...(fields.kind === 'select' && { options: { choices } }) });
      } else {
        const position = Math.max(-1, ...table.columns.map(item => item.position)) + 1;
        const { kind, ...rest } = fields;
        await api.addColumn(id, kind === 'select' ? { ...rest, position, kind, options: { choices } } : { ...rest, position, kind });
      }
      // A changed kind may no longer take the filter or order in use.
      if (column && column.kind !== fields.kind) forgetColumn(column.id);
      closePanel();
      reload();
    });
  };
  const removeColumn = (column: Column) => {
    run(async () => {
      await api.removeColumn(id, column.id);
      setDrafts(current => current.filter(draft => draft.column !== column.id));
      forgetColumn(column.id);
      closePanel();
    });
  };
  const removeRow = (row: Row) => {
    run(async () => {
      await api.removeRow(id, row.id);
      setDrafts(current => current.filter(draft => draft.row !== row.id));
      // The last row of a later page: go back one page instead of showing an empty one.
      if (page.items.length === 1 && rowView.cursors.length) show({ cursors: rowView.cursors.slice(0, -1) });
      else reload();
    });
  };

  return <section className="content data-tables">
    {back}
    <div className="data-table-heading"><div>
      <div className="data-table-title"><h1>{table.name}</h1>
        <span className={`kb-level ${table.data_level}`}>{levelNames[table.data_level]}</span></div>
      {table.description && <p>{table.description}</p>}
      {readsOnly(table, viewer) && <p className="data-table-read-note">你只能看，不能改。</p>}
    </div></div>
    <Filters columns={table.columns} people={people} filters={rowView.filters} onChange={filters => { show({ filters }); }} />
    <div className="data-table-actions">
      <button type="button" onClick={reload}>重新整理</button>
      {access.write && <>
        <button type="button" onClick={() => { openPanel('column'); }}>新增欄位</button>
        <button type="button" onClick={() => { openPanel('settings'); }}>資料表設定</button>
      </>}
    </div>
    <Notice text={problem} />
    {!panel && <Notice text={message} />}
    <div onChange={typedInForm}>
      {access.write && panel === 'settings' && <TableSettings table={table} viewer={viewer} manage={access.manage} busy={busy} message={message}
        onCancel={closePanel} onSave={(next, seeAgain) => {
          run(async () => {
            try {
              await api.update(id, next);
            } catch (failure) {
              if (!(failure instanceof ApiFailure && failure.code === 'level_changed')) throw failure;
              // Nothing was saved. Show the table as it is now and leave the next save to the person: the level is never sent again by itself.
              reload();
              seeAgain?.(await api.get(id));
              throw new ApiFailure(409, { 409: levelChangedText }, failure.code);
            }
            if (next.archived) { onBack(); return; }
            closePanel();
            reload();
          });
        }} />}
      {access.write && (panel === 'column' || typeof panel === 'object') && <ColumnForm key={typeof panel === 'object' ? panel.id : 'new'}
        {...(typeof panel === 'object' && { column: panel })} busy={busy} message={message} onSave={saveColumn} onCancel={closePanel}
        onRemove={access.manage && typeof panel === 'object' ? () => { removeColumn(panel); } : undefined} />}
    </div>
    {unsaved}
    {table.columns.length === 0 ? <p>{access.write ? '這張表還沒有欄位，先新增一個。' : '這張表還沒有欄位。'}</p>
      : <TableGrid table={table} rows={page.items} write={access.write} people={people} sort={rowView.sort}
        firstRow={rowView.cursors.length * pageSize} active={active} focused={focused} drafts={drafts} busy={busy} on={{
          sort: column => {
            const descending = rowView.sort?.column_id === column.id && rowView.sort.direction === 'asc';
            show({ sort: { column_id: column.id, direction: descending ? 'desc' : 'asc' } });
          },
          settings: openPanel,
          open: cell => { setFocused(undefined); setActive(cell); },
          typed: () => { setTypedCell(true); setLeaving(false); },
          // Another cell may be open already: leaving this one by a click must not close that one.
          close: (cell, byKey) => {
            setTypedCell(false);
            setActive(current => current && sameCell(current, cell) ? undefined : current);
            if (byKey) setFocused(cell);
          },
          save: saveCell,
          remove: removeRow,
        }} />}
    {table.columns.length > 0 && page.items.length === 0 && <p>{rowView.filters.length ? '沒有符合篩選的資料列。' : '還沒有資料列。'}</p>}
    <div onChange={typedInForm}>
      {access.write && panel === 'row' && <RowForm columns={table.columns} people={people} busy={busy} message={message}
        onCancel={closePanel} onSave={cells => {
          run(async () => {
            await api.addRow(id, cells);
            closePanel();
            reload();
          });
        }} />}
    </div>
    <div className="data-table-actions">
      {access.write && table.columns.length > 0 && panel !== 'row'
        && <button type="button" onClick={() => { openPanel('row'); }}>＋ 新增一列</button>}
      <div className="data-table-pager">
        <button type="button" disabled={!rowView.cursors.length} onClick={() => { show({ cursors: rowView.cursors.slice(0, -1) }); }}>上一頁</button>
        <span aria-live="polite">第 {rowView.cursors.length + 1} / {Math.max(1, Math.ceil(page.total / pageSize))} 頁 · {page.total} 列</span>
        <button type="button" disabled={!page.next_cursor} onClick={() => {
          if (page.next_cursor) show({ cursors: [...rowView.cursors, page.next_cursor] });
        }}>下一頁</button>
      </div>
    </div>
  </section>;
}

/** The tables in the order 我的, each channel by name, 全公司. */
function grouped(tables: readonly TableSummary[], channels: readonly Named[]) {
  const channelName = (id: string | null) => channels.find(channel => channel.id === id)?.name ?? '其他頻道';
  const groups = new Map<string, { label: string; items: TableSummary[] }>();
  const add = (key: string, label: string, item: TableSummary) => {
    const group = groups.get(key) ?? { label, items: [] };
    group.items.push(item);
    groups.set(key, group);
  };
  for (const item of tables) if (item.scope === 'personal') add('personal', '我的', item);
  const inChannels = tables.filter(item => item.scope === 'channel')
    .sort((left, right) => channelName(left.channel_id).localeCompare(channelName(right.channel_id), 'zh-Hant', { numeric: true }));
  for (const item of inChannels) add(item.channel_id ?? '', `# ${channelName(item.channel_id)}`, item);
  for (const item of tables) if (item.scope === 'tenant') add('tenant', '全公司', item);
  return [...groups];
}

export function DataTablesPage({ api, viewer, channels, members, leave }: {
  api: DataTablesApi; viewer: Viewer & { name: string }; channels: readonly TableChannel[]; members: readonly Named[];
  leave: Leave;
}) {
  const [tables, setTables] = useState<TableSummary[]>();
  const [problem, setProblem] = useState('');
  const [selected, setSelected] = useState<string>();
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => api.list().then(items => { setTables(items); setProblem(''); },
    (failure: unknown) => { setProblem(errorMessage(failure)); }), [api]);
  useEffect(() => { void load(); }, [load]);

  const people = members.some(member => member.id === viewer.userId) ? members : [{ id: viewer.userId, name: viewer.name }, ...members];
  if (selected) {
    return <TableView key={selected} api={api} id={selected} viewer={viewer} channels={channels} people={people} leave={leave}
      onBack={() => { setSelected(undefined); leave.stay(); void load(); }} />;
  }
  return <section className="content data-tables">
    <div className="data-table-heading"><div><h1>資料表</h1><p>你和 Agent 一起用的表格。只列出你看得到的。</p></div>
      {canCreate(viewer) && <button type="button" className="primary" onClick={() => { setCreating(true); }}>新增資料表</button>}</div>
    {creating && <NewTable api={api} viewer={viewer} channels={channels} onCancel={() => { setCreating(false); }}
      onCreated={id => { setCreating(false); setSelected(id); }} />}
    {problem ? <Notice text={problem} /> : !tables ? <p>載入中…</p>
      : tables.length === 0 && <p>還沒有你看得到的資料表。</p>}
    {tables && grouped(tables, channels).map(([key, { label, items }]) => <section key={key} className="data-table-group" aria-label={label}>
      <h2>{label}</h2><ul>{items.map(item => <li key={item.id}>
        <button type="button" onClick={() => { setSelected(item.id); }}><strong>{item.name}</strong>
          <span className={`kb-level ${item.data_level}`}>{levelNames[item.data_level]}</span><span>{item.row_count} 列</span></button>
      </li>)}</ul>
    </section>)}
  </section>;
}

