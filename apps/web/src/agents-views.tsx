import { AgentA2aSettings, showsA2aSettings } from './agent-a2a-settings.tsx';
import { aiDevice, macNoAiText, notYetStatus, notYetText, settingsWords } from './ai-device.ts';
import { AiSettings } from './ai-settings.tsx';
import { BuiltInBridgeRefused, BuiltInBridgeStatus, pairThisComputer } from './desktop-settings.tsx';
import { DesktopMismatch } from './desktop-ipc.tsx';
import { DriveSettings } from './drive-settings.tsx';
import { ThisMacSettings } from './this-mac/this-mac.tsx';
import { KbUnansweredSettings } from './kb-unanswered.tsx';
import { AiExcludeSettingsSection } from './ai-exclude-settings.tsx';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';
import type { TaskStatus, taskErrorKind } from '@brain-ripple/contracts/a2a';
import type { AgentAvatar as AvatarCode, AgentKind, FallbackModel, ReasoningEffort, UseGrant } from '@brain-ripple/contracts/agents';
import type { Tier } from '@brain-ripple/contracts/members';
import { tierLabel, visibleTiers } from './members-api.ts';
import type { TierSettings } from './members-api.ts';
import { dmDeletedLabels } from '@brain-ripple/contracts/chat';
import type { Channel } from '@brain-ripple/contracts/chat';
import { actionLevel, actionLevelRank, dataLevel, dataLevelRank, defaultDataLevel } from '@brain-ripple/contracts/policy';
import { dmDefaultAction } from '@brain-ripple/contracts/dm';
import type { ActionLevel, DataLevel, UseLevel } from '@brain-ripple/contracts/policy';
import type { z } from 'zod';

import { ApiFailure } from './api.ts';
import { ActionLimitField } from './action-limit.tsx';
import { ChangeDraftItems, ChangeDraftNotice, useChangeDrafts } from './change-drafts.tsx';
import type { ChangeDraftsApi } from './change-drafts-api.ts';
import { HumanPressRefused, approveOf, pressedByHuman, signedByHuman, useProofNeededCheck } from './human-press.ts';
import type { SignedScope } from './human-press.ts';
import { matchAgents, mentionUse } from './agent-mentions.ts';
import { PersonalAiNotice, requestLevel, taskLevel, taskPersonalAiText } from './personal-ai-notice.tsx';
import { staffJob, staffName } from './agent-name.ts';
import { AgentReply } from './agent-reply/agent-reply.tsx';
import { AgentText } from './agent-text.tsx';
import { AgentWorkGroups } from './agent-work-groups.tsx';
import { TakeoverNote } from './takeover-note.tsx';
import { AllowTool } from './cards/allow-tool.tsx';
import { approvalNotice, canCancelApprovalTask, canDecideApproval, fillNotice, fillRows, fillTitle, hasApprovableDetail, stepNow, typedText } from './cards/card-rules.ts';
import { CardMessage, PlainDetail } from './cards/plain-detail.tsx';
import { TaskSteps } from './cards/task-progress.tsx';
import type { Inbox } from './cards/use-inbox.ts';
import { WorkRow } from './cards/work-row.tsx';
import { TaskTimes } from './cards/task-times.tsx';
import type {
  Agent, AgentDetail, AgentGroup, AgentTask, AgentTemplate, Approval, Bridge, StaffMessage,
} from './agents-api.ts';
import { keyNotSentText, looksLikeKey } from './composer/key-shapes.ts';
import { RichInput } from './composer/rich-input.tsx';
import type { MentionCandidate } from './composer/rich-input.tsx';
import { useFollowEnd } from './follow-end.ts';
import { draftStore, sendNumbered, useDraft } from './mentions.tsx';
import { RateLimitNotice, useRateLimit } from './rate-limit.tsx';
import { cancelAll, cancelOne, groupByRequest, isAsker, parseSummary, requestOrder } from './request-groups.ts';
import type { StaffSummary } from './request-groups.ts';
import { DigestView, NoticeView } from './notices.tsx';
import { httpDmApi } from './agent-thread/dm-api.ts';
import type { DmApi } from './agent-thread/dm-api.ts';
import { AgentMemory, MemoryDenied } from './agent-thread/agent-memory.tsx';
import { ChatHeader, ComposerChip, ComposerMenu, LevelsMenu, SendButton } from './agent-thread/chat-parts.tsx';
import { httpMemoryApi } from './agent-thread/memory-api.ts';
import type { MemoryApi } from './agent-thread/memory-api.ts';
import { RaiseCard } from './agent-thread/raise-card.tsx';
import { mergeRaises } from './agent-thread/thread-model.ts';
import type { LevelRaise } from '@brain-ripple/contracts/dm';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import type { Route } from './route.ts';
import { StaffStart, useStaffStart } from './staff-start.tsx';
import type { StartFacts } from './staff-start.tsx';
import type { AgentsState } from './use-agents.ts';
import type { S5aApi } from './s5a-api.ts';
import { isOpen } from './use-agents.ts';
import { canOfferRemoval, RemovalEntry } from './work-removal.tsx';
import { AgentModelSettings, fallbackProblem, ModelFallbackFields } from './agent-model-settings.tsx';
import { AgentAvatar } from './agent-avatar/agent-avatar.tsx';
import type { AvatarAgent } from './agent-avatar/agent-avatar.tsx';
import { AgentAvatarSettings, AvatarPicker } from './agent-avatar/avatar-picker.tsx';
import { AgentTitleField, AgentTitleSettings, titleProblem, titleValue } from './agent-title.tsx';
import { TaskTimelinePanel } from './task-timeline.tsx';
import type { TimelineApi, TimelineNames } from './task-timeline.tsx';

export const taskStatusNames: Record<TaskStatus, string> = {
  queued: '排隊中', waiting_bridge: '等待中', waiting_quota: '等額度', running: '執行中', awaiting_approval: '等待核准',
  blocked_policy: '被政策擋下', succeeded: '完成', failed: '失敗', cancelled: '已取消', stopped: '已停止',
  awaiting_decision: '等你決定', on_hold: '保留草稿',
};
export const useLevelNames: Record<UseLevel, string> = { ask: '只能提問', assign: '可以交辦', approve: '可以核准' };
const agentStatusNames: Record<Agent['status'], string> = { idle: '閒置', busy: '忙碌', waiting: '等待中', stopped: '已停止' };
const actionNames: Record<ActionLevel, string> = { A0: 'A0 提問', A1: 'A1 草稿', A2: 'A2 內部變更', A3: 'A3 對外或不可逆' };
const dataNames: Record<DataLevel, string> = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' };
const timeFormat = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function failure(problem: unknown) {
  return problem instanceof ApiFailure || problem instanceof HumanPressRefused
    || problem instanceof BuiltInBridgeRefused || problem instanceof DesktopMismatch
    ? problem.message : '目前無法完成，請稍後再試。';
}

export function useRun(agents: Pick<AgentsState, 'report'>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (problem) {
      if (problem instanceof ApiFailure && problem.status === 401) agents.report(problem);
      else setError(failure(problem));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

// ---- Cards -----------------------------------------------------------------

// Reasons a task ended without a result. Kinds with a fixed meaning are told in plain words rather than the
// executor's message, which may name a hand-off target the asker cannot see.
export const taskErrorNames: Record<z.infer<typeof taskErrorKind>, string> = {
  quota: 'AI 帳號用量已達上限', auth: 'AI 帳號登入失效', missing: '找不到需要的檔案或資料',
  unsupported: '這台電腦的 AI 帳號不支援這項工作', blocked: '被執行環境擋下', other: '執行時發生錯誤',
  permission: '交接對象找不到或你沒有使用權限', hop_limit: '交接超過 3 層的上限',
  data_policy: '資料等級不允許這個 AI 帳號處理', rejected: '核准被拒或已取消', timeout: '執行逾時',
  loop: '交接回到這條鏈上已經出現過的 Agent，為避免繞圈而停止',
  fanout_limit: '超過一次交辦的數量上限（同一層最多 5 個、同一則請求最多 15 個）',
  staff_plan_fallback: '幕僚改用基本規則處理',
  auto_speak_off: '這個頻道沒有開放 Agent 自動發言', guest_present: '頻道裡有訪客，Agent 不能在這裡發言',
  not_accepting: '對方設定不接受別人 Agent 的提問', agent_paused: '這個 Agent 已被暫停',
  daily_limit: '已達今天 Agent 發言的上限', hourly_limit: '已達這一小時 Agent 發言的上限',
  thread_limit: '這段對話已達來回次數上限', reply_closed: '這則訊息不需要回覆',
  reply_depth: 'Agent 之間最多來回 3 次', not_usable: '你沒有使用這個 Agent 的權限',
};
const quietErrors = new Set<string>(['permission', 'hop_limit', 'loop', 'fanout_limit', 'rejected', 'timeout', 'data_policy']);

function errorText(task: AgentTask, fallback: string) {
  const kind = task.error_kind;
  if (kind && quietErrors.has(kind)) return taskErrorNames[kind];
  return task.error_message ?? (kind ? taskErrorNames[kind] : fallback);
}

export function taskReason(task: AgentTask): string {
  if (task.status === 'waiting_quota') return '本機 AI 額度用完，稍後會自動重試。';
  if (task.status === 'waiting_bridge') return bridgeOfflineText;
  if (task.status === 'blocked_policy') return '被政策擋下：' + errorText(task, '這項工作不符合資料或帳號政策。');
  if (task.status === 'failed') return '失敗：' + errorText(task, '執行時發生錯誤。');
  if (task.status === 'awaiting_approval') return '等待你核准 A3 動作。';
  return '';
}

/** 實際模型 cell: the model once the Bridge reports it, otherwise where the task stands. */
export function modelLabel(task: Pick<AgentTask, 'status' | 'executor' | 'hidden'>): string {
  if (task.executor.model_used) return task.executor.model_used;
  if (task.status === 'running' || task.status === 'awaiting_approval') return '執行中';
  if (task.status === 'queued' || task.status === 'waiting_bridge' || task.status === 'waiting_quota') return '尚未開始';
  return task.hidden ? '—' : '未執行';
}

/** The state of a task. `unpaired`: it is my own and I have no computer connected (waitsForFirst). */
export const taskStatusName = (task: Pick<AgentTask, 'status'>, unpaired: boolean) =>
  unpaired && task.status === 'waiting_bridge' ? notYetStatus : taskStatusNames[task.status];

export const bridgeOfflineText = '等待中：你的電腦沒有連線，連上後會繼續。工作照常等待，不會取消。';

/** Said of running work that may control the asker's computer. The record tells that it may, not that it does. */
export const computerText = '可以操作你的電腦';
export const mayUseComputer = (task: AgentTask) => isOpen(task) && task.computer_use_possible === true;

/**
 * One task on one line, with 停止 on it while it runs; opening it shows where it came from, the model, the level and the
 * full result. The step it is on, a failure, a wait and text that was left out show without opening anything.
 */
export function TaskCard({ task, agentName, agent, onCancel, busy, timeline, agents, unpaired = false }: {
  task: AgentTask; agentName: string; busy?: boolean;
  /** The work is my own and I have no computer connected (waitsForFirst). */
  unpaired?: boolean;
  /** For the picture; left out when I cannot see the Agent. */
  agent?: AvatarAgent | undefined;
  onCancel?: ((human: Promise<void>) => void) | undefined;
  timeline?: { api: TimelineApi; version: string; names: TimelineNames } | undefined;
  agents?: Pick<AgentsState, 'api' | 'tier'>;
}) {
  const executor = task.executor;
  const where = executor.runtime === 'bridge' ? '你的電腦' : '雲端（示範用）';
  const reason = unpaired && task.status === 'waiting_bridge' ? notYetText(onCancel !== undefined) : taskReason(task);
  const entry = task.handoff.entry?.kind === 'channel' ? '頻道' : task.handoff.entry?.kind === 'agent_dm' ? '私訊'
    : task.handoff.entry?.kind === 'dispatch' ? '派工' : '幕僚';
  const personalAi = taskPersonalAiText(task);
  const step = stepNow(task);
  return (
    <article className={'task-card status-' + task.status} aria-label={'工作：' + task.handoff.task.title} data-task={task.id}>
      <WorkRow icon={agent && <AgentAvatar agent={agent} size="md" />} title={task.handoff.task.title} meta={<>
        {task.handoff.parent_task_id && <span className="muted">↳ 交接 · </span>}{agentName}・
        <span className="task-status" data-status={task.status}>{taskStatusName(task, unpaired)}</span>
      </>} time={<TaskTimes task={task} />} note={step && <><span className="muted">目前進度：</span>{step}</>}>
        <dl>
          <div><dt>來源</dt><dd>{entry}</dd></div>
          <div><dt>執行者</dt><dd>{where}</dd></div>
          <div><dt>實際模型</dt><dd>{modelLabel(task)}</dd></div>
          <div><dt>等級</dt><dd>{task.handoff.action_level} · {dataNames[taskLevel(task)]}</dd></div>
        </dl>
        {personalAi && <p className="notice personal-ai" role="note">{personalAi}</p>}
        <FullResult task={task} shown={task.summary} />
        <TaskSteps task={task} />
        {timeline && <TaskTimelinePanel api={timeline.api} taskId={task.id} version={timeline.version} names={timeline.names} />}
      </WorkRow>
      {onCancel && isOpen(task) && <button className="task-stop" aria-label={'停止工作：' + task.handoff.task.title} disabled={busy} onClick={event => {
        const human = pressedByHuman('stop', event);
        onCancel(human);
      }}>停止</button>}
      {mayUseComputer(task) && <p className="task-computer">{computerText}</p>}
      {reason && <p className="task-reason" role="status">{reason}</p>}
      <TakeoverNote task={task} />
      {task.summary && <AgentText text={task.summary} className="task-summary" />}
      {task.context_deleted && <p className="task-context-deleted" role="note">{dmDeletedLabels.taskContext}</p>}
      {task.context_note && <p className="task-context-note" role="note">{task.context_note}</p>}
      {agents && canOfferRemoval(task) && <RemovalEntry target="output" id={task.id} what={task.handoff.task.title} agents={agents} />}
    </article>
  );
}

export function hasFullResult(task: Pick<AgentTask, 'result'>, shown: string | null | undefined): boolean {
  // Older records and fixtures may leave the field out.
  const result = task.result as string | null | undefined;
  return typeof result === 'string' && result.length > (shown?.length ?? 0);
}

/**
 * 「看完整結果」 shows the result like any reply (AgentReply lays out its Markdown, never its HTML), and only once it is
 * opened. The guarantee that nobody else's work shows up lives on the server (the task API and maskTask's result: null).
 * The null check here only decides what to draw.
 */
export function FullResult({ task, shown }: { task: AgentTask; shown: string | null | undefined }) {
  const [open, setOpen] = useState(false);
  if (!hasFullResult(task, shown) || task.result === null) return null;
  return (
    <details className="task-full-result" data-full-result={task.id} onToggle={event => { setOpen(event.currentTarget.open); }}>
      <summary>看完整結果</summary>
      {open && <AgentReply text={task.result} className="task-result" />}
    </details>
  );
}

/** Opens the 「看完整結果」 next to `from` (same message or card) and moves there. */
export function openFullResult(from: Element, taskId: string) {
  const box = from.closest('li, article')?.querySelector(`details[data-full-result="${CSS.escape(taskId)}"]`);
  if (!(box instanceof HTMLDetailsElement)) return;
  box.open = true;
  box.scrollIntoView({ block: 'nearest' });
  box.querySelector('summary')?.focus();
}

export function approvalButtons(approval: Pick<Approval, 'status' | 'expires_at'>, canDecide: boolean, busy: boolean, now = Date.now()) {
  const open = approval.status === 'pending' && Date.parse(approval.expires_at) > now;
  return { enabled: open && canDecide && !busy, open };
}

const approvalStatusNames: Record<Approval['status'], string> = {
  pending: '待決定', approved: '已核准', rejected: '已拒絕', expired: '已過期', stopped: '已停止', kept: '已保留草稿',
  resubmitted: '已重新送出',
};

export function ApprovalCard({ approval, agentName, me, busy, onDecide, onCancel }: {
  approval: Approval; agentName: string; me: string; busy: boolean;
  onDecide: (decision: 'approve' | 'reject', human: Promise<string | undefined>, scope?: SignedScope) => void;
  /** Cancel the task (the asker's, once its Agent is hidden from them); `human` as above. */
  onCancel?: (human: Promise<void>) => void;
}) {
  const canDecide = canDecideApproval(approval, me);
  const { enabled, open } = approvalButtons(approval, canDecide, busy);
  useProofNeededCheck(open && canDecide);
  const notice = approvalNotice(approval, me);
  const fill = fillRows(approval);
  const cancel = open && !canDecide && canCancelApprovalTask(approval, me) && onCancel;
  return (
    <article className="approval-card" aria-label={'核准卡：' + (fill ? fillTitle : approval.action)} data-approval={approval.id}>
      <header><strong>需要核准</strong><span>{open ? '待決定' : approvalStatusNames[approval.status]}</span></header>
      <dl>
        <div><dt>Agent</dt><dd>{agentName}</dd></div>
        <div><dt>要做的事</dt><dd>{fill ? fillTitle : approval.action}</dd></div>
        {fill ? fill.map(row => <div key={row.label}><dt>{row.label}</dt><dd><bdi>{row.value}</bdi></dd></div>)
          : <div><dt>細節</dt><dd><PlainDetail text={approval.detail} typed={typedText(approval)} /></dd></div>}
        <div><dt>到期</dt><dd><time dateTime={approval.expires_at}>{timeFormat.format(new Date(approval.expires_at))}</time></dd></div>
      </dl>
      {notice && open && <p className="muted">{notice}</p>}
      {open && fillNotice(approval) && <p className="muted">{fillNotice(approval)}</p>}
      <div className="form-actions">
        <button className="primary" disabled={!enabled || !hasApprovableDetail(approval)} onClick={event => {
          const human = signedByHuman('approve', approveOf(approval), event);
          onDecide('approve', human);
        }}>核准</button>
        <button disabled={!enabled} onClick={event => {
          const human = pressedByHuman('reject', event);
          onDecide('reject', human);
        }}>拒絕</button>
        {cancel && <button type="button" disabled={busy} onClick={event => {
          const human = pressedByHuman('stop', event);
          onCancel(human);
        }}>取消工作</button>}
      </div>
      {open && canDecide && <AllowTool card={approval} disabled={!enabled}
        onPress={human => { onDecide('approve', human, 'conversation_tool'); }} />}
    </article>
  );
}

function useDecide(agents: AgentsState) {
  const { busy, error, run } = useRun(agents);
  const decide = (approval: Approval, decision: 'approve' | 'reject', human: Promise<string | undefined>, scope?: SignedScope) => run(async () => {
    const proof = await human;
    const decided = await agents.api.decide(approval.id, decision, 'button', proof, scope);
    agents.settle(decided);
  });
  return { busy, error, decide };
}

export const hiddenAgentLabel = '一位你看不到的 Agent';
export const isHiddenAgent = (id: string) => id === hiddenAgentId;
export function agentLabel(agents: Pick<AgentsState, 'agentMap'>, id: string) {
  if (isHiddenAgent(id)) return hiddenAgentLabel;
  return agents.agentMap.get(id)?.name ?? 'Agent';
}


function myId(agents: AgentsState) {
  return agents.agents.find(agent => agent.kind === 'staff')?.owner_id ?? '';
}

/** This work is mine and I have no computer that could take it: never paired one, or revoked them all. */
export const waitsForFirst = (agents: Pick<AgentsState, 'bridges'>, task: AgentTask, me: string) =>
  noComputer(agents.bridges) && isAsker(task, me);

export function RequestTasks({ agents, requestId, tasks }: { agents: AgentsState; requestId: string; tasks: readonly AgentTask[] }) {
  const { busy, error, run } = useRun(agents);
  const sorted = [...tasks].sort(requestOrder);
  const open = sorted.filter(isOpen);
  const me = myId(agents);
  const asker = sorted.length > 0 && sorted.every(task => isAsker(task, me));
  const several = sorted.length > 1;
  const timelineApi = agents.api.taskTimeline ? (agents.api as TimelineApi) : undefined;
  const version = sorted.map(task => task.id + ':' + task.status + ':' + task.updated_at + (task.output_removed ? ':removed' : '')).join(',');
  const names: TimelineNames = {
    party: party => party.kind === 'user' ? (party.id === me ? '你' : '成員') : agentLabel(agents, party.id),
    status: status => taskStatusNames[status],
  };
  const handedOn = (task: AgentTask) => task.handoff.parent_task_id !== null || sorted.some(other => other.handoff.parent_task_id === task.id);
  return (
    <div className={several ? 'request-group' : 'request-single'} data-request={requestId}
      role={several ? 'group' : undefined} aria-label={several ? `同一則請求的 ${String(sorted.length)} 項工作` : undefined}>
      {several && (
        <header>
          <span>同一則請求 · {sorted.length} 項工作{open.length > 0 ? `，${String(open.length)} 項還沒結束` : '，都已結束'}</span>
          {asker && open.length > 0 && (
            <button disabled={busy} onClick={event => {
              const human = pressedByHuman('stop', event);
              void run(() => cancelAll(agents.api, sorted, agents.remember, human));
            }}>全部取消</button>
          )}
        </header>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="task-grid">
        {sorted.map(task => (
          <TaskCard key={task.id} task={task} agentName={agentLabel(agents, task.agent_id)} agent={agents.agentMap.get(task.agent_id)} busy={busy} agents={agents}
            unpaired={waitsForFirst(agents, task, me)}
            onCancel={asker ? human => { void run(() => cancelOne(agents.api, task.id, agents.remember, human)); } : undefined}
            timeline={timelineApi && handedOn(task) ? { api: timelineApi, version, names } : undefined} />
        ))}
      </div>
    </div>
  );
}

/** The 幕僚's summary: one line per Agent. Agents I cannot see are only counted, never named. */
export function SummaryView({ agents, summary }: { agents: AgentsState; summary: StaffSummary }) {
  const shown = summary.entries.filter(entry => agents.agentMap.has(entry.agentId));
  const hidden = summary.entries.length - shown.length;
  return (
    <div className="staff-summary">
      <p>{summary.heading}</p>
      <ul aria-label="各 Agent 結果">
        {shown.map((entry, index) => (
          <li key={entry.agentId + String(index)} data-status={entry.status}>
            <strong>{agentLabel(agents, entry.agentId)}</strong>
            <span className="summary-status">{entry.status}</span>
            {entry.detail && <AgentText text={entry.detail} className="summary-detail" />}
          </li>
        ))}
        {hidden > 0 && <li className="muted">另有 {hidden} 個 Agent 你目前沒有使用權限，不顯示名稱與內容。</li>}
      </ul>
    </div>
  );
}

// ---- 「我在等的」 -----------------------------------------------------

export function useRaises(agents: AgentsState, subscribe: (onEvent: (event: ServerEvent) => void) => () => void) {
  const { resync } = agents;
  const [dm] = useState<DmApi>(() => agents.api.dm ?? httpDmApi(agents.api, subscribe));
  const [raises, setRaises] = useState<ReadonlyMap<string, LevelRaise[]>>(() => new Map());
  useEffect(() => dm.listen(event => {
    if (event.type !== 'task.level_raise_requested' && event.type !== 'task.level_raise_decided') return;
    setRaises(current => mergeRaises(current, [event.level_raise]));
  }), [dm]);
  // A card asked before this screen opened, or while the line was down, is in no live event: read my cards again.
  useEffect(() => {
    let active = true;
    dm.levelRaises().then(rows => { if (active) setRaises(current => mergeRaises(current, rows)); }, () => { /* live cards still come */ });
    return () => { active = false; };
  }, [dm, resync]);
  return { dm, raises };
}

export function AgentWork({ agents, subscribe }: { agents: AgentsState; subscribe: (onEvent: (event: ServerEvent) => void) => () => void }) {
  const { dm, raises } = useRaises(agents, subscribe);
  const groups = useMemo(() => groupByRequest(agents.openTasks), [agents.openTasks]);
  const [noAccount, setNoAccount] = useState(false);
  const { api } = agents;
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void api.bridges().then(list => {
        const online = list.filter(bridge => bridge.online);
        if (active) setNoAccount(online.length > 0 && online.every(bridge => bridge.accounts.length === 0));
      }, () => { /* The settings page can still be opened manually. */ });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [api]);
  return (
    <section className="agent-work content" aria-label="我在等：Agent 工作">
      <header className="section-header"><h2 id="home-waiting">我在等</h2></header>
      {noAccount && <p>{aiDevice() === 'other' ? macNoAiText : <>你的電腦已連線，但沒有可用的 AI。<a href="#settings">連接我的 AI</a></>}</p>}
      {groups.length === 0
        ? <p className="muted">目前沒有你發起、還沒結束的 Agent 工作。</p>
        : groups.map(group => <Fragment key={group.requestId}>
          <RequestTasks agents={agents} requestId={group.requestId} tasks={group.tasks} />
          {/* Work started through the API has no conversation, so this is the only place its card can be answered. */}
          {group.tasks.flatMap(task => raises.get(task.id) ?? []).filter(raise => raise.status === 'pending')
            .map(raise => <RaiseCard key={raise.id} raise={raise} me={myId(agents)} dm={dm} />)}
        </Fragment>)}
    </section>
  );
}

// ---- 幕僚 conversation ----------------------------------------------------------

export interface StaffContext { channelId?: string | undefined; topic?: string | undefined }

export function StaffChat({ agents, channels, context, draft = '', fixedAgent, title = staffName, subscribe, onOpen, facts, changeDraftsApi, settings }: {
  agents: AgentsState;
  /** For the first steps in my own 幕僚 conversation. */
  facts?: StartFacts | undefined;
  /** The changes my own 幕僚 prepared for me to confirm; never read in a conversation with another Agent. */
  changeDraftsApi?: ChangeDraftsApi | undefined;
  settings?: TierSettings | undefined;
  subscribe: (onEvent: (event: ServerEvent) => void) => () => void;
  onOpen?: (route: Route) => void;
  channels: readonly Channel[];
  context: StaffContext;
  draft?: string;
  fixedAgent?: Agent;
  title?: string;
}) {
  const { busy, error, run } = useRun(agents);
  // A draft handed in (e.g. 「請幕僚交辦」) wins; otherwise the unsent text kept for this conversation.
  const draftKey = fixedAgent ? 'agent:' + fixedAgent.id : 'staff';
  useState(() => { if (draft) draftStore.set(draftKey, draft); });
  const [text] = useDraft(draftKey);
  const [action, setAction] = useState<ActionLevel | ''>('');
  const [data, setData] = useState<DataLevel | ''>('');
  const [channelId, setChannelId] = useState(context.channelId ?? '');
  const [topic, setTopic] = useState(context.topic ?? '');
  const list = useRef<HTMLOListElement>(null);
  const joined = channels.filter(channel => channel.my_role !== null && !channel.archived);
  const usable = agents.agents;
  const candidates = (query: string): MentionCandidate[] => fixedAgent ? [] : matchAgents(usable, query).map(agent => ({
    id: agent.id, name: agent.name, note: (agent.kind === 'team' ? '公司' : '我的') + ' · ' + mentionUse(agent.my_use), agent,
  }));

  const fixedId = fixedAgent?.id;
  const { addStaff, resync } = agents;
  const [historyError, setHistoryError] = useState(false);
  const shown = useMemo(() => agents.staff
    .filter(message => (message.agent_id ?? undefined) === fixedId)
    .sort((a, b) => a.created_at.localeCompare(b.created_at)), [agents.staff, fixedId]);

  const { dm, raises } = useRaises(agents, subscribe);

  // Cards for tasks I have not seen in this session (e.g. finished before a reload).
  const { tasks, api, remember } = agents;
  useEffect(() => {
    if (!fixedId) return;
    let active = true;
    void api.staffMessages(undefined, fixedId).then(page => {
      if (!active) return;
      setHistoryError(false);
      for (const message of page.items) addStaff(message);
    }, () => { if (active) setHistoryError(true); });
    return () => { active = false; };
  }, [addStaff, api, fixedId, resync]);
  useEffect(() => {
    const missing = [...new Set(shown.map(message => message.task_id).filter((id): id is string => id !== null && !tasks.has(id)))];
    for (const id of missing.slice(-20)) api.task(id).then(remember, () => { /* hidden or gone: no card */ });
  }, [api, remember, shown, tasks]);

  const firstMessage = useMemo(() => {
    const first = new Map<string, string>();
    for (const message of shown) if (message.request_id && !first.has(message.request_id)) {
      first.set(message.request_id, message.id);
    }
    return first;
  }, [shown]);
  const requestIds = useMemo(() => [...new Set(shown.filter(message => (message.role === 'user' || message.task_id) && message.request_id)
    .map(message => message.request_id ?? ''))], [shown]);
  const fetchedRequests = useRef(new Set<string>());
  useEffect(() => {
    for (const requestId of requestIds.slice(-20)) {
      if (fetchedRequests.current.has(requestId)) continue;
      fetchedRequests.current.add(requestId);
      api.requestTasks(requestId).then(found => { for (const task of found) remember(task); }, () => {
        fetchedRequests.current.delete(requestId);
      });
    }
  }, [api, remember, requestIds]);
  const byRequest = useMemo(() => {
    const groups = new Map<string, AgentTask[]>();
    for (const task of tasks.values()) groups.set(task.request_id, [...(groups.get(task.request_id) ?? []), task]);
    return groups;
  }, [tasks]);

  // An Agent created after this page loaded (another tab, the API) is not in my list yet: reload the list once
  // per unknown id before treating it as one I cannot see.
  const { agentMap, reloadAgents } = agents;
  const checkedAgents = useRef(new Set<string>());
  useEffect(() => {
    if (!agents.loaded) return;
    const ids = [...shown.flatMap(message => parseSummary(message)?.entries.map(entry => entry.agentId) ?? []),
      ...[...tasks.values()].map(task => task.agent_id)];
    const unknown = ids.filter(id => !isHiddenAgent(id) && !agentMap.has(id) && !checkedAgents.current.has(id));
    if (unknown.length === 0) return;
    for (const id of unknown) checkedAgents.current.add(id);
    void reloadAgents();
  }, [agentMap, agents.loaded, reloadAgents, shown, tasks]);

  // Who answers here; my 幕僚 has a picture before the list of Agents is read.
  const shownAgent = fixedAgent ?? agents.agents.find(agent => agent.kind === 'staff');
  const me = myId(agents);
  const changeDrafts = useChangeDrafts({
    api: fixedAgent ? undefined : changeDraftsApi, me, tier: agents.tier, agentId: shownAgent?.id, seen: shown.length,
  });
  const cardCount = changeDrafts.items.length;
  const { follow, toEnd } = useFollowEnd(list);
  useEffect(() => { follow(); }, [follow, shown.length, cardCount]);

  // The automatic action limit: one Agent's (a fixed DM), else the most any Agent's task gets (dmDefaultAction ≤ A1).
  const autoAction = dmDefaultAction(fixedAgent ? fixedAgent.my_use : 'approve');
  const lowerActions = actionLevel.options.filter(option => actionLevelRank[option] < actionLevelRank[autoAction]);
  // The server's default (defaultDataLevel) is 內部 or lower by the Agent's position; 「進階」 may only pick below it.
  const autoData = defaultDataLevel(fixedAgent?.position);
  const lowerData = dataLevel.options.filter(option => dataLevelRank[option] < dataLevelRank[autoData]);

  const limit = useRateLimit();
  const { start, link } = useStaffStart(agents.api, fixedAgent ? undefined : facts);
  // The card of finished work is read after its message and takes its place above the last words: they stay in view.
  const taskCards = requestIds.reduce((count, id) => count + (byRequest.get(id)?.length ?? 0), 0)
    + shown.filter(message => !message.request_id && message.task_id && tasks.has(message.task_id)).length;
  useEffect(() => { follow(); }, [follow, taskCards]);
  const [keyInText, setKeyInText] = useState('');
  function submit() {
    if (historyError) return;
    const body = text.trim();
    if (!body) return;
    if (looksLikeKey(body)) { setKeyInText(text); return; }
    if (limit.limited && Date.now() < limit.limited.retryAt) return;
    limit.clear();
    const typed = text;
    toEnd();
    const request = {
      body, ...(action && { action_level: action }), ...(data && { data_level: data }),
      context: { message_ids: [], source_ids: [], ...(channelId && { channel_id: channelId }), ...(channelId && topic.trim() && { topic: topic.trim() }) },
    };
    void run(() => sendNumbered(draftKey, typed, request, async number => {
      const result = await agents.api.staffRequest({ ...request, client_key: number.key }, fixedId);
      agents.addStaff(result.message);
      for (const task of result.tasks.length > 0 ? result.tasks : result.task ? [result.task] : []) agents.remember(task);
      return true;
    }).then(() => undefined, (problem: unknown) => { if (!limit.take(problem)) throw problem; }));
  }

  const decider = useDecide(agents);
  const talker = shownAgent ?? { id: 'staff', kind: 'staff' as const };
  return (
    <section className="content chat-view staff">
      <ChatHeader agent={talker} name={title} job={fixedAgent ? undefined : staffJob}
        badge={shownAgent && <DemoBadge runtime={shownAgent.runtime} />}
        onSettings={shownAgent && onOpen ? () => { onOpen({ view: 'agent', id: shownAgent.id }); } : undefined} />
      <div className="chat-notes">
        {historyError && <p role="alert">找不到這則私訊，或你沒有使用權限。</p>}
        {(error || decider.error) && <p className="error" role="alert">{error || decider.error}</p>}
        {keyInText && keyInText === text && <p className="error" role="alert">{keyNotSentText}</p>}
      </div>
      <ol className="messages staff-messages" ref={list} aria-label={fixedId ? 'Agent 私訊' : '幕僚對話'}>
        {agents.loaded && start && onOpen && <StaffStart start={start} agent={talker} onOpen={onOpen} />}
        {agents.loaded && !start && shown.length === 0 && <li className="empty">{fixedId ? '還沒有私訊。' : '還沒有對話。用 @ 提及 Agent，幕僚會幫你交辦。'}</li>}
        {!historyError && shown.map((message: StaffMessage) => {
          const task = message.task_id ? agents.tasks.get(message.task_id) : undefined;
          const requestTasks = message.request_id && firstMessage.get(message.request_id) === message.id
            ? byRequest.get(message.request_id) : undefined;
          const summary = parseSummary(message);
          const approval = message.approval_id ? agents.approvals.find(item => item.id === message.approval_id) : undefined;
          return (
            <li key={message.id} className={'message staff-' + message.role} data-id={message.id}>
              <div className="meta">
                {message.role !== 'user' && <AgentAvatar agent={talker} />}
                <strong>{message.role === 'user' ? '我' : fixedAgent?.name ?? staffName}</strong>
                <time dateTime={message.created_at}>{timeFormat.format(new Date(message.created_at))}</time>
              </div>
              {message.approval_id ? <CardMessage text={message.body} />
                : message.digest ? <DigestView digest={message.digest} onOpen={route => { onOpen?.(route); }}
                read={agents.api.notifications && (after => agents.api.notifications?.(after) ?? Promise.reject(new Error('no notifications')))} />
                : message.notification_id ? <NoticeView notice={message.notification} onOpen={route => { onOpen?.(route); }} />
                : summary ? <SummaryView agents={agents} summary={summary} />
                : message.role === 'user' ? <AgentText text={message.body} me={myId(agents)} />
                : <AgentReply text={message.body} me={myId(agents)} />}
              {message.request_id && requestTasks && requestTasks.length > 0 && (
                <RequestTasks agents={agents} requestId={message.request_id} tasks={requestTasks} />
              )}
              {(requestTasks ?? (task && !message.request_id ? [task] : [])).flatMap(item => raises.get(item.id) ?? [])
                .map(raise => <RaiseCard key={raise.id} raise={raise} me={myId(agents)} dm={dm} />)}
              {/* Requests group their cards under the asker's message; older rows without request_id keep theirs here. */}
              {task && !message.request_id && message.role === 'staff' && message.approval_id === null && (
                <TaskCard task={task} agentName={agentLabel(agents, task.agent_id)} agent={agents.agentMap.get(task.agent_id)} busy={busy} agents={agents}
                  unpaired={waitsForFirst(agents, task, myId(agents))}
                  onCancel={human => { void run(() => cancelOne(agents.api, task.id, agents.remember, human)); }} />
              )}
              {approval && (
                <ApprovalCard approval={approval} agentName={agentLabel(agents, approval.agent_id)} busy={decider.busy}
                  me={myId(agents)}
                  onDecide={(decision, human, scope) => { void decider.decide(approval, decision, human, scope); }}
                  onCancel={human => { void run(() => cancelOne(agents.api, approval.task_id, agents.remember, human)); }} />
              )}
            </li>
          );
        })}
        <ChangeDraftItems drafts={changeDrafts} settings={settings} />
      </ol>
      <form className="composer staff-composer" aria-label={fixedId ? '私訊 Agent' : '對幕僚說'} onSubmit={event => { event.preventDefault(); submit(); }}>
        <PersonalAiNotice level={requestLevel(data || autoData, channelId, joined)} runtime={fixedAgent?.runtime} />
        {changeDrafts.on && me && <ChangeDraftNotice key={me} me={me} />}
        <div className="composer-box">
          <RichInput draftKey={draftKey} ariaLabel={fixedId ? '給 Agent 的訊息' : '給幕僚的訊息'} maxLength={8000}
            placeholder={fixedAgent ? `對「${fixedAgent.name}」說…` : facts && !['loading', 'failed', 'connected'].includes(link.state) ? `先接上 AI，${staffName}才能回答` : `跟${staffName}說要做什麼…`}
            refuseKeys
            candidates={candidates} menuLabel="可以交辦的 Agent" onEnter={submit} />
          <RateLimitNotice limited={limit.limited} busy={busy} onRetry={submit} />
          {channelId && (
            <div className="composer-chips">
              <ComposerChip removeLabel="移除背景" onRemove={() => { setChannelId(''); }}>
                背景頻道：# {joined.find(channel => channel.id === channelId)?.name ?? '看不到的頻道'}{topic.trim() && ` · ${topic.trim()}`}
              </ComposerChip>
            </div>
          )}
          <div className="composer-tools">
            <ComposerMenu label="加入內容">
              <label>背景頻道
                <select value={channelId} onChange={event => { setChannelId(event.currentTarget.value); }}>
                  <option value="">不附背景</option>
                  {joined.map(channel => <option key={channel.id} value={channel.id}># {channel.name}</option>)}
                </select>
              </label>
              {channelId && <label>主題<input value={topic} maxLength={60} placeholder="全部主題"
                onChange={event => { setTopic(event.currentTarget.value); }} /></label>}
            </ComposerMenu>
            <LevelsMenu data={data && dataNames[data]} action={action && actionNames[action]} automatic={
              <p className="muted staff-auto">自動判斷：資料等級最高到「{dataNames[autoData]}」 · 動作最高到「{actionNames[autoAction]}」（依你在每個 Agent 的權限，可能更低）</p>
            }>
              <ActionLimitField label="動作等級" value={action} applies={action || autoAction} automaticText={`自動（最高 ${actionNames[autoAction]}）`}
                options={lowerActions} words={actionNames} onChange={setAction} />
              <label>資料等級
                <select value={data} onChange={event => { setData(event.currentTarget.value as DataLevel | ''); }}>
                  <option value="">自動（最高 {dataNames[autoData]}）</option>
                  {lowerData.map(option => <option key={option} value={option}>{dataNames[option]}</option>)}
                </select>
              </label>
            </LevelsMenu>
            <div className="composer-actions"><SendButton disabled={busy || historyError || !text.trim()} /></div>
          </div>
        </div>
      </form>
    </section>
  );
}

// ---- Agent page -----------------------------------------------------------

export function AgentSettings({ agent, detail, canEdit, api, onModelSave, onAvatarSave, onTitleSave }: {
  agent: Agent; detail: AgentDetail | undefined; canEdit: boolean; api: AgentsState['api'];
  onModelSave: Parameters<typeof AgentModelSettings>[0]['onSave'];
  onAvatarSave: (avatar: AvatarCode) => Promise<void>;
  onTitleSave: (title: string | null) => Promise<void>;
}) {
  if (agent.kind === 'staff') return null;
  return (
    <>
      {detail && <AgentModelSettings key={`model-${detail.id}`} agent={detail}
        canEdit={!!api.updateModelSettings && canEdit} onSave={onModelSave} />}
      {canEdit && api.updateAvatar && <AgentAvatarSettings key={`avatar-${agent.id}`} agent={agent} onSave={onAvatarSave} />}
      {canEdit && api.updateTitle && <AgentTitleSettings key={`title-${agent.id}`} agent={agent} onSave={onTitleSave} />}
    </>
  );
}

export function AgentPage({ agents, id, me, inbox, raises, schedulesApi, toMemory = false, onDirect }: {
  agents: AgentsState; id: string; me: string;
  /** What waits for my answer, to put the work it belongs to first: the cards, and the raised limits still to be answered. */
  inbox: Pick<Inbox, 'cards' | 'kept' | 'takeovers'>; raises: readonly LevelRaise[];
  schedulesApi: Pick<S5aApi, 'schedules'>;
  /** Came from the conversation's settings button: go straight to the notes that wait, when there are any. */
  toMemory?: boolean;
  onDirect: (agent: Agent) => void;
}) {
  const agent = agents.agentMap.get(id);
  const [detail, setDetail] = useState<AgentDetail>();
  const [missing, setMissing] = useState(false);
  const { api } = agents;
  const [memory] = useState<MemoryApi>(() => api.memory ?? httpMemoryApi);
  const [waitingNotes, setWaitingNotes] = useState(0);
  const [jump, setJump] = useState(toMemory && agent?.owner_id === me);
  const onJumped = useCallback(() => { setJump(false); }, []);
  useEffect(() => {
    let active = true;
    api.agent(id).then(found => { if (active) setDetail(found); }, () => { if (active) setMissing(true); });
    return () => { active = false; };
  }, [api, id]);
  if (!agent) {
    return <section className="content"><p className="muted">{missing || agents.loaded ? '找不到這個 Agent，或你沒有權限。' : '載入中…'}</p></section>;
  }
  // Whoever may change the Agent: its owner, or core for a company Agent (the server decides in the end).
  const canEdit = agent.kind === 'team' ? agents.isAdmin : agent.owner_id === myId(agents);
  return (
    <section className="content agent-page">
      <header className="section-header">
        <h1><AgentAvatar agent={agent} size="md" />{agent.name}</h1>
        <DemoBadge runtime={agent.runtime} />
        <span className={'agent-status ' + agent.status}>{agentStatusNames[agent.status]}</span>
      </header>
      <p>{agent.capability.summary}</p>
      <dl className="facts">
        <div><dt>我的使用等級</dt><dd>{useLevelNames[agent.my_use]}</dd></div>
        <div><dt>執行方式</dt><dd>{agent.runtime === 'bridge' ? '提問人的電腦' : '雲端（示範用：回覆是固定的假內容）'}</dd></div>
        {agent.capability.skills.length > 0 && <div><dt>能力</dt><dd>{agent.capability.skills.join('、')}</dd></div>}
        {agent.capability.examples.length > 0 && <div><dt>例子</dt><dd>{agent.capability.examples.join('；')}</dd></div>}
        {waitingNotes > 0 && <div><dt>記憶</dt><dd>
          <button type="button" className="link" onClick={() => { setJump(true); }}>{waitingNotes} 則待你確認</button>
        </dd></div>}
        {agent.kind !== 'staff' && <div><dt>技能</dt><dd className="muted">尚未開放</dd></div>}
        {detail?.system_prompt && <div><dt>職責與規則</dt><dd><pre className="prompt">{detail.system_prompt}</pre></dd></div>}
      </dl>
      {agent.kind !== 'staff' && <button className="primary" onClick={() => { onDirect(agent); }}>私訊</button>}
      <AgentSettings agent={agent} detail={detail} canEdit={canEdit} api={api}
        onModelSave={async patch => { if (api.updateModelSettings) setDetail(await api.updateModelSettings(id, patch)); }}
        onAvatarSave={async avatar => {
          if (!api.updateAvatar) return;
          const saved = await api.updateAvatar(id, avatar);
          setDetail(saved);
          // The list too, so the sidebar, the DM and the messages show the new picture at once.
          agents.addAgent({ ...agent, avatar: saved.avatar });
        }}
        onTitleSave={async title => {
          if (!api.updateTitle) return;
          const saved = await api.updateTitle(id, title);
          setDetail(saved);
          agents.addAgent({ ...agent, title: saved.title });
        }} />
      {api.a2a && showsA2aSettings(agent, myId(agents)) && (
        <AgentA2aSettings key={`a2a-${agent.id}`} api={api.a2a} agentId={agent.id} accept={detail?.accept_agent_questions} onSaved={setDetail} />
      )}
      <AgentWorkGroups key={agent.id} agents={agents} agentId={agent.id} me={me} inbox={inbox} raises={raises} schedulesApi={schedulesApi}
        card={task => <TaskCard key={task.id} task={task} agentName={agent.name} agent={agent} unpaired={waitsForFirst(agents, task, me)} />} />
      {/* Only the owner's page asks for the notes; when the Agent changes owner, the list goes at once. */}
      {agent.kind !== 'staff' && (agent.owner_id === me
        ? <AgentMemory agentId={id} api={memory} jump={jump} pageReady={detail !== undefined || missing}
          onJumped={onJumped} onPending={setWaitingNotes} onUnauthorized={agents.report} />
        : <section className="agent-memory" aria-label="記憶"><h2>記憶</h2><MemoryDenied /></section>)}
    </section>
  );
}

// ---- Create agent ---------------------------------------------------------

type GrantSubject = UseGrant['subject'];

export const systemPromptNotice = '系統提示會送到使用這個 Agent 的人的電腦上執行，請不要放機密或金鑰。';

export function SystemPromptField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label>職責與規則<textarea required maxLength={20000} rows={8} value={value} aria-describedby="system-prompt-notice"
      onChange={event => { onChange(event.currentTarget.value); }} />
      <span id="system-prompt-notice" className="muted">{systemPromptNotice}</span></label>
  );
}

export function DemoBadge({ runtime }: { runtime: 'bridge' | 'cloud' }) {
  return runtime === 'cloud' ? <span className="demo-badge" title="雲端型 Agent 是示範用的假引擎，回覆是固定的假內容">示範用</span> : null;
}

export function positionChoices(settings: TierSettings | undefined): { tier: Tier; label: string; hint: string }[] {
  const name = (tier: Tier) => tierLabel(settings, tier);
  const hints: Record<Tier, string> = {
    core: `只有${name('core')}能交辦；要第二位${name('core')}確認`,
    inner: `${name('inner')}以上能交辦；要第二位${name('core')}確認`,
    outer: `${name('outer')}以上能交辦`,
    guest: `連${name('guest')}也能交辦`,
  };
  return visibleTiers(settings).map(tier => ({ tier, label: name(tier), hint: hints[tier] }));
}

export function NewAgent({ agents, kind, channels, members, onNavigate, settings }: {
  agents: AgentsState; kind: Exclude<AgentKind, 'staff'>; channels: readonly Channel[];
  members: readonly { id: string; name: string }[]; onNavigate: (route: Route) => void;
  // The workspace's tier names and hidden tiers (GET members settings); default names until loaded.
  settings?: TierSettings | undefined;
}) {
  const { busy, error, run } = useRun(agents);
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const [groups, setGroups] = useState<AgentGroup[]>([]);
  const [groupError, setGroupError] = useState(false);
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [summary, setSummary] = useState('');
  const [skills, setSkills] = useState('');
  const runtime = 'bridge';
  const [engine, setEngine] = useState<'claude' | 'codex' | 'gemini'>('claude');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<ReasoningEffort | null>(null);
  const [fallbacks, setFallbacks] = useState<FallbackModel[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [scopeChannels, setScopeChannels] = useState<string[]>([]);
  const owned = channels.filter(channel => channel.my_role === 'owner' || (agents.isAdmin && channel.my_role !== null));
  const [home, setHome] = useState(owned[0]?.id ?? '');
  const [grants, setGrants] = useState<UseGrant[]>([]);
  const [grantSubject, setGrantSubject] = useState<GrantSubject>('user');
  const [grantTarget, setGrantTarget] = useState('');
  const [grantLevel, setGrantLevel] = useState<UseLevel>('ask');
  const [position, setPosition] = useState<Tier | ''>('');
  const [guestAsk, setGuestAsk] = useState(false);
  const [avatar, setAvatar] = useState<AvatarCode | null>(null);
  const { api } = agents;

  useEffect(() => {
    let active = true;
    api.templates().then(list => { if (active) setTemplates(list); }, () => { /* templates are optional */ });
    return () => { active = false; };
  }, [api]);

  useEffect(() => {
    if (kind !== 'team' || !agents.isAdmin) return;
    let active = true;
    api.groups().then(list => { if (active) setGroups(list); }, () => { if (active) setGroupError(true); });
    return () => { active = false; };
  }, [api, kind, agents.isAdmin]);

  function apply(id: string) {
    setTemplateId(id);
    const template = templates.find(item => item.id === id);
    if (!template) return;
    setName(template.name);
    setTitle(template.name);
    setPrompt(template.system_prompt);
    setSummary(template.capability.summary);
    setSkills(template.capability.skills.join('、'));
  }

  function addGrant() {
    let grant: UseGrant | undefined;
    if (grantSubject === 'user' && grantTarget) grant = { subject: 'user', user_id: grantTarget, level: grantLevel };
    if (grantSubject === 'group' && grantTarget.startsWith('grp_')) grant = { subject: 'group', group_id: grantTarget, level: grantLevel };
    if (grant) { setGrants(current => [...current, grant]); setGrantTarget(''); }
  }

  const team = kind === 'team';
  if (team && (owned.length === 0 || agents.permissions?.manage_team_agents === false)) {
    return <section className="content"><header className="section-header"><h1>建立公司 Agent</h1></header>
      <p className="muted">只有{tierLabel(settings, 'core')}可以建立公司 Agent，而且要先加入它的所屬頻道。</p></section>;
  }
  const grantLabel = (grant: UseGrant) => {
    const who = grant.subject === 'channel' ? '# ' + (channels.find(item => item.id === grant.channel_id)?.name ?? '頻道')
      : grant.subject === 'user' ? (members.find(item => item.id === grant.user_id)?.name ?? '成員')
        : grant.subject === 'role' ? '角色：' + grant.role : '群組：' + (groups.find(item => item.id === grant.group_id)?.name ?? grant.group_id);
    return `${who} · ${useLevelNames[grant.level]}`;
  };

  return (
    <section className="content">
      <header className="section-header"><h1>{team ? '建立公司 Agent' : '建立我的 Agent'}</h1></header>
      {error && <p className="error" role="alert">{error}</p>}
      <form className="entry-form" aria-label={team ? '建立公司 Agent' : '建立我的 Agent'} onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          const problem = titleProblem(title);
          if (problem) throw new ApiFailure(400, { 400: problem });
          const created = await agents.api.createAgent({
            kind, name, title: titleValue(title), system_prompt: prompt, runtime, model: { engine, model },
            reasoning_effort: effort, fallback_models: fallbacks,
            scope: { space_ids: [], channel_ids: scopeChannels, tools: [] },
            capability: { summary, skills: skills.split(/[、,，]/).map(item => item.trim()).filter(Boolean).slice(0, 20), examples: [] },
            ...(templateId && { template_id: templateId }),
            ...(avatar && { avatar }),
            ...(team && { home_channel_id: home, guest_ask: guestAsk, ...(position && { position }), ...(grants.length > 0 && { grants }) }),
          });
          agents.addAgent(created);
          onNavigate({ view: 'agent', id: created.id });
        });
      }}>
        {templates.length > 0 && (
          <label>從範本套用
            <select value={templateId} onChange={event => { apply(event.currentTarget.value); }}>
              <option value="">不用範本</option>
              {templates.map(template => <option key={template.id} value={template.id}>{template.name}</option>)}
            </select>
          </label>
        )}
        <label>名稱<input required maxLength={60} value={name} onChange={event => { setName(event.currentTarget.value); }} /></label>
        <AgentTitleField value={title} onChange={setTitle} />
        <AvatarPicker value={avatar} onChange={setAvatar} />
        <SystemPromptField value={prompt} onChange={setPrompt} />
        <fieldset className="choices">
          <legend>執行方式</legend>
          <label><input type="radio" name="runtime" checked readOnly />
            提問人的電腦：用提問人自己的 AI 帳號</label>
          <label className="muted"><input type="radio" name="runtime" disabled />
            雲端：不開放（假引擎；已建立的雲端 Agent 會標「示範用」）</label>
        </fieldset>
        <div className="row">
          <label>引擎
            <select value={engine} onChange={event => { setEngine(event.currentTarget.value as typeof engine); }}>
              {(['claude', 'codex', 'gemini'] as const).map(option =>
                <option key={option} value={option}>{option}</option>)}
            </select>
          </label>
          <label>模型<input value={model} maxLength={64} placeholder="空白＝帳號預設" pattern="[A-Za-z0-9][A-Za-z0-9._:\-]{0,63}"
            onChange={event => { setModel(event.currentTarget.value); }} /></label>
        </div>
        <ModelFallbackFields main={{ engine, model }} effort={effort} fallbacks={fallbacks}
          onEffort={setEffort} onFallbacks={setFallbacks} />
        <fieldset className="choices">
          <legend>可用範圍（可讀的頻道；實際還會跟提問人的權限取交集）</legend>
          {channels.filter(channel => channel.my_role !== null).map(channel => (
            <label key={channel.id}><input type="checkbox" checked={scopeChannels.includes(channel.id)} onChange={event => {
              const checked = event.currentTarget.checked;
              setScopeChannels(current => checked ? [...current, channel.id] : current.filter(item => item !== channel.id));
            }} /># {channel.name}</label>
          ))}
        </fieldset>
        <label>能力卡：一句話說明<input required maxLength={280} value={summary} onChange={event => { setSummary(event.currentTarget.value); }} /></label>
        <label>能力卡：技能（用頓號分隔）<input value={skills} onChange={event => { setSkills(event.currentTarget.value); }} /></label>
        {team && (
          <>
            <label>所屬頻道
              <select value={home} onChange={event => { setHome(event.currentTarget.value); }}>
                {owned.map(channel => <option key={channel.id} value={channel.id}># {channel.name}</option>)}
              </select>
            </label>
            <fieldset className="choices">
              <legend>職位（必選）：身分在這一級或更高的人可以交辦它</legend>
              {positionChoices(settings).map(choice => (
                <label key={choice.tier}><input type="radio" name="position" required value={choice.tier}
                  checked={position === choice.tier} onChange={() => { setPosition(choice.tier); }} />
                  {choice.label}<span className="muted">：{choice.hint}</span></label>
              ))}
            </fieldset>
            {visibleTiers(settings).includes('guest') && (
              <fieldset className="choices">
                <legend>提問</legend>
                <label className="check"><input type="checkbox" checked={guestAsk}
                  onChange={event => { setGuestAsk(event.currentTarget.checked); }} />{tierLabel(settings, 'guest')}可以提問</label>
              </fieldset>
            )}
            <fieldset className="grants">
              <legend>例外名單（選填）：職位以外再加可提問或可交辦的人；核准一律依職位</legend>
              <ul>{grants.map((grant, index) => (
                <li key={index}>{grantLabel(grant)}
                  <button type="button" className="link" onClick={() => { setGrants(current => current.filter((_, at) => at !== index)); }}>移除</button></li>
              ))}</ul>
              <div className="row">
                <select aria-label="對象類型" value={grantSubject} onChange={event => { setGrantSubject(event.currentTarget.value as GrantSubject); setGrantTarget(''); }}>
                  <option value="user">指定的人</option><option value="group">群組</option>
                </select>
                {grantSubject === 'user' && <select aria-label="成員" value={grantTarget} onChange={event => { setGrantTarget(event.currentTarget.value); }}>
                  <option value="">選擇成員</option>
                  {members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
                </select>}
                {grantSubject === 'group' && (agents.isAdmin && !groupError
                  ? <select aria-label="群組" value={grantTarget} onChange={event => { setGrantTarget(event.currentTarget.value); }}>
                    <option value="">選擇群組</option>
                    {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
                  </select>
                  : <input aria-label="群組 ID" placeholder="grp_…" value={grantTarget}
                    onChange={event => { setGrantTarget(event.currentTarget.value); }} />)}
                <select aria-label="使用等級" value={grantLevel} onChange={event => { setGrantLevel(event.currentTarget.value as UseLevel); }}>
                  <option value="ask">只能提問（A0）</option><option value="assign">可以交辦（A0–A2）</option>
                </select>
                <button type="button" onClick={addGrant}>加入</button>
              </div>
            </fieldset>
          </>
        )}
        <div className="form-actions">
          <button className="primary" type="submit"
            disabled={busy || fallbackProblem({ engine, model }, fallbacks) !== ''}>{team ? '建立公司 Agent' : '建立'}</button>
          <button type="button" onClick={() => { onNavigate({ view: 'home' }); }}>取消</button>
        </div>
      </form>
    </section>
  );
}

// ---- Brain Bridge pairing ---------------------------------------------------

export function liveBridges(bridges: readonly Bridge[]): Bridge[] {
  return bridges.filter(item => !item.revoked_at);
}

/** No computer at all. One that is only off, or a list not read yet, is not that. */
export const noComputer = (bridges: readonly Bridge[] | undefined) => bridges !== undefined && liveBridges(bridges).length === 0;

export function sortBridges(bridges: readonly Bridge[]): Bridge[] {
  return [...liveBridges(bridges), ...bridges.filter(item => item.revoked_at)];
}

export function BridgeItem({ bridge, revoking, busy, onAskRevoke, onConfirm, onCancel }: {
  bridge: Bridge; revoking: boolean; busy: boolean; onAskRevoke: () => void; onConfirm: () => void; onCancel: () => void;
}) {
  return (
    <li data-revoked={bridge.revoked_at ? 'true' : undefined}>
      <div>
        <strong>{bridge.device_name}</strong>
        {bridge.revoked_at
          ? <small>已撤銷 · <time dateTime={bridge.revoked_at}>{timeFormat.format(new Date(bridge.revoked_at))}</time></small>
          : <small>{bridge.online ? '在線' : '離線'}{bridge.last_seen_at ? ' · 最後連線 ' + timeFormat.format(new Date(bridge.last_seen_at)) : ''}</small>}
        <small>{bridge.accounts.length === 0 ? '尚未回報帳號'
          : bridge.accounts.map(account => `${account.engine}（${account.account === 'personal' ? '個人' : '公司'}）：${account.models.join('、') || '預設'}`).join('；')}</small>
      </div>
      {bridge.revoked_at ? null : revoking ? (
        <span className="form-actions">
          <button className="danger" disabled={busy} onClick={onConfirm}>確定撤銷</button>
          <button onClick={onCancel}>取消</button>
        </span>
      ) : <button onClick={onAskRevoke}>撤銷</button>}
    </li>
  );
}

export function BridgeSettings({ agents }: { agents: AgentsState }) {
  const { busy, error, run } = useRun(agents);
  // Undefined until they are read, and when that fails: then the page stays as it is for someone who has a computer.
  const [bridges, setBridges] = useState(agents.bridges);
  const [device, setDevice] = useState('');
  // Shown once: kept only in this component's memory, never stored or logged.
  const [token, setToken] = useState<{ device: string; value: string }>();
  const [revoking, setRevoking] = useState('');
  const [builtIn, setBuiltIn] = useState('');
  const [leftBehind, setLeftBehind] = useState(false);
  const { api, readBridges } = agents;
  const here = aiDevice();
  const none = noComputer(bridges);
  const cannotConnect = none && here === 'other';
  useEffect(() => {
    let active = true;
    api.bridges().then(list => { if (active) setBridges(list); }, () => { /* shown as empty */ });
    return () => { active = false; };
  }, [api]);

  return (
    <section className="content settings">
      <header className="section-header"><h1>設定</h1></header>
      <p className="muted">{cannotConnect ? settingsWords.other : <>連接你的電腦後，Agent 會在你的電腦上，用你自己的 AI 帳號執行。帳號密碼不會離開你的電腦。{none && here === 'mac' && settingsWords.mac}</>}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {error && leftBehind && <p><a href={new URL('/#/settings', window.location.origin).href} target="_blank" rel="noreferrer">在瀏覽器開啟網頁版設定頁</a></p>}
      {builtIn && <p role="status">已把 <strong>{builtIn}</strong> 連接到這個 App，權杖存在這台 Mac 的鑰匙圈。</p>}
      {token ? (
        <div className="token-once" role="region" aria-label="配對權杖">
          <p><strong>{token.device}</strong> 的配對權杖（只會顯示這一次）：</p>
          <code className="token" data-testid="bridge-token">{token.value}</code>
          <ol>
            <li>在這台電腦開啟電腦連線。</li>
            <li>把上面的權杖貼到配對欄位。</li>
            <li>配對完成後，這裡會顯示「在線」和可用的帳號與模型。</li>
          </ol>
          <p className="muted">離開這個畫面後就看不到權杖；忘了貼可以撤銷後重新配對。</p>
          <button onClick={() => { setToken(undefined); }}>我已經貼好了</button>
        </div>
      ) : !cannotConnect && (
        <form className="entry-form" aria-label="連接這台電腦" onSubmit={event => {
          event.preventDefault();
          void run(async () => {
            setLeftBehind(false);
            try {
              const paired = await pairThisComputer(api, device.trim()).catch((problem: unknown) => {
                if (problem instanceof BuiltInBridgeRefused && problem.leftBehind) setLeftBehind(true);
                throw problem;
              });
              if (paired.token === undefined) setBuiltIn(paired.device);
              else setToken({ device: paired.device, value: paired.token });
              setDevice('');
            } finally {
              setBridges(await api.bridges().catch(() => bridges));
              readBridges();
            }
          });
        }}>
          <label>裝置名稱<input required maxLength={60} value={device} placeholder="例如：Alice 的 MacBook"
            onChange={event => { setDevice(event.currentTarget.value); }} /></label>
          <div className="form-actions"><button className="primary" type="submit" disabled={busy || !device.trim()}>連接這台電腦</button></div>
        </form>
      )}
      {!cannotConnect && <AiSettings />}
      <BuiltInBridgeStatus />
      <DriveSettings />
      <ThisMacSettings />
      <KbUnansweredSettings />
      <AiExcludeSettingsSection />
      <h2>已連線的電腦</h2>
      <ul className="card-list" aria-label="已連線的電腦">
        {(bridges ?? []).length === 0 && <li className="empty">還沒有連線的電腦。</li>}
        {sortBridges(bridges ?? []).map(bridge => (
          <BridgeItem key={bridge.id} bridge={bridge} revoking={revoking === bridge.id} busy={busy}
            onAskRevoke={() => { setRevoking(bridge.id); }}
            onCancel={() => { setRevoking(''); }}
            onConfirm={() => {
              void run(async () => { await api.revokeBridge(bridge.id); setRevoking(''); setBridges(await api.bridges()); readBridges(); });
            }} />
        ))}
      </ul>
    </section>
  );
}

export function agentStatusLabel(status: Agent['status']) {
  return agentStatusNames[status];
}

