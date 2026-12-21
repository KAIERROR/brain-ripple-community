import { useEffect, useState } from 'react';

import {
  kbApiPaths, kbIndexRetried, kbLinkConfirmed, kbLinkRepairList, kbLinkRetried,
} from '@brain-ripple/contracts/kb';
import type { KbLinkRepairDoc, KbLinkRepairList, KbLinkRepairSource, KbLinkRetried } from '@brain-ripple/contracts/kb';

import { request } from './api.ts';
import { kbUnavailableText } from './kb-api.ts';
import type { KbSource } from './kb-api.ts';
import type { Route } from './route.ts';

const messages = { 404: '這份文件現在不能處理，請重新整理再看。', 503: kbUnavailableText };
/** The server says in words why it did nothing: busy, changed since, or no room for another version. */
const worded = [409, 422] as const;
const errorText = (problem: unknown) => problem instanceof Error ? problem.message : '服務暫時無法處理請求，請稍後再試。';
const path = (make: (id: string) => string, docId: string) => make(encodeURIComponent(docId));

export interface LinkRepairsApi {
  list(): Promise<KbLinkRepairList>;
  retryLinks(docId: string): Promise<KbLinkRetried>;
  retryIndex(docId: string): Promise<void>;
  confirm(docId: string, rev: number, seenAt: string): Promise<void>;
}
export const httpLinkRepairsApi: LinkRepairsApi = {
  async list() { return kbLinkRepairList.parse(await request(kbApiPaths.linkRepairs, undefined, 'GET', messages)); },
  async retryLinks(docId) {
    return kbLinkRetried.parse(await request(path(kbApiPaths.docLinksRetry, docId), {}, 'POST', messages, worded));
  },
  async retryIndex(docId) {
    kbIndexRetried.parse(await request(path(kbApiPaths.docIndexRetry, docId), {}, 'POST', messages, worded));
  },
  async confirm(docId, rev, seenAt) {
    kbLinkConfirmed.parse(await request(path(kbApiPaths.docLinksConfirm, docId), { rev, seen_at: seenAt }, 'POST', messages, worded));
  },
};

export const retriedText: Record<KbLinkRetried['status'], string> = {
  done: '連結都更新好了。',
  behind: '連結還沒整理好，請稍後再重試一次。',
  too_large: '換成新檔名後，內容會超過 1 MiB 的上限，所以沒有改。',
  manual: '還有連結需要人工修正。請打開文件改好內文，再按一次「重試連結」。',
};
export const queuedText = '已重新排入處理，做好後這裡就不再列出。';
export const confirmedText = '記下了，看過的這些不用改。';

const repairText: Record<KbLinkRepairDoc['repairs'][number]['status'], string> = {
  retryable: '連結還是舊名，可以重試',
  name_reused: '舊名已經是另一份文件的名稱，需要人工修正',
  unconfirmed: '無法確認原本連的是哪個名稱，需要人工修正',
  manual: '需要人工修正',
};

export type RepairAction = 'links' | 'index' | 'confirm';
interface Handling {
  busy: boolean; onAct: (action: RepairAction, doc: KbLinkRepairDoc) => void; onOpen: (route: Route) => void;
}

function RepairDoc({ doc, busy, onAct, onOpen }: { doc: KbLinkRepairDoc } & Handling) {
  const open = (id: string, title: string) => <a href={'#/kb-doc/' + encodeURIComponent(id)}
    onClick={event => { event.preventDefault(); onOpen({ view: 'kb-doc', id }); }}>{title}</a>;
  const button = (action: RepairAction, label: string) => <button type="button" disabled={busy}
    aria-label={label + '：' + doc.title} onClick={() => { onAct(action, doc); }}>{label}</button>;
  const links = doc.link_failed || doc.repairs.length > 0;
  // One that can be tried again is not closed by saying that the text is right.
  const confirmable = doc.seen_at !== null && doc.repairs.some(repair => repair.status !== 'retryable');
  return (
    <li className="kb-doc-row" data-doc={doc.id}>
      {open(doc.id, doc.title)}<span className="muted"> · {doc.path}</span>
      <ul className="kb-repair-reasons">
        {doc.link_failed && <li>連結整理失敗，不會再自動重試。</li>}
        {doc.repairs.map(({ status, target }) => <li key={status + (target?.id ?? '')}>
          {target && <>「{open(target.id, target.title)}」改名後：</>}{repairText[status]}。</li>)}
        {doc.index_failed && <li>搜尋資料沒有建好，AI 引用不到這份文件。</li>}
      </ul>
      {doc.archived ? <p className="muted">已封存，取消封存後才能重試。</p> : doc.can_retry && (
        <div className="kb-repair-actions">
          {links && button('links', '重試連結')}
          {confirmable && button('confirm', '內容沒錯，不用改')}
          {doc.index_failed && button('index', '重建搜尋資料')}
        </div>
      )}
    </li>
  );
}

const countText = (what: string, count: { documents: number; elsewhere: number }) =>
  `${what}${String(count.documents - count.elsewhere)} 份`
  + (count.elsewhere > 0 ? `，另有 ${String(count.elsewhere)} 份在你沒加入的頻道或專案` : '');

function RepairSource({ source, name, ...handling }: { source: KbLinkRepairSource; name: string | undefined } & Handling) {
  const { link, index } = source.counts ?? {};
  return (
    <div data-source={source.source_id}>
      {name !== undefined && <h3>{name}</h3>}
      {source.outdated && <p>有連結沒更新：有些文件裡的連結可能還是舊名，點了可能打不開。</p>}
      {link && <p>{countText('連結要處理的文件：', link)}</p>}
      {index && <p>{countText('AI 引用不到的文件：', index)}</p>}
      {source.docs.length > 0 && <ul className="kb-list">{source.docs.map(doc => <RepairDoc key={doc.id} doc={doc} {...handling} />)}</ul>}
    </div>
  );
}

/** The list without loading: rendered as-is by the tests. Nothing at all when there is nothing to tell this person. */
export function LinkRepairsView({ list, sources, note, error, ...handling }: {
  list: KbLinkRepairList; sources: readonly Pick<KbSource, 'id' | 'name'>[]; note: string; error: string;
} & Handling) {
  if (list.items.length === 0 && !note && !error) return null;
  return (
    <section aria-labelledby="kb-link-repairs" className="kb-link-repairs">
      <h2 id="kb-link-repairs">連結與 AI 引用的整理狀態</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {note && <p role="status">{note}</p>}
      {list.items.map(source => <RepairSource key={source.source_id} source={source}
        name={sources.find(one => one.id === source.source_id)?.name} {...handling} />)}
    </section>
  );
}

const run = async (api: LinkRepairsApi, action: RepairAction, doc: KbLinkRepairDoc): Promise<string> => {
  if (action === 'links') return retriedText[(await api.retryLinks(doc.id)).status];
  if (action === 'index') {
    await api.retryIndex(doc.id);
    return queuedText;
  }
  // The version and the time are those of the row on the screen, not of a list read since.
  if (doc.seen_at !== null) await api.confirm(doc.id, doc.rev, doc.seen_at);
  return confirmedText;
};
/** Does it, then reads the list again whatever came of it: which rows are gone is for the server to say. */
export async function actThenRead(api: LinkRepairsApi, action: RepairAction, doc: KbLinkRepairDoc):
Promise<{ note: string; error: string; list?: KbLinkRepairList }> {
  const said = await run(api, action, doc).then(note => ({ note: `「${doc.title}」：${note}`, error: '' }),
    (problem: unknown) => ({ note: '', error: `「${doc.title}」：` + errorText(problem) }));
  return api.list().then(list => ({ ...said, list }), (problem: unknown) => ({ ...said, error: said.error || errorText(problem) }));
}

/** For everybody who reads the knowledge base; the server decides what there is to tell them. */
export function LinkRepairs({ sources, onOpen, api = httpLinkRepairsApi }: {
  sources: readonly Pick<KbSource, 'id' | 'name'>[]; onOpen: (route: Route) => void; api?: LinkRepairsApi;
}) {
  const [list, setList] = useState<KbLinkRepairList>({ items: [] });
  const [said, setSaid] = useState({ note: '', error: '' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    api.list().then(next => { if (active) setList(next); },
      (problem: unknown) => { if (active) setSaid({ note: '', error: '無法讀取整理狀態：' + errorText(problem) }); });
    return () => { active = false; };
  }, [api]);
  return <LinkRepairsView list={list} sources={sources} {...said} busy={busy} onOpen={onOpen} onAct={(action, doc) => {
    setBusy(true);
    void actThenRead(api, action, doc).then(({ list: next, ...answer }) => {
      if (next) setList(next);
      setSaid(answer);
    }).finally(() => { setBusy(false); });
  }} />;
}
