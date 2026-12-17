import type { AgentTask } from '@brain-ripple/contracts/a2a';
import type { Agent } from '@brain-ripple/contracts/agents';
import type { Channel } from '@brain-ripple/contracts/chat';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { agentMentionIds } from './agent-mentions.ts';

export const personalAiLabel = '將送到你的個人 AI 帳號';
const levelWords: Record<DataLevel, string> = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' };

/** 機密 or above. */
export const sensitive = (level: DataLevel) => dataLevelRank[level] >= dataLevelRank.confidential;

export function backgroundChannelLevel(channels: readonly Pick<Channel, 'id' | 'data_level'>[], channelId: string): DataLevel {
  return channels.find(channel => channel.id === channelId)?.data_level ?? 'confidential';
}
export function requestLevel(chosen: DataLevel, channelId: string, channels: readonly Pick<Channel, 'id' | 'data_level'>[]): DataLevel {
  if (!channelId) return chosen;
  const background = backgroundChannelLevel(channels, channelId);
  return dataLevelRank[chosen] >= dataLevelRank[background] ? chosen : background;
}

/**
 * Under a composer. `runtime`: the Agent that will do the work, when known (an Agent DM); undefined for the 幕僚,
 * whose request may go to several Agents, so the sentence says when it applies. Nothing for 公開 and 內部, nor for
 * an Agent that runs in the cloud.
 */
export function PersonalAiNotice({ level, runtime }: { level: DataLevel; runtime?: 'bridge' | 'cloud' | undefined }) {
  if (!sensitive(level) || runtime === 'cloud') return null;
  const what = '這則' + levelWords[level] + '資料會由你電腦上的 Brain Bridge，用你自己登入的 AI 帳號處理。';
  return (
    <p className="notice personal-ai" role="note">
      {runtime === 'bridge' ? <><strong>{personalAiLabel}</strong>：{what}</>
        : <>交給在 Brain Bridge 上執行的 Agent 時，<strong>{personalAiLabel}</strong>：{what}</>}
    </p>
  );
}

export const taskLevel = (task: Pick<AgentTask, 'handoff' | 'data_level'>): DataLevel =>
  task.data_level && dataLevelRank[task.data_level] > dataLevelRank[task.handoff.data_level] ? task.data_level : task.handoff.data_level;

export function taskPersonalAiText(task: Pick<AgentTask, 'executor' | 'handoff' | 'data_level'>) {
  if (!sensitive(taskLevel(task)) || task.executor.runtime !== 'bridge' || task.executor.account === 'company') return null;
  return task.executor.account === 'personal' ? '已送到你的個人 AI 帳號' : personalAiLabel;
}

export const channelThreadText = '這個主題最近的訊息（含這一則，最多 20 則）會交給你電腦上的 Brain Bridge，用你自己登入的 AI 帳號處理。';

export function ChannelThreadNotice({ text, agents, ownStaff }: {
  text: string; agents: readonly Pick<Agent, 'id' | 'kind' | 'runtime'>[];
  ownStaff?: { agent: Pick<Agent, 'id' | 'kind' | 'owner_id'>; me: string } | undefined;
}) {
  const mentioned = new Set(agentMentionIds(text));
  const direct = agents.some(agent => agent.kind === 'team' && agent.runtime === 'bridge' && mentioned.has(agent.id));
  // Not from `agents`: the page may hold an old list. The sentence says when it applies, so it is true either way.
  const viaStaff = ownStaff !== undefined && mentioned.has(ownStaff.agent.id)
    && ownStaff.agent.kind === 'staff' && ownStaff.agent.owner_id === ownStaff.me;
  if (!direct && !viaStaff) return null;
  return (
    <p className="notice personal-ai channel-thread" role="note">
      {!direct && '交給在 Brain Bridge 上執行的 Agent 時，'}<strong>{personalAiLabel}</strong>：{channelThreadText}
    </p>
  );
}
