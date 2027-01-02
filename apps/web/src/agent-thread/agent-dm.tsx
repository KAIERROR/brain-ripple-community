import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import type { Channel } from '@brain-ripple/contracts/chat';
import { attachmentRejectionMessages, dmCutNotice, dmDataLevel, dmDefaultAction, dmMaxAttachments, dmRefusalMessages, slashCommands } from '@brain-ripple/contracts/dm';
import type { Attachment, DmLimits, DmThreadMessage } from '@brain-ripple/contracts/dm';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { ActionLimitField } from '../action-limit.tsx';
import { AgentReply } from '../agent-reply/agent-reply.tsx';
import { AgentText } from '../agent-text.tsx';
import { notYetText } from '../ai-device.ts';
import type { Agent, AgentTask, Approval, StaffMessage } from '../agents-api.ts';
import { bridgeOfflineText, DemoBadge, FullResult, hasFullResult, openFullResult, taskStatusName, waitsForFirst } from '../agents-views.tsx';
import { ApiFailure } from '../api.ts';
import { numberFor, renewRefused, sentAs, sentDifferently } from '../sent-once.ts';
import type { Numbered } from '../sent-once.ts';
import {
  allowAppMac, approvalNotice, canDecideApproval, currentMessages, fillNotice, fillRows, fillTitle, hasApprovableDetail, isPaymentApproval,
  typedText,
} from '../cards/card-rules.ts';
import { CardMessage } from '../cards/plain-detail.tsx';
import { specialSteps, StepRows, StepsNotRead, stepsSummary } from '../cards/step-row.tsx';
import { pressedByHuman } from '../human-press.ts';
import { keyNotSentText, looksLikeKey } from '../composer/key-shapes.ts';
import { BackToText, pastedFiles, PastedNote, useKeptPastes } from '../composer/pasted-text.tsx';
import { RichInput } from '../composer/rich-input.tsx';
import { backgroundChannelLevel, PersonalAiNotice } from '../personal-ai-notice.tsx';
import { useFollowEnd } from '../follow-end.ts';
import { draftStore, sameSession, sendDraft, useDraft } from '../mentions.tsx';
import { RateLimitNotice, useRateLimit } from '../rate-limit.tsx';
import type { AgentsState } from '../use-agents.ts';
import { canOfferRemoval, RemovalEntry } from '../work-removal.tsx';
import { httpDmApi } from './dm-api.ts';
import type { DmApi } from './dm-api.ts';
import { AgentAvatar } from '../agent-avatar/agent-avatar.tsx';
import { SentFile } from './sent-file.tsx';
import { ChatHeader, ComposerChip, ComposerMenu, LevelsMenu, SendButton } from './chat-parts.tsx';
import {
  actionWords, afterSent, boxText, ChannelGone, channelUsable, choose, conversationStart, dataWords, dropFiles, emptyBox, filledBox, firstGroup, hasContent,
  holdAll, joinGroup, lastRead, nothingRead, noteTexts, queueStep, queueWords, readBox, readPage, readQueue, readSent, recall, requestOf,
  settingsLine, startedSince, takeOut, withNote, writeBox, writeQueue,
} from './dm-queue.ts';
import type { Note, Outgoing, QueueItem, QueueStep, Recalled, Settings, Skill, ThreadRead } from './dm-queue.ts';
import { InlineDecision, noteWentToCard } from './inline-decision.tsx';
import { LiveReply } from './live-reply.tsx';
import { httpMemoryApi } from './memory-api.ts';
import type { MemoryApi } from './memory-api.ts';
import { RaiseCard } from './raise-card.tsx';
import { pickSkill, slashOutcome } from './slash.ts';
import type { InstalledSkill } from './slash.ts';
import { useTurnReads } from './step-reads.ts';
import type { TurnRead } from './step-reads.ts';
import {
  actionPromise, answeredIn, applyEvent, attachmentProblem, busyScreens, emptyLive, isApprovalWord, offeredActionLevels,
  historyLevels, offeredDataLevels, screenFor, stoppedLine,
} from './thread-model.ts';
import type { Live, LiveStep } from './thread-model.ts';

const timeFormat = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

interface PendingFile {
  key: string;
  name: string;
  status: 'uploading' | 'ready' | 'rejected';
  reason?: string | undefined;
  record?: Attachment | undefined;
  /** The text, when this file was made from a paste. */
  pasted?: string | undefined;
}
/** How much one message to an Agent holds. */
const boxLimit = 8000;
const isPaste = (file: PendingFile) => file.pasted !== undefined;
const pastesOf = (files: readonly PendingFile[]) => files.flatMap(file => file.pasted ?? []);

function message(problem: unknown, fallback: string) {
  return problem instanceof ApiFailure || problem instanceof Error ? problem.message || fallback : fallback;
}

const failedWith = (problem: unknown, ...statuses: number[]) => problem instanceof ApiFailure && statuses.includes(problem.status);
const attachmentLost = (problem: unknown) => message(problem, '') === dmRefusalMessages.attachment_not_ready;
/** Attachments that were uploaded and not sent, as the box lists them. */
const pending = (files: readonly Attachment[]): PendingFile[] =>
  files.map(record => ({ key: record.id, name: record.name, status: 'ready', record }));
/** How long the queue waits before it asks again for something it could not read. */
const readAgainMs = 5000;
/** Whether a time is still to come. */
const isAhead = (at: number) => Date.now() < at;

export function AgentDm({ agents, agent, job, channels, me, subscribe, onSettings }: {
  agents: AgentsState; agent: Agent; channels: readonly Channel[]; me: string;
  /** The Agent's job title, when it says more than the name. */
  job?: string | undefined;
  subscribe: (onEvent: (event: ServerEvent) => void) => () => void;
  onSettings?: () => void;
}) {
  const { api, addStaff, remember, resync, tasks } = agents;
  const [dm] = useState<DmApi>(() => api.dm ?? httpDmApi(api, subscribe));
  const draftKey = 'agent:' + agent.id;
  const [text] = useDraft(draftKey);
  const [limits, setLimits] = useState<DmLimits>();
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  /** The skills are being read for a 「/skill」 message that then goes out. */
  const [reading, setReading] = useState(false);
  /** A retry is on its way. Set at the press, before the screen can show it. */
  const retrying = useRef(false);
  const [stopping, setStopping] = useState(false);
  const limit = useRateLimit();
  const [historyError, setHistoryError] = useState(false);
  const [live, setLive] = useState<ReadonlyMap<string, Live>>(new Map());
  // What was read of this conversation. The ref is for work that goes on after an answer came, before the next render.
  const [read, setRead] = useState(nothingRead);
  const readNow = useRef(nothingRead);
  const addRead = useCallback((add: (read: ThreadRead) => ThreadRead) => {
    readNow.current = add(readNow.current);
    setRead(readNow.current);
  }, []);
  const queueKey = 'agent-queue:' + agent.id;
  const [queueText] = useDraft(queueKey);
  const queue = useMemo(() => readQueue(queueText), [queueText]);
  const setQueue = useCallback((update: (items: readonly QueueItem[]) => readonly QueueItem[]) => {
    draftStore.set(queueKey, writeQueue(update(readQueue(draftStore.get(queueKey)))));
  }, [queueKey]);
  // What is chosen for the next message stays with its text: leaving the conversation loses neither.
  const boxKey = 'agent-settings:' + agent.id;
  const [boxDraft] = useDraft(boxKey);
  const box = useMemo(() => readBox(boxDraft), [boxDraft]);
  const { action, data, channel: channelId, fresh } = box;
  const pick = (change: Partial<Settings>) => { draftStore.set(boxKey, writeBox(choose(readBox(draftStore.get(boxKey)), change))); };
  const [files, setFiles] = useState<PendingFile[]>([]);
  const filesNow = useRef<PendingFile[]>([]);
  const mounted = useRef(false);
  /** Whether the box holds something of another message than the one that had the files `own`. */
  function occupied(own: readonly PendingFile[] = []) {
    const kept = readBox(draftStore.get(boxKey));
    const onlyOwn = mounted.current && filesNow.current.length > 0 && filesNow.current.every(file => own.includes(file));
    return hasContent(draftStore.get(draftKey), { ...kept, attached: kept.attached && !onlyOwn }) || draftStore.hasPastes(draftKey);
  }
  const changeFiles = useCallback((update: (items: PendingFile[]) => PendingFile[]) => {
    const had = filesNow.current;
    filesNow.current = update(had);
    setFiles(filesNow.current);
    const has = filesNow.current;
    // Attached again is what the note asks for; a long paste, which comes back on its own, is not that.
    const again = has.some(file => !isPaste(file)) && had.every(isPaste);
    if (had.length > 0 === has.length > 0 && !again) return;
    const kept = readBox(draftStore.get(boxKey));
    draftStore.set(boxKey, writeBox({ ...kept, attached: has.length > 0, notes: again ? kept.notes.filter(item => item !== 'files') : kept.notes }));
  }, [boxKey]);
  useEffect(() => {
    mounted.current = true;
    // The attachments were in the screen that closed.
    const kept = readBox(draftStore.get(boxKey));
    if (kept.attached && filesNow.current.length === 0) draftStore.set(boxKey, writeBox({ ...kept, attached: false, notes: [...kept.notes, 'files'] }));
    return () => {
      mounted.current = false;
      // A paste is kept with the text (useKeptPastes): only another attachment is missing when the conversation opens again.
      const left = readBox(draftStore.get(boxKey));
      if (left.attached && filesNow.current.every(isPaste)) draftStore.set(boxKey, writeBox({ ...left, attached: false }));
    };
  }, [boxKey]);
  // An emptied box has nothing left to check.
  const filled = hasContent(text, { ...box, attached: files.length > 0 });
  const wasFilled = useRef(false);
  useEffect(() => {
    if (wasFilled.current && !filled) {
      const kept = readBox(draftStore.get(boxKey));
      if (kept.notes.length > 0) draftStore.set(boxKey, writeBox({ ...kept, notes: [] }));
    }
    wasFilled.current = filled;
  }, [boxKey, filled]);
  // Tasks the server said are not there, or not for this person.
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [attempt, setAttempt] = useState(0);
  const later = useRef<ReturnType<typeof setTimeout>>(undefined);
  const tryLater = useCallback(() => {
    clearTimeout(later.current);
    later.current = setTimeout(() => { setAttempt(count => count + 1); }, readAgainMs);
  }, []);
  useEffect(() => () => { clearTimeout(later.current); }, []);
  const [hint, setHint] = useState('');
  const [stoppedHere, setStoppedHere] = useState(new Set<string>());
  // Decided approvals leave the pending list (settle); kept here so the card folds into its answered line.
  const [decided, setDecided] = useState(new Map<string, Approval>());
  const fileInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const joined = channels.filter(channel => channel.my_role !== null && !channel.archived);

  // This DM's history.
  const [historyRead, setHistoryRead] = useState(false);
  useEffect(() => {
    let active = true;
    dm.thread(agent.id).then(page => {
      if (!active) return;
      setHistoryError(false);
      for (const item of page.items) addStaff(item);
      addRead(current => readPage(current, page));
      setHistoryRead(true);
    }, () => { if (active) setHistoryError(true); });
    return () => { active = false; };
  }, [addRead, addStaff, agent.id, dm, resync]);
  // How many notes wait for the owner, on the settings button; the Agent's page says the rest. Only the owner's own Agents
  // are asked, once each time the conversation opens, and the number goes when the Agent changes owner.
  const [memory] = useState<MemoryApi>(() => api.memory ?? httpMemoryApi);
  const ownsMemory = agent.kind !== 'staff' && agent.owner_id === me;
  const [waitingNotes, setWaitingNotes] = useState(0);
  useEffect(() => {
    if (!ownsMemory) return undefined;
    let active = true;
    memory.list(agent.id).then(found => { if (active) setWaitingNotes(found.pending_count); }, () => { /* the Agent's page says why */ });
    return () => { active = false; setWaitingNotes(0); };
  }, [agent.id, memory, ownsMemory]);
  useEffect(() => dm.listen(event => { setLive(current => applyEvent(current, event)); }), [dm]);

  const shown = useMemo(() => agents.staff.filter(item => item.agent_id === agent.id)
    .sort((a, b) => a.created_at.localeCompare(b.created_at)), [agent.id, agents.staff]);
  const currentIds = useMemo(() => currentMessages(shown, read.seen), [read.seen, shown]);
  // My newest message came from another device or tab, and realtime does not say whether it started a new conversation:
  // read the history again. An answer that comes late still counts; without one, no card offers more than this one time.
  const newestMine = shown.filter(item => item.role === 'user').at(-1)?.id;
  const unread = historyRead && !sending && newestMine !== undefined && !read.seen.has(newestMine);
  useEffect(() => {
    if (unread) dm.thread(agent.id).then(page => {
      for (const item of page.items) addStaff(item);
      addRead(current => readPage(current, page));
    }, () => { /* the next message or reconnect reads it */ });
  }, [addRead, addStaff, agent.id, dm, newestMine, unread]);
  useEffect(() => {
    const awaited = queue.flatMap(item => item.state === 'waiting' && item.waits ? [item.waits] : []);
    const missing = [...new Set([...shown.map(item => item.task_id), ...awaited].filter((id): id is string => id !== null && !tasks.has(id)))];
    for (const id of missing.slice(-20)) {
      api.task(id).then(remember, (problem: unknown) => {
        if (failedWith(problem, 403, 404)) setGone(ids => ids.has(id) ? ids : new Set(ids).add(id));
        else if (awaited.length > 0) tryLater();
      });
    }
  }, [api, attempt, queue, remember, resync, shown, tasks, tryLater]);

  // The current turn: the newest task asked in this DM.
  const asked = shown.filter(item => item.role === 'user' && item.task_id);
  const current = asked.length > 0 ? tasks.get(asked[asked.length - 1]?.task_id ?? '') : undefined;
  // `live` holds the work of every Agent: only a new message or this turn's own progress moves the list.
  const progress = current && live.get(current.id);
  const { follow, toEnd } = useFollowEnd(list);
  useEffect(() => { follow(); }, [follow, shown.length, progress]);
  const screen = screenFor(current?.status, shown.length > 0);
  const busy = busyScreens.has(screen);

  const currentId = current?.id;
  const currentStatus = current?.status;
  // Earlier work is read after its message and says above the last words how it went: they stay in view.
  const turnsRead = asked.filter(item => item.task_id && tasks.has(item.task_id)).length;
  useEffect(() => { follow(); }, [follow, turnsRead]);
  useEffect(() => {
    let active = true;
    dm.limits(agent.id).then(found => { if (active) setLimits(found); }, () => { /* the history read reports it */ });
    return () => { active = false; };
  }, [agent.id, currentId, currentStatus, dm, resync]);

  // Realtime is best effort: the steps are also read from the server.
  const turns = useMemo(() => [...new Set(shown.flatMap(item => item.role === 'user' && item.task_id ? [item.task_id] : []))].reverse(), [shown]);
  const { reads, read: readTurn } = useTurnReads({ dm, turns, current: currentId, tasks, live, setLive, resync });
  // The steps of earlier work that still goes on are read above the last words: those stay in view.
  const stepsAbove = turns.reduce((count, id) => {
    const task = tasks.get(id);
    return task && id !== currentId && busyScreens.has(screenFor(task.status, true)) ? count + (live.get(id)?.steps.length ?? 0) : count;
  }, 0);
  useEffect(() => { follow(); }, [follow, stepsAbove]);

  // The queue looks at the tasks its items wait for; it sends only while nothing else of this conversation runs.
  const newest = asked[asked.length - 1]?.task_id;
  const running = asked.some(item => busyScreens.has(screenFor(tasks.get(item.task_id ?? '')?.status, true)))
    || Boolean(newest && !tasks.has(newest) && !gone.has(newest));
  const step = queueStep(queue, { status: id => tasks.get(id)?.status, gone, running });
  const latest = useRef({ shown, step });
  useEffect(() => { latest.current = { shown, step }; });

  const queuedLast = queue.findLast(item => item.state !== 'held');
  /** What a retry has to wait for, as a new message does (`deliver`). undefined: nothing, it goes out now. */
  const waitsFor = busy || queuedLast ? (busy ? currentId : queuedLast?.waits) ?? null : undefined;
  const waitsNow = useRef(waitsFor);
  useEffect(() => { waitsNow.current = waitsFor; });
  const goesAfter = () => waitsNow.current;
  const tasksNow = useRef(tasks);
  useEffect(() => { tasksNow.current = tasks; });

  const effective: DmLimits = limits ?? {
    mode: agent.my_use === 'ask' ? 'ask' : 'assign', my_use: agent.my_use, action_level: dmDefaultAction(agent.my_use),
    max_data_level: 'internal', data_level: 'internal', can_raise: false,
  };
  const onlyAsk = effective.mode === 'ask';
  const uploading = files.some(file => file.status === 'uploading');
  const readyFiles = files.flatMap(file => file.status === 'ready' && file.record ? [file.record] : []);
  const history = fresh ? [] : [
    ...historyLevels(asked.map(item => ({ task_id: item.task_id, context_start: read.seen.get(item.id)?.context_start })),
      tasks, effective.max_data_level),
    ...(limits?.history_data_level ? [limits.history_data_level] : []),
  ];
  const parts = [...readyFiles.map(file => file.data_level), ...(channelId ? [backgroundChannelLevel(channels, channelId)] : []), ...history];
  const autoData = dmDataLevel(effective.max_data_level, parts) ?? effective.data_level;

  // A choice that cannot be made now: shown as it is, never as the automatic one, and not sent.
  const actionLost = (level: Settings['action']) =>
    Boolean(limits && level && !(onlyAsk && level === 'A0') && !offeredActionLevels(effective).includes(level));
  const lostAction = actionLost(action);
  const lostData = Boolean(limits && data && !offeredDataLevels(autoData).includes(data));
  const lostChannel = channelId !== '' && !channelUsable(channels, channelId);

  /** Everything is in `message`; the menus are not read here. A number the server refuses is renewed in place. */
  async function send(message: Outgoing, number: Numbered) {
    if (message.channel && !channelUsable(channels, message.channel)) throw new ChannelGone();
    const result = await dm.send(agent.id, { ...requestOf(message), ...sentAs(number) }).catch((problem: unknown) => {
      renewRefused(number, problem);
      throw problem;
    });
    addStaff(result.message);
    remember(result.task);
    addRead(current => readSent(current, { ...result.message, context_start: result.message.context_start ?? message.fresh }));
    return result;
  }

  /** Puts a message into the box, which has to be free (`occupied`). */
  function fill(back: { text: string; settings: Settings; files: PendingFile[]; notes: readonly Note[]; number?: Numbered | undefined }) {
    draftStore.set(draftKey, back.text);
    if (back.number) draftStore.keepNumber(draftKey, back.number);
    const lost = !mounted.current && !back.files.every(isPaste);
    draftStore.set(boxKey, writeBox(filledBox(back.settings, lost ? [...back.notes, 'files'] : back.notes)));
    if (mounted.current) changeFiles(() => back.files);
    else draftStore.keepPastes(draftKey, pastesOf(back.files));
  }
  function fillFrom(first: QueueItem, group: readonly QueueItem[] = [first]) {
    const joined = joinGroup(first, group);
    // Text without its settings already says that it has to be checked.
    const since = first.fresh || first.after === null || first.notes.includes('restarted') || first.notes.includes('unsure')
      ? null : startedSince(readNow.current, first.after, latest.current.shown);
    fill({ text: joined.text, settings: joined, files: pending(joined.files), notes: [...group.flatMap(item => item.notes), ...(since ? [since] : [])], number: first.number });
  }

  /** What was queued and will not go out on its own: into a free box when it is one message, else held in the list. */
  function leave(left: readonly QueueItem[]): boolean {
    const [first] = left;
    if (!first) return false;
    if (firstGroup(left).length === left.length && mounted.current && !occupied()) {
      const ids = new Set(left.map(item => item.id));
      setQueue(items => items.filter(item => !ids.has(item.id)));
      fillFrom(first, left);
      return true;
    }
    setQueue(holdAll);
    return false;
  }

  const checking = useRef(false);
  async function advance(now: QueueStep) {
    const items = readQueue(draftStore.get(queueKey));
    const waiting = items.filter(item => item.state === 'waiting');
    const group = firstGroup(items);
    const [first] = group;
    if (!first || checking.current) return;
    if (now === 'gone') { setQueue(holdAll); return; }
    if (now === 'stopped') {
      setHint(leave(waiting) ? queueWords.stoppedBack(waiting.length) : queueWords.stoppedKept(waiting.length));
      return;
    }
    if (!first.fresh) {
      // The message goes on with the conversation: read it now, a new one may have started meanwhile.
      checking.current = true;
      let since: ReturnType<typeof startedSince>;
      try {
        const page = await dm.thread(agent.id);
        addRead(current => readPage(current, page));
        since = startedSince(readNow.current, first.after, latest.current.shown);
      } catch (problem) {
        if (!failedWith(problem, 403, 404)) {
          if (failedWith(problem, 401)) agents.report(problem);
          else tryLater();
          return;
        }
        since = 'unsure';
      } finally {
        checking.current = false;
      }
      if (!mounted.current || latest.current.step !== 'send') return;
      if (firstGroup(readQueue(draftStore.get(queueKey)))[0]?.id !== first.id) { setAttempt(count => count + 1); return; }
      const found = since;
      if (found) { setQueue(all => holdAll(withNote(all, first.id, found))); return; }
    }
    await sendGroup(firstGroup(readQueue(draftStore.get(queueKey))));
  }

  async function sendGroup(group: readonly QueueItem[]) {
    const [first] = group;
    if (!first) return;
    const ids = new Set(group.map(item => item.id));
    setQueue(items => items.map(item => ids.has(item.id) ? { ...item, state: 'sending' } : item));
    const outgoing = joinGroup(first, group);
    const number = numberFor(requestOf(outgoing), first.number);
    try {
      const result = await calls.current.send(outgoing, number);
      // Signed out meanwhile: what is in the list now waits for something else.
      if (!readQueue(draftStore.get(queueKey)).some(item => ids.has(item.id))) return;
      setQueue(items => afterSent(items, ids, { task: result.task.id, message: result.message.id, fresh: first.fresh }));
    } catch (problem) {
      if (failedWith(problem, 401)) agents.report(problem);
      // Signed out meanwhile: the list is empty, or someone else's.
      const items = readQueue(draftStore.get(queueKey));
      if (!items.some(item => ids.has(item.id))) return;
      if (problem instanceof ChannelGone) { setQueue(all => holdAll(withNote(all, first.id, 'channel'))); return; }
      const tried = [{ ...first, number }, ...group.slice(1)];
      const kept = attachmentLost(problem) ? tried.map(dropFiles) : tried;
      setQueue(all => all.map(item => kept.find(entry => entry.id === item.id) ?? item));
      const back = leave([...kept, ...items.filter(item => item.state === 'waiting')]);
      if (!failedWith(problem, 401)) setError((back ? queueWords.failedBack : queueWords.failedKept) + message(problem, '請再送一次。'));
    }
  }

  // The functions of the newest render, for work that goes on after a wait.
  const calls = useRef({ advance, send });
  useEffect(() => { calls.current = { advance, send }; });
  useEffect(() => {
    if (step === 'wait') return undefined;
    let active = true;
    void Promise.resolve().then(() => active ? calls.current.advance(step) : undefined);
    return () => { active = false; };
  }, [attempt, queueText, resync, step]);

  function edit(id: string) {
    const items = readQueue(draftStore.get(queueKey));
    const item = items.find(entry => entry.id === id);
    if (!item || item.state === 'sending' || occupied()) return;
    const start = conversationStart(items, id);
    setQueue(all => takeOut(all, id));
    fillFrom(start?.state === 'held' ? { ...item, notes: [...item.notes, 'unstarted'] } : item);
  }

  async function skillName(id: string) {
    try {
      return (await dm.skills?.(agent.id))?.find(skill => skill.id === id)?.name ?? null;
    } catch {
      return null;
    }
  }

  /** What a message was sent with; reads the conversation first when that, or what came after it, is not known yet. */
  async function recalled(item: StaffMessage, task: AgentTask) {
    const known = recall(item, task, readNow.current, latest.current.shown);
    if (readNow.current.seen.has(item.id) && !known.notes.includes('unsure')) return known;
    try {
      const page = await dm.thread(agent.id);
      addRead(current => readPage(current, page));
    } catch { /* the note says that it is not known */ }
    return recall(item, task, readNow.current, latest.current.shown);
  }

  /** Puts a retry into the list, behind the work that goes first. Says why when it cannot wait there. */
  function queueAgain(item: StaffMessage, task: AgentTask, back: Recalled, waits: string | null): Note | null {
    const { body, settings, skill } = back;
    if (skill?.name === null) return 'skill';
    // It would go on with the conversation that is about to start.
    if (!settings.fresh && readQueue(draftStore.get(queueKey)).some(entry => entry.state !== 'held' && entry.fresh)) return 'restarted';
    setQueue(items => [...items, {
      ...settings, id: crypto.randomUUID(), typed: boxText(back), body, files: [], skill, waits, after: item.id,
      state: 'waiting', notes: [], number: numberFor(requestOf({ ...settings, body, files: [], skill }), undefined, task.id),
    }]);
    return null;
  }

  /** The same words, with the same skill and settings and no attachment, wait in the list to be sent, or the Agent works on them. */
  function underWay({ body, settings, skill }: Recalled) {
    const same = (other: Pick<Outgoing, 'body' | 'skill' | 'action' | 'data' | 'channel'>) => other.body === body
      && other.skill?.id === skill?.id
      && other.action === settings.action
      && other.data === settings.data
      && other.channel === settings.channel;
    if (readQueue(draftStore.get(queueKey)).some(entry => entry.state !== 'held' && entry.files.length === 0 && same(entry))) return true;
    const said = latest.current.shown;
    return said.some(item => {
      const work = item.role === 'user' && item.task_id ? tasksNow.current.get(item.task_id) : undefined;
      if (!work || !busyScreens.has(screenFor(work.status, true))) return false;
      const sent = recall(item, work, readNow.current, said);
      return !sent.notes.includes('files') && same({ ...sent.settings, body: sent.body, skill: sent.skill });
    });
  }

  /** One retry at a time, and none while a message is on its way or its skills are being read. */
  async function again(item: StaffMessage, task: AgentTask, direct: boolean) {
    if (!direct) { await bringBack(item, task, false); return; }
    if (retrying.current || sending || reading) return;
    retrying.current = true;
    setSending(true);
    try {
      await bringBack(item, task, true);
    } finally {
      retrying.current = false;
      setSending(false);
    }
  }

  /** `direct`: 重試 and 重新執行 send it again as it was sent, when that is known in full. Otherwise it goes into the box. */
  async function bringBack(item: StaffMessage, task: AgentTask, direct: boolean) {
    setError('');
    const same = sameSession();
    let back = await recalled(item, task);
    if (!same()) return;
    const waits = goesAfter();
    if (direct && back.notes.length === 0) {
      if (waits !== undefined && back.skill) back = { ...back, skill: { ...back.skill, name: await skillName(back.skill.id) } };
      if (!same()) return;
      // Looked at last, after everything was read: the same retry may have come into the list meanwhile.
      if (underWay(back)) return;
      if (waits !== undefined) {
        // Work that ended meanwhile still counts: the list looks at how it ended.
        const why = queueAgain(item, task, back, goesAfter() ?? waits);
        if (!why) return;
        // A skill without its name is said once, and not read a second time.
        back = { ...back, skill: why === 'skill' ? null : back.skill, notes: [why] };
      }
    }
    const refused: Note[] = [];
    if (direct && back.notes.length === 0) {
      try {
        toEnd();
        const outgoing = { ...back.settings, body: back.body, files: [], skill: back.skill };
        await calls.current.send(outgoing, numberFor(requestOf(outgoing), undefined, task.id));
        return;
      } catch (problem) {
        if (!same()) return;
        if (failedWith(problem, 401)) { agents.report(problem); return; }
        const reason = message(problem, '請再試一次。');
        if (problem instanceof ChannelGone) refused.push('channel');
        else if (reason === dmRefusalMessages.data_level_too_high || (reason === dmRefusalMessages.override_raises && !actionLost(back.settings.action))) refused.push('data');
        else setError('重試沒有送出。' + reason);
        // Refused as it is: sending it once more needs a change. Anything else may pass the next time.
        if (!(problem instanceof ChannelGone) && !failedWith(problem, 400) && !sentDifferently(problem)) return;
        // A new conversation may have started while it was on its way.
        back = await recalled(item, task);
        if (!same()) return;
      }
    }
    const notes = [...refused, ...back.notes];
    if (back.skill && !occupied()) {
      const { id } = back.skill;
      const name = await skillName(id);
      if (!same()) return;
      if (name === null) notes.push('skill');
      back = { ...back, skill: { id, name } };
    }
    if (occupied()) { setError(queueWords.occupiedAgain); return; }
    fill({ text: boxText(back), settings: back.settings, files: [], notes });
  }

  async function submit() {
    const typed = text.trim();
    if (!typed || sending || historyError) return;
    setHint('');
    setError('');
    if (looksLikeKey(text)) { setError(keyNotSentText); return; }
    const outcome = slashOutcome(typed, {
      current, busy, statusName: current ? taskStatusName(current, waitsForFirst(agents, current, me)) : '', limits: effective, data: data || autoData,
    });
    if (outcome.kind === 'stop') { draftStore.set(draftKey, ''); await stop(); return; }
    if (outcome.kind === 'hint') {
      setHint(outcome.text);
      if (outcome.clear) draftStore.set(draftKey, '');
      return;
    }
    if (reading) return;
    let going: Promise<void> | undefined;
    if (outcome.kind === 'skill') {
      setReading(true);
      const picked = await ownSkill(outcome.arg);
      if (picked) going = deliver(typed, picked.body, picked.skill);
      setReading(false);
    } else {
      going = deliver(typed, outcome.body, null);
    }
    // The box was cleared of what goes out: the rest is still here.
    answered(files.filter(file => !filesNow.current.some(item => item.key === file.key)));
    await going;
  }

  /** Whether the text or the files are other than when this message was submitted. A long paste added since does not count: it stays listed. */
  function changedSince() {
    const now = filesNow.current.filter(item => !isPaste(item) || files.some(file => file.key === item.key));
    return draftStore.get(draftKey) !== text || now.map(file => file.key).join() !== files.map(file => file.key).join();
  }

  /** The skill a 「/skill」 message names, with the rest of its text. Undefined when the message does not go out; the page says why. */
  async function ownSkill(arg: string): Promise<{ body: string; skill: Skill } | undefined> {
    // Only the asker's own skills installed on this agent; the server checks again (400 otherwise).
    const same = sameSession();
    let installed: InstalledSkill[];
    try {
      installed = dm.skills ? await dm.skills(agent.id) : [];
    } catch (problem) {
      if (same()) setError(message(problem, '讀不到你的技能，這次沒有送出。'));
      return undefined;
    }
    if (!same()) return undefined;
    const picked = pickSkill(arg, installed);
    if (!picked) {
      setHint(installed.length > 0
        ? `「${agent.name}」上沒有叫「${arg}」的技能。裝在它上面的有：${installed.map(skill => skill.name).join('、')}。`
        : `「${agent.name}」上還沒有裝你的技能，到「更多 → 技能庫」安裝後再用 /skill。`);
      return undefined;
    }
    if (changedSince()) {
      setHint('讀技能時，訊息或附檔改過了，這次沒有送出。確認內容後請再送一次。');
      return undefined;
    }
    return { body: picked.body, skill: { id: picked.skill.id, name: picked.skill.name } };
  }

  /** Queues or sends what was typed. The box is cleared before the first wait, or not at all when nothing goes out. */
  async function deliver(typed: string, body: string, skill: Skill | null) {
    const outgoing: QueueItem = {
      action, data, channel: channelId, fresh, id: crypto.randomUUID(), typed, body, files: readyFiles, skill, waits: null,
      after: lastRead(readNow.current, shown), state: 'waiting', notes: [],
    };
    const numberNow = () => numberFor(requestOf(outgoing), draftStore.takeNumber(draftKey));
    const ahead = queue.findLast(item => item.state !== 'held');
    if (busy || ahead) {
      // While the Agent works, Enter queues the text; 「好」 is a queued instruction, never an approval.
      if (uploading) { setError(queueWords.uploading); return; }
      if (files.some(file => file.status === 'rejected')) { setError(queueWords.rejected); return; }
      if (lostAction || lostData) return;
      if (lostChannel) { setError(queueWords.noChannel); return; }
      if (screen === 'A4' && isApprovalWord(body)) setHint('打字回覆不算核准，請用核准卡上的按鈕。');
      setQueue(items => [...items, { ...outgoing, waits: (busy ? current?.id : ahead?.waits) ?? null, number: numberNow() }]);
      clearBox();
      return;
    }
    if (uploading || lostAction || lostData) return;
    if (limit.limited && isAhead(limit.limited.retryAt)) return;
    limit.clear();
    toEnd();
    setSending(true);
    // What is chosen from here on is for the next message.
    const number = numberNow();
    const kept = { text, settings: box, files, notes: box.notes, number };
    let failure: unknown;
    clearBox();
    try {
      await sendDraft(draftKey, text, async () => {
        try {
          await send(outgoing, number);
          return true;
        } catch (problem) {
          failure = problem;
          if (limit.take(problem)) return false;
          if (problem instanceof ApiFailure && problem.status === 401) agents.report(problem);
          else setError(message(problem, '沒有送出，請再試一次。'));
          return false;
        }
      }, () => {
        const lost = attachmentLost(failure);
        const free = !occupied(files);
        if (free) {
          fill(lost ? { ...kept, files: [], notes: files.every(isPaste) ? kept.notes : [...kept.notes, 'files'] } : kept);
        } else {
          const held: QueueItem = { ...outgoing, state: 'held', notes: kept.notes, number };
          setQueue(items => [...items, lost ? dropFiles(held) : held]);
          if (!failedWith(failure, 401)) setError(queueWords.failedNow + message(failure, '請再試一次。'));
        }
        // The text of a paste is still here: it is listed and uploaded again.
        if (lost) draftStore.keepPastes(draftKey, pastesOf(free ? files : files.filter(file => file.status === 'ready')));
      });
    } finally {
      setSending(false);
    }
  }

  function clearBox() {
    draftStore.set(draftKey, '');
    // A paste that does not go with this message is nowhere else: it stays listed until sent, put back or removed.
    changeFiles(items => items.filter(item => isPaste(item) && !files.some(file => file.key === item.key && file.status === 'ready')));
    draftStore.set(boxKey, writeBox({ ...emptyBox, attached: mounted.current && filesNow.current.length > 0 }));
  }

  /** `human`: K-5 for the 停止 button (human-press.ts). `/stop` typed in the box has no click to confirm; it only
   *  stops, and Computer Use never reaches Brain Ripple's own windows (K-5). */
  async function stop(human: Promise<void> = Promise.resolve()) {
    if (!current) return;
    setError('');
    setStopping(true);
    try {
      await human;
      remember(await api.cancelTask(current.id));
      setStoppedHere(ids => new Set(ids).add(current.id));
    } catch (problem) {
      setError(message(problem, '沒有停下來，請再試一次。'));
    } finally {
      setStopping(false);
    }
  }

  function attach(chosen: readonly File[], pastes: readonly string[] = []) {
    for (const [at, file] of chosen.entries()) {
      const key = crypto.randomUUID();
      const problem = attachmentProblem(file);
      const pasted = pastes[at];
      if (problem) {
        changeFiles(items => [...items, { key, name: file.name, status: 'rejected', reason: problem, pasted }]);
        continue;
      }
      changeFiles(items => [...items, { key, name: file.name, status: 'uploading', pasted }]);
      dm.upload(agent.id, file).then(record => {
        changeFiles(items => items.map(item => item.key !== key ? item : record.status === 'ready'
          ? { ...item, status: 'ready', record }
          : { ...item, status: 'rejected', record, reason: attachmentRejectionMessages[record.rejection ?? 'type'] }));
      }, (failure: unknown) => {
        changeFiles(items => items.map(item => item.key === key ? { ...item, status: 'rejected', reason: message(failure, '上傳失敗。') } : item));
      });
    }
  }

  /** A message takes only so many files: the next paste is typed as before. */
  function attachPaste(pasted: string) {
    if (filesNow.current.filter(file => file.status !== 'rejected').length >= dmMaxAttachments) return false;
    attachPastes([pasted]);
    return true;
  }

  function attachPastes(pastes: readonly string[]) { attach(pastedFiles(pastes, filesNow.current), pastes); }
  // Only while the skills are read is a listed paste about to go out: a message on its way has taken its pastes along.
  const answered = useKeptPastes(draftKey, files, reading, attachPastes);

  const dataWord = data && (lostData ? queueWords.unavailableOption(dataWords[data]) : dataWords[data]);
  const limitWords = lostAction && action ? { ...actionWords, [action]: queueWords.unavailableOption(actionWords[action]) } : actionWords;
  // One sentence for each reason: what asks for the same choice is not said twice.
  const channelSaid = error === queueWords.noChannel || box.notes.includes('channel');
  const unavailable = lostAction || (lostData && !box.notes.includes('data')) || (lostChannel && !channelSaid);
  const boxNotes = [...noteTexts(box.notes), ...(unavailable ? [queueWords.unavailable] : [])];
  const placeholder = busy ? '補充指示，按 Enter 排入；Agent 這一輪結束後再交給它' : `對「${agent.name}」說…`;

  return (
    <section className="content chat-view agent-dm" data-screen={screen}>
      <ChatHeader animated agent={agent} name={agent.name} heading={'私訊：' + agent.name} job={job}
        badge={<DemoBadge runtime={agent.runtime} />} waiting={waitingNotes} onSettings={onSettings} />
      <div className="chat-notes">
        {onlyAsk && (
          <p className="notice ask-only" role="note">
            你對這個 Agent 只能提問：它不會替你做任何動作，回答只用你讀得到的資料。
          </p>
        )}
        {historyError && <p role="alert">找不到這則私訊，或你沒有使用權限。</p>}
        {error && <p className="error" role="alert">{error}</p>}
        {hint && <p className="muted" role="status">{hint}</p>}
      </div>
      <ol className="messages staff-messages agent-thread" ref={list} aria-label="Agent 私訊">
        {agents.loaded && shown.length === 0 && !historyError && (
          <li className="empty dm-empty">
            <p>它讀得到的資料，是你和這個 Agent 職位都讀得到的交集（最高到「{dataWords[effective.max_data_level]}」）。</p>
            {agent.capability.examples.length > 0 && (
              <div className="examples" role="group" aria-label="範例">
                {agent.capability.examples.map(example => (
                  <button key={example} type="button" onClick={() => { draftStore.set(draftKey, example); }}>{example}</button>
                ))}
              </div>
            )}
          </li>
        )}
        {!historyError && shown.map(item => (
          <Turn key={item.id} item={item} agent={agent} agents={agents} me={me} dm={dm} live={live} shown={shown}
            canStop={busy && item.task_id === currentId}
            reads={{ of: reads.get(item.task_id ?? ''), isLatest: item.task_id === currentId, read: readTurn }}
            extra={{ ...read.seen.get(item.id), current: currentIds.has(item.id) }} decided={decided} stoppedHere={stoppedHere.has(item.task_id ?? '')}
            onDecided={approval => { setDecided(found => new Map(found).set(approval.id, approval)); }}
            onRetry={(said, task) => { void again(said, task, true); }}
            onCopy={(said, task) => { void again(said, task, false); }} onGrow={follow} />
        ))}
      </ol>
      {queue.length > 0 && (
        <>
          {queue.some(item => item.state === 'held') && <p className="muted">{queueWords.heldHelp}</p>}
          {hasContent(text, box) && <p className="muted">{queueWords.occupied}</p>}
          <ol className="dm-queue" aria-label="排入的指示">
            {queue.map(item => {
              const lines = [settingsLine(item, channels), ...(item.state === 'held' ? [queueWords.held] : []), ...noteTexts(item.notes)].filter(Boolean);
              return (
                <li key={item.id}>
                  <span>{item.typed}{lines.map(line => <small key={line}><br />{line}</small>)}</span>
                  <button type="button" disabled={item.state === 'sending' || hasContent(text, box)} onClick={() => { edit(item.id); }}>編輯</button>
                  <button type="button" disabled={item.state === 'sending'}
                    onClick={() => { setQueue(items => takeOut(items, item.id)); }}>移除</button>
                </li>
              );
            })}
          </ol>
        </>
      )}
      <form className="composer staff-composer dm-composer" aria-label="私訊 Agent" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <PersonalAiNotice level={data || autoData} runtime={agent.runtime} />
        <div className="composer-box">
          {files.length > 0 && (
            <ul className="dm-files" aria-label="附檔">
              {files.map(file => (
                <li key={file.key} className={file.status} data-status={file.status}>
                  <span>{file.name}</span>
                  {file.record && <small>{dataWords[file.record.data_level]}</small>}
                  <small>{{ uploading: '上傳中…', ready: '已上傳', rejected: '不能附' }[file.status]}</small>
                  {file.reason && <small className="reason">{file.reason}</small>}
                  {file.pasted !== undefined && (
                    <BackToText name={file.name} pasted={file.pasted} typed={text} limit={boxLimit} onBack={back => {
                      changeFiles(items => items.filter(entry => entry.key !== file.key));
                      draftStore.set(draftKey, back);
                    }} />
                  )}
                  <button type="button" aria-label={'移除 ' + file.name} onClick={() => { changeFiles(items => items.filter(entry => entry.key !== file.key)); }}>×</button>
                </li>
              ))}
            </ul>
          )}
          {boxNotes.map(line => <p key={line} className="muted" role="status">{line}</p>)}
          <PastedNote files={files}>{text.trim() === '' && '寫一句要 Agent 做什麼，就能送出。'}</PastedNote>
          <RichInput draftKey={draftKey} ariaLabel="給 Agent 的訊息" placeholder={placeholder} maxLength={boxLimit} refuseKeys
            onLongPaste={attachPaste} candidates={() => []} onEnter={() => { void submit(); }} disabled={historyError} />
          {/^\/[^\s/]*$/.test(text.trim()) && (
            <ul className="slash-menu" aria-label="指令">
              {slashCommands.filter(command => command.name.startsWith(text.trim().slice(1).toLowerCase())).map(command => (
                <li key={command.name}>
                  <button type="button" onClick={() => { draftStore.set(draftKey, command.name === 'skill' ? '/skill ' : '/' + command.name); }}>
                    <code>{command.usage}</code> {command.description}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <RateLimitNotice limited={limit.limited} busy={sending} onRetry={() => { void submit(); }} />
          {(fresh || channelId) && (
            <div className="composer-chips">
              {fresh && <ComposerChip removeLabel="取消新對話" onRemove={() => { pick({ fresh: false }); }}>下一則不帶前面的對話</ComposerChip>}
              {channelId && (
                <ComposerChip removeLabel="移除背景" onRemove={() => { pick({ channel: '' }); }}>
                  背景頻道：{lostChannel ? queueWords.hiddenChannel : '# ' + (joined.find(channel => channel.id === channelId)?.name ?? '')}
                </ComposerChip>
              )}
            </div>
          )}
          <div className="composer-tools">
            <ComposerMenu label="加入內容">
              <button type="button" onClick={() => fileInput.current?.click()}>附檔</button>
              <button type="button" aria-pressed={fresh} onClick={() => { pick({ fresh: !fresh }); }}>＋ 新對話</button>
              {/* Typing 「/」 does the same; it only fits an empty box, and what is typed there is never replaced. */}
              <button type="button" disabled={text.trim() !== ''} onClick={() => { draftStore.set(draftKey, '/'); }}>打 / 看指令</button>
              <label>背景頻道
                <select value={channelId} onChange={event => { pick({ channel: event.currentTarget.value }); }}>
                  <option value="">自動（不帶）</option>
                  {lostChannel && <option value={channelId}>{queueWords.hiddenChannel}</option>}
                  {joined.map(channel => <option key={channel.id} value={channel.id}># {channel.name}</option>)}
                </select>
              </label>
            </ComposerMenu>
            <input ref={fileInput} type="file" multiple hidden aria-label="選擇附檔" accept=".txt,.md,.markdown,.pdf,image/*"
              onChange={event => { attach([...(event.currentTarget.files ?? [])]); event.currentTarget.value = ''; }} />
            <LevelsMenu data={data && dataWord} action={action && limitWords[action]} automatic={
              <p className="muted dm-auto">
                自動判斷：資料等級最高到「{dataWords[autoData]}」 · {actionPromise(onlyAsk ? 'ask' : action || effective.action_level)}
              </p>
            }>
              {(!onlyAsk || lostAction) && (
                <ActionLimitField label="動作上限" value={action} applies={onlyAsk ? 'ask' : lostAction ? null : action || effective.action_level}
                  automaticText={`自動（${actionWords[effective.action_level]}）`}
                  options={[...offeredActionLevels(effective), ...(lostAction && action ? [action] : [])]} words={limitWords}
                  onChange={next => { pick({ action: next }); }} />
              )}
              <label>資料等級
                <select value={data} onChange={event => { pick({ data: event.currentTarget.value as DataLevel | '' }); }}>
                  <option value="">自動（{dataWords[autoData]}）</option>
                  {offeredDataLevels(autoData).map(level => <option key={level} value={level}>{dataWords[level]}</option>)}
                  {lostData && <option value={data}>{dataWord}</option>}
                </select>
              </label>
            </LevelsMenu>
            <div className="composer-actions">
              {busy
                ? <>
                  <button type="submit" disabled={lostAction || lostData || !text.trim()}>排入</button>
                  <button type="button" className="danger" disabled={stopping} onClick={event => {
                    const human = pressedByHuman('stop', event);
                    void stop(human);
                  }}>停止</button>
                </>
                : <SendButton disabled={sending || uploading || historyError || lostAction || lostData || !text.trim()} />}
            </div>
          </div>
        </div>
      </form>
    </section>
  );
}

export function Turn({ item, agent, agents, me, dm, live, shown, canStop = false, reads, extra, decided, stoppedHere, onDecided, onRetry, onCopy, onGrow }: {
  /** The composer's 「停止」 is there and stops this turn. */
  canStop?: boolean;
  /** How the steps of this turn were read. `read`: reads them, now. */
  reads?: { of: TurnRead | undefined; isLatest: boolean; read: (taskId: string) => void };
  item: StaffMessage; agent: Agent; agents: AgentsState; me: string; dm: DmApi; live: ReadonlyMap<string, Live>;
  shown: readonly StaffMessage[];
  /** `current`: the message is in the DM's current conversation (card-rules currentMessages). */
  extra: Pick<DmThreadMessage, 'attachments' | 'context_start'> & { current?: boolean } | undefined;
  decided: ReadonlyMap<string, Approval>; stoppedHere: boolean; onDecided: (approval: Approval) => void;
  onRetry: (item: StaffMessage, task: AgentTask) => void; onCopy: (item: StaffMessage, task: AgentTask) => void;
  onGrow: () => void;
}) {
  const place = useRef<HTMLLIElement>(null);
  const task: AgentTask | undefined = item.task_id ? agents.tasks.get(item.task_id) : undefined;
  if (item.role !== 'user') {
    const cut = task && item.body.endsWith(dmCutNotice) && hasFullResult(task, null) ? task : undefined;
    return (
      <li className="message staff-staff" data-id={item.id}>
        <div className="meta"><AgentAvatar agent={agent} /><strong>{agent.name}</strong><time dateTime={item.created_at}>{timeFormat.format(new Date(item.created_at))}</time></div>
        {/* A card's message first: its words are the Agent's, and may end like a reply that was cut. */}
        {item.approval_id ? <CardMessage text={item.body} />
          : cut ? <CutReply body={item.body} task={cut} /> : <AgentReply text={item.body} />}
      </li>
    );
  }
  const removed = task?.output_removed === true;
  const state = task && !removed ? live.get(task.id) ?? emptyLive : emptyLive;
  const answered = task ? answeredIn(task, shown) : false;
  const screen = screenFor(task?.status, true);
  const busy = busyScreens.has(screen);
  const approvals = task && !removed ? [
    ...agents.approvals.filter(approval => approval.task_id === task.id && !decided.has(approval.id)),
    ...[...decided.values()].filter(approval => approval.task_id === task.id),
  ] : [];
  // Only for a card that still waits in this turn: it goes there, and never answers the card.
  const seeCard = (approvalId: string) => approvals.some(approval => approval.id === approvalId && approval.status === 'pending') ? () => {
    const card = place.current?.querySelector<HTMLElement>(`[data-card="${approvalId}"]`);
    card?.scrollIntoView({ block: 'nearest' });
    card?.focus({ preventScroll: true });
    noteWentToCard();
  } : undefined;
  return (
    <>
      {extra?.context_start && <li className="fresh-divider" role="separator">新對話：不帶前面的內容</li>}
      <li className="message staff-user" data-id={item.id}>
        <div className="meta"><strong>我</strong><time dateTime={item.created_at}>{timeFormat.format(new Date(item.created_at))}</time></div>
        <AgentText text={item.body} />
        {extra?.attachments && extra.attachments.length > 0 && (
          <ul className="dm-sent-files" aria-label="這則的附檔">
            {extra.attachments.map(file => (
              <li key={file.id}>
                <SentFile file={file} note={<> <small>{dataWords[file.data_level]}</small></>} />
                {file.status === 'ready' && <RemovalEntry target="attachment" id={file.id} what={file.name} agents={agents} />}
              </li>
            ))}
          </ul>
        )}
      </li>
      {task && (
        <li className="turn" data-task={task.id} data-status={task.status} ref={place}>
          {!removed && <TurnSteps task={task} steps={state.steps} busy={busy} reads={reads} seeCard={seeCard} />}
          {screen === 'A2' && state.steps.length === 0 && !state.text && (
            <p className="muted" role="status">{task.status === 'queued' ? '排隊中…' : '處理中…'}</p>
          )}
          {/* Streamed text until the final message arrives; partial text stays (marked) when stopped. */}
          {state.text && !answered && <LiveReply text={state.text} stopped={screen === 'A6'} onGrow={onGrow} />}
          {approvals.map(approval => <ApprovalInline key={approval.id} approval={approval} agents={agents} me={me} dm={dm}
            appMac={allowAppMac(approval, agent, me, extra?.current === true)} onDecided={onDecided} />)}
          {state.raises.map(raise => <RaiseCard key={raise.id} raise={raise} me={me} dm={dm} />)}
          {removed && !answered && <p className="removed" role="status">{messageRemovedLabel}</p>}
          {screen === 'decide' && (
            <p className="notice" role="status">等你決定：{agent.name} 在首頁的「要你處理」放了一張決定卡，選好後會接著做。</p>
          )}
          {screen === 'held' && (
            <p className="notice" role="status">已保留草稿：工作暫停，內容留著。可以在首頁重新送核准或取消。</p>
          )}
          {screen === 'A5-waiting' && (
            <p className="notice" role="status">
              {task.status !== 'waiting_bridge' ? '等待中：AI 額度暫時用完，恢復後會自動執行。'
                : waitsForFirst(agents, task, me) ? notYetText(canStop) : bridgeOfflineText}
            </p>
          )}
          {screen === 'A5-failed' && (
            <div className="turn-end failed" role="alert">
              <p>{removed ? '沒有完成。' : <>沒有完成：{task.error_message ?? '執行失敗。'}{state.steps.length > 0 && '上面的步驟紀錄還在。'}</>}</p>
              <button type="button" onClick={() => { onRetry(item, task); }}>重試</button>
              <button type="button" onClick={() => { onCopy(item, task); }}>複製原指示</button>
            </div>
          )}
          {screen === 'blocked' && (
            <p className="turn-end blocked" role="alert">政策不允許這項工作：{task.error_message ?? '超出你或這個 Agent 的權限。'}</p>
          )}
          {screen === 'A6' && (
            <div className="turn-end stopped" role="status">
              <p>{stoppedLine(task.status, stoppedHere, state.steps.length > 0 || Boolean(state.text), task.error_kind)}</p>
              <button type="button" onClick={() => { onRetry(item, task); }}>重新執行</button>
            </div>
          )}
          {canOfferRemoval(task) && <RemovalEntry target="output" id={task.id} what={task.handoff.task.title} agents={agents} />}
        </li>
      )}
    </>
  );
}

/** The steps of a turn. Of an older turn that was not read yet only 「步驟」 is there, and opening it reads them. */
function TurnSteps({ task, steps, busy, reads, seeCard }: {
  task: AgentTask; steps: readonly LiveStep[]; busy: boolean;
  reads: { of: TurnRead | undefined; isLatest: boolean; read: (taskId: string) => void } | undefined;
  seeCard: (approvalId: string) => (() => void) | undefined;
}) {
  const found = reads?.of;
  const unread = reads !== undefined && !found && !busy && !reads.isLatest;
  const problem = found?.state === 'failed' || found?.again === true;
  if (steps.length === 0 && !unread && !problem && !found?.opened) return null;
  const counted = specialSteps(steps, task.status);
  // Failed work keeps its steps open so the person sees where it stopped; so do steps that did not end well, or still wait.
  const open = problem || found?.opened === true || (steps.length > 0 && (busy || task.status === 'failed' || counted !== ''));
  const going = busy && (counted === '' || task.status === 'running');
  return (
    <details className="steps" open={open} onToggle={event => { if (event.currentTarget.open && unread) reads.read(task.id); }}>
      <summary>{steps.length === 0 ? '步驟' : going ? '進行中的步驟' : stepsSummary(steps, task.status)}</summary>
      {steps.length > 0 && <StepRows steps={steps} task={task.status} seeCard={seeCard} />}
      {problem ? <StepsNotRead reading={found.state === 'reading'} onRetry={() => { reads?.read(task.id); }} />
        : steps.length === 0 && <p className="muted" role="status">{found?.state === 'ready' ? '這次沒有步驟紀錄。' : '正在讀取步驟…'}</p>}
    </details>
  );
}

export function CutReply({ body, task }: { body: string; task: AgentTask }) {
  return (
    <>
      <AgentReply text={body.slice(0, -dmCutNotice.length)} />
      <p className="dm-cut-notice muted">
        ……內容過長，完整結果請看<button type="button" className="link"
          onClick={event => { openFullResult(event.currentTarget, task.id); }}>工作</button>。
      </p>
      <FullResult task={task} shown={null} />
    </>
  );
}

export function ApprovalInline({ approval, agents, me, dm, appMac = null, onDecided }: {
  approval: Approval; agents: AgentsState; me: string; dm: DmApi;
  /** The Mac that may offer to allow the card's App for the whole conversation (card-rules allowAppMac). */
  appMac?: string | null;
  onDecided: (approval: Approval) => void;
}) {
  const mine = canDecideApproval(approval, me);
  // filling a login says which item, field and site.
  const fill = fillRows(approval);
  return (
    <InlineDecision kind="approval" card={approval} title={fill ? fillTitle : approval.action}
      // Not 「每次」 on a card that may be answered for the whole conversation (cards/allow-tool.tsx, cards/allow-app.tsx).
      caption={fillNotice(approval) ?? (approval.allow_tool_bridge_id === undefined && appMac === null ? '這是 A3 對外動作，每次都要你核准。' : '這是 A3 對外動作，要你核准。')}
      detail={approval.detail} rows={fill ?? undefined}
      expiresAt={approval.expires_at} status={approval.status} canDecide={mine} appMac={appMac}
      cannotReason={approvalNotice(approval, me) ?? undefined}
      typed={typedText(approval)}
      choices={[
        ...(hasApprovableDetail(approval)
          ? [{ value: 'approve' as const, label: '核准這一次', description: '只核准這一個動作' }] : []),
        ...(isPaymentApproval(approval) || approval.kind === 'computer_use'
          ? [] : [{ value: 'keep_draft' as const, label: '保留草稿', description: '工作暫停、內容留著，之後可再送核准或取消' }]),
        { value: 'reject', label: '拒絕', description: '不做這個動作，工作取消' },
      ]}
      onDecide={async (decision, proof, scope) => {
        const result = await dm.decideApproval(approval.id, decision, proof, scope);
        onDecided(result);
        agents.settle(result);
      }} />
  );
}
