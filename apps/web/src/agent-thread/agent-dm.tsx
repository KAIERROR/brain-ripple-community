import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import type { Channel } from '@brain-ripple/contracts/chat';
import { attachmentRejectionMessages, dmCutNotice, dmDataLevel, dmDefaultAction, dmMaxAttachments, slashCommands } from '@brain-ripple/contracts/dm';
import type { Attachment, DmLimits, DmSend, DmThreadMessage } from '@brain-ripple/contracts/dm';
import type { ActionLevel, DataLevel } from '@brain-ripple/contracts/policy';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { ActionLimitField } from '../action-limit.tsx';
import { AgentText } from '../agent-text.tsx';
import type { Agent, AgentTask, Approval, StaffMessage } from '../agents-api.ts';
import { bridgeOfflineText, DemoBadge, FullResult, hasFullResult, openFullResult, taskStatusNames } from '../agents-views.tsx';
import { ApiFailure } from '../api.ts';
import {
  allowAppMac, approvalNotice, canDecideApproval, currentMessages, fillNotice, fillRows, fillTitle, hasApprovableDetail, isPaymentApproval,
} from '../cards/card-rules.ts';
import { pressedByHuman } from '../human-press.ts';
import { keyNotSentText, looksLikeKey } from '../composer/key-shapes.ts';
import { BackToText, pastedFiles, PastedNote, useKeptPastes } from '../composer/pasted-text.tsx';
import { RichInput } from '../composer/rich-input.tsx';
import { backgroundChannelLevel, PersonalAiNotice } from '../personal-ai-notice.tsx';
import { draftStore, sendDraft, useDraft } from '../mentions.tsx';
import { RateLimitNotice, useRateLimit } from '../rate-limit.tsx';
import { shownFileName } from '../removal-words.ts';
import type { AgentsState } from '../use-agents.ts';
import { canOfferRemoval, RemovalEntry } from '../work-removal.tsx';
import { httpDmApi } from './dm-api.ts';
import type { DmApi } from './dm-api.ts';
import { AgentAvatar } from '../agent-avatar/agent-avatar.tsx';
import { ChatHeader, ComposerChip, ComposerMenu, LevelsMenu, SendButton } from './chat-parts.tsx';
import { InlineDecision } from './inline-decision.tsx';
import { httpMemoryApi } from './memory-api.ts';
import type { MemoryApi } from './memory-api.ts';
import { RaiseCard } from './raise-card.tsx';
import { pickSkill, slashOutcome } from './slash.ts';
import type { InstalledSkill, SlashOutcome } from './slash.ts';
import {
  actionPromise, answeredIn, applyCatchUp, applyEvent, attachmentProblem, busyScreens, emptyLive, isApprovalWord, offeredActionLevels,
  historyLevels, offeredDataLevels, queueOutcome, screenFor, stoppedLine,
} from './thread-model.ts';
import type { Live } from './thread-model.ts';

const actionWords: Record<ActionLevel, string> = { A0: 'A0 只回答', A1: 'A1 讀與草稿', A2: 'A2 內部變更', A3: 'A3 對外動作' };
const dataWords: Record<DataLevel, string> = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' };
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

function message(problem: unknown, fallback: string) {
  return problem instanceof ApiFailure || problem instanceof Error ? problem.message || fallback : fallback;
}

// Task ids whose queued instructions were already sent or restored, across remounts of the DM.
const queueHandled = new Set<string>();
function readQueue(text: string): string[] {
  if (!text) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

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
  const [stopping, setStopping] = useState(false);
  const limit = useRateLimit();
  const [historyError, setHistoryError] = useState(false);
  const [live, setLive] = useState<ReadonlyMap<string, Live>>(new Map());
  /** What only the history and a send from here tell about a message; one from another device or tab is not in it yet. */
  const [extras, setExtras] = useState(new Map<string, { attachments?: Attachment[] | undefined; context_start?: boolean | undefined }>());
  const queueKey = 'agent-queue:' + agent.id;
  const [queueText] = useDraft(queueKey);
  const queue = useMemo(() => readQueue(queueText), [queueText]);
  const setQueue = useCallback((update: (items: string[]) => string[]) => {
    const next = update(readQueue(draftStore.get(queueKey)));
    draftStore.set(queueKey, next.length > 0 ? JSON.stringify(next) : '');
  }, [queueKey]);
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [action, setAction] = useState<ActionLevel | ''>('');
  const [data, setData] = useState<DataLevel | ''>('');
  const [channelId, setChannelId] = useState('');
  const [fresh, setFresh] = useState(false);
  const [hint, setHint] = useState('');
  const [stoppedHere, setStoppedHere] = useState(new Set<string>());
  // Decided approvals leave the pending list (settle); kept here so the card folds into its answered line.
  const [decided, setDecided] = useState(new Map<string, Approval>());
  const fileInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const joined = channels.filter(channel => channel.my_role !== null && !channel.archived);

  // This DM's history.
  const [historyRead, setHistoryRead] = useState(false);
  const keepHistory = useCallback((items: readonly DmThreadMessage[]) => {
    const found = new Map<string, { attachments?: Attachment[] | undefined; context_start?: boolean | undefined }>();
    for (const item of items) {
      addStaff(item);
      found.set(item.id, { attachments: item.attachments, context_start: item.context_start });
    }
    setExtras(current => new Map([...current, ...found]));
  }, [addStaff]);
  useEffect(() => {
    let active = true;
    dm.thread(agent.id).then(page => {
      if (!active) return;
      setHistoryError(false);
      keepHistory(page.items);
      setHistoryRead(true);
    }, () => { if (active) setHistoryError(true); });
    return () => { active = false; };
  }, [agent.id, dm, keepHistory, resync]);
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
  const currentIds = useMemo(() => currentMessages(shown, extras), [shown, extras]);
  // My newest message came from another device or tab, and realtime does not say whether it started a new conversation:
  // read the history again. An answer that comes late still counts; without one, no card offers more than this one time.
  const newest = shown.filter(item => item.role === 'user').at(-1)?.id;
  const unread = historyRead && !sending && newest !== undefined && !extras.has(newest);
  useEffect(() => {
    if (unread) dm.thread(agent.id).then(page => { keepHistory(page.items); }, () => { /* the next message or reconnect reads it */ });
  }, [agent.id, dm, keepHistory, newest, unread]);
  useEffect(() => {
    const missing = [...new Set(shown.map(item => item.task_id).filter((id): id is string => id !== null && !tasks.has(id)))];
    for (const id of missing.slice(-20)) api.task(id).then(remember, () => { /* hidden or gone */ });
  }, [api, remember, shown, tasks]);

  // The current turn: the newest task asked in this DM.
  const asked = shown.filter(item => item.role === 'user' && item.task_id);
  const current = asked.length > 0 ? tasks.get(asked[asked.length - 1]?.task_id ?? '') : undefined;
  // `live` holds the work of every Agent: only a new message or this turn's own progress moves the list to its end.
  const progress = current && live.get(current.id);
  useEffect(() => { list.current?.scrollTo({ top: list.current.scrollHeight }); }, [shown.length, progress]);
  const screen = screenFor(current?.status, shown.length > 0);
  const busy = busyScreens.has(screen);

  const currentId = current?.id;
  const currentStatus = current?.status;
  useEffect(() => {
    let active = true;
    dm.limits(agent.id).then(found => { if (active) setLimits(found); }, () => { /* the history read reports it */ });
    return () => { active = false; };
  }, [agent.id, currentId, currentStatus, dm, resync]);

  // Realtime is best effort: after loading or reconnecting, fetch what the open task streamed meanwhile.
  useEffect(() => {
    if (!currentId || !busy) return;
    let active = true;
    dm.events(currentId, 0).then(page => { if (active) setLive(state => applyCatchUp(state, currentId, page.items)); }, () => { /* not the asker or gone */ });
    return () => { active = false; };
  }, [busy, currentId, dm, resync]);

  useEffect(() => {
    if (!current || queue.length === 0 || queueHandled.has(current.id)) return;
    const outcome = queueOutcome(current.status);
    if (outcome === 'keep') return;
    queueHandled.add(current.id);
    const sentItems = queue;
    const joinedText = sentItems.join('\n');
    // Drop what was sent; anything queued meanwhile stays (it comes after, in order).
    const drop = () => { setQueue(items => sentItems.every((item, at) => items[at] === item) ? items.slice(sentItems.length) : items); };
    const restore = () => {
      drop();
      const kept = draftStore.get(draftKey);
      draftStore.set(draftKey, kept && kept !== joinedText ? joinedText + '\n' + kept : joinedText);
    };
    void Promise.resolve().then(async () => {
      if (outcome === 'restore') {
        restore();
        setHint(`停止前排入的 ${String(sentItems.length)} 則指示已放回輸入框，不會自動送出。已做完的動作不會復原。`);
        return;
      }
      try {
        await sendRef.current(joinedText, [], false);
        drop();
      } catch (problem) {
        restore();
        if (problem instanceof ApiFailure && problem.status === 401) agents.report(problem);
        else setError('排入的指示沒有送出，已放回輸入框。' + message(problem, '請再送一次。'));
      }
    });
  }, [agents, current, draftKey, queue, setQueue]);

  const sendRef = useRef(send);
  useEffect(() => { sendRef.current = send; });
  const listed = useRef(files);
  useEffect(() => { listed.current = files; });

  const effective: DmLimits = limits ?? {
    mode: agent.my_use === 'ask' ? 'ask' : 'assign', my_use: agent.my_use, action_level: dmDefaultAction(agent.my_use),
    max_data_level: 'internal', data_level: 'internal', can_raise: false,
  };
  const onlyAsk = effective.mode === 'ask';
  const readyFiles = files.flatMap(file => file.status === 'ready' && file.record ? [file.record] : []);
  const history = fresh ? [] : [
    ...historyLevels(asked.map(item => ({ task_id: item.task_id, context_start: extras.get(item.id)?.context_start })),
      tasks, effective.max_data_level),
    ...(limits?.history_data_level ? [limits.history_data_level] : []),
  ];
  const parts = [...readyFiles.map(file => file.data_level), ...(channelId ? [backgroundChannelLevel(channels, channelId)] : []), ...history];
  const autoData = dmDataLevel(effective.max_data_level, parts) ?? effective.data_level;

  // `own`: typed in the box now. A queued or retried send leaves the box's attachments and 「進階」 choices alone.
  async function send(body: string, attachmentIds: string[], own = true, skillId?: string) {
    const advanced = !own ? {} : {
      ...(action && { action_level: action }), ...(data && { data_level: data }),
      ...(channelId && { context: { message_ids: [], source_ids: [], channel_id: channelId } }),
    };
    const input: DmSend = {
      body, attachment_ids: attachmentIds, conversation: own && fresh ? 'new' : 'continue',
      ...(Object.keys(advanced).length > 0 && { advanced }),
      ...(skillId && { skill_id: skillId }),
    };
    const result = await dm.send(agent.id, input);
    addStaff(result.message);
    remember(result.task);
    setExtras(current => new Map(current).set(result.message.id, {
      attachments: result.message.attachments, context_start: result.message.context_start ?? (own && fresh),
    }));
    // Advanced options apply to this one message only.
    if (!own) return;
    setFresh(false);
    setAction('');
    setData('');
    setChannelId('');
    // A paste that did not go with this message is nowhere else: it stays listed until sent, put back or removed.
    setFiles(items => items.filter(item => item.pasted !== undefined && !attachmentIds.includes(item.record?.id ?? '')));
  }

  async function submit() {
    const typed = text.trim();
    if (!typed || sending || historyError) return;
    setHint('');
    setError('');
    if (looksLikeKey(text)) { setError(keyNotSentText); return; }
    const outcome = slashOutcome(typed, {
      current, busy, statusName: current ? taskStatusNames[current.status] : '', limits: effective, data: data || autoData,
    });
    if (outcome.kind === 'stop') { draftStore.set(draftKey, ''); await stop(); return; }
    if (outcome.kind === 'hint') {
      setHint(outcome.text);
      if (outcome.clear) draftStore.set(draftKey, '');
      return;
    }
    if (reading) return;
    setReading(outcome.kind === 'skill');
    let went: readonly PendingFile[] = [];
    try {
      went = await deliver(outcome);
    } finally {
      setReading(false);
      setSending(false);
      answered(went);
    }
  }

  /** Whether the text or the files are other than when this message was submitted. A long paste added since does not count: it stays listed. */
  function changedSince() {
    const now = listed.current.filter(item => item.pasted === undefined || files.some(file => file.key === item.key));
    return draftStore.get(draftKey) !== text || now.map(file => file.key).join() !== files.map(file => file.key).join();
  }

  /** Sends or queues what was typed. Returns the files that went with it: none when it was not sent. */
  async function deliver(outcome: Exclude<SlashOutcome, { kind: 'stop' | 'hint' }>): Promise<readonly PendingFile[]> {
    let body: string;
    let skillId: string | undefined;
    if (outcome.kind === 'skill') {
      // Only the asker's own skills installed on this agent; the server checks again (400 otherwise).
      let installed: InstalledSkill[];
      try {
        installed = dm.skills ? await dm.skills(agent.id) : [];
      } catch (problem) {
        setError(message(problem, '讀不到你的技能，這次沒有送出。'));
        return [];
      }
      const picked = pickSkill(outcome.arg, installed);
      if (!picked) {
        setHint(installed.length > 0
          ? `「${agent.name}」上沒有叫「${outcome.arg}」的技能。裝在它上面的有：${installed.map(skill => skill.name).join('、')}。`
          : `「${agent.name}」上還沒有裝你的技能，到「更多 → 技能庫」安裝後再用 /skill。`);
        return [];
      }
      if (changedSince()) {
        setHint('讀技能時，訊息或附檔改過了，這次沒有送出。確認內容後請再送一次。');
        return [];
      }
      body = picked.body;
      skillId = picked.skill.id;
    } else {
      body = outcome.body;
    }
    if (busy) {
      // While the Agent works, Enter queues the text; 「好」 is a queued instruction, never an approval.
      if (screen === 'A4' && isApprovalWord(body)) setHint('打字回覆不算核准，請用核准卡上的按鈕。');
      setQueue(items => [...items, body]);
      draftStore.set(draftKey, '');
      return [];
    }
    if (files.some(file => file.status === 'uploading')) return [];
    if (limit.limited && Date.now() < limit.limited.retryAt) return [];
    limit.clear();
    setSending(true);
    const sent = await sendDraft(draftKey, text, async () => {
      try {
        await send(body, readyFiles.map(file => file.id), true, skillId);
        return true;
      } catch (problem) {
        if (limit.take(problem)) return false;
        if (problem instanceof ApiFailure && problem.status === 401) agents.report(problem);
        else setError(message(problem, '沒有送出，請再試一次。'));
        return false;
      }
    });
    return sent ? files.filter(file => file.status === 'ready') : [];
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
        setFiles(items => [...items, { key, name: file.name, status: 'rejected', reason: problem, pasted }]);
        continue;
      }
      setFiles(items => [...items, { key, name: file.name, status: 'uploading', pasted }]);
      dm.upload(agent.id, file).then(record => {
        setFiles(items => items.map(item => item.key !== key ? item : record.status === 'ready'
          ? { ...item, status: 'ready', record }
          : { ...item, status: 'rejected', record, reason: attachmentRejectionMessages[record.rejection ?? 'type'] }));
      }, (failure: unknown) => {
        setFiles(items => items.map(item => item.key === key ? { ...item, status: 'rejected', reason: message(failure, '上傳失敗。') } : item));
      });
    }
  }

  /** A queued instruction takes no files, a message takes only so many, and one on its way clears them: then the paste is typed as before. */
  function attachPaste(pasted: string) {
    if (busy || sending || files.filter(file => file.status !== 'rejected').length >= dmMaxAttachments) return false;
    attachPastes([pasted]);
    return true;
  }

  function attachPastes(pastes: readonly string[]) { attach(pastedFiles(pastes, files), pastes); }
  // A message whose skill is still being read counts as on its way, so that a paste it takes along is not kept as well.
  const answered = useKeptPastes(draftKey, files, sending || reading, attachPastes);

  const uploading = files.some(file => file.status === 'uploading');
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
            extra={{ ...extras.get(item.id), current: currentIds.has(item.id) }} decided={decided} stoppedHere={stoppedHere.has(item.task_id ?? '')}
            onDecided={approval => { setDecided(found => new Map(found).set(approval.id, approval)); }}
            onRetry={body => {
              setError('');
              send(body, [], false).catch((problem: unknown) => {
                if (problem instanceof ApiFailure && problem.status === 401) agents.report(problem);
                else setError('重試沒有送出。' + message(problem, '請再試一次。'));
              });
            }}
            onCopy={body => { draftStore.set(draftKey, body); }} />
        ))}
      </ol>
      {queue.length > 0 && (
        <ol className="dm-queue" aria-label="排入的指示">
          {queue.map((item, index) => (
            <li key={String(index) + item}>
              <span>{item}</span>
              <button type="button" onClick={() => {
                setQueue(items => items.filter((_, at) => at !== index));
                draftStore.set(draftKey, item);
              }}>編輯</button>
              <button type="button" onClick={() => { setQueue(items => items.filter((_, at) => at !== index)); }}>移除</button>
            </li>
          ))}
        </ol>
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
                    <BackToText name={file.name} pasted={file.pasted} typed={text} limit={boxLimit} disabled={sending} onBack={back => {
                      setFiles(items => items.filter(entry => entry.key !== file.key));
                      draftStore.set(draftKey, back);
                    }} />
                  )}
                  <button type="button" aria-label={'移除 ' + file.name} onClick={() => { setFiles(items => items.filter(entry => entry.key !== file.key)); }}>×</button>
                </li>
              ))}
            </ul>
          )}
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
              {fresh && <ComposerChip removeLabel="取消新對話" onRemove={() => { setFresh(false); }}>下一則不帶前面的對話</ComposerChip>}
              {channelId && (
                <ComposerChip removeLabel="移除背景" onRemove={() => { setChannelId(''); }}>
                  背景頻道：# {joined.find(channel => channel.id === channelId)?.name ?? '看不到的頻道'}
                </ComposerChip>
              )}
            </div>
          )}
          <div className="composer-tools">
            <ComposerMenu label="加入內容">
              <button type="button" onClick={() => fileInput.current?.click()}>附檔</button>
              <button type="button" aria-pressed={fresh} onClick={() => { setFresh(value => !value); }}>＋ 新對話</button>
              {/* Typing 「/」 does the same; it only fits an empty box, and what is typed there is never replaced. */}
              <button type="button" disabled={text.trim() !== ''} onClick={() => { draftStore.set(draftKey, '/'); }}>打 / 看指令</button>
              <label>背景頻道
                <select value={channelId} onChange={event => { setChannelId(event.currentTarget.value); }}>
                  <option value="">自動（不帶）</option>
                  {joined.map(channel => <option key={channel.id} value={channel.id}># {channel.name}</option>)}
                </select>
              </label>
            </ComposerMenu>
            <input ref={fileInput} type="file" multiple hidden aria-label="選擇附檔" accept=".txt,.md,.markdown,.pdf,image/*"
              onChange={event => { attach([...(event.currentTarget.files ?? [])]); event.currentTarget.value = ''; }} />
            <LevelsMenu data={data && dataWords[data]} action={action && actionWords[action]} automatic={
              <p className="muted dm-auto">
                自動判斷：資料等級最高到「{dataWords[autoData]}」 · {actionPromise(onlyAsk ? 'ask' : action || effective.action_level)}
              </p>
            }>
              {!onlyAsk && (
                <ActionLimitField label="動作上限" value={action} automatic={effective.action_level} automaticText={`自動（${actionWords[effective.action_level]}）`}
                  options={offeredActionLevels(effective)} words={actionWords} onChange={setAction} />
              )}
              <label>資料等級
                <select value={data} onChange={event => { setData(event.currentTarget.value as DataLevel | ''); }}>
                  <option value="">自動（{dataWords[autoData]}）</option>
                  {offeredDataLevels(autoData).map(level => <option key={level} value={level}>{dataWords[level]}</option>)}
                </select>
              </label>
            </LevelsMenu>
            <div className="composer-actions">
              {busy
                ? <>
                  <button type="submit" disabled={!text.trim()}>排入</button>
                  <button type="button" className="danger" disabled={stopping} onClick={event => {
                    const human = pressedByHuman('stop', event);
                    void stop(human);
                  }}>停止</button>
                </>
                : <SendButton disabled={sending || uploading || historyError || !text.trim()} />}
            </div>
          </div>
        </div>
      </form>
    </section>
  );
}

export function Turn({ item, agent, agents, me, dm, live, shown, extra, decided, stoppedHere, onDecided, onRetry, onCopy }: {
  item: StaffMessage; agent: Agent; agents: AgentsState; me: string; dm: DmApi; live: ReadonlyMap<string, Live>;
  shown: readonly StaffMessage[];
  /** `current`: the message is in the DM's current conversation (card-rules currentMessages). */
  extra: { attachments?: Attachment[] | undefined; context_start?: boolean | undefined; current?: boolean } | undefined;
  decided: ReadonlyMap<string, Approval>; stoppedHere: boolean; onDecided: (approval: Approval) => void;
  onRetry: (body: string) => void; onCopy: (body: string) => void;
}) {
  const task: AgentTask | undefined = item.task_id ? agents.tasks.get(item.task_id) : undefined;
  if (item.role !== 'user') {
    const cut = task && item.body.endsWith(dmCutNotice) && hasFullResult(task, null) ? task : undefined;
    return (
      <li className="message staff-staff" data-id={item.id}>
        <div className="meta"><AgentAvatar agent={agent} /><strong>{agent.name}</strong><time dateTime={item.created_at}>{timeFormat.format(new Date(item.created_at))}</time></div>
        {cut ? <CutReply body={item.body} task={cut} /> : <AgentText text={item.body} />}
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
  // Failed work keeps its steps open so the person sees where it stopped.
  const stepsOpen = busy || screen === 'A5-failed';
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
                📎 {shownFileName(file)} <small>{dataWords[file.data_level]}</small>
                {file.status === 'ready' && <RemovalEntry target="attachment" id={file.id} what={file.name} agents={agents} />}
              </li>
            ))}
          </ul>
        )}
      </li>
      {task && (
        <li className="turn" data-task={task.id} data-status={task.status}>
          {state.steps.length > 0 && (
            <details className="steps" open={stepsOpen}>
              <summary>{busy ? '進行中的步驟' : `${String(state.steps.length)} 個步驟`}</summary>
              <ol aria-label="步驟">
                {state.steps.map((step, index) => {
                  const last = index === state.steps.length - 1;
                  const mark = last && busy ? 'running' : last && screen === 'A5-failed' ? 'failed' : 'done';
                  return (
                    <li key={step.seq} className={'step ' + mark}>
                      <span className="step-mark" aria-hidden="true">{{ running: '…', done: '✓', failed: '✕' }[mark]}</span>
                      {step.label}
                    </li>
                  );
                })}
              </ol>
            </details>
          )}
          {screen === 'A2' && state.steps.length === 0 && !state.text && (
            <p className="muted" role="status">{task.status === 'queued' ? '排隊中…' : '處理中…'}</p>
          )}
          {/* Streamed text until the final message arrives; partial text stays (marked) when stopped. */}
          {state.text && !answered && (
            <div className={'stream' + (screen === 'A6' ? ' partial' : '')} aria-live="polite">
              {screen === 'A6' && <small>停止前的內容，可能不完整：</small>}
              <AgentText text={state.text} />
            </div>
          )}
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
              {task.status === 'waiting_bridge' ? bridgeOfflineText : '等待中：AI 額度暫時用完，恢復後會自動執行。'}
            </p>
          )}
          {screen === 'A5-failed' && (
            <div className="turn-end failed" role="alert">
              <p>{removed ? '沒有完成。' : <>沒有完成：{task.error_message ?? '執行失敗。'}上面已完成的步驟保留。</>}</p>
              <button type="button" onClick={() => { onRetry(item.body); }}>重試</button>
              <button type="button" onClick={() => { onCopy(item.body); }}>複製原指示</button>
            </div>
          )}
          {screen === 'blocked' && (
            <p className="turn-end blocked" role="alert">政策不允許這項工作：{task.error_message ?? '超出你或這個 Agent 的權限。'}</p>
          )}
          {screen === 'A6' && (
            <div className="turn-end stopped" role="status">
              <p>{stoppedLine(task.status, stoppedHere, state.steps.length > 0 || Boolean(state.text))}</p>
              <button type="button" onClick={() => { onRetry(item.body); }}>重新執行</button>
            </div>
          )}
          {canOfferRemoval(task) && <RemovalEntry target="output" id={task.id} what={task.handoff.task.title} agents={agents} />}
        </li>
      )}
    </>
  );
}

export function CutReply({ body, task }: { body: string; task: AgentTask }) {
  return (
    <>
      <AgentText text={body.slice(0, -dmCutNotice.length)} />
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
