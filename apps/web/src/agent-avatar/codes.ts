import { agentAvatars, defaultAvatarFor, sharedAvatars } from '@brain-ripple/contracts/agents';
import type { AgentAvatar, AgentKind } from '@brain-ripple/contracts/agents';

import { avatarArt } from './art.ts';

export { agentAvatars, defaultAvatarFor, sharedAvatars };
export type { AgentAvatar, AgentKind };

// FNV-1a: the same Agent id always gives the same number.
function hash(text: string) {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value;
}

export const avatarFor = (agent: {
  id: string; kind?: AgentKind | undefined; avatar?: string | null | undefined; template_id?: string | null | undefined;
}): string => agent.avatar && Object.hasOwn(avatarArt, agent.avatar) ? agent.avatar
  : defaultAvatarFor(agent.id, agent.kind, agent.template_id);

/** Each Agent hops on its own beat, every 3 to 7 seconds, so two of them do not hop together. */
export const blinkSeconds = (agentId: string) => 3 + (hash('blink:' + agentId) % 5);
