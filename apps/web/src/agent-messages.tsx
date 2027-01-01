import { useEffect, useState } from 'react';
import type { AgentMessageLock, Message } from '@brain-ripple/contracts/chat';
import type { AgentKind } from '@brain-ripple/contracts/agents';

import { AgentReply } from './agent-reply/agent-reply.tsx';

export type AgentMessageKind = AgentKind;
export const lockedCategories = ['account', 'money', 'permission', 'commitment', 'people_and_legal', 'unclassified'] as const satisfies readonly AgentMessageLock[];
export type LockedCategory = AgentMessageLock;

/** messageRecord's ask_summary; an older server does not say how many replies are held for their owner. */
export type AskSummary = Omit<NonNullable<Message['ask_summary']>, 'held'> & { held?: number | undefined };

export interface AgentMessageFields {
  agent_id: string;
  agent_owner_id: string;
  agent_kind?: AgentMessageKind | undefined;
  agent_name?: string | undefined;
  expects_reply?: boolean | undefined;
  reply_to?: string | undefined;
  depth?: number | undefined;
  ask_summary?: AskSummary | undefined;
  locked?: LockedCategory | undefined;
}

/** A channel row from GET /api/channels/:id/messages that an Agent wrote: kind 'agent_message' and the stamps. */
export type AgentChannelMessage = Message & { kind: 'agent_message'; agent_id: string; agent_owner_id: string };
export type ChannelMessage = Message;

/** An Agent's row with both stamps; a row missing either shows as a plain line (an older or partial server). */
export function isAgentMessage(message: Message): message is AgentChannelMessage {
  return message.kind === 'agent_message' && message.agent_id !== undefined && message.agent_owner_id !== undefined;
}

/** Only the stamped fields, so a line never carries anything else the row had. */
export function agentFields(message: AgentChannelMessage): AgentMessageFields {
  return {
    agent_id: message.agent_id, agent_owner_id: message.agent_owner_id, agent_kind: message.agent_kind,
    agent_name: message.agent_name, expects_reply: message.expects_reply, reply_to: message.reply_to,
    depth: message.depth, ask_summary: message.ask_summary, locked: message.locked,
  };
}

export const lockedLabels: Record<LockedCategory, string> = {
  account: '帳號', money: '金額', permission: '權限', commitment: '承諾', people_and_legal: '人事法務', unclassified: '待確認',
};

/** The Agent's fixed sentence for a blocked reply. The row's own text is never shown. */
export function lockedSentence(category: LockedCategory) {
  return `這題涉及${lockedLabels[category]}，我不能自動回。已請負責人確認`;
}

/** Whose Agent spoke: 「公司 Agent」, 「小安 的個人 Agent」 or 「小安 的幕僚」. The owner is the server's stamp. */
export function agentRoleLabel(kind: AgentMessageKind | undefined, ownerName: string) {
  if (kind === 'team') return '公司 Agent';
  if (kind === 'staff') return `${ownerName} 的幕僚`;
  if (kind === 'personal') return `${ownerName} 的個人 Agent`;
  return `${ownerName} 的 Agent`;
}

/**
 * 「等 3 個 Agent 回覆中」 while the group waits; 「5 個裡 3 個回覆」 once it timed out or was
 * closed early (nobody left to wait for, or stopped); nothing for one Agent.
 * Held replies are no longer waited for; askHeldText names them apart.
 */
// deadline_at is required in the contract; without one the group is still waiting.
export function askStatusText(summary: (Omit<AskSummary, 'deadline_at'> & { deadline_at?: string | undefined }) | undefined, now: number) {
  if (!summary || summary.expected < 2) return null;
  const { expected, replied } = summary;
  const held = Math.max(0, summary.held ?? 0);
  if (held === 0 && replied >= expected) return `${String(expected)} 個都回覆了`;
  const waiting = expected - replied - held;
  const over = summary.deadline_at !== undefined && Date.parse(summary.deadline_at) <= now;
  if (over || summary.closed === true || waiting <= 0) return `${String(expected)} 個裡 ${String(replied)} 個回覆`;
  return `等 ${String(waiting)} 個 Agent 回覆中`;
}

/** 「1 個待負責人確認」 after the count of replies, for a group ask with replies held for their owner. */
export function askHeldText(summary: Pick<AskSummary, 'expected' | 'held'> | undefined) {
  if (!summary || summary.expected < 2) return null;
  const held = Math.max(0, summary.held ?? 0);
  return held > 0 ? `${String(held)} 個待負責人確認` : null;
}

/** The channel allows Agents to speak on their own; the title row says so. */
export function autoSpeakOn(channel: object | undefined) {
  return !!channel && 'agent_auto_speak' in channel && channel.agent_auto_speak === true;
}

export interface AgentMessageMetaProps {
  fields: AgentMessageFields;
  ownerName: string;
  agentName: string;
}

/** The top row says only who spoke: the name, the Agent badge, whose Agent, and the lock. It wraps; nothing is cut. */
export function AgentMessageMeta({ fields, ownerName, agentName }: AgentMessageMetaProps) {
  return (
    <>
      <strong className="agent-message-name">{agentName}</strong>
      <span className="agent-badge">Agent</span>
      <span className="agent-role">{agentRoleLabel(fields.agent_kind, ownerName)}</span>
      {fields.locked && <span className="agent-tag locked">🔒 鎖住：{lockedLabels[fields.locked]}</span>}
    </>
  );
}

/** The line above a reply's text: 「↩ 回覆 小研 的訊息」, or 「較早的訊息」 when that message is not loaded. */
export function AgentReplyTo({ fields, author, onReplyTo }: {
  fields: AgentMessageFields; author: string | undefined; onReplyTo?: ((messageId: string) => void) | undefined;
}) {
  const replyTo = fields.reply_to;
  if (!replyTo || !onReplyTo) return null;
  return (
    <button type="button" className="link reply-to" onClick={() => { onReplyTo(replyTo); }}>
      ↩ 回覆 <span className="reply-to-whom">{author ? `${author} 的訊息` : '較早的訊息'}</span>
    </button>
  );
}

/** The small line under a group ask: how many replied, and how many wait for their owner. */
export function AgentAskStatus({ fields, now }: {
  fields: AgentMessageFields;
  /** Tests pin the clock; on screen it is read once and again when a waiting group reaches its deadline. */
  now?: number | undefined;
}) {
  const [clock, setClock] = useState(() => now ?? Date.now());
  const deadline = fields.ask_summary?.deadline_at;
  useEffect(() => {
    if (now !== undefined || deadline === undefined) return;
    const wait = Date.parse(deadline) - Date.now();
    if (!(wait > 0)) return;
    // 「等 N 個 Agent 回覆中」 turns into 「N 個裡 M 個回覆」 at the deadline even if no new row arrives.
    const timer = setTimeout(() => { setClock(Date.now()); }, Math.min(wait + 1000, 2 ** 31 - 1));
    return () => { clearTimeout(timer); };
  }, [deadline, now]);
  const status = askStatusText(fields.ask_summary, now ?? clock);
  if (!status) return null;
  const held = askHeldText(fields.ask_summary);
  return (
    <p className="agent-ask" role="status">
      {'○ ' + status}{held && <span className="agent-held">{' · ' + held}</span>}
    </p>
  );
}

/** The message text; a locked reply shows only the fixed sentence, whatever text the row carries. */
export function AgentMessageText({ fields, body, me }: { fields: AgentMessageFields; body: string; me: string }) {
  if (fields.locked) return <p className="locked-reply">{lockedSentence(fields.locked)}</p>;
  return <AgentReply text={body} me={me} />;
}

