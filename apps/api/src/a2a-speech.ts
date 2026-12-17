import { sql } from 'kysely';
import { extractMentions, mentionPattern, mentionToken } from '@brain-ripple/contracts/chat';
import { dataLevelRank, type DataLevel } from '@brain-ripple/contracts/policy';
import { a2aSpeechReviewReason, type A2aSpeechReviewReason } from './a2a-locked.ts';
import { lockChannels } from './chat.ts';
import type { DbSession, DbTransaction } from './db.ts';
import type { DecisionCards } from './decisions.ts';
import type { TaskRow } from './orchestration.ts';

interface SpeechInput {
  // All context fields come from the current channel/task records, never from an Agent's event.
  channel: { enabled: boolean; guests: boolean; paused: boolean; level: DataLevel; audienceCeiling: DataLevel };
  chain: 'human_requested' | 'agent_initiated';
  taskLevel: DataLevel;
  workItemLevel?: DataLevel;
  body: string;
}

type SpeechDecision =
  | { outcome: 'denied'; reason: 'auto_speak_off' | 'guest_present' | 'agent_paused' | 'permission' }
  | { outcome: 'review'; reason: A2aSpeechReviewReason }
  | { outcome: 'allow'; level: DataLevel; mentions: string[]; body: string };

const audienceMention = /@\[?(?:(?:所有人|頻道|全體|大家|此頻道)|(?:everyone|channel|here|all)\b)/iu;

/** Apply the policy before opening reply tasks, recording usage or writing a channel message. */
export function checkA2aSpeech({ channel, chain, taskLevel, workItemLevel, body }: SpeechInput): SpeechDecision {
  if (channel.guests || workItemLevel === 'public') return { outcome: 'denied', reason: 'guest_present' };
  if (!channel.enabled && chain !== 'human_requested') return { outcome: 'denied', reason: 'auto_speak_off' };
  if (channel.paused) return { outcome: 'denied', reason: 'agent_paused' };

  let level = dataLevelRank[taskLevel] > dataLevelRank[channel.level] ? taskLevel : channel.level;
  if (workItemLevel && dataLevelRank[workItemLevel] > dataLevelRank[level]) level = workItemLevel;
  if (dataLevelRank[level] > dataLevelRank[channel.audienceCeiling]) return { outcome: 'denied', reason: 'permission' };

  const normalized = body.normalize('NFKC');
  if (audienceMention.test(normalized)) return { outcome: 'denied', reason: 'permission' };
  const rawReason = a2aSpeechReviewReason(normalized);
  if (rawReason && rawReason !== 'unclassified') return { outcome: 'review', reason: rawReason };

  const text = normalized.replace(mentionPattern, '').trim();
  const review = a2aSpeechReviewReason(text);
  if (review) return { outcome: 'review', reason: review };
  const mentions = extractMentions(normalized);
  // Agent-supplied label text is never published. The caller must resolve these IDs within the current channel
  // and account for them before creating individual notifications.
  return { outcome: 'allow', level, mentions, body: text };
}

/**
 * Reads the facts for a running task already locked and verified by the Bridge events route. Keep this in
 * that transaction so a guest join and an owner change to the switch are serialized with the post.
 */
export async function checkTaskA2aSpeech(tx: DbTransaction, session: DbSession,
  task: Pick<TaskRow, 'origin_user_id' | 'origin' | 'agent_id' | 'status' | 'data_level' | 'kb_level' | 'thread_level'>
    & { handoff: Pick<TaskRow['handoff'], 'entry' | 'context'> },
  body: string): Promise<SpeechDecision> {
  const entry = task.handoff.entry;
  const denied = { outcome: 'denied', reason: 'permission' } as const;
  if (task.status !== 'running' || task.origin_user_id !== session.userId || entry?.kind !== 'channel') return denied;
  await lockChannels(tx, session, [entry.channel_id]);
  const channel = (await sql<{ enabled: boolean; guests: boolean; paused: boolean; level: DataLevel;
    audience_ceiling: DataLevel | null; human_started: boolean }>`select c.agent_auto_speak as enabled,
      br_channel_has_guest(c.id) as guests, coalesce(speaker.paused, true) as paused, c.data_level as level,
      br_channel_floor(c.id) as audience_ceiling,
      exists (select from messages m where m.tenant_id = c.tenant_id and m.channel_id = c.id
        and m.id = ${entry.message_id} and m.topic = ${entry.topic} and m.author_id = ${session.userId} and m.kind = 'user' and m.deleted_at is null) as human_started
    from channels c left join lateral br_a2a_target(${task.agent_id}, c.id) speaker on true
    where c.tenant_id = ${session.tenantId} and c.id = ${entry.channel_id} and not c.archived
      and br_channel_role(c.tenant_id, c.id) is not null`.execute(tx)).rows.at(0);
  if (!channel?.audience_ceiling) return denied;

  const workItemId = task.handoff.context.work_item_id;
  const workItem = workItemId ? (await sql<{ data_level: DataLevel }>`select data_level from work_items
    where tenant_id = ${session.tenantId} and id = ${workItemId}`.execute(tx)).rows.at(0) : undefined;
  if (workItemId && !workItem) return denied;
  const taskLevel = [task.kb_level, task.thread_level].reduce<DataLevel>((level, source) =>
    source && dataLevelRank[source] > dataLevelRank[level] ? source : level, task.data_level);
  const decision = checkA2aSpeech({
    channel: { ...channel, audienceCeiling: channel.audience_ceiling },
    chain: task.origin === 'person' && channel.human_started ? 'human_requested' : 'agent_initiated',
    taskLevel,
    ...(workItem && { workItemLevel: workItem.data_level }),
    body,
  });
  if (decision.outcome !== 'allow' || decision.mentions.length === 0) return decision;
  const { rows } = await sql<{ id: string; name: string }>`select u.id, u.name
    from channel_members m join "user" u on u.id = m.user_id
    join member_tiers t on t.tenant_id = m.tenant_id and t.user_id = m.user_id
    where m.tenant_id = ${session.tenantId} and m.channel_id = ${entry.channel_id}
      and m.user_id = any(${decision.mentions}::text[]) and t.tier <> 'guest'`.execute(tx);
  const members = new Map(rows.map((row) => [row.id, row]));
  const mentioned = decision.mentions.flatMap((id) => members.get(id) ?? []);
  return {
    ...decision,
    body: [...mentioned.map(mentionToken), decision.body].join(' '),
    mentions: mentioned.map(({ id }) => id),
  };
}

type DispatchSpeechDecision = Exclude<SpeechDecision, { outcome: 'review' }>
  | { outcome: 'confirm_card'; reason: A2aSpeechReviewReason };

export async function gateA2aChannelMessage(tx: DbTransaction, session: DbSession, task: TaskRow, body: string,
  cards: Pick<DecisionCards, 'requestA2aSpeechReview'>): Promise<DispatchSpeechDecision> {
  const decision = await checkTaskA2aSpeech(tx, session, task, body);
  if (decision.outcome !== 'review') return decision;
  const review = await cards.requestA2aSpeechReview(tx, session, task, body, decision.reason);
  return review.outcome === 'pending'
    ? { outcome: 'confirm_card', reason: decision.reason }
    : { outcome: 'denied', reason: 'permission' };
}
