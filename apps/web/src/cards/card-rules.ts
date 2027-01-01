import { hiddenAgentId } from '@brain-ripple/contracts/a2a';
import type { AgentTask, Approval, DecisionCard } from '@brain-ripple/contracts/a2a';
import type { Agent } from '@brain-ripple/contracts/agents';
import { asksEachTime } from '@brain-ripple/contracts/desktop';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';
import { paymentAction, paymentApprovalMinutes } from '@brain-ripple/contracts/takeover-payment';
import type { TakeoverCard } from '@brain-ripple/contracts/takeover-payment';

// ---- Decision cards --------------------------------------------------------------------------------

export type DecisionCardState = 'pending' | 'answered' | 'expired' | 'stopped';

/** A pending card past its due time already counts as expired (the server applies on_timeout). */
export function decisionCardState(card: Pick<DecisionCard, 'status' | 'due_at'>, now = Date.now()): DecisionCardState {
  if (card.status === 'pending') return Date.parse(card.due_at) <= now ? 'expired' : 'pending';
  return card.status;
}

/** Only the original asker answers, and only while the card is pending. */
export function canAnswerDecisionCard(card: Pick<DecisionCard, 'status' | 'due_at' | 'origin_user_id'>, me: string, now = Date.now()) {
  return card.origin_user_id === me && decisionCardState(card, now) === 'pending';
}

/** What happens when nobody answers in time. The default is to stay where it is. */
export const decisionTimeoutWords: Record<DecisionCard['on_timeout'], string> = {
  stay: '時間到了還沒選：停在原地，工作會等你回來決定或取消。',
  recommended: '時間到了還沒選：照 Agent 建議的選項繼續。',
  cancel: '時間到了還沒選：取消這項工作。',
};

/** What a screen reader calls the card: its question, in the words the card itself shows. */
export function decisionCardName(card: Pick<DecisionCard, 'question'>) {
  return '決定卡：' + card.question;
}

/** The send button is named for the option it sends; nothing picked → nothing to send. */
export function decisionSendLabel(card: Pick<DecisionCard, 'options'>, picked: string | undefined) {
  const option = card.options.find(item => item.id === picked);
  return option ? `選「${option.label}」並送出` : '先選一個選項';
}

export function answeredLabel(card: Pick<DecisionCard, 'options' | 'answer'>) {
  const option = card.options.find(item => item.id === card.answer?.option_id);
  return option ? `已選「${option.label}」` : '已回答';
}

// ---- Approval cards --------------------------------------------------------------------------------

export interface ApprovalActions {
  state: 'pending' | 'kept' | 'closed';
  approve: boolean;
  reject: boolean;
  /** 「保留草稿」: pause the task and keep its content (asker only). */
  keepDraft: boolean;
  /** A kept draft: send it for approval again, once. */
  resubmit: boolean;
  /** Cancel the task: a kept draft's asker, and a pending card's asker once its Agent is hidden from them. */
  cancel: boolean;
  /** Why the buttons are off for me, or null when they are not. */
  notice: string | null;
}

export function approvalAgentHidden(approval: Pick<Approval, 'agent_id' | 'hidden'>) {
  return approval.hidden === true || approval.agent_id === hiddenAgentId;
}

export const notAskerNotice = '只有原始提問人可以決定。';
export const hiddenAgentNotice = '這個 Agent 你已經看不到，只能取消這件工作。';

export function canDecideApproval(approval: Pick<Approval, 'origin_user_id' | 'agent_id' | 'hidden'>, me: string) {
  return approval.origin_user_id === me && !approvalAgentHidden(approval);
}

export function canCancelApprovalTask(approval: Pick<Approval, 'origin_user_id'>, me: string) {
  return approval.origin_user_id === me;
}

/** What a card tells me when I cannot decide it: not mine, or mine for an Agent I can no longer see. */
export function approvalNotice(approval: Pick<Approval, 'origin_user_id' | 'agent_id' | 'hidden'>, me: string) {
  if (approval.origin_user_id !== me) return notAskerNotice;
  return approvalAgentHidden(approval) ? hiddenAgentNotice : null;
}

/**
 * Which buttons an A3 card offers: 核准, 拒絕 and 保留草稿 for the asker (canDecideApproval), as is resubmitting a
 * kept draft. Cancelling is the asker's whenever the card is open, and the only button left once the Agent is hidden
 * from them. An expired or used card offers nothing.
 */
export function approvalActions(
  approval: Pick<Approval, 'action' | 'detail' | 'status' | 'expires_at' | 'origin_user_id' | 'agent_id' | 'hidden' | 'kind'>, me: string, now = Date.now(),
): ApprovalActions {
  const none = { approve: false, reject: false, keepDraft: false, resubmit: false, cancel: false, notice: null };
  const decide = canDecideApproval(approval, me);
  const cancel = canCancelApprovalTask(approval, me);
  const notice = approvalNotice(approval, me);
  const payment = isPaymentApproval(approval);
  if (approval.status === 'pending' && Date.parse(approval.expires_at) > now) {
    return {
      ...none, state: 'pending', approve: decide && hasApprovableDetail(approval), reject: decide,
      // A Computer Use step is done now or not at all: the server refuses a draft of it.
      keepDraft: decide && !payment && approval.kind !== 'computer_use', cancel: cancel && !decide, notice,
    };
  }
  if (approval.status === 'kept') return { ...none, state: 'kept', resubmit: decide && !payment, cancel, notice };
  return { ...none, state: 'closed' };
}

// ---- Task progress ---------------------------------------------------------------------------------

/** The step a task is on, while it works. A wait or an end has its own words on the card, and the last step would be stale. */
export function stepNow(task: Pick<AgentTask, 'status' | 'progress'>): string | undefined {
  return task.status === 'running' ? task.progress ?? undefined : undefined;
}

export function canSeeSteps(task: Pick<AgentTask, 'handoff'>, me: string) {
  return task.handoff.origin_user_id === me;
}

// ---- Time ------------------------------------------------------------------------------------------

/** 「還有 3 小時」, 「還有 20 分鐘」, 「已過期」: how long until a deadline, in plain words. */
export const soonMs = 60 * 60 * 1000;
export function expiresSoon(iso: string, now = Date.now()) {
  const left = Date.parse(iso) - now;
  return left > 0 && left < soonMs;
}

/**
 * Decision card emphasis from the contract fields only (no guessing from the risk text): a filled risk or 「逾時採用建議」
 * warns; 「逾時取消工作」 is the danger state.
 */
export function decisionEmphasis(card: Pick<DecisionCard, 'risk' | 'on_timeout'>) {
  return {
    card: card.on_timeout === 'cancel' ? ' has-danger' : card.risk || card.on_timeout === 'recommended' ? ' has-warning' : '',
    risk: card.risk ? 'warn-row' : undefined,
    timeout: card.on_timeout === 'cancel' ? 'danger-row' : card.on_timeout === 'recommended' ? 'warn-row' : undefined,
  };
}

export function timeLeft(iso: string, now = Date.now()) {
  const minutes = Math.floor((Date.parse(iso) - now) / 60_000);
  if (minutes <= 0) return '已過期';
  if (minutes < 60) return `還有 ${String(minutes)} 分鐘`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `還有 ${String(hours)} 小時`;
  return `還有 ${String(Math.floor(hours / 24))} 天`;
}

export const shortTime = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export function when(iso: string) {
  return shortTime.format(new Date(iso));
}

export const taskEndedNotice = '這件工作已經結束了。';
export const taskAlreadyEnded = (problem: unknown) =>
  typeof problem === 'object' && problem !== null && 'status' in problem && problem.status === 409;

/** An Agent's question that a check held back, which its owner may send. A held card without 核准 stays the plain choice
 *  it was, and an option that an Agent itself called approve comes without a draft. */
export function isHeldQuestion(card: Pick<DecisionCard, 'held_message_id' | 'ask_agent_ids' | 'speech_draft' | 'options'>) {
  return !card.held_message_id && card.ask_agent_ids !== undefined && card.speech_draft !== undefined
    && card.options.some(option => option.id === 'approve');
}

/** why 核准 did not go out now (the server checked again; the card stays until the owner tries again or drops it). */
const heldReleaseRefusals: Partial<Record<string, string>> = {
  guest_present: '頻道裡有訪客，現在不能發出這則回覆。',
  auto_speak_off: '頻道關閉了 Agent 自動發言，現在不能發出。',
  agent_paused: 'Agent 已暫停，先恢復再核准。',
  level: '頻道或成員的資料等級不允許發出這則回覆。',
  not_usable: '頻道或成員的資料等級不允許發出這則回覆。',
  not_accepting: '提問的 Agent 現在不收回覆。',
  daily_limit: '超過 Agent 今天的點名上限，拿掉或減少 @ 再核准。',
  hourly_limit: '超過 Agent 這一小時的點名上限，拿掉或減少 @ 再核准。',
  reply_closed: '這則回覆已經處理過了。',
};
export const heldReleaseRefusalWords = (reason: string) => heldReleaseRefusals[reason] ?? '你現在不能發出這則回覆。';

/** The same for a held question. */
const heldQuestionRefusals: Partial<Record<string, string>> = {
  guest_present: '頻道裡有訪客，現在不能發出這則提問。',
  auto_speak_off: '頻道關閉了 Agent 自動發言，現在不能發出。',
  agent_paused: 'Agent 已暫停，先恢復再核准。',
  level: '頻道或成員的資料等級不允許發出這則提問。',
  not_usable: '要問的 Agent 現在不能用，這則提問沒有發出。',
  not_accepting: '要問的 Agent 現在不收提問。',
  daily_limit: '今天 Agent 發言或點名的次數已經到上限，明天可以再核准。',
  hourly_limit: '這一小時 Agent 發言或點名的次數已經到上限，晚一點可以再核准。',
  thread_limit: '這個主題裡 Agent 連續來回的次數到上限了。你或任何人在同一個主題發一則訊息後，就可以再核准。',
  reply_closed: '這則提問已經處理過了。',
  // Other reasons come as this one too, so it does not say that a name for everyone is the only one.
  permission: '你不能這樣發出這則提問。如果內容有 @所有人 或 @頻道，先拿掉再核准。',
};
export const heldQuestionRefusalWords = (reason: string) => heldQuestionRefusals[reason] ?? '這則提問現在不能發出，請稍後再試。';

/** 409 CHANNEL_ARCHIVED for a held reply or question: the card is still open, unlike the other 409s. */
export const heldChannelArchivedWords = '頻道已封存，現在不能發出。頻道解除封存後，可以再核准。';

// ---- payment approval and 「請你接手」 ---------------------------------------------------------------------

/** One row of a payment card, read from the server-built detail (contracts paymentDetail): label and value. */
export interface PaymentRow { label: string; value: string }

export function isPaymentApproval(approval: Pick<Approval, 'action'>) {
  return approval.action === paymentAction;
}

export function hasApprovableDetail(approval: Pick<Approval, 'action' | 'detail'>) {
  return !isPaymentApproval(approval) || paymentRows(approval) !== null;
}

const paymentLabels = ['商家', '付款服務', '品項', '小計', '運費', '稅', '總額'];

/**
 * A payment.checkout card's rows, or null for any other card (it then shows its detail as text). The server builds
 * this detail from the checked request and refuses a plain action_request with this action, so the rows are its own;
 * a line it does not know makes the whole card fall back to text, never a half-read table.
 */
export function paymentRows(approval: Pick<Approval, 'action' | 'detail'>): PaymentRow[] | null {
  if (approval.action !== paymentAction) return null;
  const rows: PaymentRow[] = [];
  for (const line of approval.detail.split('\n')) {
    const at = line.indexOf('：');
    const label = at > 0 ? line.slice(0, at) : '';
    if (!paymentLabels.includes(label)) return null;
    rows.push({ label, value: line.slice(at + 1) });
  }
  return rows.some((row) => row.label === '商家') && rows.some((row) => row.label === '總額') ? rows : null;
}

// ---- filling a login ------------------------------------------------------------------------------------------

const fillFieldNames = { username: '帳號', password: '密碼', totp: '驗證碼' } as const;

/** What a card that fills a login says instead of its detail, or null for any other card. The name is the person's own
 *  and the site is the page's, both from this Mac and never from the Agent (contracts desktop.ts computerUseRequest). */
export function fillRows(approval: Pick<Approval, 'computer_use'>): PaymentRow[] | null {
  const fill = approval.computer_use?.fill;
  return fill ? [
    { label: '登入項目（你取的名稱）', value: fill.item_name },
    { label: '填入', value: fillFieldNames[fill.field] },
    { label: '網站', value: fill.site },
  ] : null;
}

export const fillTitle = '填入登入資料';

/** Said on the card of a password or a code; a user name follows this Mac's setting. */
export function fillNotice(approval: Pick<Approval, 'computer_use'>) {
  return approval.computer_use && asksEachTime(approval.computer_use)
    ? '密碼和驗證碼每次都會問你，這次核准只填這一次。網頁換了，這次核准就作廢。' : null;
}

// ---- typing ---------------------------------------------------------------------------------------------------

export interface TypedText { label: string; text: string }

/** What the server writes in place of words that look like a key or a password (packages/audit maskedText). */
const masked = '[已遮蔽]';

/**
 * The words a Computer Use step types, and what the card calls them; null on any other card. They are in text_preview
 * only, never in the detail (contracts desktop.ts computerUseRequest). text_length counts them before anything was cut
 * or masked, so the same length means that all of them are here. When some are not, the label says so: how many places
 * do not show, and whether the end may be missing. Cut text ends in 「…」, unless what was masked ran to the end.
 */
function countedText(approval: Pick<Approval, 'computer_use'>): TypedText | null {
  const step = approval.computer_use;
  const text = step?.text_preview ?? null;
  if (!step || text === null) return null;
  const length = step.text_length;
  // Removed work keeps its old length, which says nothing about these words.
  if (text === taskRemovedLabel) return { label: '要打的字', text };
  const places = text.split(masked).length - 1;
  const gaps = places > 0 ? [`有 ${String(places)} 處沒有顯示`] : [];
  const called = (facts: readonly string[]) => ({ label: `要打的字（${facts.join('，')}）`, text });
  if (length === undefined) return called([...gaps, '可能只看得到開頭']);
  const total = `共 ${String(length)} 字`;
  if (length === text.length) return length === 0 ? { ...called([total]), text: '（沒有字，欄位可能會被清空）' } : called([total]);
  if (places === 0) return called([total, '這裡只看得到開頭']);
  const mayBeCut = text.endsWith('…') || text.endsWith(masked);
  return called([total, ...gaps, ...(mayBeCut ? ['可能只看得到開頭'] : [])]);
}

/** The most characters an older card holds. Its text was cut to this twice: by the Bridge before it was masked, with a
 *  「…」, and by the service after, with none, which can leave one character less. A newer card has all of the text. */
const olderCardMax = 80;

/** Whether all of the text is surely on the card, but for what is masked: longer than an older card can be, or too
 *  short for either cut. A longer text whose card is short looks the same cut or not, so it is not sure. */
const surelyWhole = (text: string, length: number) =>
  text.length > olderCardMax || (length <= olderCardMax && text.length < olderCardMax - 1);

/** A line break at the end does not show, nor does one with only spaces after it. Any other blank has its code there. */
const breakAtEnd = /[\r\n][ \t\u3000]*$/;

/**
 * What the card calls the words a step types (countedText), without a doubt about the end when all of them are surely
 * here, and with a warning when they end with a line break: it runs a command in a terminal and sends in a chat app.
 */
export function typedText(approval: Pick<Approval, 'computer_use'>): TypedText | null {
  const typed = countedText(approval);
  if (!typed) return null;
  const { text } = typed;
  const length = approval.computer_use?.text_length;
  const whole = length !== undefined && surelyWhole(text, length);
  const label = whole ? typed.label.replace('，可能只看得到開頭', '') : typed.label;
  return { label: breakAtEnd.test(text) ? label.replace(/）$/, '，結尾有換行，可能會直接送出或執行）') : label, text };
}

// ---- allowing an App for the whole conversation -----------------------------------------------------------------

/** The ids of the person's messages that are surely in the DM's current conversation (inCurrentConversation). `shown` is
 *  every message of the DM, oldest first, the Agent's own too; `extras` has the messages that the DM's history or a send
 *  from here told about, with their 「新對話」 marks. One that is not in it, such as a message from another device, may
 *  have started a new conversation: until the history is read again, neither it nor any message before it counts. */
export function currentMessages(
  shown: readonly { id: string; role: string }[], extras: ReadonlyMap<string, { context_start?: boolean | undefined }>,
): ReadonlySet<string> {
  const asked = shown.filter(item => item.role === 'user').map(item => ({ id: item.id, context_start: extras.get(item.id)?.context_start }));
  return new Set(asked.filter((item, at) => asked.slice(at).every(later => extras.has(later.id)) && inCurrentConversation(asked, item.id))
    .map(item => item.id));
}

/** The Mac that may offer the allow-this-App button on this card, or null where the card never offers it:
 *  - a Computer Use step that is still waiting (an ordinary approval card or an MCP card has no App);
 *  - not one that fills a password or a code: those are asked every time (asksEachTime);
 *  - the asker's own card, not one for an Agent hidden from them (canDecideApproval);
 *  - in the DM it belongs to, with the person's own 幕僚 or one of their own personal Agents (never a team Agent);
 *  - in that DM's current conversation (`current`, inCurrentConversation): a card above the newest 「新對話」 line can
 *    only be approved once, as the server makes no grant for an older conversation.
 * The page then shows it only in the app on that Mac (allow-app.tsx). The server checks it all again by itself. */
export function allowAppMac(
  approval: Pick<Approval, 'kind' | 'computer_use' | 'bridge_id' | 'status' | 'expires_at' | 'origin_user_id' | 'agent_id' | 'hidden'>,
  dmAgent: Pick<Agent, 'id' | 'kind' | 'owner_id'>, me: string, current: boolean, now = Date.now(),
): string | null {
  const step = approval.kind === 'computer_use' ? approval.computer_use : null;
  if (!step || asksEachTime(step) || !approval.bridge_id || !current) return null;
  if (approval.status !== 'pending' || Date.parse(approval.expires_at) <= now || !canDecideApproval(approval, me)) return null;
  const ownDm = approval.agent_id === dmAgent.id && dmAgent.owner_id === me && (dmAgent.kind === 'staff' || dmAgent.kind === 'personal');
  return ownDm ? approval.bridge_id : null;
}

/** Whether the person's message `id` is in the DM's current conversation: none of their later messages in `asked` (the
 *  DM's own messages, oldest first) started a new one. The message that starts it is in it. Same as the server's
 *  br_task_conversation: no 「＋ 新對話」 after the message that asked. */
export function inCurrentConversation(asked: readonly { id: string; context_start?: boolean | undefined }[], id: string): boolean {
  const at = asked.findIndex(item => item.id === id);
  return at >= 0 && !asked.slice(at + 1).some(item => item.context_start);
}

export const paymentBoundNotice = `只付給上面的網站、照上面的總額。付款頁的網址或金額不一樣，這次核准就作廢，會再問你一次。核准後 ${String(paymentApprovalMinutes)} 分鐘內有效，只能用一次。`;

export interface TakeoverActions { state: 'waiting' | 'closed'; done: boolean; cancel: boolean }

/** A waiting card past its expires_at already counts as expired (the server ends the run). */
export function takeoverActions(card: Pick<TakeoverCard, 'state' | 'expires_at'>, now = Date.now()): TakeoverActions {
  const waiting = card.state === 'waiting' && Date.parse(card.expires_at) > now;
  return { state: waiting ? 'waiting' : 'closed', done: waiting, cancel: waiting };
}

export const takeoverStateText: Record<TakeoverCard['state'], string> = {
  waiting: '等你',
  done: '你已接手完成，Agent 繼續',
  cancelled: '你選了不做，工作已停止',
  expired: '接手已逾時，工作暫停',
};

