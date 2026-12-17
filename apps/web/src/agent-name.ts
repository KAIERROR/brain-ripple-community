import type { Agent } from './agents-api.ts';

export const staffName = '我的幕僚';
export const staffJob = '替你分派、追進度';

export function withShownName<T extends Pick<Agent, 'kind' | 'name'>>(agent: T): T {
  return agent.kind === 'staff' ? { ...agent, name: staffName } : agent;
}
