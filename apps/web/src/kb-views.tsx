import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import type {
  KbApi, KbDocDetail, KbDocSummary, KbRevision, KbRevisionSummary, KbSearchResult, KbSource, KbSyncRun, KbTree,
} from './kb-api.ts';
import { levelNames, spaceName } from './kb-api.ts';
import { LinkRepairs } from './kb-link-repairs.tsx';
import { FolderSetup } from './kb-setup.tsx';
import { SetFolders } from './kb-space-edit.tsx';
import type { FolderSetupContext } from './kb-setup.tsx';
import { OutsideLink, opens } from './outside-link.tsx';
import type { Route } from './route.ts';
import { unansweredNotice } from './kb-unanswered.tsx';
import { ShareToCompany } from './kb-share.tsx';
import { tierName } from './tier-names.ts';

const errorText = (problem: unknown) => problem instanceof Error ? problem.message : '服務暫時無法處理請求，請稍後再試。';
const dateTime = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'short' });

function Level({ level }: { level: KbDocSummary['data_level'] }) {
  return <span className={'kb-level ' + level}>{levelNames[level]}</span>;
}

/** The exclusion list is about the AI only: the person still reads, edits and deletes the document. */
function AiExcluded({ doc }: { doc: Pick<KbDocSummary, 'ai_excluded'> }) {
  return doc.ai_excluded ? <> <span className="kb-ai-excluded">AI 不讀</span></> : null;
}

// ---- Markdown (small, safe subset) ------------------------------------------------------------

/** Where a vault link points, as the reader may see it. null target = unreadable or missing (looks broken). */
export type LinkTarget = { docId: string; anchor: string | null } | null;
type Links = ReadonlyMap<string, LinkTarget>;

const inline = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|([^\]]*))?\]\]|\[([^\]\n]*)\]\(([^)\s]+)\)/g;

function Inline({ text, links, onOpen }: { text: string; links: Links; onOpen: (route: Route) => void }) {
  const parts: ReactNode[] = [];
  let last = 0;
  const vault = (key: number, raw: string, label: string) => {
    const target = links.get(raw);
    if (!target) return <span key={key} className="kb-link broken" title="無法開啟的連結">{label}</span>;
    const route: Route = target.anchor
      ? { view: 'kb-doc', id: target.docId, anchor: target.anchor } : { view: 'kb-doc', id: target.docId };
    return <a key={key} className="kb-link" href={'#/kb-doc/' + encodeURIComponent(target.docId)}
      onClick={event => { event.preventDefault(); onOpen(route); }}>{label}</a>;
  };
  for (const match of text.matchAll(inline)) {
    const [token, code, bold, wikiTarget, wikiAnchor, wikiAlias, mdLabel, mdTarget] = match;
    if (match.index > last) parts.push(text.slice(last, match.index));
    if (code !== undefined) parts.push(<code key={match.index}>{code}</code>);
    else if (bold !== undefined) parts.push(<strong key={match.index}>{bold}</strong>);
    else if (wikiTarget !== undefined) {
      const raw = wikiTarget.trim() + (wikiAnchor ? '#' + wikiAnchor.trim() : '');
      const alias = wikiAlias?.trim();
      parts.push(vault(match.index, raw, alias === undefined || alias === '' ? raw : alias));
    } else if (mdTarget !== undefined) {
      const label = mdLabel ?? mdTarget;
      if (/^https:\/\//i.test(mdTarget) && opens(mdTarget)) {
        parts.push(<OutsideLink key={match.index} href={mdTarget} label={label} />);
      } else if (/\.md(#|$)/i.test(mdTarget) && !/^([a-z]+:|#|\/\/)/i.test(mdTarget)) {
        parts.push(vault(match.index, mdTarget, label || mdTarget));
      } else parts.push(token);
    }
    last = match.index + token.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

/** Renders headings, paragraphs, lists, quotes and code fences. Heading ids follow the server's anchors. */
export function Markdown({ body, links, anchors, onOpen }: {
  body: string; links: Links; anchors: ReadonlyMap<string, string>; onOpen: (route: Route) => void;
}) {
  const blocks: ReactNode[] = [];
  const lines = body.split(/\r?\n/);
  let index = 0;
  const text = (value: string) => <Inline text={value} links={links} onOpen={onOpen} />;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    const key = blocks.length;
    if (line.startsWith('```')) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? '').startsWith('```')) { code.push(lines[index] ?? ''); index += 1; }
      index += 1;
      blocks.push(<pre key={key}><code>{code.join('\n')}</code></pre>);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    const [, marks, title] = heading ?? [];
    if (marks !== undefined && title !== undefined) {
      const level = Math.min(marks.length + 1, 6);
      const Tag = `h${String(level)}` as 'h2';
      const anchor = anchors.get(title);
      blocks.push(<Tag key={key} {...(anchor && { id: 'kb-' + anchor })}>{text(title)}</Tag>);
      index += 1;
      continue;
    }
    const list = /^\s*([-*]|\d+\.)\s+/;
    if (list.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (index < lines.length && list.test(lines[index] ?? '')) {
        items.push((lines[index] ?? '').replace(list, ''));
        index += 1;
      }
      const Tag = ordered ? 'ol' : 'ul';
      blocks.push(<Tag key={key}>{items.map((item, at) => <li key={at}>{text(item)}</li>)}</Tag>);
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index] ?? '')) { quote.push((lines[index] ?? '').replace(/^>\s?/, '')); index += 1; }
      blocks.push(<blockquote key={key}>{text(quote.join(' '))}</blockquote>);
      continue;
    }
    if (!line.trim()) { index += 1; continue; }
    const paragraph: string[] = [];
    while (index < lines.length && (lines[index] ?? '').trim() && !/^(#{1,6}\s|```|>|\s*([-*]|\d+\.)\s)/.test(lines[index] ?? '')) {
      paragraph.push(lines[index] ?? '');
      index += 1;
    }
    blocks.push(<p key={key}>{paragraph.map((part, at) => <span key={at}>{at > 0 && <br />}{text(part)}</span>)}</p>);
  }
  return <div className="kb-body">{blocks}</div>;
}


function DocRow({ doc, onOpen, children, hideLevel = false }: {
  doc: KbDocSummary; onOpen: (route: Route) => void; children?: ReactNode; hideLevel?: boolean;
}) {
  return (
    <li className="kb-doc-row" data-doc={doc.id}>
      <a href={'#/kb-doc/' + encodeURIComponent(doc.id)} onClick={event => { event.preventDefault(); onOpen({ view: 'kb-doc', id: doc.id }); }}>
        {doc.title}</a>{!hideLevel && <> <Level level={doc.data_level} /></>}<AiExcluded doc={doc} />
      <span className="muted"> · {doc.path}</span>
      {children}
    </li>
  );
}

export function SearchResults({ result, query, onOpen }: { result: KbSearchResult; query: string; onOpen: (route: Route) => void }) {
  return (
    <section aria-label="搜尋結果" className="kb-results">
      <p role="status">「{query}」共 {result.total} 筆</p>
      {result.items.length === 0 ? <p className="muted">找不到相符的文件。</p> : (
        <ul className="kb-list">
          {result.items.map(hit => (
            <DocRow key={hit.doc.id} doc={hit.doc} onOpen={onOpen}>
              {hit.anchor && <a className="kb-anchor" href={'#/kb-doc/' + encodeURIComponent(hit.doc.id)} onClick={event => {
                event.preventDefault();
                onOpen({ view: 'kb-doc', id: hit.doc.id, anchor: hit.anchor ?? '' });
              }}>#{hit.anchor}</a>}
              <p className="kb-snippet">{hit.snippet}</p>
            </DocRow>
          ))}
        </ul>
      )}
    </section>
  );
}

export const awaitingSetupText = () => `新資料夾，等${tierName('core')}設定`;

const heldLevels = (levels: NonNullable<KbTree['own_held']>) =>
  levels.map(row => `${levelNames[row.data_level]} ${String(row.doc_count)} 份`).join('、');

/** Told to the owner of a personal space: how many, by level, and what helps. Not which documents. */
function OwnHeld({ levels }: { levels: NonNullable<KbTree['own_held']> }) {
  const count = levels.reduce((sum, row) => sum + row.doc_count, 0);
  return (
    <p role="note" className="kb-own-held">你的個人空間有 {count} 份文件高於這個空間的等級上限（{heldLevels(levels)}），現在沒有人能讀，包括你自己。
      請核心圈提高你的層級或這個空間的上限。沒有寫等級的文件會當成「{levelNames.confidential}」。</p>
  );
}

export function KbTreeView({ tree, onOpen }: { tree: KbTree; onOpen: (route: Route) => void }) {
  const ownHeld = tree.own_held && tree.own_held.length > 0 ? <OwnHeld levels={tree.own_held} /> : null;
  if (tree.items.length === 0) return <>{ownHeld}<p className="muted">目前沒有你能閱讀的知識文件。</p></>;
  return (
    <div className="kb-tree">
      {ownHeld}
      {tree.items.map(space => (
        <section key={space.source_id + '/' + space.space} aria-label={'空間：' + spaceName(space.space)}>
          <h2>{spaceName(space.space)} <span className="muted">（{space.docs.length}）</span>
            {space.awaiting_setup && <span className="kb-awaiting">{awaitingSetupText()}</span>}</h2>
          <ul className="kb-list">{space.docs.map(doc =>
            <DocRow key={doc.id} doc={doc} onOpen={onOpen} hideLevel={space.awaiting_setup === true} />)}</ul>
        </section>
      ))}
    </div>
  );
}


const sourceStatus: Record<KbSource['status'], string> = {
  idle: '已同步', queued: '排隊中', waiting_bridge: '等同步負責人的 Bridge 上線', syncing: '同步中', failed: '同步失敗',
};
const errorKinds = { auth: 'GitHub 登入失效', not_found: '找不到 repo 或分支', network: '網路問題', too_large: '檔案太大', other: '其他錯誤',
  import_incomplete: '有檔案超過 1 MiB 或是捷徑（symlink），匯入沒有完成，仍以 GitHub 為準；檔名寫在同步那台電腦的 Bridge 紀錄',
  import_empty: '分支裡沒有可匯入的 Markdown 檔（沒有 .md，或全在「不給 AI 用」清單裡），匯入沒有完成，仍以 GitHub 為準',
  above_owner_level: '有檔案的等級高於個人空間擁有者能看的等級，這些檔案沒有同步進來，其他照常同步',
  import_above_owner_level: '有檔案的等級高於個人空間擁有者能看的等級，匯入沒有完成，仍以 GitHub 為準',
  workspace_full: '工作區的空間已滿，這次的內容都沒有存進來。請先刪除不需要的附檔，或聯絡管理員，再同步一次' } as const;

export function SourcesPanel({ api, sources, onChanged, setup }: {
  api: KbApi; sources: KbSource[]; onChanged: () => void;
  setup?: FolderSetupContext | undefined;
}) {
  const [runs, setRuns] = useState<Record<string, KbSyncRun[]>>({});
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void Promise.all(sources.map(async source => [source.id, await api.runs(source.id).catch(() => [])] as const))
      .then(entries => { if (active) setRuns(Object.fromEntries(entries)); });
    return () => { active = false; };
  }, [api, sources]);
  return (
    <section aria-labelledby="kb-sources" className="kb-sources">
      <h2 id="kb-sources">來源</h2>
      <p className="muted">在 Obsidian 寫、推上 GitHub；由指定的{tierName('core')}用自己電腦上的 Bridge 同步，誰能讀由 Brain Ripple 判斷。</p>
      {error && <p className="error" role="alert">{error}</p>}
      {sources.length === 0 ? <p className="muted">還沒有設定知識來源。</p> : (
        <ul className="kb-source-list">
          {sources.map(source => {
            const last = runs[source.id]?.[0];
            return (
              <li key={source.id} data-source={source.id}>
                <div>
                  <strong>{source.name}</strong> <span className="muted">· {source.repo}@{source.branch}</span>
                  <p className="muted">
                    {sourceStatus[source.status]}
                    {source.last_error && '（' + errorKinds[source.last_error] + '）'}
                    {source.last_synced_at && ' · 上次同步 ' + dateTime.format(new Date(source.last_synced_at))}
                    {source.head_commit && ' · ' + source.head_commit.slice(0, 7)}
                    {' · 每 ' + String(source.interval_minutes) + ' 分鐘'}
                  </p>
                  {source.import_error && source.import_error !== source.last_error && (
                    <p className="muted" data-import-error>上次匯入沒有完成：{errorKinds[source.import_error]}</p>
                  )}
                  {last && <p className="muted">最近一次：新增或更新 {last.upserted}、刪除 {last.deleted}、改名 {last.renamed}</p>}
                  <SyncFindings source={source} run={last} />
                  {setup && <FolderSetup sourceId={source.id} waiting={source.awaiting_setup_folders ?? []} context={setup} onChanged={onChanged} />}
                  {setup && <SetFolders sourceId={source.id} reloadKey={source} context={setup} onChanged={onChanged} />}
                </div>
                <button type="button" className="outline" disabled={busy === source.id
                  || ['queued', 'syncing', 'waiting_bridge'].includes(source.status)} onClick={() => {
                  setBusy(source.id);
                  setError('');
                  api.syncNow(source.id).then(onChanged, (problem: unknown) => { setError(errorText(problem)); })
                    .finally(() => { setBusy(undefined); });
                }}>{busy === source.id ? '排入中…' : '立即同步'}</button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export const standingListMax = 200;
const onlyFirst = (count: number) => count >= standingListMax ? `（只列前 ${String(standingListMax)} 筆，可能還有更多）` : '';

export function SyncFindings({ source, run }: {
  source: Pick<KbSource, 'awaiting_setup_folders' | 'unresolved_shares' | 'held_folders'>;
  run?: Pick<KbSyncRun, 'new_folders'> | undefined;
}) {
  const fresh = run?.new_folders?.length ?? 0;
  const folders = source.awaiting_setup_folders ?? [];
  const shares = source.unresolved_shares ?? [];
  const held = source.held_folders ?? [];
  if (fresh === 0 && folders.length === 0 && shares.length === 0 && held.length === 0) return null;
  return (
    <div className="kb-sync-findings">
      {fresh > 0 && <p className="muted">最近一次同步：發現 {fresh} 個新資料夾{onlyFirst(fresh)}</p>}
      {folders.length > 0 && (
        <p role="note">{folders.length} 個資料夾等{tierName('core')}設定{onlyFirst(folders.length)}：{folders.map(spaceName).join('、')}</p>
      )}
      {shares.length > 0 && (
        <details>
          <summary>{shares.length} 份文件有分享名稱對不到（沒有分享給這些名稱）{onlyFirst(shares.length)}</summary>
          <ul>{shares.map(share => <li key={share.doc_id}>{share.path}：{share.names.join('、')}</li>)}</ul>
        </details>
      )}
      {held.length > 0 && (
        <details className="kb-held">
          <summary>{held.reduce((sum, folder) => sum + folder.doc_count, 0)} 份文件高於空間的等級上限，現在沒有人能讀</summary>
          <p className="muted">把空間的上限調高，或在來源把文件的等級改低再同步一次，就會放行。沒有寫等級的文件會當成「{levelNames.confidential}」。
            專案的等級調高之後，要再存一次這個資料夾的空間設定才會放行。個人空間不同：只列份數和等級，要提高本人的層級或那個空間的上限，在來源改低不一定會放行。
            主人離開期間扣住的文件，調低等級也不會放回，要等本人回來。</p>
          <ul>{held.map(folder => (
            <li key={folder.folder}>{spaceName(folder.folder)}：{folder.personal ? heldLevels(folder.levels) : `${String(folder.doc_count)} 份`}
              {folder.paths.length > 0 && <ul>{folder.paths.map(path => <li key={path}>{path}</li>)}</ul>}</li>
          ))}</ul>
        </details>
      )}
    </div>
  );
}

export function KnowledgePage({ api, onOpen, setup }: {
  api: KbApi; onOpen: (route: Route) => void; setup?: FolderSetupContext;
}) {
  const [tree, setTree] = useState<KbTree>();
  const [sources, setSources] = useState<KbSource[] | null>(null);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState<{ query: string; result: KbSearchResult }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let active = true;
    Promise.all([api.tree(), api.sources()]).then(([nextTree, nextSources]) => {
      if (!active) return;
      setTree(nextTree);
      setSources(nextSources);
    }, (problem: unknown) => { if (active) setError(errorText(problem)); });
    return () => { active = false; };
  }, [api, version]);
  return (
    <section className="content kb-page">
      <header className="section-header"><h1>知識庫</h1></header>
      <p className="muted kb-notice">{unansweredNotice()}</p>
      <form role="search" aria-label="搜尋知識庫" className="kb-search" onSubmit={event => {
        event.preventDefault();
        const q = query.trim();
        if (!q) { setSearched(undefined); return; }
        setBusy(true);
        setError('');
        api.search(q).then(result => { setSearched({ query: q, result }); }, (problem: unknown) => { setError(errorText(problem)); })
          .finally(() => { setBusy(false); });
      }}>
        <input type="search" aria-label="搜尋文字" placeholder="搜尋文件內容（至少一個字）" maxLength={100}
          value={query} onChange={event => { setQuery(event.currentTarget.value); if (!event.currentTarget.value) setSearched(undefined); }} />
        <button className="primary" type="submit" disabled={busy}>{busy ? '搜尋中…' : '搜尋'}</button>
      </form>
      {error && <p className="error" role="alert">{error}{!tree && (
        <> <button type="button" className="link" onClick={() => { setError(''); setVersion(current => current + 1); }}>再試一次</button></>
      )}</p>}
      {searched ? <SearchResults result={searched.result} query={searched.query} onOpen={onOpen} />
        : tree ? <KbTreeView tree={tree} onOpen={onOpen} /> : !error && <p className="muted">載入中…</p>}
      {tree && <LinkRepairs sources={sources ?? []} onOpen={onOpen} />}
      {sources && <SourcesPanel api={api} sources={sources} setup={setup} onChanged={() => { setVersion(current => current + 1); }} />}
    </section>
  );
}


const originNames: Record<KbRevisionSummary['origin'], string> = {
  sync: 'GitHub 同步', import: '匯入', edit: '編輯', restore: '還原',
  rename: '改名', move: '移動', archive: '封存', unarchive: '取消封存', trash: '移到垃圾桶', untrash: '從垃圾桶救回',
  share: '分享到公司',
};
export interface VersionsState {
  /** The version being compared with the current text. */
  open: KbRevision | undefined;
  confirming: boolean;
  error: string;
}
/** A restore the server refused (no room, for one): the comparison and the question stay, with the reason above. */
export const restoreRefused = (state: VersionsState, problem: unknown): VersionsState =>
  ({ ...state, error: errorText(problem) });

/** The version list and the comparison, without loading: rendered as-is by the tests. */
export function VersionsView({ doc, items, state, busy, onShow, onConfirming, onRestore, onClose }: {
  doc: KbDocDetail; items: KbRevisionSummary[] | undefined; state: VersionsState; busy: boolean;
  onShow: (rev: number) => void; onConfirming: (confirming: boolean) => void; onRestore: () => void; onClose: () => void;
}) {
  const { open, confirming, error } = state;
  const who = (item: KbRevisionSummary) => item.author_name ?? (item.author_id ? '成員' : '未知');
  return (
    <section aria-label="版本紀錄" className="kb-versions">
      <h2>版本紀錄</h2>
      {error && <p role="alert">{error}</p>}
      {!items ? <p className="muted">載入中…</p> : items.length === 0 ? <p className="muted">還沒有版本紀錄。</p>
        : <ol className="kb-list">{items.map(item => <li key={item.rev}>
          <button type="button" aria-pressed={open?.rev === item.rev}
            onClick={() => { onShow(item.rev); }}>
            第 {item.rev} 版{item.rev === doc.rev ? '（目前）' : ''}
          </button>
          <span className="muted"> · {originNames[item.origin]} · {who(item)} · {dateTime.format(new Date(item.authored_at))}</span>
        </li>)}</ol>}
      {open && <div className="kb-compare" aria-label={'第 ' + String(open.rev) + ' 版和目前版本對照'}>
        <div><h3>第 {open.rev} 版</h3><pre>{open.body}</pre></div>
        <div><h3>目前（第 {doc.rev ?? '—'} 版）</h3><pre>{doc.body}</pre></div>
        {doc.editable && open.rev !== doc.rev && (!confirming
          ? <button type="button" onClick={() => { onConfirming(true); }}>還原成第 {open.rev} 版</button>
          : <p>還原會新增一版，舊版本都會保留。
            <button type="button" disabled={busy} onClick={onRestore}>確定還原</button>
            <button type="button" disabled={busy} onClick={() => { onConfirming(false); }}>取消</button></p>)}
        <button type="button" onClick={onClose}>關閉對照</button>
      </div>}
    </section>
  );
}

export function VersionsPanel({ api, doc, onRestored }: { api: KbApi; doc: KbDocDetail; onRestored: () => void }) {
  const [items, setItems] = useState<KbRevisionSummary[]>();
  const [state, setState] = useState<VersionsState>({ open: undefined, confirming: false, error: '' });
  const [busy, setBusy] = useState(false);
  const change = (part: Partial<VersionsState>) => { setState(current => ({ ...current, ...part })); };
  useEffect(() => {
    let active = true;
    api.revisions(doc.id).then(next => { if (active) setItems(next); }, (problem: unknown) => {
      if (active) setState(current => ({ ...current, error: errorText(problem) }));
    });
    return () => { active = false; };
  }, [api, doc.id, doc.rev]);
  const show = (rev: number) => {
    change({ error: '', confirming: false });
    api.revision(doc.id, rev).then(open => { change({ open }); }, (problem: unknown) => { change({ error: errorText(problem) }); });
  };
  const restore = () => {
    if (!state.open || doc.rev === undefined) return;
    setBusy(true);
    change({ error: '' });
    api.restore(doc.id, state.open.rev, doc.rev).then(() => {
      change({ open: undefined, confirming: false });
      onRestored();
    }, (problem: unknown) => { setState(current => restoreRefused(current, problem)); }).finally(() => { setBusy(false); });
  };
  return <VersionsView doc={doc} items={items} state={state} busy={busy} onShow={show} onRestore={restore}
    onConfirming={confirming => { change({ confirming }); }} onClose={() => { change({ open: undefined }); }} />;
}

export function KnowledgeDoc({ api, id, anchor, onOpen }: {
  api: KbApi; id: string; anchor?: string; onOpen: (route: Route) => void;
}) {
  const [doc, setDoc] = useState<KbDocDetail>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  // app.tsx keys this component by document id, so another document starts from a fresh state.
  useEffect(() => {
    let active = true;
    api.doc(id).then(next => { if (active) setDoc(next); }, (problem: unknown) => { if (active) setError(errorText(problem)); });
    return () => { active = false; };
  }, [api, id, reload]);
  useEffect(() => {
    if (doc && anchor) document.getElementById('kb-' + anchor)?.scrollIntoView({ block: 'start' });
  }, [doc, anchor]);
  const back = <a href="#/kb" onClick={event => { event.preventDefault(); onOpen({ view: 'kb' }); }}>← 知識庫</a>;
  if (error) return <section className="content kb-page">{back}<p role="alert">{error}</p></section>;
  if (!doc) return <section className="content kb-page">{back}<p className="muted">載入中…</p></section>;
  const links = new Map<string, LinkTarget>(doc.links.map(link => [link.raw, link.doc_id ? { docId: link.doc_id, anchor: link.anchor } : null]));
  const anchors = new Map(doc.headings.map(heading => [heading.text, heading.anchor]));
  return (
    <article className="content kb-page kb-doc" aria-label={'文件：' + doc.title}>
      {back}
      <header className="section-header">
        <h1>{doc.title}</h1>
        <p className="muted"><Level level={doc.data_level} /><AiExcluded doc={doc} /> · {spaceName(doc.space)} · {doc.path}
          {' · 更新於 ' + dateTime.format(new Date(doc.updated_at))}</p>
        <p className="kb-open">
          <a href={doc.web_url} target="_blank" rel="noopener noreferrer">在 GitHub 開啟</a>
          {' · '}<a href={doc.obsidian_url}>在 Obsidian 開啟</a>
          {!doc.editable && <span className="muted"> · 唯讀</span>}
        </p>
        {doc.ai_excluded && <p className="muted" role="note">這份文件符合「AI 永遠不讀的檔案」規則，Agent 讀不到；你的權限不變。</p>}
      </header>
      {doc.company_copies && <ShareToCompany api={api} doc={doc} onOpen={onOpen}
        onShared={() => { setReload(current => current + 1); }} />}
      <div className="kb-doc-layout">
        <Markdown body={doc.body} links={links} anchors={anchors} onOpen={onOpen} />
        <aside className="kb-side">
          {doc.headings.length > 0 && <nav aria-label="段落">
            <h2>段落</h2>
            <ul>{doc.headings.map(heading => <li key={heading.anchor} className={'depth-' + String(heading.depth)}>
              <a href={'#/kb-doc/' + encodeURIComponent(doc.id) + '/' + encodeURIComponent(heading.anchor)} onClick={event => {
                event.preventDefault();
                onOpen({ view: 'kb-doc', id: doc.id, anchor: heading.anchor });
              }}>{heading.text}</a></li>)}</ul>
          </nav>}
          <section aria-label="反向連結">
            <h2>連到這份文件</h2>
            {doc.backlinks.length === 0 ? <p className="muted">沒有其他文件連到這裡。</p>
              : <ul className="kb-list">{doc.backlinks.map(link => <DocRow key={link.id} doc={link} onOpen={onOpen} />)}</ul>}
          </section>
        </aside>
      </div>
      {doc.rev !== undefined && <VersionsPanel api={api} doc={doc} onRestored={() => { setReload(value => value + 1); }} />}
    </article>
  );
}
