// The Agent conversation's 記憶 tab: the owner's list, search, edit, delete, 必帶, adding a note, the 待你確認 notes an Agent
// saved after using something outside, and where each note came from. Read once when the tab opens and again after each
// change; no realtime.
// - A pending card's default (Enter; the focus when the tab opens) is 拒絕; 存下來 needs its own press. The cards do not
//   follow the search or the filter, and one choice is sent at a time: no press reaches a note nobody has seen.
// - Someone who is not the owner sees one sentence and no numbers.
// - A note is plain text: never Markdown, links or HTML.
// - The search words go to the API only: never into the address, history or anything else.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode, SyntheticEvent } from 'react';
import { memoryAgentMax, memoryBodyMax, memoryPinnedMaxBytes } from '@brain-ripple/contracts/memory';
import type { MemoryList, MemoryRecord } from '@brain-ripple/contracts/memory';
import { dataLevel, dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';

import { ApiFailure } from '../api.ts';
import { routeHash } from '../route.ts';
import type { MemoryApi } from './memory-api.ts';
import { memoryMessages } from './memory-api.ts';

const levelWords: Record<DataLevel, string> = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' };
const toolWords: Readonly<Record<string, string>> = {
  WebFetch: '網頁讀取', WebSearch: '網頁搜尋', Read: '讀本機檔案', Write: '寫本機檔案', Edit: '改本機檔案', Bash: '本機指令',
};
const externalWords: Readonly<Record<string, string>> = {
  webhook: '由 webhook 觸發的工作', no_tool_record: '沒有工具使用紀錄', drive: '雲端硬碟', local: '本機檔案或指令',
  guest_channel: '有訪客的頻道', a2a: '別人的 Agent',
};
export const deniedText = '只有這個 Agent 的主人看得到它的記憶。';
export const emptyText = '還沒有記憶。Agent 在對話裡學到的事會出現在這裡，你也可以自己新增。';
const conflictText = memoryMessages[409];
export const decidedText = '這則已經處理過了。';
/** How long the pending cards stay off after the list is read again: the second press of a double press lands here. */
const pressGapMs = 500;

export const noteBytes = (text: string) => new TextEncoder().encode(text).length;
const kb = (value: number) => (value / 1024).toFixed(1);
/** What is pinned, in KB: a pinned note never reads as 0.0 KB. */
export const kbUsed = (bytes: number) => (bytes > 0 && bytes < 103 ? '0.1' : kb(bytes));

/** One reason a note waits for the owner, as words (the server sends codes only). */
export function externalReason(code: string): string {
  if (code.startsWith('tool:')) {
    const name = code.slice('tool:'.length);
    return '用過' + (toolWords[name] ?? `工具 ${name}`);
  }
  return externalWords[code] ?? code;
}

/** Whether 「設為必帶」 fits in what is left of the 8 KB. */
export function pinFits(list: Pick<MemoryList, 'pinned_bytes'>, note: Pick<MemoryRecord, 'body' | 'pinned'>) {
  return note.pinned || list.pinned_bytes + noteBytes(note.body) <= memoryPinnedMaxBytes;
}

/** The levels a new note may take: up to what the owner reads now. */
export function offeredLevels(max: DataLevel): DataLevel[] {
  return dataLevel.options.filter(level => dataLevelRank[level] <= dataLevelRank[max]);
}

export type MemoryLoad = { kind: 'loading' } | { kind: 'error' } | { kind: 'denied' } | {
  kind: 'ready';
  /** Every note, whatever the search box says: the pending cards and the totals come from here. */
  list: MemoryList;
  /** What the search found; left out when nothing is searched. */
  found?: readonly MemoryRecord[];
  /** The first list since the tab opened: the only time a card takes the focus by itself. */
  opening?: boolean;
};
export type MemoryFilter = 'all' | 'pinned' | 'searchable';

export interface MemoryActions {
  confirm(note: MemoryRecord): void;
  reject(note: MemoryRecord): void;
  /** Resolves true when saved (the row closes its editor). */
  edit(note: MemoryRecord, body: string): Promise<boolean>;
  pin(note: MemoryRecord, pinned: boolean): void;
  remove(note: MemoryRecord): void;
  create(input: { body: string; data_level: DataLevel; pinned: boolean }): Promise<boolean>;
  retry: () => void;
}

function Source({ note }: { note: MemoryRecord }) {
  const { source } = note;
  const parts: ReactNode[] = [];
  // The server leaves the title out when the owner cannot read that task now.
  if (source.task_id) parts.push(<span key="task">{source.task_title ? `工作「${source.task_title}」` : '（已無法查看的工作）'}</span>);
  if (source.channel_id) {
    parts.push(source.channel_name
      ? <a key="channel" href={routeHash({ view: 'channel', id: source.channel_id })}>{'#' + source.channel_name}</a>
      : <span key="channel">（已無法查看的頻道）</span>);
  }
  if (source.work_item_id) parts.push(<span key="work">工作項目</span>);
  parts.push(<span key="by">{note.written_by === 'agent' ? 'Agent 存的' : '我寫的'}</span>);
  parts.push(<span key="level">{levelWords[note.data_level]}</span>);
  return <span className="memory-source">{parts.flatMap((part, index) => index === 0 ? [part] : [<span key={'dot' + String(index)} aria-hidden="true">・</span>, part])}</span>;
}

function PendingCard({ note, first, busy, act }: { note: MemoryRecord; first: boolean; busy: boolean; act: MemoryActions }) {
  // The form's own button is 拒絕, it takes the focus when the tab opens, and Enter submits it.
  return (
    <form className="memory-pending" aria-label="待確認的記憶" onSubmit={event => { event.preventDefault(); act.reject(note); }}>
      <p className="memory-body">{note.body}</p>
      <p className="memory-external">來自外部：{note.source.external.map(externalReason).join('、') || '未知'}</p>
      <p className="muted">來源：<Source note={note} /></p>
      <div className="memory-pending-choices">
        <button type="submit" autoFocus={first} disabled={busy} data-default="true">拒絕（預設）</button>
        <button type="button" disabled={busy} onClick={() => { act.confirm(note); }}>存下來</button>
      </div>
    </form>
  );
}

function Row({ note, list, act }: { note: MemoryRecord; list: MemoryList; act: MemoryActions }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note.body);
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  const fits = pinFits(list, note);
  const left = memoryPinnedMaxBytes - list.pinned_bytes;
  const tooLong = draft.trim().length > memoryBodyMax;
  return (
    <tr data-id={note.id} data-pinned={note.pinned}>
      <td className="memory-body">
        {editing
          ? <form aria-label="改這則記憶" onSubmit={event => {
            event.preventDefault();
            if (tooLong || !draft.trim() || saving) return;
            setSaving(true);
            void act.edit(note, draft.trim()).then(saved => { if (saved) setEditing(false); }).finally(() => { setSaving(false); });
          }}>
            <textarea aria-label="記憶內容" value={draft} onChange={event => { setDraft(event.currentTarget.value); }} />
            <small className={tooLong ? 'error' : 'muted'}>{String(draft.trim().length)}／{String(memoryBodyMax)}</small>
            <button type="submit" disabled={tooLong || !draft.trim() || saving}>儲存</button>
            <button type="button" onClick={() => { setEditing(false); setDraft(note.body); }}>取消</button>
          </form>
          : note.body}
      </td>
      <td>{note.pinned ? '必帶' : '可搜尋'}</td>
      <td><Source note={note} /></td>
      <td>{levelWords[note.data_level]}</td>
      <td className="memory-actions">
        {asking
          ? <span role="group" aria-label="確認刪除">
            刪了 Agent 下次就不會用到。
            <button type="button" className="danger" onClick={() => { setAsking(false); act.remove(note); }}>確定刪除</button>
            <button type="button" onClick={() => { setAsking(false); }}>取消</button>
          </span>
          : <>
            {!editing && <button type="button" onClick={() => { setDraft(note.body); setEditing(true); }}>改</button>}
            <button type="button" onClick={() => { setAsking(true); }}>刪除</button>
            {note.pinned
              ? <button type="button" onClick={() => { act.pin(note, false); }}>取消必帶</button>
              : <button type="button" disabled={!fits} onClick={() => { act.pin(note, true); }}
                title={fits ? undefined : `必帶只剩 ${kb(Math.max(0, left))} KB`}>設為必帶</button>}
            {!fits && <small className="muted">必帶只剩 {kb(Math.max(0, left))} KB</small>}
          </>}
      </td>
    </tr>
  );
}

function AddForm({ max, act, onClose }: { max: DataLevel; act: MemoryActions; onClose: () => void }) {
  const levels = offeredLevels(max);
  const [body, setBody] = useState('');
  const [level, setLevel] = useState<DataLevel>(levels.includes('internal') ? 'internal' : levels[levels.length - 1] ?? 'public');
  const [pinned, setPinned] = useState(false);
  const [saving, setSaving] = useState(false);
  const tooLong = body.trim().length > memoryBodyMax;
  function submit(event: SyntheticEvent) {
    event.preventDefault();
    if (tooLong || !body.trim() || saving) return;
    setSaving(true);
    void act.create({ body: body.trim(), data_level: level, pinned }).then(saved => { if (saved) onClose(); }).finally(() => { setSaving(false); });
  }
  return (
    <form className="memory-add" aria-label="新增記憶" onSubmit={submit}>
      <textarea aria-label="新記憶內容" value={body} onChange={event => { setBody(event.currentTarget.value); }} />
      <small className={tooLong ? 'error' : 'muted'}>{String(body.trim().length)}／{String(memoryBodyMax)}</small>
      <label>等級
        <select value={level} onChange={event => { setLevel(event.currentTarget.value as DataLevel); }}>
          {levels.map(item => <option key={item} value={item}>{levelWords[item]}</option>)}
        </select>
      </label>
      <label><input type="checkbox" checked={pinned} onChange={event => { setPinned(event.currentTarget.checked); }} />必帶</label>
      <button type="submit" className="primary" disabled={tooLong || !body.trim() || saving}>新增</button>
      <button type="button" onClick={onClose}>取消</button>
    </form>
  );
}

/** Everything the tab shows for one load state; no requests of its own (MemoryTab makes them). */
export function MemoryView({ load, filter, query, notice, busy, decided, act, onFilter, onQuery }: {
  load: MemoryLoad; filter: MemoryFilter; query: string; notice: string; act: MemoryActions;
  /** A pending note's choice is being sent, or the list is being read: the pending cards are off. */
  busy: boolean;
  /** Goes up after each choice on a pending note: the focus then moves to a heading. */
  decided: number;
  onFilter: (filter: MemoryFilter) => void; onQuery: (query: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const pendingHeading = useRef<HTMLHeadingElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (decided === 0) return;
    // The pressed button is gone or off. Not to the next card's button: one more Enter would throw away a note nobody
    // has read. And not when the owner is already somewhere else, such as the search box.
    const at = document.activeElement;
    if (at && at !== document.body && !pendingHeading.current?.parentElement?.contains(at)) return;
    (pendingHeading.current ?? listHeading.current)?.focus();
  }, [decided]);
  if (load.kind === 'denied') return <p className="notice memory-denied" role="note">{deniedText}</p>;
  if (load.kind === 'error') {
    return <div className="memory-error" role="alert"><p>記憶載入失敗</p><button type="button" onClick={act.retry}>重試</button></div>;
  }
  if (load.kind === 'loading') {
    return (
      <table className="memory-table loading" aria-busy="true" aria-label="記憶載入中">
        <tbody>{[0, 1, 2].map(row => <tr key={row} className="skeleton"><td colSpan={5}>&nbsp;</td></tr>)}</tbody>
      </table>
    );
  }
  const { list } = load;
  const pending = list.items.filter(note => note.status === 'pending');
  const active = (load.found ?? list.items).filter(note => note.status === 'active'
    && (filter === 'all' || (filter === 'pinned') === note.pinned));
  const empty = list.total === 0 && list.hidden_above_level === 0 && !query;
  const addButton = <button type="button" onClick={() => { setAdding(true); }} disabled={adding}>＋新增</button>;
  return (
    <div className="memory-tab">
      {notice && <p className="muted" role="status">{notice}</p>}
      {pending.length > 0 && (
        <section className="memory-pending-list" aria-label="待你確認">
          <h2 ref={pendingHeading} tabIndex={-1}>待你確認（{String(pending.length)}）</h2>
          {pending.map((note, index) => (
            <PendingCard key={note.id} note={note} first={load.opening === true && index === 0} busy={busy} act={act} />
          ))}
        </section>
      )}
      <h2 ref={listHeading} tabIndex={-1} className="memory-list-heading">記憶清單</h2>
      {empty && !adding
        ? <div className="empty memory-empty"><p>{emptyText}</p>{addButton}</div>
        : <>
          <div className="memory-tools">
            <div role="group" aria-label="篩選記憶">
              {([['all', '全部'], ['pinned', '必帶'], ['searchable', '可搜尋']] as const).map(([value, label]) => (
                <button key={value} type="button" aria-pressed={filter === value} onClick={() => { onFilter(value); }}>{label}</button>
              ))}
            </div>
            <input type="search" aria-label="搜尋記憶" placeholder="搜尋記憶…" value={query} autoComplete="off"
              onChange={event => { onQuery(event.currentTarget.value); }} />
            {addButton}
          </div>
          {adding && <AddForm max={list.max_data_level} act={act} onClose={() => { setAdding(false); }} />}
          {active.length > 0
            ? <table className="memory-table" aria-label="記憶">
              <thead><tr><th>內容</th><th>類型</th><th>來源</th><th>等級</th><th><span className="sr-only">動作</span></th></tr></thead>
              <tbody>{active.map(note => <Row key={note.id + note.updated_at} note={note} list={list} act={act} />)}</tbody>
            </table>
            : <p className="muted">{query ? '沒有符合的記憶。' : '這裡還沒有記憶。'}</p>}
        </>}
      <p className="muted memory-totals">
        必帶 {kbUsed(list.pinned_bytes)} KB／{String(memoryPinnedMaxBytes / 1024)} KB ・ 共 {String(list.total + list.hidden_above_level)}／{String(memoryAgentMax)} 則
        {list.hidden_above_level > 0 && ` ・ ${String(list.hidden_above_level)} 則等級高於你目前的權限，未顯示`}
      </p>
    </div>
  );
}

/** The tab: reads the list, runs each change, then reads again. `onPending`: the count beside the tab's button. */
export function MemoryTab({ agentId, api, onPending, onUnauthorized }: {
  agentId: string; api: MemoryApi; onPending: (count: number) => void; onUnauthorized: (problem: ApiFailure) => void;
}) {
  const [load, setLoad] = useState<MemoryLoad>({ kind: 'loading' });
  const [filter, setFilter] = useState<MemoryFilter>('all');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const [reading, setReading] = useState(0);
  const [deciding, setDeciding] = useState(false);
  const [decided, setDecided] = useState(0);
  const asked = useRef(0);
  const whole = useRef<MemoryRecord[] | null>(null);
  const opened = useRef(false);
  const choosing = useRef(false);

  /**
   * Reads the list and, with search words, what they find; says what the tab shows now. The server's search leaves out
   * the pending notes that do not match, so those come from the whole list. `typing`: only the words changed, so the
   * last whole list stays (one request for each pause in typing: the server counts reads too).
   */
  const read = useCallback(async (q: string, typing = false): Promise<MemoryLoad['kind'] | 'replaced'> => {
    asked.current += 1;
    const mine = asked.current;
    setReading(count => count + 1);
    try {
      const kept = q && typing ? whole.current : null;
      const [answer, found] = await Promise.all([
        kept ? undefined : api.list(agentId, { q: '' }), q ? api.list(agentId, { q }) : undefined,
      ]);
      if (mine !== asked.current) return 'replaced';
      const list = answer ?? (found && kept && { ...found, items: kept });
      if (!list) return 'replaced';
      whole.current = list.items;
      setLoad({ kind: 'ready', list, opening: !opened.current, ...(found && { found: found.items }) });
      opened.current = true;
      onPending(list.items.filter(note => note.status === 'pending').length);
      return 'ready';
    } catch (problem) {
      if (mine !== asked.current) return 'replaced';
      if (problem instanceof ApiFailure && problem.status === 401) onUnauthorized(problem);
      // Not the owner (or a 幕僚 Agent): one sentence, no numbers.
      const kind = problem instanceof ApiFailure && problem.status === 404 ? 'denied' : 'error';
      setLoad({ kind });
      onPending(0);
      return kind;
    } finally {
      setReading(count => count - 1);
    }
  }, [agentId, api, onPending, onUnauthorized]);

  // The first read at once; search words after a short pause.
  const first = useRef(true);
  useEffect(() => {
    const wait = first.current ? 0 : 300;
    first.current = false;
    const timer = setTimeout(() => { void read(query.trim(), true); }, wait);
    return () => { clearTimeout(timer); };
  }, [query, read]);

  /** `gone`: what a 404 means while the owner can still read the list. */
  async function change(run: () => Promise<unknown>, gone?: string): Promise<boolean> {
    setNotice('');
    try {
      await run();
      await read(query.trim());
      return true;
    } catch (problem) {
      if (problem instanceof ApiFailure && problem.status === 401) { onUnauthorized(problem); return false; }
      if (problem instanceof ApiFailure && problem.status === 409) {
        await read(query.trim());
        setNotice(conflictText);
        return true;
      }
      const missing = problem instanceof ApiFailure && problem.status === 404;
      const now = missing ? await read(query.trim()) : undefined;
      if (missing && gone && now !== 'denied') setNotice(gone);
      else setNotice(problem instanceof ApiFailure ? problem.message : '沒有完成，請再試一次。');
      return false;
    }
  }

  /** 存下來 or 拒絕 on a pending note: one at a time, until the list is read again and the press gap is over. */
  async function choose(run: () => Promise<unknown>) {
    // A ref, not the state behind the disabled buttons: two presses can come before the next render.
    if (choosing.current) return;
    choosing.current = true;
    setDeciding(true);
    await change(run, decidedText);
    setDecided(count => count + 1);
    await new Promise(resolve => { setTimeout(resolve, pressGapMs); });
    choosing.current = false;
    setDeciding(false);
  }

  const act: MemoryActions = {
    confirm: note => { void choose(() => api.confirm(note.id, note.updated_at)); },
    reject: note => { void choose(() => api.reject(note.id)); },
    edit: (note, body) => change(() => api.update(note.id, { body, updated_at: note.updated_at })),
    pin: (note, pinned) => { void change(() => api.update(note.id, { pinned, updated_at: note.updated_at })); },
    remove: note => { void change(() => api.remove(note.id)); },
    create: input => change(() => api.create(agentId, input)),
    retry: () => { setLoad({ kind: 'loading' }); void read(query.trim()); },
  };
  return <MemoryView load={load} filter={filter} query={query} notice={notice} act={act}
    busy={deciding || reading > 0} decided={decided} onFilter={setFilter} onQuery={setQuery} />;
}
