// Asking to raise somebody's tier, on the home page. For core: a card under 要你處理 and a dialog to discuss and decide.
// For the person who asked: their request under 等待中 with the same discussion, and how it ended. The server checks
// everything again when it is decided; what is shown here is only what the server sent this person.
import { useCallback, useRef, useState } from 'react';
import type { Channel } from '@brain-ripple/contracts/chat';
import { memberRequestCommentMax } from '@brain-ripple/contracts/member-requests';
import type { Tier } from '@brain-ripple/contracts/members';
import { tierCapabilities } from '@brain-ripple/contracts/members';

import { ApiFailure } from './api.ts';
import { startPolling, watchReturn } from './hooks/core.ts';
import { useResource } from './hooks/use-resource.ts';
import { pressedByHuman } from './human-press.ts';
import { levelNames, spaceName } from './kb-api.ts';
import type {
  MemberRequestApply, MemberRequestChannelPreview, MemberRequestComment, MemberRequestOwn, MemberRequestReview, MemberRequestsApi,
  MemberRequestView,
} from './member-requests-api.ts';
import { tierLabel } from './members-api.ts';
import type { TierSettings } from './members-api.ts';
import { actionProblem, useAction } from './members-views.tsx';
import { Modal } from './modal.tsx';
import { firstCharacter, tierEffect } from './people-access.tsx';

/** Nothing tells the page when somebody else decides, so it asks again: the home page each minute, an open dialog sooner. */
const listEveryMs = 60_000;
const dialogEveryMs = 15_000;

function useFreshResource<T>(key: string, load: () => Promise<T>, everyMs: number) {
  const attach = useCallback((read: () => void) => {
    const stops = [startPolling(read, everyMs), watchReturn(read)];
    return () => { for (const stop of stops) stop(); };
  }, [everyMs]);
  return useResource(key, load, attach);
}

/** Core members read what waits for them, colleagues their own; a guest, or somebody not known yet, asks for nothing. */
export function memberRequestRead(api: Pick<MemberRequestsApi, 'list'>, tier: Tier | undefined): Promise<MemberRequestView[]> {
  return tier === undefined || tier === 'guest' ? Promise.resolve([]) : api.list(tier === 'core');
}

/** The cards from what was read. A failed read is said as failed, never as nothing waiting. */
export function memberRequestCards({ data, error }: { data: readonly MemberRequestView[] | undefined; error: unknown }) {
  const items = error === undefined ? data ?? [] : [];
  const own = items.filter((item): item is MemberRequestOwn => item.view === 'requester');
  return {
    failed: error !== undefined,
    toDecide: items.filter((item): item is MemberRequestReview => item.view === 'reviewer' && item.status === 'open'),
    waiting: own.filter(item => item.state === 'open'),
    ended: own.filter(item => item.state !== 'open'),
  };
}

export interface MemberRequests extends ReturnType<typeof memberRequestCards> {
  api: MemberRequestsApi;
  /** I decide about requests; otherwise I only see my own. */
  core: boolean;
  reload: () => void;
  settings: TierSettings | undefined;
  /** Only the workspace's admin can make somebody core. */
  isAdmin: boolean;
  /** Channels I can add somebody to. */
  channels: readonly Channel[];
}

/** Only a channel's owner can add people to it; a department's or project's channel follows its own members. */
export const channelsToAddTo = (channels: readonly Channel[]) =>
  channels.filter(channel => channel.my_role === 'owner' && !channel.archived && channel.unit === null);

export function useMemberRequests({ api, me, tier, settings, isAdmin, channels }: {
  api: MemberRequestsApi; me: string; tier: Tier | undefined; settings: TierSettings | undefined; isAdmin: boolean;
  channels: readonly Channel[];
}): MemberRequests {
  const read = useFreshResource(`member-requests:${me}:${tier ?? ''}`, () => memberRequestRead(api, tier), listEveryMs);
  return { ...memberRequestCards(read), api, core: tier === 'core', reload: read.reload, settings, isAdmin, channels: channelsToAddTo(channels) };
}

/** What was asked, in one line. */
export function requestTitle(request: MemberRequestView, settings: TierSettings | undefined) {
  const to = tierLabel(settings, request.to_tier);
  return `${request.subject.name}想改成${to}`;
}

const levelOf = (tier: Tier) => levelNames[tierCapabilities[tier].max_data_level];
const askedBy = (request: MemberRequestReview) => request.requester.id === request.subject.id ? '自己提出' : `${request.requester.name}提出`;

/** How a request ended, for who decides. */
function reviewEnded(request: MemberRequestReview, settings: TierSettings | undefined) {
  if (request.status === 'applied') {
    return request.outcome === 'channel' ? '已加進頻道，身分沒有變。' : `已改成${tierLabel(settings, request.to_tier)}。`;
  }
  if (request.status === 'declined') return '已決定維持現在的樣子。';
  if (request.status === 'withdrawn') return '提出的人已經撤回。';
  if (request.status === 'expired') return '放太久沒有決定，已經自動結案。';
  return '身分已經有變動，這筆申請不再適用。';
}

/** How it stands, for the person who asked: the server does not say more than this. */
export function ownState(request: MemberRequestOwn, settings: TierSettings | undefined) {
  if (request.state === 'tier_changed') return `已改成${tierLabel(settings, request.to_tier)}`;
  if (request.state === 'channel_added') return '已加進頻道，身分沒有變';
  return request.state === 'closed' ? '已結案' : '處理中';
}

const isOpen = (request: MemberRequestView) => request.view === 'reviewer' ? request.status === 'open' : request.state === 'open';

/** Opens the dialog; `talk`: at the box to write in. */
type OnOpen = (request: MemberRequestView, talk: boolean) => void;

/** 要你處理: one card for each request. Both buttons open the same dialog. */
export function RequestsToDecide({ requests, onOpen }: { requests: MemberRequests; onOpen: OnOpen }) {
  if (requests.failed && requests.core) {
    return <p className="error" role="alert">讀不到改身分的申請。
      <button type="button" onClick={requests.reload}>再試一次</button></p>;
  }
  return <>
    {requests.toDecide.map(request => {
      const title = requestTitle(request, requests.settings);
      return (
        <article key={request.id} className="task-card company-card" aria-label={'公司：' + title}>
          <p className="company-tag"><span className="badge">公司</span> 人員</p>
          <h3>{title}</h3>
          <p className="muted">{askedBy(request)}・改完後最高看得到「{levelOf(request.to_tier)}」資料</p>
          <div className="actions">
            <button type="button" className="outline" aria-haspopup="dialog" onClick={() => { onOpen(request, true); }}>先討論</button>
            <button type="button" className="outline" aria-haspopup="dialog" onClick={() => { onOpen(request, false); }}>查看</button>
          </div>
        </article>
      );
    })}
  </>;
}

/** 等待中: what I asked for and nobody decided yet, and below it how the earlier ones ended. */
export function MyRequests({ requests, onOpen }: { requests: MemberRequests; onOpen: OnOpen }) {
  if (requests.failed && !requests.core) {
    return <p className="error" role="alert">讀不到你提出的申請。
      <button type="button" onClick={requests.reload}>再試一次</button></p>;
  }
  return <>
    {requests.waiting.map(request => {
      const title = requestTitle(request, requests.settings);
      return (
        <article key={request.id} className="task-card company-card" aria-label={'你的申請：' + title}>
          <h3>{title}</h3>
          <p className="muted">你提出的・{ownState(request, requests.settings)}，等{tierLabel(requests.settings, 'core')}決定</p>
          <div className="actions">
            <button type="button" className="outline" aria-haspopup="dialog" onClick={() => { onOpen(request, false); }}>看討論</button>
          </div>
        </article>
      );
    })}
    {requests.ended.length > 0 && (
      <details className="requests-ended">
        <summary>你的申請有結果了（{requests.ended.length}）</summary>
        <ul>
          {requests.ended.map(request => (
            <li key={request.id}>
              <button type="button" className="link" aria-haspopup="dialog" onClick={() => { onOpen(request, false); }}>
                {requestTitle(request, requests.settings)}</button>
              <span className="muted">：{ownState(request, requests.settings)}</span>
            </li>
          ))}
        </ul>
      </details>
    )}
  </>;
}

export type RequestChoice = 'channel' | 'tier' | 'none';

/**
 * What the confirm button sends, or undefined while there is nothing to confirm: no choice yet, or a channel whose
 * content was not shown. It carries what was on screen, so the server refuses it when that is out of date.
 */
export function decisionOf(request: MemberRequestReview, choice: RequestChoice | undefined,
  shown: MemberRequestChannelPreview | undefined): MemberRequestApply | 'decline' | undefined {
  if (choice === 'none') return 'decline';
  if (choice === 'tier') return { choice: 'tier', expected_tier: request.from_tier, to_tier: request.to_tier };
  if (choice === 'channel' && shown) {
    return { choice: 'channel', expected_tier: request.from_tier, channel_id: shown.channel.id, preview_version: shown.preview_version };
  }
  return undefined;
}

/** What the person will see in the channel, read from the server for this person before anything is confirmed. */
export function ChannelPreview({ name, preview }: { name: string; preview: MemberRequestChannelPreview }) {
  const { channel } = preview;
  const sees = [
    preview.has_messages && '到現在為止的訊息',
    preview.has_files && '頻道裡的檔案',
    preview.folders.length > 0 && '綁在這個頻道的知識庫資料夾：' + preview.folders.map(folder => `「${spaceName(folder)}」`).join('、'),
    preview.has_shared_docs && '分享到這個頻道的文件',
  ].filter(item => item !== false);
  return (
    <div className="tier-effect request-preview">
      <p>加進後，{name}會看到 # {channel.name}（{channel.visibility === 'public' ? '公開' : '私人'}頻道，「{levelNames[channel.data_level]}」等級）的：</p>
      {sees.length > 0 ? <ul>{sees.map(item => <li key={item}>{item}</li>)}</ul> : <p>現在還沒有訊息、檔案或文件。</p>}
      <p>之後新增的也看得到。{name}的身分不會變。</p>
    </div>
  );
}

/** The three choices, always the same three. One that cannot be taken says why. */
export function RequestChoices({ request, requests, choice, channelId, busy, preview, onChoice, onChannel }: {
  request: MemberRequestReview; requests: Pick<MemberRequests, 'channels' | 'isAdmin' | 'settings'>;
  choice: RequestChoice | undefined; channelId: string; busy: boolean;
  preview: { data: MemberRequestChannelPreview | undefined; error: unknown };
  onChoice: (choice: RequestChoice) => void; onChannel: (id: string) => void;
}) {
  const { channels, isAdmin, settings } = requests;
  const to = tierLabel(settings, request.to_tier);
  const coreOnly = request.to_tier === 'core' && !isAdmin;
  const name = request.subject.name;
  const radio = (value: RequestChoice, title: string, text: string, disabled = false) => (
    <label className="tier-choice">
      <input type="radio" name="member-request-choice" value={value} checked={choice === value} disabled={disabled}
        onChange={() => { onChoice(value); }} />
      <span><strong>{title}</strong><small>{text}</small></span>
    </label>
  );
  return (
    <fieldset disabled={busy}>
      <legend className="sr-only">選一個決定</legend>
      {radio('channel', '只加進一個頻道', channels.length > 0
        ? '身分不變。只有頻道擁有者能加人，所以這裡只列出你擁有的頻道。'
        : '只有頻道擁有者能加人，你目前沒有擁有的頻道。請頻道擁有者直接把人加進去。', channels.length === 0)}
      {choice === 'channel' && (
        <div className="request-channel">
          <label>加進哪個頻道
            <select value={channelId} onChange={event => { onChannel(event.target.value); }}>
              <option value="">選一個頻道</option>
              {channels.map(channel => <option key={channel.id} value={channel.id}># {channel.name}</option>)}
            </select>
          </label>
          <div aria-live="polite">
            {channelId && (preview.error !== undefined ? <p className="error">{actionProblem(preview.error)}</p>
              : preview.data ? <ChannelPreview name={name} preview={preview.data} /> : <p className="muted">正在讀取會看到什麼…</p>)}
          </div>
        </div>
      )}
      {radio('tier', `改成${to}`, coreOnly ? `只有主要管理員能把人改成${to}。`
        : tierEffect({ name, tier: request.from_tier }, request.to_tier, settings), coreOnly)}
      {radio('none', '都不要', '維持現在的樣子')}
    </fieldset>
  );
}

const commentTime = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** The discussion. A removed comment keeps its place and says who took it away, not what it said. */
export function RequestThread({ comments, me, reviewer, busy, onRemove }: {
  comments: readonly MemberRequestComment[]; me: string; reviewer: boolean; busy: boolean; onRemove: (id: string) => void;
}) {
  const [asking, setAsking] = useState<string>();
  if (comments.length === 0) return <p className="muted">還沒有人留言。</p>;
  return (
    <ol className="request-thread" aria-label="討論">
      {comments.map(comment => (
        <li key={comment.id}>
          <span className="avatar" aria-hidden="true">{firstCharacter(comment.author.name)}</span>
          <div>
          <p className="request-author"><strong>{comment.author.id === me ? '你' : <bdi>{comment.author.name}</bdi>}</strong>{' '}
            <time className="muted" dateTime={comment.created_at}>{commentTime.format(new Date(comment.created_at))}</time>
            {!comment.removed && (reviewer || comment.author.id === me) && (asking === comment.id
              ? <span className="request-remove">
                <button type="button" className="link danger-link" disabled={busy} onClick={() => { setAsking(undefined); onRemove(comment.id); }}>
                  確定移除，救不回來</button>
                <button type="button" className="link" onClick={() => { setAsking(undefined); }}>不要</button></span>
              : <button type="button" className="link request-remove" disabled={busy} onClick={() => { setAsking(comment.id); }}>移除</button>)}
          </p>
          {comment.removed ? <p className="muted">{comment.removed_by_reviewer ? '已由管理員移除' : '已移除'}</p>
            : <p className="request-body">{comment.body}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** The box to write in. For who decides it always says that the person who asked reads it too. */
export function RequestCommentBox({ reviewer, draft, busy, first, onDraft, onSend }: {
  reviewer: boolean; draft: string; busy: boolean;
  /** The dialog opens here (先討論). */
  first: boolean; onDraft: (text: string) => void; onSend: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  return (
    <form className="request-comment" onSubmit={event => {
      event.preventDefault();
      if (busy || !draft.trim()) return;
      // Sending turns the button off; stay in the box instead of losing the place in the dialog.
      box.current?.focus();
      onSend();
    }}>
      <label htmlFor="request-comment">留言</label>
      <p id="request-comment-seen" className="muted">{reviewer ? '提出的人也看得到' : '管理員都看得到'}</p>
      <textarea ref={box} id="request-comment" readOnly={busy} aria-describedby="request-comment-seen" maxLength={memberRequestCommentMax} rows={2} value={draft}
        {...(first && { 'data-first': true })} onChange={event => { onDraft(event.target.value); }} />
      <button type="submit" className="outline" disabled={busy || !draft.trim()}>送出留言</button>
    </form>
  );
}

/** Refused because something is not as it was shown: decided meanwhile, another tier, other content, no longer allowed. */
const outOfDate = (problem: unknown) => problem instanceof ApiFailure && [403, 404, 409].includes(problem.status);

/** Sends a decision once the press is confirmed as the person's own. Refused as out of date: `onStale`, then the reason. */
export async function sendDecision({ human, send, onStale }: { human: Promise<void>; send: () => Promise<unknown>; onStale: () => void }) {
  try {
    await human;
    await send();
  } catch (problem) {
    if (outOfDate(problem)) onStale();
    throw problem;
  }
}

export interface OpenRequest { request: MemberRequestView; talk: boolean }

/** One request: who asked, the discussion, and for who decides the three choices. `onDone` gets what happened, to be said on the page. */
export function MemberRequestDialog({ opened: { request: first, talk }, requests, me, onDone, onClose }: {
  opened: OpenRequest; requests: MemberRequests; me: string; onDone: (text: string) => void; onClose: () => void;
}) {
  const { api, settings, reload: reloadList } = requests;
  const detail = useFreshResource('member-request:' + first.id, () => api.detail(first.id), dialogEveryMs);
  const request = detail.data?.request ?? first;
  const reviewer = request.view === 'reviewer';
  const open = isOpen(request);
  const [choice, setChoice] = useState<RequestChoice>();
  const [channelId, setChannelId] = useState('');
  const [draft, setDraft] = useState('');
  const [again, setAgain] = useState(false);
  const deciding = useAction();
  const talking = useAction();
  const busy = deciding.busy || talking.busy;

  // Read anew each time the channel is picked, so what is confirmed is what was just shown.
  const wanted = reviewer && open && choice === 'channel' ? channelId : '';
  const { reload: reloadDetail } = detail;
  const preview = useResource<MemberRequestChannelPreview | undefined>('member-request-channel:' + wanted, async () => {
    if (!wanted) return undefined;
    try {
      return await api.preview(first.id, wanted);
    } catch (problem) {
      // Refused: perhaps somebody else just decided.
      if (problem instanceof ApiFailure && problem.status === 409) reloadDetail();
      throw problem;
    }
  });
  const shown = wanted && !preview.loading && preview.error === undefined ? preview.data : undefined;
  const ready = detail.data !== undefined && detail.error === undefined;
  // Deleted, or no longer mine to see: nothing that was read before stays on screen.
  const gone = detail.error instanceof ApiFailure && [403, 404].includes(detail.error.status);
  const decision = reviewer && open && ready ? decisionOf(request, choice, shown) : undefined;

  const pick = (next: RequestChoice) => { setChoice(next); setAgain(false); };
  /** Runs a decision. Refused because something changed: everything is read again and nothing stays picked, so it is looked at once more. */
  const decide = (human: Promise<void>, send: () => Promise<unknown>, done: string) => {
    setAgain(false);
    void deciding.run(async () => {
      await sendDecision({ human, send, onStale: () => {
        setChoice(undefined);
        setAgain(true);
        reloadDetail();
        reloadList();
      } });
      reloadList();
      onDone(done);
    });
  };
  const talkAbout = (send: () => Promise<unknown>) => {
    void talking.run(async () => {
      try { await send(); } finally { reloadDetail(); }
    });
  };

  const title = requestTitle(request, settings);
  const to = tierLabel(settings, request.to_tier);
  const channelName = shown?.channel.name;
  const confirmText = decision === undefined ? (choice === 'channel' ? '先選一個頻道' : '先選一個')
    : decision === 'decline' ? '確認：維持現在的樣子'
      : decision.choice === 'tier' ? `確認：改成${to}` : `確認：只加進 # ${channelName ?? ''}`;
  const doneText = decision === 'decline' ? `${request.subject.name}維持現在的身分。`
    : choice === 'tier' ? `${request.subject.name}已改成${to}。` : `${request.subject.name}已加進 # ${channelName ?? ''}，身分不變。`;

  if (gone) {
    return (
      <Modal key="gone" label={title} onClose={onClose}>
        <p className="error" role="alert">{actionProblem(detail.error)}</p>
        <div className="people-dialog-actions"><button type="button" data-first onClick={onClose}>關閉</button></div>
      </Modal>
    );
  }
  return (
    <Modal label={title} locked={busy} onClose={onClose}>
      <h2 tabIndex={-1} {...(!talk && { 'data-first': true })}>{title}</h2>
      {request.view === 'reviewer' && (
        <p className="muted request-who">{request.subject.name}（{request.subject.email}），現在是{tierLabel(settings, request.from_tier)}・
          {request.requester.id === request.subject.id ? '自己提出' : `${request.requester.name}（${request.requester.email}）提出`}</p>
      )}
      <p className="muted request-who">{reviewer ? `只有${tierLabel(settings, 'core')}和提出的人看得到這段討論` : `只有${tierLabel(settings, 'core')}和你看得到這段討論`}</p>
      {detail.error !== undefined && <p className="error" role="alert">{actionProblem(detail.error)}
        <button type="button" onClick={reloadDetail}>再試一次</button></p>}
      {detail.data ? <RequestThread comments={detail.data.comments} me={me} reviewer={reviewer} busy={busy}
        onRemove={id => { talkAbout(() => api.removeComment(first.id, id)); }} />
        : detail.error === undefined && <p className="muted" role="status">正在讀取討論…</p>}
      {!open && <p className="tier-effect" role="status">{request.view === 'reviewer'
        ? '這筆申請已經結案：' + reviewEnded(request, settings) : '結果：' + ownState(request, settings) + '。'}</p>}
      {open && request.view === 'reviewer' && <RequestChoices request={request} requests={requests} choice={choice} channelId={channelId}
        busy={busy || !ready} preview={preview} onChoice={pick} onChannel={id => { setChannelId(id); setAgain(false); }} />}
      {open && <RequestCommentBox reviewer={reviewer} draft={draft} busy={busy} first={talk} onDraft={setDraft} onSend={() => {
        talkAbout(async () => { await api.comment(first.id, draft); setDraft(''); });
      }} />}
      {talking.error && <p className="error" role="alert">{talking.error}</p>}
      {deciding.error && <p className="error" role="alert">{deciding.error}{again && open && '已經重新讀取，請再看一次再決定。'}</p>}
      <div className="people-dialog-actions">
        {open && reviewer && <>
          <button type="button" className="primary" disabled={busy || decision === undefined} onClick={event => {
            if (decision === undefined) return;
            const human = pressedByHuman(decision === 'decline' ? 'reject' : 'approve', event);
            decide(human, () => decision === 'decline' ? api.decline(first.id) : api.apply(first.id, decision), doneText);
          }}>{deciding.busy ? '處理中…' : confirmText}</button>
          <button type="button" disabled={busy} onClick={() => {
            decide(Promise.resolve(), () => api.later(first.id), `「${title}」先收起來，一天後會再出現。`);
          }}>之後再決定</button>
        </>}
        <button type="button" disabled={busy} onClick={onClose}>關閉</button>
        {open && !reviewer && <button type="button" className="link danger-link" disabled={busy} onClick={event => {
          decide(pressedByHuman('stop', event), () => api.withdraw(first.id), `已撤回「${title}」。`);
        }}>撤回申請</button>}
      </div>
    </Modal>
  );
}

