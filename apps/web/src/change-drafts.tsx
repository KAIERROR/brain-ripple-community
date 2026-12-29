// The confirmation cards in the conversation with my own staff agent: it prepared a change to one person, and nothing
// happens until I press. Every word on a card is drawn here from the server's fields; what the agent says about it stays
// in its own messages, outside the card. The server reads everything again at the press and refuses when the card is old.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import type { Tier } from '@brain-ripple/contracts/members';
import { tierCapabilities } from '@brain-ripple/contracts/members';

import { ApiFailure } from './api.ts';
import { WarnIcon } from './cards/approval-card.tsx';
import { expiresSoon, timeLeft, when } from './cards/card-rules.ts';
import { useNow } from './cards/use-now.ts';
import type { ChangeDraftEnded, ChangeDraftsApi, ChangeDraftView } from './change-drafts-api.ts';
import { startPolling, watchReturn } from './hooks/core.ts';
import { useResource } from './hooks/use-resource.ts';
import { pressedByHuman, signedByHuman, useProofNeededCheck } from './human-press.ts';
import { levelNames } from './kb-api.ts';
import { tierLabel } from './members-api.ts';
import type { TierSettings } from './members-api.ts';
import { CopyLink } from './members-views.tsx';
import type { ButtonClick } from './notch.tsx';

/** A card appears while the agent works, before its answer; a new message reads again at once. */
const readEveryMs = 20_000;
/** A press right after the card (or its new content) appeared was meant for something else. */
export const settleMs = 500;

// ---- Reading them -------------------------------------------------------------------------------------------------

/**
 * What came of a card I pressed here. `refused`: the server said the card is old. `unsure`: the answer never came. Either
 * may still be open, then the card stays, with what the server says it is now.
 */
type Outcome = { view: ChangeDraftView } & (
  { result: 'applied'; link?: string | undefined } | { result: 'cancelled' } | { result: 'refused' | 'unsure'; text: string });
const stillOpen = (outcome: Outcome) => outcome.result === 'refused' || outcome.result === 'unsure';
export const unsureText = '沒有收到回覆，不知道有沒有生效。這張卡還能按的話，可以再按一次，不會重複生效；看不到按鈕的話，請到「人員與權限」確認。';

export type ChangeDraftItem =
  | { kind: 'open'; id: string; at: string; view: ChangeDraftView }
  | { kind: 'done'; id: string; at: string; outcome: Outcome }
  | { kind: 'ended'; id: string; at: string; ended: ChangeDraftEnded };

/** One item per card, oldest first. A card I answered here stays answered, also when an older read arrives after it. */
export function changeDraftItems({ open, ended, mine, agentId }: {
  open: readonly ChangeDraftView[]; ended: readonly ChangeDraftEnded[]; mine: ReadonlyMap<string, Outcome>; agentId: string | undefined;
}): ChangeDraftItem[] {
  const items = new Map<string, ChangeDraftItem>();
  for (const item of ended) if (item.agent_id === agentId) items.set(item.id, { kind: 'ended', id: item.id, at: item.created_at, ended: item });
  for (const [id, outcome] of mine) if (outcome.view.agent_id === agentId) items.set(id, { kind: 'done', id, at: outcome.view.created_at, outcome });
  for (const view of open) {
    const answered = mine.get(view.id);
    if (view.agent_id !== agentId || (answered && !stillOpen(answered))) continue;
    items.set(view.id, { kind: 'open', id: view.id, at: view.created_at, view });
  }
  return [...items.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

export interface ChangeDrafts {
  /** The server offers them to me at all. */
  on: boolean;
  failed: boolean;
  items: readonly ChangeDraftItem[];
  reload: () => void;
  confirm: (view: ChangeDraftView, proof?: string) => Promise<void>;
  cancel: (view: ChangeDraftView) => Promise<void>;
}

/** `api` undefined: a conversation that never has such cards. `seen` changes with every new message of the conversation. */
export function useChangeDrafts({ api, me, tier, agentId, seen }: {
  api: ChangeDraftsApi | undefined; me: string; tier: Tier | undefined; agentId: string | undefined; seen: number;
}): ChangeDrafts {
  const reader = api && (tier === 'core' || tier === 'inner') ? api : undefined;
  const key = `change-drafts:${me}:${reader ? tier ?? '' : 'none'}`;
  // Once the server says there is nothing of the kind, this page does not keep asking.
  const off = useRef('');
  const attach = useCallback((read: () => void) => {
    const again = () => { if (off.current !== key) read(); };
    const stops = [startPolling(again, readEveryMs), watchReturn(again)];
    return () => { for (const stop of stops) stop(); };
  }, [key]);
  const { data, error, reload } = useResource(key, async () => {
    if (!reader || off.current === key) return null;
    const list = await reader.list();
    if (list === null) off.current = key;
    return list;
  }, reader ? attach : undefined);
  const last = useRef(seen);
  useEffect(() => {
    if (last.current === seen) return;
    last.current = seen;
    reload();
  }, [reload, seen]);

  const [mine, setMine] = useState<ReadonlyMap<string, Outcome>>(new Map());
  const settle = async (view: ChangeDraftView, send: () => Promise<Outcome>) => {
    const keep = (outcome: Outcome) => { setMine(old => new Map(old).set(view.id, outcome)); };
    try {
      keep(await send());
    } catch (problem) {
      // A gateway's answer (502, 504) or none at all says nothing about whether the change went through.
      if (!(problem instanceof ApiFailure) || (problem.status >= 500 && problem.status !== 503)) {
        keep({ view, result: 'unsure', text: unsureText });
        reload();
        throw new Error(unsureText, { cause: problem });
      }
      if (problem.status === 409 || problem.status === 404) {
        keep({ view, result: 'refused', text: problem.message });
        reload();
      }
      throw problem;
    }
    reload();
  };
  return {
    on: data !== undefined && data !== null,
    failed: error !== undefined && data === undefined,
    items: changeDraftItems({ open: data?.items ?? [], ended: data?.ended ?? [], mine, agentId }),
    reload,
    confirm: (view, proof) => settle(view, async () => {
      if (!api) throw new Error('no change drafts');
      return { view, result: 'applied', link: (await api.apply(view.id, view.version, proof)).invite_url };
    }),
    cancel: view => settle(view, async () => {
      if (!api) throw new Error('no change drafts');
      await api.cancel(view.id);
      return { view, result: 'cancelled' };
    }),
  };
}

// ---- Drawing them -------------------------------------------------------------------------------------------------

const quoted = (names: readonly string[]) => names.map((name, index) => <span key={String(index)}>{index > 0 && '、'}「<bdi>{name}</bdi>」</span>);
const levelOf = (tier: Tier) => levelNames[tierCapabilities[tier].max_data_level];

/** What pressing does, in one line: who, and what becomes of them. Names are data, so each stands apart from the words. */
function titleParts(view: ChangeDraftView, settings: TierSettings | undefined): [before: string, name: string, after: string, second?: string] {
  if (view.kind === 'tier') return ['把 ', view.subject.name, ` 改成「${tierLabel(settings, view.to_tier)}」`];
  if (view.kind === 'channel') return ['把 ', view.subject.name, ' 加進 # ', view.channel.name];
  return ['邀請 ', view.email, ' 加入'];
}
export const changeDraftTitle = (view: ChangeDraftView, settings: TierSettings | undefined) => titleParts(view, settings).join('');
function Title({ view, settings }: { view: ChangeDraftView; settings: TierSettings | undefined }) {
  const [before, name, after, second] = titleParts(view, settings);
  return <strong>{before}<bdi>{name}</bdi>{after}{second !== undefined && <bdi>{second}</bdi>}</strong>;
}

function Row({ label, warn = false, children }: { label: string; warn?: boolean; children: ReactNode }) {
  return <div className={warn ? 'warn-row' : undefined}><dt>{label}</dt><dd>{children}</dd></div>;
}

/** Tells two people with one name apart. */
function SubjectRow({ subject }: { subject: Extract<ChangeDraftView, { kind: 'tier' }>['subject'] }) {
  return (
    <Row label="這個人"><bdi>{subject.name}</bdi>・{subject.departments.length > 0 ? <bdi>{subject.departments.join('、')}</bdi> : '沒有部門'}
      {subject.email !== undefined && <>・<bdi>{subject.email}</bdi></>}
      {subject.id_end !== undefined && <>・帳號末碼 <bdi>{subject.id_end}</bdi></>}</Row>
  );
}

function ChangeDraftRows({ view, settings }: { view: ChangeDraftView; settings: TierSettings | undefined }) {
  if (view.kind === 'tier') {
    const [before, after] = [levelNames[view.max_level_before], levelNames[view.max_level_after]];
    return <>
      <SubjectRow subject={view.subject} />
      <Row label="身分">從「{tierLabel(settings, view.from_tier)}」改成「{tierLabel(settings, view.to_tier)}」</Row>
      <Row label="看得到的">{before === after ? <>最高仍是「{after}」資料</> : <>最高從「{before}」資料變成「{after}」資料</>}</Row>
      {view.channels_left > 0 && <Row label="會離開" warn>{view.channels_left} 個頻道，因為等級超過新的身分 <WarnIcon label="注意" /></Row>}
    </>;
  }
  if (view.kind === 'channel') {
    const past = [view.past_messages && '以前的訊息', view.past_files && '以前的檔案', view.shared_docs && '分享到這裡的文件']
      .filter(part => part !== false);
    return <>
      <SubjectRow subject={view.subject} />
      <Row label="頻道"># <bdi>{view.channel.name}</bdi>・{view.channel.private ? '私人' : '公開'}頻道・{levelNames[view.channel.level]}</Row>
      <Row label="會多看到">{[...past, '之後的新內容'].join('、')}</Row>
      {view.folders.length > 0 && <Row label="資料夾">{quoted(view.folders)}</Row>}
      <Row label="身分">不變</Row>
    </>;
  }
  return <>
    <Row label="Email"><bdi>{view.email}</bdi></Row>
    {view.outside_domain && <Row label="注意" warn>這不是你公司網域的信箱，請確認沒有打錯 <WarnIcon label="注意" /></Row>}
    <Row label="身分">「{tierLabel(settings, view.tier)}」，最高看得到「{levelOf(view.tier)}」資料</Row>
    <Row label="頻道">{view.channels.length > 0 ? quoted(view.channels.map(channel => '# ' + channel.name)) : '先不加進頻道'}</Row>
    <Row label="邀請連結">{view.valid_days} 天內有效</Row>
  </>;
}

const heldEnter = (event: KeyboardEvent) => { if (event.key === 'Enter' && event.repeat) event.preventDefault(); };

/** A card that waits for me. */
export function ChangeDraftCard({ view, settings, now, onConfirm, onCancel }: {
  view: ChangeDraftView; settings: TierSettings | undefined; now: number;
  onConfirm: (proof: string | undefined) => Promise<void>; onCancel: () => Promise<void>;
}) {
  // Which content of the card has been on screen long enough to be read as something to press.
  const [settled, setSettled] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => { setSettled(view.version); }, settleMs);
    return () => { clearTimeout(timer); };
  }, [view.version]);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const expired = Date.parse(view.expires_at) <= now;
  useProofNeededCheck(!expired);
  const title = changeDraftTitle(view, settings);
  const signs = { kind: 'change_draft', id: view.id, answer: 'apply', issued_at: view.created_at } as const;
  // `human` says that this press is the person's own; what it resolves with goes to `action`.
  const press = <Answer,>(human: (event: ButtonClick) => Promise<Answer>, action: (answer: Answer) => Promise<void>) => (event: ButtonClick) => {
    if (sending.current) return;
    sending.current = true;
    const checked = human(event);
    setBusy(true);
    setError('');
    checked.then(action).catch((problem: unknown) => {
      setError(problem instanceof Error && problem.message ? problem.message : '沒有送出，請再試一次。');
    }).finally(() => { sending.current = false; setBusy(false); });
  };
  return (
    <article className={'approval-card change-draft' + (expired ? ' kept' : '')} aria-label={'確認卡：' + title} data-change-draft={view.id}>
      <header><Title view={view} settings={settings} />{expired ? <span>已過期</span> : <span className="wait-tag">等你</span>}</header>
      <dl>
        <ChangeDraftRows view={view} settings={settings} />
        <Row label="到期" warn={!expired && expiresSoon(view.expires_at, now)}>
          <time dateTime={view.expires_at}>{when(view.expires_at)}</time>{!expired && `（${timeLeft(view.expires_at, now)}）`}</Row>
      </dl>
      {expired ? <p role="status">這張卡已過期，沒有套用。需要的話，再跟幕僚說一次。</p> : <>
        <p className="muted hint">這張卡由系統畫出，按「確認」才會生效，在對話裡打「好」不算。</p>
        {/* 取消 comes first for the keyboard; the style sheet shows 確認 at the left. */}
        <div className="form-actions">
          <button type="button" disabled={busy} onKeyDown={heldEnter} onClick={press(event => pressedByHuman('reject', event), onCancel)}>取消</button>
          <button type="button" className="primary" disabled={busy || settled !== view.version} onKeyDown={heldEnter}
            onClick={press(event => signedByHuman('approve', signs, event), onConfirm)}>確認</button>
        </div>
      </>}
      {error && <p className="error" role="alert">{error}</p>}
    </article>
  );
}

const answeredTags: Record<Outcome['result'], string> = { applied: '已生效', cancelled: '已取消', refused: '已失效', unsure: '結果不明' };

/** A card I answered on this page, or that the server no longer took. */
function AnsweredCard({ outcome, settings }: { outcome: Outcome; settings: TierSettings | undefined }) {
  const title = changeDraftTitle(outcome.view, settings);
  const link = outcome.result === 'applied' ? outcome.link : undefined;
  return (
    <article className="approval-card change-draft kept" aria-label={'確認卡：' + title} data-change-draft={outcome.view.id}>
      <header><Title view={outcome.view} settings={settings} />
        <span>{answeredTags[outcome.result]}</span></header>
      {outcome.result === 'refused' || outcome.result === 'unsure' ? <p role="alert">{outcome.text}</p>
        : outcome.result === 'cancelled' ? <p role="status">已取消，沒有任何變更。</p>
        : link === undefined ? <p role="status">已經照這張卡的內容改好了。</p>
        : <>
          <p role="status">邀請已建立。請把連結傳給對方；連結只在這裡顯示這一次，離開這一頁就看不到了。</p>
          <code className="token">{link}</code>
          <div className="form-actions"><CopyLink link={link} label="複製邀請連結" /></div>
        </>}
    </article>
  );
}

const kindNames: Record<ChangeDraftEnded['kind'], string> = { tier: '改身分', channel: '加進頻道', invite: '邀請' };

function EndedCard({ ended }: { ended: ChangeDraftEnded }) {
  return (
    <p className="muted change-draft-ended" data-change-draft={ended.id}>
      <time dateTime={ended.created_at}>{when(ended.created_at)}</time> 的「{kindNames[ended.kind]}」確認卡
      {ended.status === 'expired' ? '已過期' : '已作廢，因為人員或頻道的資料後來變了'}，沒有套用。需要的話，再跟幕僚說一次。
    </p>
  );
}

/** The cards as list items, under the messages of the conversation. */
export function ChangeDraftItems({ drafts, settings, now: fixedNow }: {
  drafts: ChangeDrafts; settings: TierSettings | undefined; now?: number | undefined;
}) {
  const clock = useNow();
  const now = fixedNow ?? clock;
  return <>
    {drafts.failed && <li><p className="error" role="alert">讀不到要你確認的卡片。
      <button type="button" onClick={drafts.reload}>再試一次</button></p></li>}
    {drafts.items.map(item => (
      <li key={item.id}>
        {item.kind === 'open' ? <ChangeDraftCard view={item.view} settings={settings} now={now}
          onConfirm={proof => drafts.confirm(item.view, proof)} onCancel={() => drafts.cancel(item.view)} />
          : item.kind === 'done' ? <AnsweredCard outcome={item.outcome} settings={settings} />
          : <EndedCard ended={item.ended} />}
      </li>
    ))}
  </>;
}

// ---- Before the first request ---------------------------------------------------------------------------------------

const noticeKey = (me: string) => 'br-change-drafts-ai:' + me;
const noticeRead = (me: string) => { try { return localStorage.getItem(noticeKey(me)) === '1'; } catch { return false; } };

/** Said before the first request, until the person closes it: what the agent looks up leaves for the person's own AI account. */
export function ChangeDraftNotice({ me }: { me: string }) {
  const [shown, setShown] = useState(() => !noticeRead(me));
  if (!shown) return null;
  return (
    <p className="notice change-draft-notice" role="note">
      <span>請幕僚改身分、加頻道或邀請人時，它查到的人名、部門和頻道名稱，會送到你自己接的 AI 帳號。</span>
      <button type="button" onClick={() => {
        try { localStorage.setItem(noticeKey(me), '1'); } catch { /* private mode: shown again next time */ }
        setShown(false);
      }}>知道了</button>
    </p>
  );
}

