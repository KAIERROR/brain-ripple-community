import { useState } from 'react';
import type { StaffMessage } from '@brain-ripple/contracts/a2a';
import type { NotificationCategory, NotificationKind, NotificationPage, NotificationRecord } from '@brain-ripple/contracts/notifications';

import type { Route } from './route.ts';

type NoticeDigest = NonNullable<StaffMessage['digest']>;
/** What the sentence needs. `kind` is any string: a kind this table misses reads as its category's plain sentence. */
type NoticeKind = Pick<NotificationRecord, 'category'> & { kind: string };

export const noticeCategoryNames: Record<NotificationCategory, string> = {
  needs_person: '需要你決定', stuck_twice: '同一步卡住兩次', done: '已完成', info: '動態',
};

/** The server's own fixed sentences (04a, notifications.ts `sentences`), and one for each kind that only goes to the digest. */
const sentences: Partial<Record<NotificationKind, string>> = {
  'dispatch.created': '有一張派工卡要你回應。',
  'dispatch.returned': '有一張派工卡被退回了，要你處理。',
  'dispatch.return_asked_origin': '有一張派工卡要你決定怎麼處理。',
  'dispatch.transfer_requested': '有一張派工卡要你決定能否轉交。',
  'dispatch.transfer_asked_origin': '有一張派工卡要你決定能否轉交。',
  'dispatch.transfer_approved': '有一張派工卡轉交給你，要你回應。',
  'dispatch.submitted': '有一張派工卡要你驗收。',
  'dispatch.redo': '有一張派工卡退回修改，要你處理。',
  'dispatch.done': '你參與的一張派工卡已完成。',
  'dispatch.auto_accepted': '你參與的一張派工卡已完成。',
  'dispatch.stopped': '你參與的一張派工卡已停止。',
  'dispatch.overdue': '有一張派工卡逾期了，要你處理。',
  'dispatch.cap_streak': '自動派工連續幾天碰到上限，請看一下。',
  'task.taken_over': '你交辦的一件工作已由別人接手。',
  'mention.other_conversation': '有人在另一個對話提到你。',
};
/** `info` records (the digest's). The same event can be someone else's `needs_person`, so these are looked up first. */
const infoSentences: Partial<Record<NotificationKind, string>> = {
  'dispatch.transfer_decided': '你申請的轉交有結果了。',
  'dispatch.transfer_asked_origin': '你申請的轉交在等原提問人決定。',
  'dispatch.transfer_approved': '你參與的一張派工卡轉交給別人了。',
  'dispatch.overdue_origin': '你交辦的一張派工卡逾期了。',
};
/** A kind this version does not know yet. */
const categorySentences: Record<NotificationCategory, string> = {
  needs_person: '有一件事要你處理。', stuck_twice: '有一件工作同一步卡住兩次了，請看一下。', done: '有一件工作已結束。', info: '有一項新動態。',
};

/** The fixed sentence: never the object's title or content, which the reader may lose access to later. */
export function noticeSentence(ref: NoticeKind): string {
  const known: Partial<Record<string, string>> = ref.category === 'info' ? infoSentences : sentences;
  return known[ref.kind] ?? categorySentences[ref.category];
}

/** Where 「打開」 goes: the object's own page, which checks permission again. null: nothing to open from here. */
export function noticeRoute(ref: Pick<NotificationRecord, 'object_type' | 'object_id'>): Route | null {
  switch (ref.object_type) {
    case 'decision': return { view: 'decision', id: ref.object_id };
    // My open and finished work and my cards are all on the home page. Not the 幕僚 conversation: the notice is already in it.
    case 'dispatch_card':
    case 'task':
    case 'approval':
    case 'level_raise': return { view: 'home' };
    case 'message': return null;
  }
}

/** One notice inside a 幕僚 message. No `notice`: the record is gone or no longer the reader's. */
export function NoticeView({ notice, onOpen }: { notice: NotificationRecord | null | undefined; onOpen: (route: Route) => void }) {
  if (!notice) return <p className="notice muted">這一項你已經看不到。</p>;
  const route = noticeRoute(notice);
  return <div className={'notice notice-' + notice.category} role="group" aria-label="通知">
    <span className="state">{noticeCategoryNames[notice.category]}</span>{' '}
    <span>{noticeSentence(notice)}</span>{' '}
    {route && <button type="button" className="link" onClick={() => { onOpen(route); }}>打開</button>}
  </div>;
}

const digestNames: Partial<Record<NotificationKind, string>> = {
  'dispatch.transfer_decided': '轉交申請有結果',
  'dispatch.transfer_asked_origin': '轉交申請在等原提問人決定',
  'dispatch.transfer_approved': '派工卡轉交給別人了',
  'dispatch.overdue_origin': '派工卡逾期',
};

/** The daily digest: one line per kind, counts only; 「看全部」 reads my own records, a page at a time. */
export function DigestView({ digest, onOpen, read }: {
  digest: NoticeDigest;
  onOpen: (route: Route) => void;
  read?: ((after?: string) => Promise<NotificationPage>) | undefined;
}) {
  const lines = new Map<string, number>();
  for (const { kind, count } of digest.counts) {
    const name = digestNames[kind] ?? '其他動態';
    lines.set(name, (lines.get(name) ?? 0) + count);
  }
  return <section className="notice-digest" aria-label="每日摘要">
    <h4>今天的摘要</h4>
    {lines.size === 0 ? <p className="muted">昨天沒有新的動態。</p> : <ul>
      {[...lines].map(([name, count]) => <li key={name}><strong>{name}</strong>：{String(count)} 筆</li>)}
    </ul>}
    {digest.more > 0 && <p className="muted">還有 {String(digest.more)} 筆，明天的摘要再列。</p>}
    {read && <NoticeList read={read} onOpen={onOpen} />}
  </section>;
}

function NoticeList({ read, onOpen }: { read: (after?: string) => Promise<NotificationPage>; onOpen: (route: Route) => void }) {
  const [items, setItems] = useState<NotificationRecord[]>();
  const [after, setAfter] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const load = () => {
    setState('loading');
    read(after ?? undefined).then(page => {
      setItems(current => [...current ?? [], ...page.items]);
      setAfter(page.next_after);
      setState('idle');
    }, () => { setState('failed'); });
  };
  return <>
    {items && (items.length === 0 ? <p className="muted">沒有通知。</p> : <ul aria-label="全部通知">
      {items.map(item => <li key={item.id}><NoticeView notice={item} onOpen={onOpen} /></li>)}
    </ul>)}
    {state === 'failed' && <p role="alert">讀不到通知，請再試一次。</p>}
    {(!items || after) && <button type="button" className="link" disabled={state === 'loading'} onClick={load}>
      {state === 'loading' ? '讀取中…' : items ? '載入更多' : '看全部'}
    </button>}
  </>;
}
