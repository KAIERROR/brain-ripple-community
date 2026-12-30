import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LiHTMLAttributes, MouseEvent, ReactNode } from 'react';
import { dmFilesExpiredLabel, dmPeerLeftMessage, extractMentions, limits, messageRemovedLabel } from '@brain-ripple/contracts/chat';
import type { DmFile, DmFileUpload, DmMessage, Member, Message, MessageRemoval, MessageRemovalReason } from '@brain-ripple/contracts/chat';

import { matchAgents, matchOwnStaff, mentionUse, ownStaffWritten } from './agent-mentions.ts';
import type { Agent } from './agents-api.ts';
import { ApiFailure, RateLimited } from './api.ts';
import { RateLimitNotice, useRateLimit } from './rate-limit.tsx';
import type { ChatApi, Page, Topic } from './chat-api.ts';
import { AgentReply } from './agent-reply/agent-reply.tsx';
import { AgentText } from './agent-text.tsx';
import { channelDraftKey, draftStore, matchMembers, menuMembers, MessageBody, sendDraft, unreadDividerIndex, useDraft } from './mentions.tsx';
import { asFarAs, lateChanges, merge, newestOnly, reachesBack, removedByAdmin, wentTo } from './message-merge.ts';
import { maybeStale, rereadWithRetries } from './reread.ts';
import type { TopicRename } from './message-merge.ts';
import { failureStatus, failureText, PendingRemoval, RemovalForm, RemovalResult, removeSummaries } from './message-removal.tsx';
import type { MessageRemovalApi, RemovalDecision } from './message-removal.tsx';
import { AutoSpeakWords, autoSpeakOf, ChannelMoreMenu, startedTopic, startTopic, TopicMenu } from './conversation-header.tsx';
import { MessageMenu } from './message-menu.tsx';
import type { MessageAction } from './message-menu.tsx';
import { PromoteBar, PromoteForm, promoteInput, promoteLabel, PromoteResult, promoteSource, togglePick } from './promote-dialog.tsx';
import type { PromoteDraft } from './promote-dialog.tsx';
import { DmPromotions } from './cards/promotion-card.tsx';
import type { PromotionRequests } from './cards/use-promotions.ts';
import { promotionMaxMessages } from '@brain-ripple/contracts/promotions';
import type { PromotionMade, PromotionResult } from '@brain-ripple/contracts/promotions';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import { holdsOpening, renamedFrom, renameLines } from './topic-rename.ts';
import type { ChatState } from './use-chat.ts';
import { BackToText, pastedFiles, PastedNote, useKeptPastes } from './composer/pasted-text.tsx';
import { RichInput } from './composer/rich-input.tsx';
import type { MentionCandidate } from './composer/rich-input.tsx';
import { AgentAvatar } from './agent-avatar/agent-avatar.tsx';
import { AgentAskStatus, AgentMessageMeta, AgentMessageText, AgentReplyTo, agentFields, isAgentMessage } from './agent-messages.tsx';
import type { AgentMessageFields } from './agent-messages.tsx';
import { calledTasks, CalledAgents } from './called-agents.tsx';
import type { CalledAgentsState } from './called-agents.tsx';
import { ChannelAgentSettings, channelAgentState, pauseCandidatesOf } from './channel-agent-settings.tsx';
import { ChannelThreadNotice } from './personal-ai-notice.tsx';
import { deletedLabel, dmChangeLimit, dmDeleteQuestion, dmTooManyFiles, fileProblem, fileSize, isDeleted, isImage, rejectionText } from './dm-changes.ts';
import { offersTakeover } from './takeover.ts';
import { TakeoverButton } from './takeover-button.tsx';
import { dmPersonMaxFiles } from '@brain-ripple/contracts/chat';
import { dmGroupLeftMessage, isGroupDm } from './dm-names.ts';

export interface Line {
  id: string;
  author_id: string;
  body: string;
  created_at: string;
  edited_at: string | null;
  topic: string | null;
  mentions: string[];
  kind?: 'user' | 'agent_summary' | 'agent_message';
  via_agent_id?: string | null;
  // An Agent speaking in the channel on its own (Agent to Agent); only the server's stamped fields.
  agent?: AgentMessageFields | undefined;
  deleted_at?: string | null | undefined;
  deleted_by?: 'author' | 'admin' | null | undefined;
  files?: DmFile[] | undefined;
  files_expired?: number | undefined;
  origin?: 'staff' | 'direct' | undefined;
  offers_takeover?: true | undefined;
}

/** An Agent's message after its removal: it comes without the Agent fields, so its line says only that an Agent wrote it. */
export function isRemovedAgentLine(line: Line) {
  return line.kind === 'agent_message' && line.agent === undefined && !!line.deleted_by;
}

export function summaryActor(line: Pick<Line, 'origin'>) {
  return line.origin === 'direct' ? ' 直接交辦' : ' 的幕僚';
}

/** A line an Agent posted on its own; the conversation shows it with AgentLine, never as a person's line. */
export function isAgentLine(line: Line): line is Line & { agent: AgentMessageFields } {
  return line.kind === 'agent_message' && line.agent !== undefined;
}

/**
 * An Agent's line: who spoke on top, the message it answers above the text, how a group ask stands below it.
 * A locked reply shows only the fixed sentence.
 */
export function AgentLine({ line, focused, ownerName, agentName, me, repliedAuthor, onReplyTo, menu, panel, pick }: {
  line: Line & { agent: AgentMessageFields }; focused: boolean; ownerName: string; agentName: string; me: string;
  /** Who wrote the message this one answers, when it is loaded. */
  repliedAuthor?: string | undefined;
  onReplyTo: (messageId: string) => void; menu?: ReactNode; panel?: ReactNode;
  pick?: { className: string; row: Pick<LiHTMLAttributes<HTMLLIElement>, 'onClick'>; box: ReactNode } | undefined;
}) {
  return (
    <li className={'message agent-message' + (line.agent.locked ? ' locked' : '') + (focused ? ' focused' : '') + (pick?.className ?? '')}
      {...pick?.row} data-id={line.id} aria-current={focused ? 'true' : undefined}>
      <div className="meta">
        {pick?.box}
        <AgentMessageMeta fields={line.agent} ownerName={ownerName} agentName={agentName} />
        <time dateTime={line.created_at}>{timeFormat.format(new Date(line.created_at))}</time>
        {menu}
      </div>
      {panel}
      <AgentReplyTo fields={line.agent} author={repliedAuthor} onReplyTo={onReplyTo} />
      {line.deleted_by ? <p className="removed">{messageRemovedLabel}</p>
        : <AgentMessageText fields={line.agent} body={line.body} me={me} />}
      <AgentAskStatus fields={line.agent} />
    </li>
  );
}

/** The words of a result an Agent handed back to the channel: laid out, or only the tombstone once it was removed. */
export function SummaryText({ line, me }: { line: Pick<Line, 'body' | 'deleted_by'>; me: string }) {
  return line.deleted_by ? <p className="removed">{messageRemovedLabel}</p> : <AgentReply text={line.body} me={me} />;
}

export function fromChannel(message: Message): Line {
  if (isAgentMessage(message)) {
    const { id, topic, body, author_id, mentions, created_at, edited_at, deleted_at, deleted_by } = message;
    return { id, topic, body, author_id, mentions, created_at, edited_at, deleted_at, deleted_by, kind: 'agent_message',
      via_agent_id: null, agent: agentFields(message) };
  }
  return { ...message, topic: message.topic };
}
function fromDm(message: DmMessage): Line {
  return { ...message, topic: null, mentions: extractMentions(message.body) };
}

const timeFormat = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const defaultTopic = '一般';

export interface ConversationProps {
  api: ChatApi;
  chat: ChatState;
  kind: 'channel' | 'dm';
  id: string;
  topic?: string | undefined;
  title: string;
  onTopic: (topic: string | undefined, renamed?: boolean) => void;
  // Names of agents the reader can use (GET /api/agents). Other agents show as a generic label.
  agentNames?: ReadonlyMap<string, string>;
  agentOptions?: readonly Agent[];
  staffAgent?: Agent | undefined;
  /** A channel's: the rows under a message, one for each of the reader's own tasks from it. */
  agents?: CalledAgentsState | undefined;
  focus?: string | undefined;
  removal?: MessageRemovalApi | undefined;
  tierName?: (tier: Tier) => string;
  tier?: Tier | undefined;
  requests?: PromotionRequests | undefined;
  onForbidden?: (() => void) | undefined;
  headerExtra?: React.ReactNode;
  /** 邀同事 in the channel's 「⋯」, for who may invite. */
  onInvite?: (() => void) | undefined;
  closed?: string | undefined;
}

// How many older pages (50 each) to load while looking for the focused message.
const focusPages = 20;

const noTopics: Topic[] = [];
const readFailure = (problem: unknown) => problem instanceof ApiFailure ? problem.message : '目前無法讀取訊息，請稍後再試。';
const notMine = (problem: unknown) => problem instanceof ApiFailure && problem.status === 404;

interface Removed { removal: MessageRemoval; reason: MessageRemovalReason; topic?: string | undefined }

export function Conversation(props: ConversationProps) {
  const place = `${props.kind}:${props.id}`;
  const [removedAt, setRemovedAt] = useState<{ place: string; removed: Removed }>();
  const removed = removedAt?.place === place ? removedAt.removed : undefined;
  const setRemoved = useCallback((next: Removed | undefined) => {
    setRemovedAt(next && { place, removed: next });
  }, [place]);
  return <ConversationView key={`${place}:${props.topic ?? ''}:${props.focus ?? ''}`} {...props} removed={removed}
    setRemoved={setRemoved} />;
}

function ConversationView({ api, chat, kind, id, topic, title, onTopic, agentNames, agentOptions, staffAgent, agents, focus, removal, onForbidden,
  headerExtra, onInvite, closed, tierName = tier => defaultTierLabels[tier], tier, requests, removed, setRemoved }: ConversationProps & { removed: Removed | undefined; setRemoved: (next: Removed | undefined) => void }) {
  const { me, memberMap, members, subscribe, resync, markRead, fail } = chat;
  const [lines, setLines] = useState<Line[]>([]);
  const linesRef = useRef<Line[]>([]);
  useEffect(() => { linesRef.current = lines; }, [lines]);
  // The workspace passes a new onTopic on every render; a ref keeps the realtime subscription from being redone.
  const onTopicRef = useRef(onTopic);
  useEffect(() => { onTopicRef.current = onTopic; }, [onTopic]);
  const followTopic = useCallback((next?: string) => {
    if (kind === 'channel' && topic) draftStore.moveChannelMessage(id, topic, next);
    onTopicRef.current(next, true);
  }, [id, kind, topic]);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [olderLoading, setOlderLoading] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [focusMissing, setFocusMissing] = useState(false);
  // 「回覆 → 原訊息」 pointed at a message that is not loaded (or was removed).
  const [replyMissing, setReplyMissing] = useState(false);
  // The channel whose 「頻道設定」 is open.
  const [settingsFor, setSettingsFor] = useState<string>();
  // Undefined until the server's list has been read once.
  const [listed, setListed] = useState<Topic[]>();
  const topics = listed ?? noTopics;
  const [error, setError] = useState('');
  const [rereadProblem, setRereadProblem] = useState('');
  const rereadFrom = useRef<'page' | 'topics' | undefined>(undefined);
  // A topic list the view read on its own failed (a live event asked for it): no 「重新載入」, and it goes when a list
  // comes in. Apart from `error`, which other actions (send, edit) clear.
  const [topicsProblem, setTopicsProblem] = useState('');
  const [reloads, setReloads] = useState(0);
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const editLimit = useRateLimit();
  const [removals, setRemovals] = useState<readonly MessageRemoval[]>([]);
  const [removing, setRemoving] = useState<string>();
  const [removalBusy, setRemovalBusy] = useState(false);
  const [removalError, setRemovalError] = useState('');
  // Open requests are read on entering the channel, when the window comes back (another core member may have asked,
  // withdrawn or decided meanwhile; there is no live event for requests yet) and after a decision that came too late.
  const pendingRequest = useRef(0);
  const forbidden = useRef(onForbidden);
  useEffect(() => { forbidden.current = onForbidden; }, [onForbidden]);
  const loadPending = useCallback(() => {
    if (!removal || kind !== 'channel') return;
    const request = ++pendingRequest.current;
    removal.pending().then(items => {
      if (request === pendingRequest.current) setRemovals(items.filter(item => item.channel_id === id));
    }, (problem: unknown) => {
      // Other failures: markers stay; a decision on a closed request answers 409 and reloads.
      if (request === pendingRequest.current && failureStatus(problem) === 403) forbidden.current?.();
    });
  }, [removal, kind, id]);
  useEffect(() => {
    if (!removal || kind !== 'channel') return;
    const reload = () => { if (document.visibilityState === 'visible') loadPending(); };
    void Promise.resolve().then(loadPending);
    window.addEventListener('focus', reload);
    document.addEventListener('visibilitychange', reload);
    return () => {
      pendingRequest.current += 1;
      window.removeEventListener('focus', reload);
      document.removeEventListener('visibilitychange', reload);
    };
  }, [removal, kind, loadPending]);
  const isPrivate = kind === 'channel' && chat.channels.find(item => item.id === id)?.visibility === 'private';
  const dmRow = kind === 'dm' ? chat.dms.find(item => item.id === id) : undefined;
  const peers = dmRow ? dmRow.member_ids.filter(member => member !== me) : [];
  const peer = peers.length > 0 ? peers.join(' ') : undefined;
  const [freshMembers, setFreshMembers] = useState<{ peer: string; list: readonly { id: string }[] }>();
  const [peerGone, setPeerGone] = useState<string>();
  const peerKnown = peer === undefined || members.length === 0
    || peers.every(other => members.some(member => member.id === other));
  useEffect(() => {
    if (peerKnown || !peer) return;
    let active = true;
    api.members().then(list => { if (active) setFreshMembers({ peer, list }); }, () => { /* stays writable; the server decides */ });
    return () => { active = false; };
  }, [api, peer, peerKnown]);
  const cacheKey = me + ':' + id;
  const [channelMemberIds, setChannelMemberIds] = useState<readonly string[] | null>(() => cachedMembers(cacheKey) ?? null);
  const fetched = useRef(0);
  const fetchMembers = useCallback(() => {
    const request = ++fetched.current;
    api.channelMembers(id).then(ids => {
      if (request !== fetched.current) return;
      memberCache.set(cacheKey, { ids, at: Date.now() });
      if (mounted.current) setChannelMemberIds(ids);
    }, () => { /* the menu keeps the last list */ });
  }, [api, cacheKey, id]);
  const loadMembers = (force: boolean) => {
    if (!isPrivate) return;
    const fresh = force ? undefined : cachedMembers(cacheKey);
    if (fresh) setChannelMemberIds(fresh); else fetchMembers();
  };
  useEffect(() => {
    if (isPrivate && !cachedMembers(cacheKey)) fetchMembers();
  }, [cacheKey, fetchMembers, isPrivate]);
  useEffect(() => subscribe(event => {
    if (isPrivate && event.type === 'channel.members_changed' && event.channel_id === id) {
      memberCache.delete(cacheKey);
      fetchMembers();
    }
  }), [cacheKey, fetchMembers, id, isPrivate, subscribe]);
  const list = useRef<HTMLOListElement>(null);
  const scrollMode = useRef<{ kind: 'bottom' } | { kind: 'keep'; height: number; top: number } | { kind: 'divider' } | { kind: 'focus' } | null>(null);
  const lastRead = useRef<string | null>(null);
  // Freeze the read position at open time so the divider does not jump while reading.
  // A read reported before leaving may still be on its way: the list does not have it yet, so start from that line.
  const [snapshot] = useState(() => {
    const sent = chat.readInFlight(id, topic);
    if (sent) return { lastRead: sent, count: 0 };
    const entry = chat.unread.get(id);
    return { lastRead: entry?.last_read_message_id ?? null, count: entry?.unread_count ?? 0 };
  });

  const handle = useCallback((problem: unknown) => {
    if (problem instanceof ApiFailure && problem.status === 401) { fail(problem); return; }
    if (problem instanceof ApiFailure && problem.status === 404) { setNotFound(true); return; }
    setError(readFailure(problem));
  }, [fail]);
  const clearReread = useCallback(() => { rereadFrom.current = undefined; setRereadProblem(''); }, []);
  // The line with 「重新載入」 for a read that kept the old content on screen. A page that could not be read makes it
  // the page's line, also when the topic list failed first: a list that comes in later must not take it away while
  // the page from before (maybe with removed text) is still shown. A later failure of the list does not undo that.
  const failReread = useCallback((problem: unknown, from: 'page' | 'topics') => {
    if (problem instanceof ApiFailure && problem.status === 401) { handle(problem); return; }
    if (from === 'page') rereadFrom.current = 'page';
    else rereadFrom.current ??= 'topics';
    setRereadProblem(readFailure(problem));
  }, [handle]);

  const fetchPage = useCallback(async (cursor: { before?: string; after?: string }): Promise<Page<Line>> => {
    if (kind === 'channel') {
      const page = await api.messages(id, { ...cursor, ...(topic && { topic }) });
      return { items: page.items.map(fromChannel), has_more: page.has_more };
    }
    const page = await api.dmMessages(id, cursor);
    return { items: page.items.map(fromDm), has_more: page.has_more };
  }, [api, id, kind, topic]);

  const reconnects = useRef(0);
  const topicsRequest = useRef(0);
  // The newest of those reads whose list is on screen.
  const topicsShown = useRef(0);
  const readTopics = useCallback(async () => {
    if (kind !== 'channel') return;
    const request = ++topicsRequest.current;
    const since = reconnects.current;
    try {
      const items = await api.topics(id);
      if (since !== reconnects.current) return;
      if (request > topicsShown.current) {
        topicsShown.current = request;
        setListed(items);
        setTopicsProblem('');
        if (rereadFrom.current === 'topics') clearReread();
      }
    } catch (problem) {
      if (since === reconnects.current && request > topicsShown.current) throw problem;
    }
  }, [api, clearReread, id, kind]);
  // The reads the view makes on its own: only the newest one says that it failed.
  const loadTopics = useCallback(() => {
    const reading = readTopics();
    const request = topicsRequest.current;
    return reading.catch((problem: unknown) => {
      if (request !== topicsRequest.current) return;
      if (problem instanceof ApiFailure && (problem.status === 401 || problem.status === 404)) handle(problem);
      else setTopicsProblem(readFailure(problem));
    });
  }, [handle, readTopics]);
  const rereadTopics = useCallback(async () => {
    const since = reconnects.current;
    const wanted = () => mounted.current && since === reconnects.current;
    try {
      await rereadWithRetries(readTopics, wanted);
    } catch (problem) {
      if (mounted.current && notMine(problem)) { handle(problem); return; }
      if (wanted()) failReread(problem, 'topics');
    }
  }, [failReread, handle, readTopics]);

  const [late] = useState(() => lateChanges<Line>());
  const renameTopic = useCallback((event: TopicRename) => {
    const apply = (old: string | undefined) => {
      if (!old) return;
      if (topic) {
        if (topic === old) followTopic(event.topic);
        return;
      }
      late.named(old, event.topic);
      setLines(current => renameLines(current, old, event.topic));
    };
    if (holdsOpening(linesRef.current, event.message_id)) {
      apply(renamedFrom(linesRef.current, event.message_id, event.topic));
      return;
    }
    void api.messages(id, { topic: event.topic }).then(page => {
      if (!mounted.current) return;
      apply(renamedFrom(linesRef.current, event.message_id, event.topic, new Set(page.items.map(item => item.id))));
    }, (problem: unknown) => { if (mounted.current) handle(problem); });
  }, [api, followTopic, handle, id, late, topic]);
  // Renames seen during a read whose opening message is not on the page: looked up again once the page is shown.
  const unresolved = useRef<TopicRename[]>([]);
  const [landings, setLandings] = useState(0);
  useEffect(() => {
    for (const event of unresolved.current.splice(0)) renameTopic(event);
  }, [landings, renameTopic]);
  /**
   * A page that came back joins the list, with the changes that arrived while it was on its way. `only`: the newest
   * page after a reconnect, and the older lines go (`newestOnly`).
   */
  const land = useCallback((items: readonly Line[], only = false) => {
    const { settle, renames } = late.landing();
    setLines(current => settle(only ? newestOnly(current, items) : merge(current, items)));
    for (const event of renames) {
      if (!holdsOpening(items, event.message_id)) unresolved.current.push(event);
      // The page of a topic view still under the old name: the view moves, as it does for the event itself.
      else if (topic && renamedFrom(items, event.message_id, event.topic) === topic) followTopic(event.topic);
    }
    if (unresolved.current.length > 0) setLandings(count => count + 1);
  }, [followTopic, late, topic]);

  // Whether a page has been shown yet: the first one, or the one read after a reconnect in its place.
  const placed = useRef(false);
  // Older pages are read, at most `rounds` of them, until `there`.
  const readBack = useCallback(async (page: Page<Line>, there: (items: readonly Line[]) => boolean, rounds = focusPages) => {
    let { items, has_more: more } = page;
    for (let round = 0; more && round < rounds && !there(items); round += 1) {
      const oldest = items[0]?.id;
      if (!oldest) break;
      const older = await fetchPage({ before: oldest });
      items = merge(older.items, items);
      more = older.has_more;
    }
    return { items, more };
  }, [fetchPage]);
  // A search result: back to that message.
  const reach = useCallback((page: Page<Line>) =>
    readBack(page, items => !focus || items.some(line => line.id === focus)), [focus, readBack]);
  // The view opens at the search result, or says the message is not there; without one, at the unread divider.
  const aim = useCallback((items: readonly Line[]) => {
    const found = focus ? items.some(line => line.id === focus) : false;
    setFocusMissing(Boolean(focus) && !found);
    scrollMode.current = found ? { kind: 'focus' } : { kind: 'divider' };
  }, [focus]);
  useEffect(() => {
    const state = { active: true };
    const over = late.reading();
    const since = reconnects.current;
    void (async () => {
      try {
        const [page] = await Promise.all([fetchPage({}), loadTopics()]);
        const { items, more } = await reach(page);
        if (!state.active || since !== reconnects.current) return;
        aim(items);
        placed.current = true;
        // Merge, not replace: a realtime message may arrive while the first page is loading.
        land(items);
        setHasMore(more);
      } catch (problem) {
        if (state.active && (since === reconnects.current || notMine(problem))) handle(problem);
      } finally {
        over();
        // After a reconnect the view is still loading until that read is over.
        if (state.active && since === reconnects.current) setLoading(false);
      }
    })();
    return () => { state.active = false; };
  }, [aim, fetchPage, handle, land, late, loadTopics, reach]);

  // Live updates for this conversation only.
  useEffect(() => subscribe(event => {
    if (kind === 'channel' && event.type === 'unread.changed' && event.entry.conversation_id === id) {
      void loadTopics();
    }
    if ((event.type === 'message.created' || event.type === 'message.edited' || event.type === 'message.deleted')
      && event.message.channel_id === id) {
      void loadTopics();
      const line = fromChannel(event.message);
      // Before the topic check: a removal that renamed this view's topic carries the new name, and a kept change only
      // ever goes on a message the page has.
      if (event.type !== 'message.created') late.changed(line);
      if (topic && event.message.topic !== topic) return;
      if (event.type === 'message.deleted') setRemovals(current => current.filter(item => item.message_id !== line.id));
      setLines(current => {
        // A change to a message this view has not loaded (older than its pages) adds no line.
        if (event.type !== 'message.created' && !current.some(item => item.id === line.id)) return current;
        return merge(current, [line]);
      });
      if (event.type === 'message.created') scrollMode.current = nearBottom(list.current) ? { kind: 'bottom' } : null;
    }
    if ((event.type === 'dm_message.edited' || event.type === 'dm_message.deleted') && event.message.dm_id === id) {
      const line = fromDm(event.message);
      late.changed(line);
      setLines(current => current.some(item => item.id === line.id) ? merge(current, [line]) : current);
    }
    if (event.type === 'topic.renamed' && event.channel_id === id) {
      void rereadTopics();
      late.renamed(event);
      renameTopic(event);
    }
    if (event.type === 'dm_message.created' && event.message.dm_id === id) {
      scrollMode.current = nearBottom(list.current) ? { kind: 'bottom' } : null;
      setLines(current => merge(current, [fromDm(event.message)]));
    }
  }), [id, kind, late, loadTopics, renameTopic, rereadTopics, subscribe, topic]);

  const dmChanges = kind === 'dm' ? api.dmChanges : undefined;
  const canTakeOver = kind === 'channel' && !closed && api.takeOver !== undefined;
  const channelFiles = kind === 'channel' ? api.channelFiles : undefined;
  const fileUrl = dmChanges ? (fileId: string) => dmChanges.fileUrl(id, fileId)
    : channelFiles && ((fileId: string) => channelFiles.fileUrl(id, fileId));
  const composerFiles: ComposerFiles | undefined = dmChanges
    ? { seenBy: dmRow && !isGroupDm(dmRow) ? 'other' : 'group', upload: file => dmChanges.upload(id, file), discard: fileId => dmChanges.discard(id, fileId) }
    : channelFiles && { seenBy: isPrivate ? 'private' : 'public', upload: file => channelFiles.upload(id, file), discard: fileId => channelFiles.discard(id, fileId) };
  const [deleting, setDeleting] = useState<string>();
  const [picked, setPicked] = useState<ReadonlySet<string>>();
  const [promoting, setPromoting] = useState(false);
  const [promoteBusy, setPromoteBusy] = useState(false);
  const [promoteError, setPromoteError] = useState('');
  const [promoted, setPromoted] = useState<PromotionMade | PromotionResult>();

  const agentTasks = agents?.tasks;
  const called = useMemo(() => agentTasks && calledTasks(agentTasks.values(), me), [agentTasks, me]);

  const newest = lines.at(-1);
  const firstResync = useRef(resync);
  useEffect(() => {
    if (resync === firstResync.current && reloads === 0) return;
    reconnects.current += 1;
    const since = reconnects.current;
    const wanted = () => mounted.current && since === reconnects.current;
    const over = late.reading();
    let from: 'page' | 'topics' = 'page';
    void (async () => {
      try {
        const held = linesRef.current;
        const jump = focus !== undefined && !placed.current;
        // The first connection comes right after the page's own read: the reader stays where that read put them (at a
        // search result further back, say), so all of it is read again, not only the newest page.
        const stay = firstResync.current === 0 && resync <= 1 && placed.current && held.length > 0;
        const read = await rereadWithRetries(async () => {
          const latest = await fetchPage({});
          // A topic's own view, and a removal renamed the topic (the old name may be the removed text): the page of
          // the old name no longer has the lines. The view moves to the name they have now, as it does for
          // topic.renamed; when they are further back than the channel's newest page, to all topics.
          const went = kind === 'channel' && topic ? await wentTo(held, latest, topic,
            async () => (await api.messages(id, {})).items, async oldest => (await fetchPage({ before: oldest })).items) : undefined;
          if (went) return { moved: true as const, to: went.to };
          if (jump) return { moved: false as const, ...await reach(latest) };
          if (!stay) return { moved: false as const, items: latest.items, more: latest.has_more };
          // One page more than the first read: messages may have come since.
          const back = await readBack(latest, items => reachesBack(items, held), focusPages + 1);
          const items = asFarAs(back.items, held);
          return { moved: false as const, items, more: back.more || items.length < back.items.length };
        }, wanted);
        if (!wanted()) return;
        if (read.moved) { followTopic(read.to); return; }
        const oldest = read.items[0];
        if (jump) aim(read.items);
        // The first page was still on its way and is not shown (a line that came live may be): this one is placed as
        // when the view opens.
        else if (!placed.current || held.length === 0) scrollMode.current = { kind: 'divider' };
        // Where the reader was may be gone: back to the newest line.
        else if (oldest && held.some(line => line.created_at.localeCompare(oldest.created_at) < 0)) scrollMode.current = { kind: 'bottom' };
        // A message came before the connection was there: shown as one that comes live.
        else if (stay && read.items.at(-1)?.id !== held.at(-1)?.id && nearBottom(list.current)) scrollMode.current = { kind: 'bottom' };
        placed.current = true;
        clearReread();
        land(read.items, true);
        setHasMore(read.more);
        from = 'topics';
        await rereadWithRetries(readTopics, wanted);
      } catch (problem) {
        // Not mine to read any more: also when a newer reread has started (it may fail every time, and the content
        // from before would stay with 「重新載入」).
        if (mounted.current && notMine(problem)) { handle(problem); return; }
        if (!wanted()) return;
        // Signed out: as for any read. Otherwise the line with 「重新載入」.
        failReread(problem, from);
      } finally {
        over();
        if (wanted()) setLoading(false);
      }
    })();
  }, [aim, api, clearReread, failReread, fetchPage, focus, followTopic, handle, id, kind, land, late, reach, readBack, readTopics, reloads, resync,
    topic]);

  const nameGone = kind === 'channel' && topic !== undefined && !loading && lines.length === 0
    && listed !== undefined && !listed.some(item => item.topic === topic) && startedTopic(id) !== topic;
  useEffect(() => {
    if (nameGone) followTopic();
  }, [followTopic, nameGone]);

  // Report the newest line I have seen as read.
  useEffect(() => {
    if (!newest || newest.id === lastRead.current) return;
    function send() {
      if (!newest || document.visibilityState !== 'visible' || newest.id === lastRead.current) return;
      const readId = newest.id;
      lastRead.current = readId;
      // The workspace handles overlapping reads even when changing topics remounts this view.
      void markRead(id, () => kind === 'channel' ? api.markChannelRead(id, readId, topic) : api.markDmRead(id, readId),
        { messageId: readId, topic }).then(loadTopics, handle);
    }
    send();
    document.addEventListener('visibilitychange', send);
    return () => { document.removeEventListener('visibilitychange', send); };
  }, [api, handle, id, kind, loadTopics, markRead, newest, topic]);

  const dividerIndex = useMemo(
    () => unreadDividerIndex(lines, snapshot.lastRead, snapshot.count, me), [lines, me, snapshot]);

  useLayoutEffect(() => {
    const element = list.current;
    const mode = scrollMode.current;
    if (!element || !mode) return;
    scrollMode.current = null;
    if (mode.kind === 'keep') {
      element.scrollTop = element.scrollHeight - mode.height + mode.top;
    } else if (mode.kind === 'focus') {
      element.querySelector(`[data-id="${focus ?? ''}"]`)?.scrollIntoView({ block: 'center' });
    } else if (mode.kind === 'divider' && dividerIndex >= 0) {
      element.querySelector('.unread-divider')?.scrollIntoView({ block: 'center' });
    } else {
      element.scrollTop = element.scrollHeight;
    }
  }, [lines, dividerIndex, focus]);

  // Rows come after their message, or go: someone reading the newest line keeps seeing the end of the list.
  const listHeight = useRef(0);
  useLayoutEffect(() => {
    const element = list.current;
    const before = listHeight.current;
    if (element && before > 0 && element.scrollHeight > before && nearBottom(element, before)) element.scrollTop = element.scrollHeight;
  }, [called]);
  useLayoutEffect(() => { listHeight.current = list.current?.scrollHeight ?? 0; });

  const editingId = editing?.id;
  useEffect(() => {
    if (editingId) list.current?.querySelector('form.edit')?.scrollIntoView({ block: 'nearest' });
  }, [editingId]);

  async function loadOlder() {
    const first = lines[0];
    if (!first || !hasMore || olderLoading) return;
    setOlderLoading(true);
    const over = late.reading();
    const since = reconnects.current;
    try {
      const page = await fetchPage({ before: first.id });
      // A reconnect meanwhile: the view keeps the newest page only, and this one may no longer be next to it.
      if (since !== reconnects.current) return;
      const element = list.current;
      scrollMode.current = element ? { kind: 'keep', height: element.scrollHeight, top: element.scrollTop } : null;
      land(page.items);
      setHasMore(page.has_more);
    } catch (problem) {
      if (since === reconnects.current || (mounted.current && notMine(problem))) handle(problem);
    } finally {
      over();
      setOlderLoading(false);
    }
  }

  async function send(body: string, sendTopic: string, fileIds: readonly string[] = []) {
    setError('');
    try {
      const line = kind === 'channel'
        ? fromChannel(await (channelFiles && fileIds.length > 0
          ? channelFiles.send(id, sendTopic, body, fileIds) : api.sendMessage(id, sendTopic, body)))
        : fromDm(await (dmChanges ? dmChanges.send(id, body, fileIds) : api.sendDm(id, body)));
      scrollMode.current = { kind: 'bottom' };
      setLines(current => merge(current, [line]));
      if (kind === 'channel' && topic && sendTopic !== topic) onTopic(sendTopic);
      // Sent to, the topic is listed from now on, and a later rename or removal may take it away as any other.
      if (kind === 'channel' && startedTopic(id) === sendTopic) startTopic(id, undefined);
      void loadTopics();
      return true;
    } catch (problem) {
      if (problem instanceof RateLimited) throw problem;
      if (kind === 'dm' && peerLeftFailure(problem)) { setPeerGone(id); return false; }
      handle(problem);
      return false;
    }
  }

  async function saveEdit() {
    if (!editing) return;
    setError('');
    editLimit.clear();
    try {
      const line = dmChanges
        ? fromDm(await dmChanges.edit(editing.id, editing.text)) : fromChannel(await api.editMessage(editing.id, editing.text));
      setLines(current => merge(current, [line]));
      setEditing(undefined);
    } catch (problem) {
      if (kind === 'dm' && peerLeftFailure(problem)) { setEditing(undefined); setPeerGone(id); return; }
      if (!editLimit.take(problem)) handle(problem);
    }
  }

  async function confirmDelete(messageId: string) {
    if (!dmChanges) return;
    setError('');
    try {
      const line = fromDm(await dmChanges.remove(messageId));
      setLines(current => merge(current, [line]));
      setDeleting(undefined);
      if (editing?.id === messageId) setEditing(undefined);
    } catch (problem) {
      handle(problem);
    }
  }

  if (notFound) {
    return <section className="conversation"><p className="error" role="alert">找不到這個對話，或你沒有權限。</p></section>;
  }

  const dmMembers: readonly string[] | undefined = kind === 'dm' ? chat.dms.find(item => item.id === id)?.member_ids ?? [] : undefined;
  const allowed = dmMembers ?? (isPrivate ? channelMemberIds ?? [] : undefined);
  const others = menuMembers(members, me, allowed);
  const name = (userId: string) => memberMap.get(userId)?.name ?? '成員';
  const via = (agentId: string | null | undefined) => {
    const agentName = agentId ? agentNames?.get(agentId) : undefined;
    if (agentName === undefined) return null;
    const agent = agentOptions?.find(item => item.id === agentId);
    return <>{' · '}{agent && <AgentAvatar agent={agent} />}{agentName}</>;
  };
  const left = dmMembers !== undefined && (peerGone === id || peerLeft(dmMembers, me,
    peerKnown ? members : freshMembers?.peer === peer ? freshMembers.list : [], dmRow));
  const composerTopic = topic ?? lines.at(-1)?.topic ?? topics[0]?.topic ?? defaultTopic;

  // The channel's settings, when the API has them. Agents that can be paused here: those that spoke in this channel
  // and the company Agents the reader can use.
  const channelRow = kind === 'channel' ? chat.channels.find(item => item.id === id) : undefined;
  const settingsApi = kind === 'channel' ? api.channelAgentSettings : undefined;
  const agentState = channelAgentState(channelRow);
  const autoSpeak = autoSpeakOf(channelRow, chat.error !== '');
  // A topic picked from the title while typing in 「全部主題」 takes the draft along: that is how its destination changes.
  const pickTopic = (next: string | undefined, isNew: boolean) => {
    startTopic(id, isNew ? next : undefined);
    if (!topic && next && draftStore.get(channelDraftKey(id))) {
      draftStore.moveChannelMessage(id, '', next);
      if (!draftStore.get(channelDraftKey(id))) draftStore.set(topicDraftKey(channelDraftKey(id)), '');
    }
    onTopic(next);
  };
  const pauseCandidates = pauseCandidatesOf(lines, agentOptions ?? [], agentNames);

  // 「回覆 → 原訊息」 scrolls to the message it answers when it is on screen.
  const showReplied = (messageId: string) => {
    const target = list.current?.querySelector(`[data-id="${CSS.escape(messageId)}"]`);
    setReplyMissing(!target);
    target?.scrollIntoView({ block: 'center' });
  };

  const tombstone = (messageId: string) => {
    setLines(current => current.map(item => item.id === messageId ? removedByAdmin(item) : item));
    setRemovals(current => current.filter(item => item.message_id !== messageId));
  };
  const answered = (answer: MessageRemoval, reason: MessageRemovalReason) => {
    if (answer.status === 'removed') {
      tombstone(answer.message_id);
      setRemoved({ removal: answer, reason, topic: linesRef.current.find(item => item.id === answer.message_id)?.topic ?? undefined });
    } else if (answer.status === 'pending') {
      setRemovals(current => [...current.filter(item => item.message_id !== answer.message_id), answer]);
    } else {
      setRemovals(current => current.filter(item => item.id !== answer.id));
    }
  };
  // Someone else got there first (409/404: the message was removed, or a request was asked, withdrawn, decided or
  // expired elsewhere): say so, drop the stale marker and reload the newest messages (a removal shows its tombstone).
  const reloadAfterStale = () => {
    loadPending();
    const over = late.reading();
    const since = reconnects.current;
    fetchPage({}).then(page => { if (since === reconnects.current) land(page.items); },
      (problem: unknown) => { if (since === reconnects.current || (mounted.current && notMine(problem))) handle(problem); }).finally(over);
  };
  const askRemoval = (messageId: string, reason: MessageRemovalReason) => {
    if (!removal) return;
    setRemovalBusy(true);
    setRemovalError('');
    removal.request(messageId, reason).then(answer => { setRemoving(undefined); answered(answer, reason); },
      (problem: unknown) => {
        const status = failureStatus(problem);
        if (status !== 403 && status !== 404 && status !== 409) { setRemovalError(failureText(problem)); return; }
        // The form closes and the reason shows above the messages: 403 reloads my tier (the controls go away when I
        // am no longer core); 404/409 show the tombstone or the other request's marker.
        setRemoving(undefined);
        setError(failureText(problem));
        if (status === 403) { onForbidden?.(); loadPending(); } else reloadAfterStale();
      }).finally(() => { setRemovalBusy(false); });
  };
  const decideRemoval = (request: MessageRemoval, decision: RemovalDecision) => {
    if (!removal) return;
    setRemovalBusy(true);
    setError('');
    removal.decide(request.id, decision).then(answer => { answered(answer, request.reason); },
      (problem: unknown) => {
        setError(failureText(problem));
        const status = failureStatus(problem);
        if (status === 409 || status === 404) reloadAfterStale();
        if (status === 403) { onForbidden?.(); loadPending(); }
      }).finally(() => { setRemovalBusy(false); });
  };
  const describeSummary = (messageId: string) => {
    const found = lines.find(item => item.id === messageId);
    if (!found) return '一則較早的幕僚摘要（不在目前載入的訊息裡）';
    const text = found.body.replace(/\s+/g, ' ');
    return timeFormat.format(new Date(found.created_at)) + ' · ' + (text.length > 40 ? text.slice(0, 40) + '…' : text);
  };
  const source = api.promotions && promoteSource({ kind, channel: chat.channels.find(item => item.id === id), dmMembers, group: dmRow !== undefined && isGroupDm(dmRow), left });
  const pickable = (line: Line) => !line.deleted_by && !line.deleted_at;
  // No longer possible here (the channel became private, the other person left): the rows go back to normal.
  const ticked = source && picked;
  const pickedIds = ticked ? lines.filter(line => ticked.has(line.id) && pickable(line)).map(line => line.id) : [];
  const stopPicking = () => { setPicked(undefined); setPromoting(false); setPromoteError(''); };
  const startPicking = (messageId: string) => {
    setEditing(undefined);
    setDeleting(undefined);
    setRemoving(undefined);
    setPromoted(undefined);
    setPromoteError('');
    setPicked(new Set([messageId]));
  };
  const promote = (draft: PromoteDraft) => {
    if (!api.promotions) return;
    setPromoteBusy(true);
    setPromoteError('');
    api.promotions.promote(promoteInput({ kind, id }, pickedIds, draft))
      .then(answer => { stopPicking(); setPromoted(answer); }, (problem: unknown) => { setPromoteError(failureText(problem)); })
      .finally(() => { setPromoteBusy(false); });
  };
  const agentNameOf = (line: Line & { agent: AgentMessageFields }) => line.agent.agent_name ?? agentNames?.get(line.agent.agent_id) ?? 'Agent';
  /** Who a line's controls name: an Agent's own line is that Agent's, not its owner's. A removed one no longer says which. */
  const speaker = (line: Line) => isAgentLine(line) ? agentNameOf(line)
    : isRemovedAgentLine(line) ? 'Agent' : name(line.author_id);
  // 「↩ 回覆 小研 的訊息」 names the message only when it is loaded; otherwise the line says 「較早的訊息」.
  const authorOf = (messageId: string | undefined) => {
    const replied = messageId === undefined ? undefined : lines.find(item => item.id === messageId);
    return replied && speaker(replied);
  };
  /** In a row while ticking: the checkbox; the whole row ticks too (a phone), except on a link or a button. */
  const pickBox = (line: Line) => ticked && !promoting && pickable(line) && (
    <input type="checkbox" className="pick" aria-label={'選取：' + speaker(line) + ' 的訊息'} checked={ticked.has(line.id)}
      disabled={!ticked.has(line.id) && pickedIds.length >= promotionMaxMessages}
      onChange={() => { setPicked(togglePick(new Set(pickedIds), line.id)); }} />
  );
  const pickRow = (line: Line) => ticked && !promoting && pickable(line) ? {
    onClick: (event: MouseEvent<HTMLLIElement>) => {
      if (event.target instanceof Element && event.target.closest('a, button, input, label')) return;
      setPicked(togglePick(new Set(pickedIds), line.id));
    },
  } : {};
  const pickClass = (line: Line) => !ticked || !pickable(line) ? '' : ticked.has(line.id) ? ' picking picked' : ' picking';
  const menuFor = (line: Line, more: readonly MessageAction[]) => ticked ? null
    : <MessageMenu author={speaker(line)} actions={[
      ...(source && pickable(line) ? [{ label: promoteLabel(source), onPick: () => { startPicking(line.id); } }] : []), ...more]} />;
  const removalControls = (line: Line) => {
    if (!removal || kind !== 'channel' || line.deleted_by) return { menu: menuFor(line, []), panel: null };
    const open = removals.find(item => item.message_id === line.id);
    const author = speaker(line);
    return {
      menu: menuFor(line, open || removing === line.id ? []
        : [{ label: `以${tierName('core')}身分移除`, danger: true, onPick: () => { setRemovalError(''); setRemoving(line.id); } }]),
      panel: open ? <PendingRemoval removal={open} me={me} busy={removalBusy} onDecide={decision => { decideRemoval(open, decision); }} />
        : removing === line.id ? <RemovalForm author={author} busy={removalBusy} error={removalError}
          onSubmit={reason => { askRemoval(line.id, reason); }} onCancel={() => { setRemoving(undefined); }} /> : null,
    };
  };

  return (
    <section className={`conversation ${kind}`} aria-label={title}>
      <header className="conversation-header">
        <h1 title={title}>{title}</h1>
        {kind === 'channel' && <TopicMenu topics={topics} topic={topic} onTopic={pickTopic} />}
        {closed && <span className="archived-badge">已封存</span>}
        {left && <span className="left-badge">已離開</span>}
        <div className="header-end">
          {headerExtra}
          {kind === 'channel' && <AutoSpeakWords autoSpeak={autoSpeak} />}
          {kind === 'channel' && <ChannelMoreMenu autoSpeak={autoSpeak} items={[
            ...onInvite ? [{ label: '邀同事', onPick: onInvite }] : [],
            ...settingsApi ? [{ label: '頻道設定', onPick: () => { setSettingsFor(id); } }] : [],
          ]} />}
        </div>
        {(chat.status === 'connecting' || chat.status === 'offline') && <span className="connection" role="status">
          {chat.status === 'connecting' ? '連線中…' : '連線中斷，正在重新連線…'}
        </span>}
      </header>
      {chat.status === 'too_many' && <p className="connection" role="status">{tooManyTabsText}</p>}
      {[...new Set([error, topicsProblem])].filter(text => text && text !== rereadProblem).map(text => <p key={text} className="error" role="alert">{text}</p>)}
      {rereadProblem && <p className="error reread-failed" role="alert">{rereadProblem}{maybeStale}
        <button type="button" onClick={() => { setError(''); setTopicsProblem(''); clearReread(); setLoading(true); setReloads(count => count + 1); }}>重新載入</button></p>}
      {settingsApi && settingsFor === id && (
        <ChannelAgentSettings key={id} api={settingsApi} channelId={id} {...agentState} candidates={pauseCandidates}
          onClose={() => { setSettingsFor(undefined); }} onSaved={change => { chat.changeChannel(id, change); }} />
      )}
      {replyMissing && <p className="muted" role="status">原訊息不在目前載入的範圍：可能已移除，或要往上捲動載入更早的訊息。</p>}
      {focusMissing && <p className="muted" role="status">找不到這則訊息：可能已刪除，或太早而沒有自動載入，請往上捲動載入更早的訊息。</p>}
      <div className="conversation-body">
        <div className="thread">
          {removal && removed && (
            <RemovalResult key={removed.removal.id} removal={removed.removal} topic={removed.topic} describe={describeSummary}
              onRemoveSummaries={async ids => {
                const outcome = await removeSummaries(removal, ids, removed.reason);
                loadPending();
                return outcome;
              }} onClose={() => { setRemoved(undefined); }} />
          )}
          {promoted && <PromoteResult answer={promoted} onClose={() => { setPromoted(undefined); }} />}
          <ol className="messages" ref={list} aria-label="訊息" aria-busy={loading}
            onScroll={event => { if (event.currentTarget.scrollTop < 60) void loadOlder(); }}>
            {hasMore && <li className="older"><button disabled={olderLoading} onClick={() => { void loadOlder(); }}>
              {olderLoading ? '載入中…' : '載入更早的訊息'}</button></li>}
            {!loading && lines.length === 0 && <li className="empty">{closed ? '沒有留下訊息。' : topic ? '這個主題還沒有訊息，說聲嗨吧。' : '還沒有訊息，說聲嗨吧。'}</li>}
            {lines.map((line, index) => {
              const mine = line.author_id === me;
              const mentionsMe = line.mentions.includes(me);
              const showTopic = kind === 'channel' && !topic && line.topic !== lines[index - 1]?.topic;
              const controls = removalControls(line);
              const calls = line.kind === 'user' ? called?.get(line.id) : undefined;
              return [
                index === dividerIndex && <li key="divider" className="unread-divider" role="separator">以下是新訊息</li>,
                showTopic && <li key={`topic-${line.id}`} className="topic-mark">
                  <button onClick={() => { onTopic(line.topic ?? undefined); }}>{line.topic}</button></li>,
                isAgentLine(line) ? (
                  <AgentLine key={line.id} line={line} focused={line.id === focus} ownerName={name(line.agent.agent_owner_id)}
                    agentName={agentNameOf(line)} me={me} repliedAuthor={authorOf(line.agent.reply_to)}
                    onReplyTo={showReplied} menu={controls.menu} panel={controls.panel}
                    pick={{ className: pickClass(line), row: pickRow(line), box: pickBox(line) }} />
                ) : line.kind === 'agent_summary' ? (
                  <li key={line.id} className={'message agent-summary' + (line.id === focus ? ' focused' : '') + pickClass(line)} data-id={line.id}
                    {...pickRow(line)}
                    aria-current={line.id === focus ? 'true' : undefined}>
                    <div className="meta">
                      {pickBox(line)}
                      <span className="agent-badge">Agent</span>
                      <strong>{name(line.author_id)}{summaryActor(line)}{via(line.via_agent_id)}</strong>
                      <time dateTime={line.created_at}>{timeFormat.format(new Date(line.created_at))}</time>
                      {controls.menu}
                    </div>
                    {controls.panel}
                    <SummaryText line={line} me={me} />
                    {canTakeOver && offersTakeover(line, me) && (
                      <TakeoverButton asker={name(line.author_id)}
                        onTakeOver={() => api.takeOver?.(id, line.id) ?? Promise.reject(new Error('沒有送出，請再試一次。'))} />
                    )}
                  </li>
                ) : kind === 'dm' && isDeleted(line) ? (
                  <li key={line.id} className="message deleted" data-id={line.id}>
                    <div className="meta">
                      <strong>{name(line.author_id)}</strong>
                      <time dateTime={line.created_at}>{timeFormat.format(new Date(line.created_at))}</time>
                    </div>
                    <p className="tombstone">{deletedLabel({ deleted_by: line.deleted_by ?? 'author' })}</p>
                  </li>
                ) : isRemovedAgentLine(line) ? (
                  <li key={line.id} className={'message' + (mentionsMe ? ' mentions-me' : '') + (line.id === focus ? ' focused' : '')}
                    data-id={line.id} aria-current={line.id === focus ? 'true' : undefined}>
                    <div className="meta">
                      <span className="agent-badge">Agent</span>
                      {mentionsMe && <span className="mention-tag">提到你</span>}
                      <time dateTime={line.created_at}>{timeFormat.format(new Date(line.created_at))}</time>
                    </div>
                    <p className="removed">{messageRemovedLabel}</p>
                  </li>
                ) : <li key={line.id} className={'message' + (mentionsMe ? ' mentions-me' : '') + (line.id === focus ? ' focused' : '') + pickClass(line)}
                  {...pickRow(line)} data-id={line.id} aria-current={line.id === focus ? 'true' : undefined}>
                  <div className="meta">
                    {pickBox(line)}
                    <strong>{name(line.author_id)}</strong>
                    {mentionsMe && <span className="mention-tag">提到你</span>}
                    <time dateTime={line.created_at}>{timeFormat.format(new Date(line.created_at))}</time>
                    {line.edited_at && <span className="edited">已編輯</span>}
                    {!closed && ownActions({ kind, mine, changes: !!dmChanges, left, deleted: !!line.deleted_by }).edit && !ticked && editing?.id !== line.id && (
                      <button className="link" onClick={() => { setDeleting(undefined); setEditing({ id: line.id, text: line.body }); }}>編輯</button>
                    )}
                    {ownActions({ kind, mine, changes: !!dmChanges, left, deleted: !!line.deleted_by }).remove && !ticked && deleting !== line.id && (
                      <button className="link" onClick={() => { setEditing(undefined); setDeleting(line.id); }}>刪除</button>
                    )}
                    {controls.menu}
                  </div>
                  {controls.panel}
                  {deleting === line.id && (
                    <div className="confirm-delete" role="alertdialog" aria-label="刪除訊息">
                      <p>{dmDeleteQuestion}</p>
                      <p className="change-limit">{dmChangeLimit}</p>
                      <div className="form-actions">
                        <button className="danger" type="button" onClick={() => { void confirmDelete(line.id); }}>刪除</button>
                        <button type="button" onClick={() => { setDeleting(undefined); }}>取消</button>
                      </div>
                    </div>
                  )}
                  {line.deleted_by ? <p className="removed">{messageRemovedLabel}</p> : editing?.id === line.id ? (
                    <form className="edit" aria-label="編輯訊息" onSubmit={event => { event.preventDefault(); void saveEdit(); }}>
                      <textarea aria-label="訊息內容" value={editing.text} maxLength={limits.body}
                        onChange={event => { setEditing({ id: line.id, text: event.currentTarget.value }); }} />
                      {kind === 'dm' && <p className="change-limit">{dmChangeLimit}</p>}
                      <div className="form-actions">
                        <button className="primary" type="submit" disabled={!editing.text.trim() && !line.files?.length}>儲存</button>
                        <button type="button" onClick={() => { setEditing(undefined); editLimit.clear(); }}>取消</button>
                      </div>
                      <RateLimitNotice limited={editLimit.limited} onRetry={() => { void saveEdit(); }} />
                    </form>
                  ) : line.body.includes('](agt_') ? <AgentText text={line.body} me={me} /> : <MessageBody body={line.body} me={me} />}
                  {fileUrl && line.files && line.files.length > 0 && (
                    <DmFiles files={line.files} url={file => fileUrl(file.id)} />
                  )}
                  {kind === 'dm' && <FilesExpiredNote count={line.files_expired} />}
                  {agents && calls && <CalledAgents agents={agents} tasks={calls} />}
                </li>,
              ];
            })}
          </ol>
          {ticked && !promoting && <PromoteBar count={pickedIds.length} gone={ticked.size - pickedIds.length} onNext={() => { setPromoting(true); }} onCancel={stopPicking} />}
          {ticked && promoting && <PromoteForm source={source} count={pickedIds.length} gone={ticked.size - pickedIds.length} peer={name(dmMembers?.find(member => member !== me) ?? '')}
            tier={tier} busy={promoteBusy} error={promoteError} tierName={tierName} onSubmit={promote} onCancel={stopPicking}
            onBack={() => { setPromoting(false); setPromoteError(''); }} />}
          {kind === 'dm' && api.promotions && requests && !ticked && (
            <DmPromotions key={id} api={api.promotions} chat={chat} requests={requests} dmId={id} me={me} name={name} tierName={tierName} />
          )}
          {left
            ? <p className="notice dm-left" role="note">{dmRow && isGroupDm(dmRow) ? dmGroupLeftMessage : dmPeerLeftMessage}</p>
            : closed ? <p className="notice composer-closed" role="note">{closed}</p>
            : <Composer kind={kind} draftKey={kind === 'channel' ? channelDraftKey(id, topic) : 'dm:' + id} members={others} agentOptions={agentOptions}
              ownStaff={kind === 'channel' && staffAgent ? { agent: staffAgent, me } : undefined}
              defaultTopic={composerTopic} onSend={send} files={composerFiles}
              destination={kind === 'channel' && !topic ? { listed: listed?.map(item => item.topic), archived: channelRow?.archived === true } : undefined}
              onMenuOpen={isPrivate ? () => { loadMembers(false); } : undefined} />}
        </div>
      </div>
    </section>
  );
}

export const tooManyTabsText = '同時開著的分頁太多，這一頁先暫停連線。關掉不用的分頁再回到這頁，就會重新連線。';
export const topicDraftKey = (draftKey: string) => 'topic-draft:' + draftKey;

const memberCache = new Map<string, { ids: readonly string[]; at: number }>();
const membersFreshMs = 30_000;
function cachedMembers(key: string) {
  const entry = memberCache.get(key);
  return entry && Date.now() - entry.at < membersFreshMs ? entry.ids : undefined;
}

function nearBottom(element: HTMLElement | null, height = element?.scrollHeight ?? 0) {
  return !element || height - element.scrollTop - element.clientHeight < 120;
}

export function peerLeft(dmMembers: readonly string[], me: string, members: readonly { id: string }[], dm?: object) {
  const said = dm && 'peer_left' in dm ? dm.peer_left : undefined;
  if (typeof said === 'boolean') return said;
  if (members.length === 0) return false;
  const others = dmMembers.filter(id => id !== me);
  return others.length > 0 && !others.some(id => members.some(member => member.id === id));
}

export const peerLeftFailure = (problem: unknown) =>
  problem instanceof ApiFailure && problem.status === 409 && problem.code === 'DM_PEER_LEFT';

export function ownActions({ kind, mine, changes, left, deleted }: {
  kind: 'channel' | 'dm'; mine: boolean; changes: boolean; left: boolean; deleted: boolean;
}) {
  return {
    edit: mine && ((kind === 'channel' && !deleted) || (kind === 'dm' && changes && !left)),
    remove: mine && kind === 'dm' && changes,
  };
}

export function composerCandidates(kind: 'channel' | 'dm', members: readonly Member[], agents: readonly Agent[],
  ownStaff: { agent: Agent; me: string } | undefined, query: string): MentionCandidate[] {
  return [
    ...matchMembers(members, query).map(member => ({ id: member.id, name: member.name })),
    ...(kind === 'channel' && ownStaff ? matchOwnStaff([ownStaff.agent], ownStaff.me, query) : [])
      .map(agent => ({ id: agent.id, name: agent.name, written: ownStaffWritten, note: mentionUse(agent.my_use), agent })),
    ...matchAgents(agents.filter(agent => agent.kind === 'team'), query)
      .map(agent => ({ id: agent.id, name: agent.name, note: '公司 Agent · ' + mentionUse(agent.my_use), agent })),
  ];
}

/** Where a message typed in 「全部主題」 goes. `listed` is undefined until the channel's topics are read. */
export interface Destination { listed: readonly string[] | undefined; archived: boolean }

export function Composer({ kind, draftKey, members, defaultTopic, destination, onSend, onMenuOpen, agentOptions = [], ownStaff, files }: {
  kind: 'channel' | 'dm';
  draftKey: string;
  members: readonly Member[];
  agentOptions?: readonly Agent[] | undefined;
  ownStaff?: { agent: Agent; me: string } | undefined;
  defaultTopic: string;
  /** Set in 「全部主題」: the destination is said under the box, and kept from the first letter typed. */
  destination?: Destination | undefined;
  onSend: (body: string, topic: string, fileIds?: readonly string[]) => Promise<boolean>;
  onMenuOpen?: (() => void) | undefined;
  files?: ComposerFiles | undefined;
}) {
  const [text] = useDraft(draftKey);
  // The destination kept when typing started: '=' and a listed topic, or '~' and one the channel did not list yet.
  const [locked, setLocked] = useDraft(topicDraftKey(draftKey));
  // What the line under the box says is what is sent: one value for both.
  const topic = destination && locked ? locked.slice(1) : defaultTopic;
  const listed = destination?.listed;
  const gone = !!destination && !!locked && (destination.archived || (locked.startsWith('=') && !!listed && !listed.includes(topic)));
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState<PendingFile[]>([]);
  const removedWhileUploading = useRef(new Set<string>());
  const limit = useRateLimit();
  const mentionableAgents = useMemo(() => agentOptions.filter(agent => agent.kind === 'team'), [agentOptions]);
  const candidates = (query: string) => composerCandidates(kind, members, mentionableAgents, ownStaff, query);
  const uploading = pending.some(item => item.status === 'uploading');
  const ready = pending.flatMap(item => item.status === 'ready' && item.record ? [item.record.id] : []);
  const canSend = !sending && !uploading && !gone && (text.trim() !== '' || ready.length > 0);
  // Typing starts: keep where it goes, even if a message then comes in another topic. Sent or emptied: free again.
  useEffect(() => {
    if (!destination || sending) return;
    if (text && !locked) setLocked((listed?.includes(defaultTopic) ? '=' : '~') + defaultTopic);
    else if (!text && locked) setLocked('');
  }, [destination, sending, text, locked, listed, defaultTopic, setLocked]);

  async function submit() {
    const body = text.trim();
    const sendTopic = topic;
    if (!canSend) return;
    if (limit.limited && Date.now() < limit.limited.retryAt) return;
    setSending(true);
    limit.clear();
    let sent = false;
    try {
      sent = await sendDraft(draftKey, text, () => onSend(body, sendTopic, ready));
      if (sent) {
        draftStore.set(topicDraftKey(draftKey), '');
        // Sent files belong to that message now; refused ones stay listed until removed.
        setPending(current => current.filter(item => item.status === 'rejected'));
      }
    } catch (problem) {
      if (!limit.take(problem)) throw problem;
    } finally {
      setSending(false);
      answered(sent ? pending.filter(item => item.status === 'ready') : []);
    }
  }

  const room = dmPersonMaxFiles - pending.filter(item => item.status !== 'rejected').length;
  function attach(chosen: readonly File[], pastes: readonly string[] = []) {
    if (!files) return;
    chosen.forEach((file, index) => {
      const key = `${file.name}:${String(Date.now())}:${String(index)}`;
      const problem = index >= room ? dmTooManyFiles : fileProblem(file);
      setPending(current => [...current, { key, name: file.name, status: problem ? 'rejected' : 'uploading', reason: problem ?? undefined, pasted: pastes[index] }]);
      if (problem) return;
      files.upload(file).then(
        result => {
          if (removedWhileUploading.current.delete(key)) {
            if (result.status === 'ready') void files.discard(result.id).catch(() => undefined);
            return;
          }
          setPending(current => current.map(item => item.key !== key ? item : result.status === 'ready'
            ? { ...item, status: 'ready', record: { id: result.id, name: result.name, mime_type: result.mime_type, size: result.size } }
            : { ...item, status: 'rejected', reason: rejectionText(result) }));
        },
        (failure: unknown) => {
          if (removedWhileUploading.current.delete(key)) return;
          const reason = failure instanceof ApiFailure ? failure.message : '上傳失敗，請再試一次。';
          setPending(current => current.map(item => item.key === key ? { ...item, status: 'rejected', reason } : item));
        });
    });
  }

  /**
   * The paste is typed as before with no room for one more file, with a message on its way that clears them,
   * and in a channel: the Agents mentioned there read the text of a message, not its files.
   */
  function attachPaste(pasted: string) {
    if (kind !== 'dm' || !files || sending || room < 1) return false;
    attachPastes([pasted]);
    return true;
  }

  function attachPastes(pastes: readonly string[]) { attach(pastedFiles(pastes, pending), pastes); }

  function remove(item: PendingFile) {
    // An uploaded file that is not sent is dropped on the server too (best effort; it expires anyway).
    if (files && item.record) void files.discard(item.record.id).catch(() => undefined);
    if (item.status === 'uploading') removedWhileUploading.current.add(item.key);
    setPending(current => current.filter(other => other.key !== item.key));
  }
  const answered = useKeptPastes(draftKey, pending, sending, attachPastes, remove);

  return (
    <form className="composer" aria-label="發送訊息" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {pending.length > 0 && (
        <ul className="pending-files" aria-label="要送出的附檔">
          {pending.map(item => (
            <li key={item.key} className={item.status}>
              📎 {item.name}{' '}
              <small>{item.status === 'uploading' ? '上傳中…' : item.status === 'ready' && item.record ? fileSize(item.record.size) : item.reason}</small>
              {item.pasted !== undefined && (
                <BackToText name={item.name} pasted={item.pasted} typed={text} limit={limits.body} disabled={sending} onBack={back => {
                  remove(item);
                  draftStore.set(draftKey, back);
                }} />
              )}{' '}
              <button type="button" className="link" aria-label={'移除 ' + item.name} onClick={() => { remove(item); }}>移除</button>
            </li>
          ))}
        </ul>
      )}
      <PastedNote files={pending} />
      {files && <FilesAudience seenBy={files.seenBy} files={pending} />}
      <div className="composer-input">
        <RichInput draftKey={draftKey} ariaLabel="訊息" placeholder="按 Enter 送出，打 @ 提及成員"
          maxLength={limits.body} candidates={candidates}
          emptyHint={kind === 'dm' ? '要找私訊外的人，請到頻道 @ 對方' : undefined}
          onEnter={() => { void submit(); }} onMenuOpen={onMenuOpen} onLongPaste={attachPaste} />
      </div>
      <div className="composer-row">
        {files && (
          <label className="attach-button" aria-label="附檔" title="附加檔案（文字、Markdown、PDF、圖片，每個最多 10 MB，一次最多 5 個）">
            <span aria-hidden="true">＋</span>
            <input type="file" multiple aria-label="附加檔案" accept=".txt,.md,.markdown,.pdf,.png,.jpg,.jpeg,.gif,.webp"
              onChange={event => { attach([...(event.currentTarget.files ?? [])]); event.currentTarget.value = ''; }} />
          </label>
        )}
        {destination && (gone
          ? <p className="destination gone" role="alert">這個主題已經不在了，請重新選</p>
          : <p className="destination" title={topic}>送到主題「<strong>{topic}</strong>」</p>)}
        <button className="primary send" type="submit" disabled={!canSend}>送出</button>
      </div>
      {kind === 'channel' && <ChannelThreadNotice text={text} agents={mentionableAgents} ownStaff={ownStaff} />}
      <RateLimitNotice limited={limit.limited} busy={sending} onRetry={() => { void submit(); }} />
    </form>
  );
}

/**
 * Who can open the files of a sent message. A public channel can be read without joining it. While a channel or a direct
 * message is not in the list yet, the wider one is said.
 */
const filesSeenBy = {
  public: '看得到這個公開頻道的人都看得到這些檔案，包括還沒加入的同事',
  private: '頻道裡的人都看得到這些檔案',
  group: '群組裡的人都看得到這些檔案',
  other: '對方看得到這些檔案',
};
type FilesSeenBy = keyof typeof filesSeenBy;

export interface ComposerFiles {
  seenBy: FilesSeenBy;
  upload(file: File): Promise<DmFileUpload>;
  discard(fileId: string): Promise<void>;
}

interface PendingFile {
  key: string;
  name: string;
  status: 'uploading' | 'ready' | 'rejected';
  record?: DmFile | undefined;
  reason?: string | undefined;
  /** The text, when this file was made from a paste. */
  pasted?: string | undefined;
}

/** Said once a file is picked, before it is sent: who will see it. Refused files are not sent, so they need no word. */
export function FilesAudience({ seenBy, files }: { seenBy: FilesSeenBy; files: readonly Pick<PendingFile, 'status'>[] }) {
  if (!files.some(file => file.status !== 'rejected')) return null;
  return <p className="files-audience" role="note">送出後，{filesSeenBy[seenBy]}。</p>;
}

export function FilesExpiredNote({ count }: { count: number | undefined }) {
  return count ? <p className="files-expired" role="note">{dmFilesExpiredLabel}</p> : null;
}

/** Files of a DM message: images show a small preview; every file downloads (the server sends it as an attachment). */
export function DmFiles({ files, url }: { files: readonly DmFile[]; url: (file: DmFile) => string }) {
  return (
    <ul className="dm-files" aria-label="附檔">
      {files.map(file => (
        <li key={file.id}>
          <a href={url(file)} download={file.name}>
            {isImage(file) ? <img src={url(file)} alt={file.name} loading="lazy" /> : <>📎 {file.name}</>}
          </a>
          <small>{isImage(file) ? file.name + ' · ' : ''}{fileSize(file.size)}</small>
        </li>
      ))}
    </ul>
  );
}
