import type { Agent } from './agents-api.ts';

export const staffName = '我的幕僚';

export function withShownName<T extends Pick<Agent, 'kind' | 'name'>>(agent: T): T {
  return agent.kind === 'staff' ? { ...agent, name: staffName } : agent;
}
