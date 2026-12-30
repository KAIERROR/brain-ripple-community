// The forms of the shared tables: one cell, a new row, a column, the table's settings and a new table.
import { useRef, useState } from 'react';
import type { MouseEvent, SubmitEvent } from 'react';
import type { DataLevel } from '@brain-ripple/contracts/policy';

import { levelChoices, levelUpdate, openedLevel } from './data-tables-api.ts';
import type {
  Cell, Cells, Column, ColumnCreate, ColumnKind, DataTablesApi, TableChannel, TableDetail, TableScope, TableUpdate, Viewer,
} from './data-tables-api.ts';
import { errorMessage } from './home.tsx';
import { levelNames } from './kb-api.ts';
import { imeComposing } from './mentions.tsx';
import { ignoreHeldEnter, pressedTooSoon } from './stop-work.tsx';
import { tierName } from './tier-names.ts';

export interface Named { id: string; name: string }
const maxChoices = 50;
const maxChoiceLength = 40;
const kindNames: Readonly<Record<ColumnKind, string>> = {
  text: '文字', number: '數字', date: '日期', checkbox: '核取方塊', select: '選項', person: '成員', url: '網址',
};
const formText = (form: FormData, key: string) => {
  const value = form.get(key);
  return typeof value === 'string' ? value.trim() : '';
};
const blank = (value: Cell | undefined) => value === undefined || value === null || value === '';
/** A number or date the browser cannot read yet (such as 「1e」): neither a value nor an empty cell. */
const unfinished = (value: Cell | undefined) => Number.isNaN(value);

export const personName = (people: readonly Named[], id: Cell) => people.find(person => person.id === id)?.name ?? '成員';

/** The text of a cell. Always plain text: React escapes it, and nothing here builds HTML. */
export function display(value: Cell | undefined, column: Column, people: readonly Named[]) {
  if (value === undefined || value === null || value === '') return '';
  if (column.kind === 'person') return personName(people, value);
  return typeof value === 'boolean' ? value ? '是' : '否' : String(value);
}

export function Notice({ text }: { text: string }) {
  return text ? <p role="alert" className="data-table-message">{text}</p> : null;
}

/** A delete or an archive asks again on the button that was pressed. The second half of a double press, or a press before the question has
 * settled, must not answer it: the same rule as 「確定停全公司」. Call `asked` when the question opens. `held` goes on the button and on its
 * 取消 as `onKeyDown`: the repeats of a held Enter answer nothing either, also after the half second. */
export function useSecondPress() {
  const shownAt = useRef(Infinity);
  return {
    asked: () => { shownAt.current = performance.now(); },
    tooSoon: (press: { detail: number; timeStamp: number }) => pressedTooSoon(press, shownAt.current),
    held: ignoreHeldEnter,
  };
}

/** 取消 of a delete or archive question: the keyboard goes back to the button just before it. */
export const backToDelete = (event: MouseEvent<HTMLButtonElement>) => {
  const before = event.currentTarget.previousElementSibling;
  if (before instanceof HTMLElement) before.focus();
};

/** Runs one change at a time and keeps its error for the screen. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const run = (work: () => Promise<void>) => {
    setBusy(true);
    setMessage('');
    void work().catch((problem: unknown) => { setMessage(errorMessage(problem)); }).finally(() => { setBusy(false); });
  };
  return { busy, message, setMessage, run };
}

/** The input for one value of a column: in a cell, the new-row form and a filter. */
export function CellInput({ column, label = column.name, value, people, autoFocus = false, onChange }: {
  column: Column; label?: string; value: Cell; people: readonly Named[]; autoFocus?: boolean; onChange: (value: Cell) => void;
}) {
  // A one-line input would silently drop the line breaks an Agent may have written.
  const [lines] = useState(() => column.kind === 'text' && typeof value === 'string' && value.includes('\n'));
  if (column.kind === 'checkbox') {
    return <input autoFocus={autoFocus} aria-label={label} type="checkbox" checked={value === true}
      onChange={event => { onChange(event.currentTarget.checked); }} />;
  }
  if (column.kind === 'select' || column.kind === 'person') {
    const options = column.kind === 'person' ? people.map(person => ({ value: person.id, label: person.name }))
      : (column.options?.choices ?? []).map(choice => ({ value: choice, label: choice }));
    // A value no longer offered (a removed choice, someone who left) still shows as the current one.
    if (typeof value === 'string' && value !== '' && !options.some(option => option.value === value)) {
      options.unshift({ value, label: display(value, column, people) });
    }
    return <select autoFocus={autoFocus} aria-label={label} value={typeof value === 'string' ? value : ''}
      onChange={event => { onChange(event.currentTarget.value || null); }}>
      <option value="">選擇…</option>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>;
  }
  if (lines) {
    return <textarea autoFocus={autoFocus} aria-label={label} maxLength={2000} rows={3} defaultValue={String(value)}
      onChange={event => { onChange(event.currentTarget.value || null); }} />;
  }
  return <input autoFocus={autoFocus} aria-label={label} maxLength={2000} step="any"
    type={column.kind === 'number' || column.kind === 'date' ? column.kind : 'text'}
    placeholder={column.kind === 'url' ? 'https://' : undefined} defaultValue={value === null ? '' : String(value)}
    onChange={event => {
      const input = event.currentTarget;
      if (input.validity.badInput) onChange(Number.NaN);
      else onChange(input.value === '' ? null : column.kind === 'number' ? input.valueAsNumber : input.value);
    }} />;
}

/** Saves when the focus leaves the cell or on Enter, with the version of the row the person started from. Esc gives up. */
export function CellEditor({ column, start, people, onSave, onClose }: {
  column: Column; start: { value: Cell; version: number }; people: readonly Named[];
  onSave: (value: Cell, version: number) => void; onClose: (byKey: boolean) => void;
}) {
  const [opened] = useState(start);
  const [value, setValue] = useState(opened.value);
  const missing = column.required && blank(value);
  const finish = (byKey: boolean) => {
    if (unfinished(value)) return;
    if (!missing && value !== opened.value) onSave(value, opened.version);
    onClose(byKey);
  };
  return <div className="data-table-cell" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) finish(false);
  }} onKeyDown={event => {
    if (imeComposing(event)) return;
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) { event.preventDefault(); finish(true); }
    if (event.key === 'Escape') onClose(true);
  }}>
    <CellInput autoFocus column={column} value={value} people={people} onChange={setValue} />
    {missing && <Notice text="這一欄必填，清空不會存。" />}
    {unfinished(value) && <Notice text="還沒填完整，所以還沒存。按 Esc 放棄。" />}
  </div>;
}

export function RowForm({ columns, people, busy, message, onSave, onCancel }: {
  columns: readonly Column[]; people: readonly Named[]; busy: boolean; message: string;
  onSave: (cells: Cells) => void; onCancel: () => void;
}) {
  // An unticked required box is an answer too, so it starts as one.
  const [cells, setCells] = useState<Cells>(() => Object.fromEntries(columns
    .filter(column => column.required && column.kind === 'checkbox').map(column => [column.id, false])));
  const incomplete = columns.some(column => unfinished(cells[column.id]) || (column.required && blank(cells[column.id])));
  return <form className="data-table-form" aria-label="新增一列" onSubmit={event => {
    event.preventDefault();
    if (!incomplete) onSave(Object.fromEntries(Object.entries(cells).filter(([, value]) => value !== null)));
  }}>
    <h2>新增一列</h2>
    {columns.map(column => <label key={column.id} className={column.kind === 'checkbox' ? 'data-table-check' : undefined}>
      {column.name}{column.required ? '（必填）' : ''}
      <CellInput column={column} value={cells[column.id] ?? null} people={people}
        onChange={value => { setCells(current => ({ ...current, [column.id]: value })); }} />
    </label>)}
    <Notice text={message} />
    <div className="data-table-actions">
      <button type="submit" className="primary" disabled={busy || incomplete}>儲存這一列</button>
      <button type="button" onClick={onCancel}>取消</button>
    </div>
  </form>;
}

export type ColumnFields = Pick<ColumnCreate, 'name' | 'kind' | 'required'> & { choices: string[] };
/** `onRemove` is absent for someone who may change columns but not remove one. */
export function ColumnForm({ column, busy, message, onSave, onRemove, onCancel }: {
  column?: Column; busy: boolean; message: string; onSave: (next: ColumnFields) => void; onRemove?: (() => void) | undefined;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<ColumnKind>(column?.kind ?? 'text');
  const [confirming, setConfirming] = useState(false);
  const second = useSecondPress();
  const [problem, setProblem] = useState('');
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = formText(form, 'name');
    const choices = [...new Set(formText(form, 'choices').split('\n').map(choice => choice.trim()).filter(Boolean))];
    const tooMany = choices.length > maxChoices || choices.some(choice => choice.length > maxChoiceLength);
    setProblem(tooMany ? `最多 ${String(maxChoices)} 個選項，每個最多 ${String(maxChoiceLength)} 個字。` : '');
    if (name && !tooMany) onSave({ name, kind, choices, required: form.get('required') === 'on' });
  };
  return <form className="data-table-form" aria-label={column ? '欄位設定' : '新增欄位'} onSubmit={submit}>
    <h2>{column ? '欄位設定' : '新增欄位'}</h2>
    <label>欄位名稱<input name="name" required maxLength={40} defaultValue={column?.name ?? ''} /></label>
    <label>型別<select value={kind} onChange={event => { setKind(event.currentTarget.value as ColumnKind); }}>
      {Object.entries(kindNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    {column && <small>欄位裡已經有資料時，要先清空才能改型別。</small>}
    {kind === 'select' && <label>選項，每行一個<textarea name="choices" rows={3} defaultValue={column?.options?.choices.join('\n')} /></label>}
    <label className="data-table-check"><input type="checkbox" name="required" defaultChecked={column?.required ?? false} />必填</label>
    {column && !onRemove && <small>只有建立者、頻道擁有者和{tierName('core')}可以刪除欄位。</small>}
    <Notice text={problem || message} />
    <div className="data-table-actions">
      <button type="submit" className="primary" disabled={busy}>儲存欄位</button>
      <button type="button" onClick={onCancel}>取消</button>
      {column && onRemove && <>
        <button type="button" className={confirming ? 'danger' : undefined} disabled={busy} onKeyDown={second.held} onClick={event => {
          if (!confirming) { second.asked(); setConfirming(true); return; }
          if (second.tooSoon(event)) return;
          onRemove();
        }}>{confirming ? '確定刪除欄位與內容，不能復原' : '刪除欄位'}</button>
        {confirming && <button type="button" aria-label="取消刪除欄位" onKeyDown={second.held} onClick={event => {
          backToDelete(event);
          setConfirming(false);
        }}>取消</button>}
      </>}
    </div>
  </form>;
}

function LevelSelect({ levels, value }: { levels: readonly DataLevel[]; value: DataLevel }) {
  return <label>資料等級<select name="level" defaultValue={levels.includes(value) ? value : levels.at(-1)}>
    {levels.map(level => <option key={level} value={level}>{levelNames[level]}</option>)}</select></label>;
}

/** `manage`: may also change the level and archive the table. `onSave` of a save gets `seeAgain`: call it with the table read again when its
 * level had changed, and the level choice starts over from that level. The name and the description keep what was typed. */
export function TableSettings({ table, viewer, manage, busy, message, onSave, onCancel }: {
  table: TableDetail; viewer: Viewer; manage: boolean; busy: boolean; message: string;
  onSave: (next: TableUpdate, seeAgain?: (latest: TableDetail) => void) => void; onCancel: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const second = useSecondPress();
  // The level the form showed as it opened, and its choices: kept, not read from `table`. The table may be read again while the
  // form is open, after someone raised its level. The choice still shows the older level then, so the level is sent only when it
  // differs from the one shown at opening: an untouched choice, or one changed and changed back, sends no level. A level that is sent
  // goes with the one the person saw, so the server can tell when it has changed since.
  const [opened, setOpened] = useState(() => ({ ...openedLevel(viewer, table.data_level), times: 0 }));
  const seeAgain = (latest: TableDetail) => {
    setOpened(({ times }) => ({ ...openedLevel(viewer, latest.data_level), times: times + 1 }));
  };
  return <form className="data-table-form" aria-label="資料表設定" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = formText(form, 'name');
    const level = formText(form, 'level') as DataLevel | '';
    if (name) onSave({ name, description: formText(form, 'description'), ...levelUpdate(opened, level) }, seeAgain);
  }}>
    <h2>資料表設定</h2>
    <label>名稱<input name="name" maxLength={60} required defaultValue={table.name} /></label>
    <label>說明<textarea name="description" maxLength={2000} rows={2} defaultValue={table.description} /></label>
    {manage ? <LevelSelect key={opened.times} levels={opened.levels} value={opened.level} />
      : <small>只有建立者、頻道擁有者和{tierName('core')}可以改資料等級或封存。</small>}
    <Notice text={message} />
    <div className="data-table-actions">
      <button type="submit" className="primary" disabled={busy}>儲存設定</button>
      <button type="button" onClick={onCancel}>取消</button>
      {manage && <>
        <button type="button" className={confirming ? 'danger' : undefined} disabled={busy} onKeyDown={second.held} onClick={event => {
          if (!confirming) { second.asked(); setConfirming(true); return; }
          if (second.tooSoon(event)) return;
          onSave({ archived: true });
        }}>{confirming ? '確定封存，封存後不能復原' : '封存資料表'}</button>
        {confirming && <button type="button" aria-label="取消封存資料表" onKeyDown={second.held} onClick={event => {
          backToDelete(event);
          setConfirming(false);
        }}>取消</button>}
      </>}
    </div>
  </form>;
}

/** Who may read and change a new table in this place. Built at each call, because the workspace's group names load after this module. */
export function scopeNote(scope: TableScope) {
  if (scope === 'channel') return `頻道成員裡，身分看得到這個等級的人都能看和改；${tierName('guest')}只能看。`;
  if (scope === 'tenant') return `公司裡身分看得到這個等級的人都能看；只有你和${tierName('core')}能改。`;
  return '只有你看得到，也只有你能改。';
}

export function NewTable({ api, viewer, channels, onCreated, onCancel }: {
  api: DataTablesApi; viewer: Viewer; channels: readonly TableChannel[]; onCreated: (id: string) => void; onCancel: () => void;
}) {
  const [scope, setScope] = useState<TableScope>('personal');
  const { busy, message, run } = useAction();
  const open = channels.filter(channel => !channel.archived);
  return <form className="data-table-form" aria-label="新增資料表" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const fields = {
      name: formText(form, 'name'), description: formText(form, 'description'), data_level: formText(form, 'level') as DataLevel, columns: [],
    };
    if (!fields.name) return;
    run(async () => {
      const created = await api.create(scope === 'channel' ? { ...fields, scope, channel_id: formText(form, 'channel') } : { ...fields, scope });
      onCreated(created.id);
    });
  }}>
    <h2>新增資料表</h2>
    <label>名稱<input name="name" maxLength={60} required /></label>
    <label>說明<textarea name="description" maxLength={2000} rows={2} /></label>
    <label>放置位置<select value={scope} onChange={event => { setScope(event.currentTarget.value as TableScope); }}>
      <option value="personal">我的</option>
      <option value="channel" disabled={!open.length}>頻道</option>
      <option value="tenant">全公司</option>
    </select></label>
    <small>{scopeNote(scope)}</small>
    {scope === 'channel' && <label>哪個頻道<select name="channel" required>
      {open.map(channel => <option key={channel.id} value={channel.id}>{channel.name}</option>)}</select></label>}
    <LevelSelect levels={levelChoices(viewer)} value="internal" />
    <Notice text={message} />
    <div className="data-table-actions"><button type="submit" className="primary" disabled={busy}>建立資料表</button>
      <button type="button" onClick={onCancel}>取消</button></div>
  </form>;
}

