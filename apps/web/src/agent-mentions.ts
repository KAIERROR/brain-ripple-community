import type { Agent } from '@brain-ripple/contracts/agents';

export const agentMentionPattern = /@\[([^\]\n]{1,80})\]\((agt_[A-Za-z0-9_-]{1,64})\)/g;

export function agentToken(agent: Pick<Agent, 'id' | 'name'>) {
  return `@[${agent.name.replace(/[\]\n]/g, '')}](${agent.id})`;
}

export function agentMentionIds(body: string): string[] {
  return [...new Set([...body.matchAll(agentMentionPattern)].map(match => match[2] ?? '').filter(Boolean))];
}

// The menu lists only agents that GET /api/agents returned (agents the caller can use), never the 幕僚 itself.
export function matchAgents(agents: readonly Agent[], query: string, limit = 8) {
  const needle = query.toLowerCase();
  return agents.filter(agent => agent.kind !== 'staff' && agent.name.toLowerCase().includes(needle)).slice(0, limit);
}

export function matchOwnStaff(agents: readonly Agent[], me: string, query: string) {
  const needle = query.toLowerCase();
  return agents.filter(agent => agent.kind === 'staff' && agent.owner_id === me && agent.name.toLowerCase().includes(needle))
    .slice(0, 1);
}

// The menu says 「我的幕僚」 (agent-name.ts); the message says 「幕僚」, as everyone in the channel reads it and 「我的」 would
// look like their own.
export const ownStaffWritten = '幕僚';

// How the @ menus mark an Agent: 「可交辦」 when I may hand it work, 「只能問」 when I may only ask it.
export function mentionUse(use: Agent['my_use']) {
  return use === 'ask' ? '只能問' : '可交辦';
}

// Links in agent output: only https to these hosts become clickable; everything else stays plain text.
export const linkHosts: readonly string[] = ['github.com', 'docs.google.com'];

export function safeLink(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return linkHosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host)) ? url.href : null;
  } catch {
    return null;
  }
}
