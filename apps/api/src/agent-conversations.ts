import { sql } from 'kysely';
import type { Agent } from '@brain-ripple/contracts/agents';
import {
  agentConversationPreviewMax, agentConversationRecord, agentConversationUnreadMax,
} from '@brain-ripple/contracts/sidebar';
import type { AgentConversation } from '@brain-ripple/contracts/sidebar';

import { agentMentionPattern } from './agents.ts';
import type { AgentAccess } from './agents.ts';
import { notify } from './chat.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { ApiError } from './http.ts';
import { maskStaffMessages } from './task-timeline.ts';

interface ThreadRow {
  key: string;
  id: string | null;
  role: 'user' | 'staff' | null;
  body: string | null;
  created_at: Date | null;
  unread: number;
}

const graphemes = new Intl.Segmenter('zh-Hant', { granularity: 'grapheme' });
/** One line of plain text: mentions read as 「@name」, white space folded, cut to agentConversationPreviewMax with 「…」
 *  (string length, as the contract counts; never in the middle of an emoji or a combined character). */
export function conversationPreview(body: string) {
  const plain = body.replace(agentMentionPattern, (_mention, name: string) => '@' + name).replace(/\s+/gu, ' ').trim();
  if (plain.length <= agentConversationPreviewMax) return plain;
  let cut = '';
  for (const { segment } of graphemes.segment(plain)) {
    if (cut.length + segment.length > agentConversationPreviewMax) break;
    cut += segment;
  }
  return cut.trimEnd() + '…';
}

/** The 幕僚 thread is staff_messages.agent_id NULL; any other Agent's is its id. */
const threadOf = (alias: 's' | 'u', staff: boolean) => staff
  ? sql`${sql.ref(alias + '.agent_id')} is null`
  : sql`${sql.ref(alias + '.agent_id')} = k.id`;

async function threads(tx: DbTransaction, session: DbSession, ids: readonly string[], staff: boolean) {
  if (ids.length === 0) return [];
  // br-allow-summary-details: goes only to the person of this DM, and maskStaffMessages masks the body before it is cut
  return (await sql<ThreadRow>`select k.id as key, m.id, m.role, m.body, m.created_at,
      (select count(*)::int from (select 1 from staff_messages u where u.tenant_id = ${session.tenantId}
        and u.owner_id = ${session.userId} and ${threadOf('u', staff)} and u.role = 'staff'
        and not u.receipt and u.seq > coalesce(p.last_read_seq, 0) limit ${agentConversationUnreadMax + 1}) c) as unread
    from unnest(${ids}::text[]) k(id)
    left join agent_read_positions p on p.tenant_id = ${session.tenantId} and p.user_id = ${session.userId}
      and p.agent_id = k.id
    left join lateral (select s.id, s.role, s.body, s.created_at from staff_messages s
      where s.tenant_id = ${session.tenantId} and s.owner_id = ${session.userId} and ${threadOf('s', staff)}
        and not s.receipt
      order by s.seq desc limit 1) m on true`.execute(tx)).rows;
}

/** The caller's entries: the 幕僚 first, then the rest in GET /api/agents order; `only` keeps one Agent's. */
export async function agentConversations(tx: DbTransaction, session: DbSession, access: AgentAccess, only?: string) {
  const usable = (await access.usable(tx, session)).filter((agent) => !only || agent.id === only);
  const ordered: Agent[] = [...usable.filter((agent) => agent.kind === 'staff'), ...usable.filter((agent) => agent.kind !== 'staff')];
  const rows = new Map([
    ...await threads(tx, session, ordered.filter((agent) => agent.kind === 'staff').map((agent) => agent.id), true),
    ...await threads(tx, session, ordered.filter((agent) => agent.kind !== 'staff').map((agent) => agent.id), false),
  ].map((row) => [row.key, row]));
  const last = ordered.flatMap((agent) => {
    const row = rows.get(agent.id);
    return row?.id && row.body !== null ? [{ key: agent.id, body: row.body }] : [];
  });
  const masked = new Map((await maskStaffMessages(tx, session, access, last)).map((message) => [message.key, message.body]));
  return ordered.map((agent): AgentConversation => {
    const row = rows.get(agent.id);
    const body = masked.get(agent.id);
    return agentConversationRecord.parse({
      agent_id: agent.id,
      staff: agent.kind === 'staff',
      last_message: row?.id && row.role && row.created_at && body !== undefined
        ? { id: row.id, role: row.role, preview: conversationPreview(body), created_at: row.created_at.toISOString() }
        : null,
      unread: Math.min(row?.unread ?? 0, agentConversationUnreadMax),
      unread_more: (row?.unread ?? 0) > agentConversationUnreadMax,
    });
  });
}

/** POST …/:agentId/read: up to messageId (default: the thread's last message now), never back. An Agent the caller
 *  cannot use now, or a message not in this thread of theirs, is 404. Tells the caller's own sockets. */
export async function markConversationRead(tx: DbTransaction, session: DbSession, access: AgentAccess, agentId: string,
  messageId?: string) {
  const found = await access.levelOf(tx, session, agentId);
  if (!found) throw new ApiError('NOT_FOUND');
  const staff = found.row.kind === 'staff';
  const thread = staff ? sql`agent_id is null` : sql`agent_id = ${agentId}`;
  const seq = (await sql<{ seq: string | null }>`select max(seq)::text as seq from staff_messages
    where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and ${thread}
    ${messageId ? sql`and id = ${messageId}` : sql``}`.execute(tx)).rows[0]?.seq ?? null;
  if (messageId && seq === null) throw new ApiError('NOT_FOUND');
  if (seq !== null) {
    await sql`insert into agent_read_positions (tenant_id, user_id, agent_id, last_read_seq)
      values (${session.tenantId}, ${session.userId}, ${agentId}, ${seq})
      on conflict (tenant_id, user_id, agent_id) do update
        set last_read_seq = greatest(agent_read_positions.last_read_seq, excluded.last_read_seq)`
      .execute(tx);
    await notify(tx, { tenant_id: session.tenantId, scope: 'agent', conversation_id: agentId,
      kind: 'agent_conversation.changed', user_id: session.userId });
  }
  const entry = (await agentConversations(tx, session, access, agentId)).at(0);
  if (!entry) throw new ApiError('NOT_FOUND');
  return entry;
}

export async function tellRewrittenThreads(tx: DbTransaction, session: DbSession,
  tasks: readonly { id: string; origin_user_id: string }[]) {
  if (tasks.length === 0) return;
  for (const userId of [...new Set(tasks.map((task) => task.origin_user_id))].sort()) {
    const ids = tasks.filter((task) => task.origin_user_id === userId).map((task) => task.id);
    await sql`select set_config('app.user_id', ${userId}, true)`.execute(tx);
    const threads = (await sql<{ agent_id: string | null }>`select distinct coalesce(m.agent_id, a.id) as agent_id
      from staff_messages m left join agents a on a.tenant_id = m.tenant_id and a.owner_id = m.owner_id and a.kind = 'staff'
      where m.tenant_id = ${session.tenantId} and m.owner_id = ${userId} and m.task_id = any(${ids}::text[])`.execute(tx)).rows;
    for (const { agent_id: agentId } of threads) {
      if (!agentId) continue;
      await notify(tx, { tenant_id: session.tenantId, scope: 'agent', conversation_id: agentId,
        kind: 'agent_conversation.changed', user_id: userId });
    }
  }
  await sql`select set_config('app.user_id', ${session.userId}, true)`.execute(tx);
}

/** The entry of the thread a staff message is in, for the realtime push after it; null when the reader cannot use
 *  that Agent now. */
export async function conversationOfMessage(tx: DbTransaction, session: DbSession, access: AgentAccess,
  agentId: string | null | undefined) {
  const id = agentId ?? (await sql<{ id: string }>`select id from agents where tenant_id = ${session.tenantId}
    and owner_id = ${session.userId} and kind = 'staff'`.execute(tx)).rows.at(0)?.id;
  if (!id) return null;
  return (await agentConversations(tx, session, access, id)).at(0) ?? null;
}
