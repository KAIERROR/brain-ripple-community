import { useEffect, useRef, useState } from 'react';
import { containsAll, displayText, highlightParts, searchLimits, searchQueryProblem, searchSnippet, searchTerms } from '@brain-ripple/contracts/search';
import type { MessageSearchHit, MessageSearchResult } from '@brain-ripple/contracts/search';

import { ApiFailure } from './api.ts';
import type { ChatApi } from './chat-api.ts';
import { dmNames } from './dm-names.ts';
import { maybeStale, rereadWithRetries } from './reread.ts';
import type { Route } from './route.ts';
import type { ChatState } from './use-chat.ts';

const timeFormat = new Intl.DateTimeFormat('zh-TW', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Local calendar day (YYYY-MM-DD) to the API's from/to instants: from = that day's start, to = the next day's start. */
export function dayStart(day: string, offsetDays = 0) {
  const [year, month, date] = day.split('-').map(Number);
  if (!year || !month || !date) return undefined;
  return new Date(year, month - 1, date + offsetDays).toISOString();
}

export interface SearchForm { q: string; scope: string; channel_id: string; person_id: string; from_day: string; to_day: string }

/** URL query text (also the route) from the form; days are kept as typed so the form can be restored. */
export function formToQuery(form: SearchForm) {
  const params = new URLSearchParams();
  for (const key of ['q', 'scope', 'channel_id', 'person_id', 'from_day', 'to_day'] as const) {
    const value = form[key].trim();
    if (value && !(key === 'scope' && value === 'all')) params.set(key, value);
  }
  return params.toString();
}

export function queryToForm(query: string): SearchForm {
  const params = new URLSearchParams(query);
  const get = (key: string) => params.get(key) ?? '';
  return { q: get('q'), scope: get('scope') || 'all', channel_id: get('channel_id'), person_id: get('person_id'), from_day: get('from_day'), to_day: get('to_day') };
}

/** API parameters for a form (the to day is inclusive for people, exclusive for the API). */
export function apiParams(form: SearchForm, cursor?: string) {
  const params = new URLSearchParams({ q: form.q.trim() });
  if (form.scope !== 'all') params.set('scope', form.scope);
  if (form.channel_id && form.scope !== 'dms') params.set('channel_id', form.channel_id);
  if (form.person_id) params.set('person_id', form.person_id);
  const from = form.from_day ? dayStart(form.from_day) : undefined;
  const to = form.to_day ? dayStart(form.to_day, 1) : undefined;
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  if (cursor) params.set('cursor', cursor);
  return params;
}

/** Where a hit is: the channel and topic, or everyone else in the DM. */
export function hitPlace(hit: MessageSearchHit, chat: Pick<ChatState, 'channels' | 'dms' | 'me' | 'memberMap'>) {
  if (hit.kind === 'channel') {
    const channel = chat.channels.find(item => item.id === hit.channel_id);
    return (channel ? '# ' + channel.name : '頻道') + ' · ' + hit.topic;
  }
  const dm = chat.dms.find(item => item.id === hit.dm_id);
  return '私訊：' + (dm ? dmNames(dm, chat.me, chat.memberMap) : '成員');
}

export function Highlighted({ text, terms }: { text: string; terms: readonly string[] }) {
  return <>{highlightParts(text, terms).map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : part.text)}</>;
}

export interface HitChange { id: string; body: string; removed: boolean }

/**
 * The results after those changes, by the server's own rule (apps/api/src/search.ts visibleHits): a removed message,
 * or one whose text no longer has every term, is not a result; an edited one that still fits shows its new text. The
 * old snippet never stays. The count follows what was taken out.
 */
export function resultAfter(result: MessageSearchResult, changes: readonly HitChange[], terms: readonly string[]): MessageSearchResult {
  let items = result.items;
  for (const change of changes) {
    if (!items.some(hit => hit.id === change.id)) continue;
    const shown = displayText(change.body);
    items = change.removed || !containsAll(shown, terms)
      ? items.filter(hit => hit.id !== change.id)
      : items.map(hit => hit.id === change.id ? { ...hit, snippet: searchSnippet(shown, terms) } : hit);
  }
  if (items === result.items) return result;
  const gone = result.items.length - items.length;
  return { ...result, items, total: result.total === null ? null : Math.max(0, result.total - gone) };
}

/** The hits to show beside a list of my channels: one in a channel I am no longer in goes as soon as the channel does. */
export function hitsIn(items: readonly MessageSearchHit[], channels: ChatState['channels']): MessageSearchHit[] {
  const mine = new Set(channels.filter(channel => channel.my_role !== null).map(channel => channel.id));
  return items.filter(hit => hit.kind === 'dm' || mine.has(hit.channel_id));
}

export const hitRoute = (hit: MessageSearchHit): Route => hit.kind === 'channel'
  ? { view: 'channel', id: hit.channel_id, topic: hit.topic, focus: hit.id }
  : { view: 'dm', id: hit.dm_id, focus: hit.id };

/** The search page for this text, with no other condition. */
export const searchRoute = (text: string): Route => ({ view: 'search', query: formToQuery({ ...queryToForm(''), q: text }) });

/** Sidebar box: Enter opens the search page with what was typed. */
export function SearchBox({ onNavigate }: { onNavigate: (route: Route) => void }) {
  const [text, setText] = useState('');
  return (
    <form role="search" className="search-box" aria-label="搜尋訊息" onSubmit={event => {
      event.preventDefault();
      if (!text.trim()) return;
      onNavigate(searchRoute(text));
    }}>
      <input type="search" aria-label="搜尋訊息" placeholder="搜尋訊息" value={text} maxLength={searchLimits.query}
        onChange={event => { setText(event.currentTarget.value); }} />
    </form>
  );
}

export function SearchView(props: { api: ChatApi; chat: ChatState; query: string; onNavigate: (route: Route) => void }) {
  // The search form shows only for a search made from the box; without one this is the page of 「訊息」 with no
  // conversation open.
  if (!queryToForm(props.query).q.trim()) return <NoConversation chat={props.chat} />;
  // A new search (route) starts from a fresh form and result list.
  return <SearchPage key={props.query} {...props} />;
}

const failureWords = (failure: unknown) => failure instanceof ApiFailure ? failure.message : '目前無法搜尋，請稍後再試。';

/**
 * The messages found for a search page's query, kept right while they are on screen: an edited or removed message, a
 * renamed topic and a reconnection all change them. An empty query, or one the server would refuse, sends nothing.
 * They are kept in memory only. `words` says what went wrong (the same function each time).
 */
export function useMessageSearch({ api, chat, query, words = failureWords }: {
  api: ChatApi; chat: Pick<ChatState, 'fail' | 'subscribe' | 'resync'>; query: string; words?: (failure: unknown) => string;
}) {
  const submitted = queryToForm(query);
  const searchable = Boolean(submitted.q) && !searchQueryProblem(submitted.q);
  const [result, setResult] = useState<MessageSearchResult>();
  const [moreLoading, setMoreLoading] = useState(false);
  const [error, setError] = useState('');
  const [rereadFailed, setRereadFailed] = useState(false);
  const [reloads, setReloads] = useState(0);
  const loading = moreLoading || (searchable && !result && !error);
  const terms = searchTerms(submitted.q);
  const { fail, subscribe, resync } = chat;
  const reads = useRef(0);
  const seen = useRef<HitChange[]>([]);
  const reading = () => {
    reads.current += 1;
    return () => {
      reads.current -= 1;
      if (reads.current === 0) seen.current = [];
    };
  };
  // Searched again from the first page (a topic was renamed, below); a later page still on its way is then dropped.
  const [again, setAgain] = useState(0);
  const round = useRef(0);
  const shown = useRef(result);
  useEffect(() => { shown.current = result; }, [result]);

  const searched = useRef({ resync, reloads, again });
  useEffect(() => {
    const current = queryToForm(query);
    if (!current.q || searchQueryProblem(current.q)) return;
    const reread = searched.current.resync !== resync || searched.current.reloads !== reloads || searched.current.again !== again;
    if (reread) round.current += 1;
    searched.current = { resync, reloads, again };
    let active = true;
    const over = reading();
    const search = () => api.searchMessages(apiParams(current));
    (reread ? rereadWithRetries(search, () => active) : search()).then(found => {
      if (!active) return;
      // The line of a search that failed before goes: these results are the answer to it.
      setError('');
      setRereadFailed(false);
      setResult(resultAfter(found, seen.current, searchTerms(current.q)));
    }, (failure: unknown) => {
      if (!active) return;
      if (failure instanceof ApiFailure && failure.status === 401) { fail(failure); return; }
      setError(words(failure));
      setRereadFailed(reread);
    }).finally(over);
    return () => { active = false; };
  }, [again, api, fail, query, reloads, resync, words]);

  useEffect(() => subscribe(event => {
    if (event.type === 'message.edited' || event.type === 'message.deleted'
      || event.type === 'dm_message.edited' || event.type === 'dm_message.deleted') {
      const change = { id: event.message.id, body: event.message.body, removed: event.message.deleted_at !== null };
      if (reads.current > 0) seen.current.push(change);
      setResult(current => current && resultAfter(current, [change], searchTerms(queryToForm(query).q)));
    }
    if (event.type === 'topic.renamed' && (reads.current > 0 || shown.current?.items.some(hit =>
      hit.kind === 'channel' && hit.channel_id === event.channel_id && hit.topic !== event.topic))) {
      round.current += 1;
      setResult(undefined);
      setAgain(count => count + 1);
    }
  }), [query, subscribe]);

  async function more() {
    if (!result?.next_cursor) return;
    setMoreLoading(true);
    const started = round.current;
    const over = reading();
    try {
      const next = resultAfter(await api.searchMessages(apiParams(submitted, result.next_cursor)), seen.current, terms);
      // Added to the results as they are now: one taken out while this page was on its way stays out.
      if (started === round.current) {
        setResult(current => current && { ...next, items: [...current.items, ...next.items], total: current.total, total_capped: current.total_capped });
      }
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.status === 401) fail(failure);
      else setError(words(failure));
    } finally {
      over();
      setMoreLoading(false);
    }
  }

  const reload = () => { setError(''); setRereadFailed(false); setReloads(count => count + 1); };
  return { result, error, rereadFailed, loading, more, reload };
}

/** While my lists load it says so (or that they cannot be read yet); with none at all it says how to start one; else
 *  it points to the list. */
export function NoConversation({ chat }: { chat: Pick<ChatState, 'listed' | 'channels' | 'dms' | 'error'> }) {
  const none = !chat.channels.some(channel => channel.my_role !== null) && chat.dms.length === 0;
  return (
    <section className="content no-conversation">
      <header className="section-header"><h1>訊息</h1></header>
      {!chat.listed ? <p role="status">{chat.error ? '還讀不到你的頻道和私訊，請稍後再試。' : '讀取中…'}</p>
        : none ? <p className="empty">你還沒有頻道或私訊。按側欄搜尋框旁的 ＋ 建立頻道、開新私訊，或瀏覽公開頻道。</p>
          : <p className="empty">從側欄選一個頻道或私訊；要找舊訊息，在側欄的搜尋框輸入關鍵字。</p>}
    </section>
  );
}

function SearchPage({ api, chat, query, onNavigate }: {
  api: ChatApi; chat: ChatState; query: string; onNavigate: (route: Route) => void;
}) {
  const submitted = queryToForm(query);
  const problem = submitted.q ? searchQueryProblem(submitted.q) : null;
  const [form, setForm] = useState(submitted);
  const terms = searchTerms(submitted.q);
  const { result, error, rereadFailed, loading, more, reload } = useMessageSearch({ api, chat, query });

  const joined = chat.channels.filter(channel => channel.my_role !== null);
  const name = (userId: string) => chat.memberMap.get(userId)?.name ?? '成員';
  const set = (key: keyof SearchForm) => (event: { currentTarget: { value: string } }) => {
    const value = event.currentTarget.value;
    setForm(current => ({ ...current, [key]: value }));
  };
  const formProblem = form.q.trim() ? searchQueryProblem(form.q) : null;

  return (
    <section className="content search-page">
      <header className="section-header"><h1>搜尋訊息</h1></header>
      <p className="muted">只搜你目前所在頻道和你的私訊；每個關鍵字至少兩個字，用空白分開的關鍵字都要出現。</p>
      <form className="entry-form search-form" aria-label="搜尋條件" onSubmit={event => {
        event.preventDefault();
        if (!form.q.trim() || formProblem) return;
        onNavigate({ view: 'search', query: formToQuery(form) });
      }}>
        <label>關鍵字<input type="search" name="q" value={form.q} maxLength={searchLimits.query} onChange={set('q')}
          aria-invalid={formProblem ? true : undefined} /></label>
        {formProblem && <p className="error" role="alert">{formProblem}</p>}
        <div className="search-filters">
          <label>範圍<select value={form.scope} onChange={set('scope')}>
            <option value="all">頻道和私訊</option>
            <option value="channels">只搜頻道</option>
            <option value="dms">只搜私訊</option>
          </select></label>
          <label>頻道<select value={form.channel_id} onChange={set('channel_id')} disabled={form.scope === 'dms'}>
            <option value="">所有我在的頻道</option>
            {joined.map(channel => <option key={channel.id} value={channel.id}># {channel.name}</option>)}
          </select></label>
          <label>誰說的<select value={form.person_id} onChange={set('person_id')}>
            <option value="">所有人</option>
            {chat.members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
          </select></label>
          <label>從<input type="date" value={form.from_day} onChange={set('from_day')} /></label>
          <label>到<input type="date" value={form.to_day} onChange={set('to_day')} /></label>
        </div>
        <div className="form-actions"><button className="primary" type="submit" disabled={!form.q.trim() || Boolean(formProblem)}>搜尋</button></div>
      </form>
      {problem && <p className="error" role="alert">{problem}</p>}
      {error && <p className={rereadFailed ? 'error reread-failed' : 'error'} role="alert">{error}
        {rereadFailed && result && maybeStale}
        {rereadFailed && <button type="button" onClick={reload}>重新載入</button>}</p>}
      {result && (
        <p role="status" className="search-count">
          {result.total === null ? '' : result.total_capped ? `超過 ${String(searchLimits.scan)} 則符合，顯示最新的；可以加上篩選縮小範圍。` : `共 ${String(result.total)} 則符合。`}
        </p>
      )}
      {result?.items.length === 0 && <p className="empty">找不到符合的訊息。</p>}
      {result && result.items.length > 0 && (
        <ol className="search-results" aria-label="搜尋結果">
          {result.items.map(hit => (
            <li key={hit.id}>
              <button type="button" className="search-hit" onClick={() => { onNavigate(hitRoute(hit)); }}>
                <span className="meta">
                  <span className="where">{hitPlace(hit, chat)}</span>
                  <strong>{name(hit.author_id)}</strong>
                  <time dateTime={hit.created_at}>{timeFormat.format(new Date(hit.created_at))}</time>
                </span>
                <span className="snippet"><Highlighted text={hit.snippet} terms={terms} /></span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {loading && <p role="status">搜尋中…</p>}
      {result?.next_cursor && !loading && <button type="button" onClick={() => { void more(); }}>載入更多結果</button>}
    </section>
  );
}

