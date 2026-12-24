import { sql } from 'kysely';
import { extractMentions, limits, mentionPattern, mentionToken } from '@brain-ripple/contracts/chat';
import { memoryCleanText } from '@brain-ripple/contracts/memory';
import { dataLevelRank, type DataLevel } from '@brain-ripple/contracts/policy';
import { a2aFixedSentence, a2aSpeechReviewReason, type A2aSpeechReviewReason } from './a2a-locked.ts';
import { lockChannels } from './chat.ts';
import type { DbSession, DbTransaction } from './db.ts';
import type { DecisionCards } from './decisions.ts';
import { askersOwn, localChannelRefusal } from './local-scope.ts';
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

type SpeechTask = Pick<TaskRow, 'origin_user_id' | 'origin' | 'agent_id' | 'status' | 'data_level' | 'kb_level'
  | 'thread_level' | 'local_touched' | 'limited_touched' | 'local_notes_read'> & { handoff: Pick<TaskRow['handoff'], 'entry' | 'context'> };

const audienceWord = /@\s*(?:\[\s*)?(?:所有人|此?[頻频]道|全[體体]|大家|(?:everyone|channel|here|all)\b)/iu;
/**
 * Whether a text (NFKC) calls everybody at once. It is read as it is written, where a hidden character ends a word, and
 * as people see it, without the hidden characters.
 */
const audienceMention = { test: (text: string) => audienceWord.test(text) || audienceWord.test(memoryCleanText(text)) };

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
  // The server's sentence, not the Agent's spelling of it: case, punctuation and spacing are not a channel for data.
  const sentence = a2aFixedSentence(text);
  if (sentence === null) return { outcome: 'review', reason: 'unclassified' };
  const mentions = extractMentions(normalized);
  // Agent-supplied label text is never published. The caller must resolve these IDs within the current channel
  // and account for them before creating individual notifications.
  return { outcome: 'allow', level, mentions, body: sentence };
}

/**
 * Reads the facts for a running task already locked and verified by the Bridge events route. Keep this in
 * that transaction so a guest join and an owner change to the switch are serialized with the post.
 * `task` is the row read under that lock, with what this batch itself reported.
 * replyTaskId is given for a reply only: its source is the whole chain's, which the server reads from the
 * question that waits for this task. An Agent message the same task starts itself stays 'agent_initiated'.
 * toAgentIds: the Agents the message reaches (the asked ones; for a reply, the Agent it answers).
 */
export async function checkTaskA2aSpeech(tx: DbTransaction, session: DbSession, task: SpeechTask,
  body: string, replyTaskId?: string, toAgentIds: readonly string[] = []): Promise<SpeechDecision> {
  // Work that used files on the asker's computer, or was given words of such a run, writes nothing in a channel: no
  // message, no confirm card.
  if (localChannelRefusal(task, 'words')) return { outcome: 'denied', reason: 'permission' };
  // Work that read what only some people may read reaches its asker's own Agents only: no message, no confirm card.
  if (await reachesOthers(tx, session, task, toAgentIds, replyTaskId !== undefined)) return { outcome: 'denied', reason: 'permission' };
  return checkChannelSpeech(tx, session, task, body, replyTaskId);
}

/**
 * The Bridge routes ask the same before this check (agentMessage, agentAsk, agentReply) and audit it as 'limited_source';
 * here it is asked again on the locked task, so no caller can skip it. One Agent among those reached that is not the
 * asker's own (a company Agent too) refuses the message. A reply always answers an Agent: one that names none is refused.
 * This layer answers 'permission' only and writes no 'limited_source' audit row: those three routes refuse first and
 * write it. A new caller that does not go through them must write that audit row itself before calling here.
 */
async function reachesOthers(tx: DbTransaction, session: DbSession, task: SpeechTask, toAgentIds: readonly string[],
  reply: boolean) {
  if (!task.limited_touched) return false;
  const reached = [...new Set(toAgentIds)];
  if (reply && reached.length === 0) return true;
  for (const id of reached) {
    if (!await askersOwn(tx, session.tenantId, task.origin_user_id, 'agent:' + id)) return true;
  }
  return false;
}

async function checkChannelSpeech(tx: DbTransaction, session: DbSession, task: SpeechTask,
  body: string, replyTaskId?: string): Promise<SpeechDecision> {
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
  const personStarted = (task.origin === 'person' && channel.human_started)
    || (replyTaskId !== undefined && (await sql<{ started: boolean }>`
      select br_a2a_reply_started(${replyTaskId}) as started`.execute(tx)).rows.at(0)?.started === true);
  const decision = checkA2aSpeech({
    channel: { ...channel, audienceCeiling: channel.audience_ceiling },
    chain: personStarted ? 'human_requested' : 'agent_initiated',
    taskLevel,
    ...(workItem && { workItemLevel: workItem.data_level }),
    body,
  });
  if (decision.outcome !== 'allow' || decision.mentions.length === 0) return decision;
  // Channel membership alone: a channel with a guest was refused above, and member_tiers shows a person their own tier
  // only (tier_read), so joining it would drop everybody else unless the owner is core.
  const { rows } = await sql<{ id: string; name: string }>`select u.id, u.name
    from channel_members m join "user" u on u.id = m.user_id
    where m.tenant_id = ${session.tenantId} and m.channel_id = ${entry.channel_id}
      and m.user_id = any(${decision.mentions}::text[])`.execute(tx);
  // The server's order (member id), not the Agent's: which people come first is not a channel for data either.
  const mentioned = [...rows].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return {
    ...decision,
    body: [...mentioned.map(mentionToken), decision.body].join(' '),
    mentions: mentioned.map(({ id }) => id),
  };
}

/** The text with each of these people named as the server writes it, and without the mention of anybody else. */
const namedByServer = (text: string, people: ReadonlyMap<string, { id: string; name: string }>) =>
  text.replace(mentionPattern, (_token, _name, id: string) => {
    const member = people.get(id);
    return member ? mentionToken(member) : '';
  }).trim();

/**
 * The text the owner of a held question's or a held reply's card approves. The category is the owner's decision; what
 * the owner cannot decide is checked again, on the text as it was sent and on the text that is posted: no audience
 * mention, and every person mention in the posted text is one of this channel's people as the server writes it, so the
 * people counted are the people it names. With those names it is at most as long as a person's own message may be,
 * counted the same way (limits.body, in UTF-16 units), so the database keeps all of it. Otherwise null = refused. The
 * rest of the text stays as the owner wrote it.
 * Guests need no check here, and member_tiers gives none (tier_read shows a person their own tier only): br_release_agent_ask
 * and br_release_agent_held post nothing while the channel has a guest.
 */
export async function approvedA2aSpeech(tx: DbTransaction, session: DbSession, channelId: string, body: string) {
  if (audienceMention.test(body.normalize('NFKC'))) return null;
  const { rows } = await sql<{ id: string; name: string }>`select u.id, u.name
    from channel_members m join "user" u on u.id = m.user_id
    where m.tenant_id = ${session.tenantId} and m.channel_id = ${channelId}
      and m.user_id = any(${extractMentions(body)}::text[])`.execute(tx);
  const members = new Map(rows.map((row) => [row.id, row]));
  const text = namedByServer(body, members);
  if (audienceMention.test(text.normalize('NFKC'))) return null;
  if (namedByServer(text, members) !== text) return null;
  if (text.length > limits.body) return null;
  return { body: text, mentions: rows.map(({ id }) => id) };
}

type DispatchSpeechDecision = SpeechDecision | { outcome: 'confirm_card'; reason: A2aSpeechReviewReason }
  | { outcome: 'denied'; reason: 'thread_limit' };

/**
 * A question ('ask') under review opens the owner's card here (核准（可改字）／請 Agent 改寫／放棄), which keeps the Agents it
 * asks (askAgentIds). A reply under review comes back as 'review': the reply route posts the held sentence first, then
 * opens its own card, because the reply's one place is taken and only the owner's approved text can fill it.
 * thread_limit: the text after a 改寫 that asks nobody gets no card.
 */
export async function gateA2aChannelMessage(tx: DbTransaction, session: DbSession, task: TaskRow, body: string,
  cards: Pick<DecisionCards, 'requestA2aSpeechReview'>, kind: 'ask' | 'reply' = 'ask',
  askAgentIds: readonly string[] = []): Promise<DispatchSpeechDecision> {
  // askAgentIds for 'reply': the Agent the reply answers, or the Agents a fixed question asks (the limited mark's check).
  const decision = await checkTaskA2aSpeech(tx, session, task, body,
    kind === 'reply' ? task.id : undefined, askAgentIds);
  if (decision.outcome !== 'review' || kind === 'reply') return decision;
  const review = await cards.requestA2aSpeechReview(tx, session, task, body, decision.reason, askAgentIds);
  return review.outcome === 'pending'
    ? { outcome: 'confirm_card', reason: decision.reason }
    : { outcome: 'denied', reason: review.reason === 'already_asked' ? 'thread_limit' : 'permission' };
}
