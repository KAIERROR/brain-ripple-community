import { folderRefusalText, folderTrashReason } from '@brain-ripple/contracts/desktop';
import type { DesktopOutput, LocalWorkWithdrawn } from '@brain-ripple/contracts/desktop';
import { useEffect, useState } from 'react';

import { startPolling } from '../hooks/core.ts';
import type { DesktopApi, DomClick } from './desktop-api.ts';
import { clickOf, DesktopFailure } from './desktop-api.ts';
import { folderReader, type Folder, type FolderList } from './folder-list.ts';
import { addedText, around, askText, changedText, noEffectText, notNotedText, notSeenText, stoppingText, withdrawnText } from './folder-words.ts';
import type { Stopping } from './folder-words.ts';

type Picked = NonNullable<DesktopOutput<'folder_pick'>['picked']>;
type LogEntry = DesktopOutput<'folder_log'>['items'][number];
type Level = Folder['max_data_level'];

export const levelWords: Record<Level, string> = { public: '公開', internal: '內部', confidential: '機密' };
const accessWords: Record<Folder['access'], string> = { read: '唯讀', read_write: '讀寫' };
const agentWords: Record<Folder['agents'], string> = { staff: '只給幕僚', staff_and_personal: '幕僚和我的個人 Agent' };
const actionWords: Record<LogEntry['action'], string> = { read: '讀取', create: '新增', overwrite: '覆寫（已留舊版）', delete: '刪除', blocked: '擋下' };
const movedToTrash = (entry: LogEntry) => entry.action === 'delete' && entry.reason === folderTrashReason;
const actionText = (entry: LogEntry) => movedToTrash(entry) ? '刪除（已移到垃圾桶）' : actionWords[entry.action];
const statusWords: Record<Folder['status'], string> = { ok: '', missing: '資料夾不見了', no_permission: 'macOS 不給讀取', not_read: '還沒讀到狀態', unreadable: '讀不到狀態' };
export const noStatusText = '現在讀不到資料夾的狀態，不知道還有沒有工作在用。清單上的資料夾照樣可以撤銷。';
const time = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const said = (problem: unknown) => problem instanceof Error ? problem.message : '沒有完成，請再試一次。';

/** How often the list is read again while it names such folders and the page is visible. */
const stoppingEveryMs = 3000;

interface Listed extends FolderList {
  /** Folders that a task may still be using, and when this page first saw each. */
  stopping: (Stopping & { seenAt: number })[];
  /** What was in `stopping` before this page's last action or since, and is not any more. */
  gone: Stopping[];
  /** What became of the local work of a person who may not use it, and since when this page has seen that. */
  right: LocalWorkWithdrawn & { seenAt: number };
  /** When `stopping` and `right` were read. */
  readAt: number;
}

/** Until it is known again which tasks have not stopped, the page keeps what it says about them. */
function nextList(old: Listed, list: FolderList, stopping: Stopping[] | undefined, now: LocalWorkWithdrawn, readAt: number): Listed {
  if (!stopping) return { ...list, stopping: old.stopping, gone: old.gone, right: old.right, readAt: old.readAt };
  const seen = stopping.map(item => ({ ...item, seenAt: old.stopping.find(each => each.id === item.id)?.seenAt ?? readAt }));
  // One folder on the disk can go on under a newer id: with the same name still there, nothing is said yet.
  const gone = [...old.gone, ...old.stopping].filter(item => !seen.some(each => each.id === item.id || each.name === item.name));
  const right = { ...now, seenAt: old.right.withdrawn === now.withdrawn ? old.right.seenAt : readAt };
  return { ...list, stopping: seen, gone, right, readAt };
}

/** Without `not_noted` it says nothing about it: an older Bridge does not send it. */
export function revokedText({ stopped_task_ids, not_noted }: DesktopOutput<'folder_revoke'>, near: ReturnType<typeof around>) {
  return changedText('revoked', stopped_task_ids.length, near)
    + (not_noted ? '但' + notNotedText : '');
}

export function FolderSettings({ desktop }: { desktop: DesktopApi }) {
  const [list, setList] = useState<Listed>({ stopping: [], gone: [], right: { seenAt: 0 }, readAt: 0 });
  const [reader] = useState(() => folderReader(desktop, (next, stopping, right = {}) => {
    const readAt = Date.now();
    setList(old => nextList(old, next, stopping, right, readAt));
  }));
  const [picked, setPicked] = useState<Picked>();
  const [log, setLog] = useState<{ folder: Folder | undefined; items: LogEntry[] }>();
  const [confirm, setConfirm] = useState<{ id?: string; all?: boolean; name: string }>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [asking, setAsking] = useState(false);
  const { folders } = list;
  const refused = error || (list.problem === undefined ? '' : said(list.problem));
  const saidNow = [...new Set([...notice ? [notice] : [], ...list.gone.map(notSeenText)])];

  useEffect(() => {
    reader.read();
    return () => { reader.stop(); };
  }, [reader]);

  const waiting = list.stopping.length > 0 || list.right.withdrawn !== undefined;
  const withdrawn = withdrawnText(list.right, list.right.seenAt, list.readAt);
  // A read that fails here keeps what is on the page: the tasks may still be using the folder.
  useEffect(() => waiting ? startPolling(() => { reader.look(); }, stoppingEveryMs) : undefined, [waiting, reader]);

  async function run(work: () => Promise<void>) {
    setError('');
    setNotice('');
    setList(old => ({ ...old, gone: [] }));
    try { await work(); } catch (problem) { setError(said(problem)); }
  }

  async function revoke(target: { id?: string; all?: boolean; name: string }, confirmed: boolean) {
    // The folders around it and inside it, from the list before the change: afterwards it is not there to compare with.
    const near = around(target.id, folders ?? []);
    setAsking(true);
    try {
      const result = await desktop.call('folder_revoke', { ...(target.id && { id: target.id }), all: Boolean(target.all), confirm: confirmed });
      setConfirm(undefined);
      setNotice(revokedText(result, near));
      reader.read();
    } catch (problem) {
      const code = problem instanceof DesktopFailure ? problem.code : '';
      if (code === 'in_use') setConfirm(target);
      else if (code === 'still_stopping' || code === 'still_stopping_not_noted') {
        const notNoted = code === 'still_stopping_not_noted' && { not_noted: true as const };
        // It is revoked, so the list is read again. When that fails, the text of the code is shown.
        setConfirm(undefined);
        const stopping = await new Promise<Stopping[] | undefined>(resolve => { reader.read(resolve); });
        if (!stopping) throw problem;
        if (!stopping.some(item => target.all === true || item.id === target.id)) {
          setNotice(revokedText({ revoked: 1, stopped_task_ids: [], ...notNoted }, near));
        } else if (notNoted) setNotice(notNotedText);
      } else throw problem;
    } finally {
      setAsking(false);
    }
  }

  return (
    <section aria-label="授權資料夾" className="this-mac-section">
      <h3>授權資料夾</h3>
      <p className="muted">你的幕僚和個人 Agent 在私訊裡可以用這些資料夾；公司 Agent 和別人的工作一律拿不到。</p>
      {refused && <p className="error" role="alert">{refused}</p>}
      {list.noStatus && <p className="error" role="alert">{noStatusText}</p>}
      {saidNow.length > 0 && <div className="muted" role="status">{saidNow.map(text => <p key={text}>{text}</p>)}</div>}
      {withdrawn && <p className="notice" role="alert">{withdrawn}</p>}
      {withdrawn && !list.right.given_back && <p className="muted">{noEffectText}</p>}
      {list.stopping.map(item => <p key={item.id} className="notice" role="alert">{stoppingText(item, list.readAt)}</p>)}
      {folders?.length === 0 && (
        <p className="empty">還沒有授權資料夾。現在每件工作只能用它自己的暫存資料夾。以前選過資料夾的話，請再選一次。之後每次重新連接這台電腦，也要重選。</p>
      )}
      {folders && folders.length > 0 && (
        <FolderRows folders={folders} asking={asking}
          onLog={folder => { void run(async () => { setLog({ folder, items: (await desktop.call('folder_log', { folder_id: folder.id, limit: 100 })).items }); }); }}
          onRevoke={folder => { void run(() => revoke({ id: folder.id, name: folder.name }, false)); }} />
      )}
      {confirm && (
        <div className="notice" role="alertdialog" aria-label="撤銷確認">
          <p>{askText('revoked', confirm.all ? undefined : confirm.name)}</p>
          <div className="form-actions">
            <button type="button" className="danger" disabled={asking} onClick={() => { void run(() => revoke(confirm, true)); }}>{asking ? '正在要求工作停下來…' : '要求停下並撤銷'}</button>
            <button type="button" disabled={asking} onClick={() => { setConfirm(undefined); }}>先不要</button>
          </div>
        </div>
      )}
      <div className="form-actions">
        <button type="button" className="primary" onClick={event => { const click = clickOf(event); void run(async () => {
          const result = await desktop.call('folder_pick', { click });
          setPicked(result.picked ?? undefined);
        }); }}>加入資料夾…</button>
        {folders && folders.length > 1 && (
          <button type="button" className="danger" disabled={asking} onClick={() => { void run(() => revoke({ all: true, name: '全部' }, false)); }}>全部撤銷</button>
        )}
        <button type="button" onClick={() => { void run(async () => { setLog({ folder: undefined, items: (await desktop.call('folder_log', { limit: 100 })).items }); }); }}>全部讀寫紀錄</button>
      </div>
      {picked && (
        <AddFolder picked={picked} onCancel={() => { setPicked(undefined); }} onAdd={async (input, click) => {
          await run(async () => {
            const added = await desktop.call('folder_add', { path: picked.path, ...input, click });
            setPicked(undefined);
            setNotice(addedText(added.outer_wider));
            reader.read();
          });
        }} />
      )}
      {log && <FolderLog folder={log.folder} items={log.items} onClose={() => { setLog(undefined); }} />}
    </section>
  );
}

export function FolderRows({ folders, asking, onLog, onRevoke }: {
  folders: readonly Folder[]; asking?: boolean; onLog: (folder: Folder) => void; onRevoke: (folder: Folder) => void;
}) {
  return (
    <ul className="card-list" aria-label="已授權的資料夾">
      {folders.map(folder => (
        <li key={folder.id}>
          <div>
            <strong>{folder.name}</strong>
            <small>{folder.path}</small>
            <small>
              {accessWords[folder.access]} · 資料等級「{levelWords[folder.max_data_level]}」 · {agentWords[folder.agents]}
              {folder.last_used && ` · ${folder.last_used.agent_name}${folder.last_used.action === 'write' ? '寫入' : '讀取'}於 ${time.format(new Date(folder.last_used.at))}`}
            </small>
            {folder.synced_cloud && <small className="warning">這個資料夾會同步到雲端，Agent 寫的檔案也會上傳。</small>}
            {folder.status !== 'ok' && <small className={folder.status === 'not_read' ? 'muted' : 'error'}>{statusWords[folder.status]}</small>}
          </div>
          <div className="row-actions">
            <button type="button" onClick={() => { onLog(folder); }}>讀寫紀錄</button>
            <button type="button" className="danger" disabled={asking} onClick={() => { onRevoke(folder); }}>撤銷</button>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function AddFolder({ picked, onAdd, onCancel }: {
  picked: Picked;
  onAdd: (input: { access: Folder['access']; max_data_level: Level; agents: Folder['agents'] }, click: DomClick) => Promise<void>;
  onCancel: () => void;
}) {
  const [access, setAccess] = useState<Folder['access']>('read');
  const [level, setLevel] = useState<Level>('public');
  const [agents, setAgents] = useState<Folder['agents']>('staff');
  if (picked.refusal) {
    return (
      <div className="notice" role="alert" aria-label="不能授權">
        <p><strong>{picked.path}</strong></p>
        <p>{folderRefusalText[picked.refusal]}</p>
        <div className="form-actions"><button type="button" onClick={onCancel}>知道了</button></div>
      </div>
    );
  }
  return (
    <form className="entry-form" aria-label="授權這個資料夾" onSubmit={event => { event.preventDefault(); }}>
      <p><strong>{picked.path}</strong></p>
      {picked.synced_cloud && <p className="warning" role="note">這個資料夾在同步雲碟裡：Agent 寫進去的檔案會上傳到雲端。機密以上的東西不要放進這個資料夾。</p>}
      <fieldset>
        <legend>權限</legend>
        {(['read', 'read_write'] as const).map(value => (
          <label key={value}><input type="radio" name="access" checked={access === value} onChange={() => { setAccess(value); }} />{accessWords[value]}</label>
        ))}
        <small className="muted">檔案工具覆寫會留舊版 7 天；用指令改或刪檔案，執行前會先問你，卡片上會寫會不會先留一份舊的</small>
      </fieldset>
      <label>資料等級
        <select value={level} onChange={event => { setLevel(event.currentTarget.value as Level); }}>
          {(['public', 'internal', 'confidential'] as const).map(value => <option key={value} value={value}>{levelWords[value]}</option>)}
        </select>
        <small className="muted">給這個資料夾標一個資料等級。目前只是標示：更高等級的內容寫進來，不會擋，也不會提醒；Agent 讀裡面的檔案時，也不會看這個等級。極機密的東西不要放進授權資料夾。</small>
      </label>
      <fieldset>
        <legend>給誰用</legend>
        {(['staff', 'staff_and_personal'] as const).map(value => (
          <label key={value}><input type="radio" name="agents" checked={agents === value} onChange={() => { setAgents(value); }} />{agentWords[value]}</label>
        ))}
      </fieldset>
      <div className="form-actions">
        <button className="primary" type="submit" onClick={event => { void onAdd({ access, max_data_level: level, agents }, clickOf(event)); }}>授權</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

export function FolderLog({ folder, items, onClose }: { folder: Folder | undefined; items: LogEntry[]; onClose: () => void }) {
  return (
    <section className="folder-log" aria-label={folder ? `「${folder.name}」的讀寫紀錄` : '全部讀寫紀錄'}>
      <h4>{folder ? `「${folder.name}」的讀寫紀錄` : '全部讀寫紀錄'}</h4>
      {items.length === 0 ? <p className="empty">還沒有紀錄。</p> : (
        <table>
          <thead><tr><th>時間</th><th>Agent</th><th>動作</th><th>檔案</th><th>說明</th></tr></thead>
          <tbody>
            {items.map(entry => (
              <tr key={entry.at + entry.file + entry.action} className={entry.action === 'blocked' ? 'blocked' : ''}>
                <td>{time.format(new Date(entry.at))}</td>
                <td>{entry.agent_name}</td>
                <td>{actionText(entry)}</td>
                <td>{entry.file}</td>
                <td>{movedToTrash(entry) ? '' : entry.reason ?? (entry.warning === 'synced_cloud' ? '同步雲碟' : '')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <button type="button" onClick={onClose}>關閉紀錄</button>
    </section>
  );
}
