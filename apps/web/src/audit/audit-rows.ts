// The words of one audit record: who, about what, and how it ended. A name that is missing is said, never guessed.
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';

import { withShownName } from '../agent-name.ts';
import type { Agent } from '../agents-api.ts';
import type { AuditPageOfRecords, AuditRecord } from './audit-api.ts';
import { objectWord } from './audit-words.ts';

export interface AuditNames {
  person(id: string): string;
  agent(id: string): string;
  channel(id: string): string;
}

/** `loaded` are the Agents that the app has read: a page of records gives the name of an Agent, but not its kind. */
export function namesOf(
  pages: readonly AuditPageOfRecords[], channelName: (id: string) => string | undefined, loaded: readonly Pick<Agent, 'id' | 'kind'>[],
): AuditNames {
  const people = new Map(pages.flatMap(page => page.people).map(person => [person.id, person]));
  const kinds = new Map(loaded.map(agent => [agent.id, agent.kind]));
  const agents = new Map(pages.flatMap(page => page.agents).map(({ id, name }) => {
    const kind = kinds.get(id);
    return [id, kind ? withShownName({ kind, name }).name : name] as const;
  }));
  return {
    person(id) {
      const person = people.get(id);
      if (person?.name == null) return '查不到的人';
      return person.state === 'left' ? `${person.name}（已離開）` : person.name;
    },
    agent: id => agents.get(id) ?? '看不到或已刪除的 Agent',
    channel: id => channelName(id) ?? '查不到名稱的頻道',
  };
}

/** No person is given for work of the system, and also where the record names something else. The two look the same here, so neither is claimed. */
export function actorWords(record: AuditRecord, names: AuditNames): string {
  if (record.actor_id !== null) return names.person(record.actor_id);
  return record.action === 'auth.login_failed' ? '還不知道是誰' : '沒有對應的人';
}

export const agentWords = (record: AuditRecord, names: AuditNames): string | undefined =>
  record.agent_id === null ? undefined : names.agent(record.agent_id);

/** What the record is about: its kind, and its name, or its id where no name is known here. The workspace is always this one, so its id is left out. */
export function objectWords({ object }: AuditRecord, names: AuditNames): string | undefined {
  if (object === null) return undefined;
  const kind = objectWord(object.kind);
  if (object.kind === 'tenant') return kind;
  if (object.kind === 'user') return `${kind}：${names.person(object.id)}`;
  if (object.kind === 'agent' || object.id === hiddenAgentId) return `${kind}：${names.agent(object.id)}`;
  if (object.kind === 'channel') return `${kind}：${names.channel(object.id)}`;
  // A payment has no id of its own: the id is that of its approval card.
  if (object.kind === 'payment') return `${kind}，核准卡：${object.id}`;
  return `${kind}：${object.id}`;
}

/** The person whom the record names besides the one who acted and the one it is about. */
export function concernedPerson(record: AuditRecord): string | undefined {
  return [record.details['target_id'], record.details['member_id'], record.details['to_user_id']].find((id): id is string =>
    typeof id === 'string' && id.startsWith('usr_') && id !== record.actor_id && id !== record.object?.id);
}

/** The channel of the record, unless the record is about that channel itself. */
export const channelWords = (record: AuditRecord, names: AuditNames): string | undefined =>
  record.conversation_id === null || record.conversation_id === record.object?.id ? undefined : names.channel(record.conversation_id);

export function countWords(count: number, unfinished: boolean, stopped: boolean): string {
  if (!unfinished) return `${String(count)} 筆`;
  return stopped ? `已查到 ${String(count)} 筆，還沒查完` : `目前列出 ${String(count)} 筆，可能還有更早的`;
}

export interface PersonChoice {
  id: string;
  name: string;
}

/** Whom the list can be narrowed to: the members, the people on the listed pages, and the one who is chosen now. */
export function personChoices(
  members: readonly PersonChoice[], pages: readonly AuditPageOfRecords[], chosen: PersonChoice | undefined,
): PersonChoice[] {
  const names = namesOf(pages, () => undefined, []);
  const mentioned = pages.flatMap(page => page.people).filter(person => person.name !== null)
    .map(person => ({ id: person.id, name: names.person(person.id) }));
  const choices = new Map([...(chosen ? [chosen] : []), ...mentioned, ...members].map(({ id, name }) => [id, { id, name }]));
  return [...choices.values()].sort((one, other) => one.name.localeCompare(other.name, 'zh-Hant'));
}

