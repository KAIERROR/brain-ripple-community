import './agent-avatar.css';

import { avatarArt } from './art.ts';
import { avatarFor, blinkSeconds } from './codes.ts';
import type { AgentKind } from './codes.ts';
import { useReducedMotion } from './reduced-motion.ts';

export type AvatarSize = 'sm' | 'md' | 'lg' | 'xl';

export interface AvatarAgent {
  id: string;
  kind?: AgentKind | undefined;
  avatar?: string | null | undefined;
  template_id?: string | null | undefined;
  status?: string | undefined;
}

export function avatarClassName(agent: AvatarAgent, size: AvatarSize, animated: boolean, reducedMotion: boolean) {
  const moving = animated && !reducedMotion;
  return ['agent-avatar', 'av-' + size,
    ...(moving ? ['av-moving', 'av-blink-' + String(blinkSeconds(agent.id))] : []),
    ...(moving && agent.status === 'busy' ? ['av-busy'] : [])].join(' ');
}

export function AgentAvatar({ agent, size = 'sm', animated = false }: { agent: AvatarAgent; size?: AvatarSize; animated?: boolean }) {
  const className = avatarClassName(agent, size, animated, useReducedMotion());
  const code = avatarFor(agent);
  return <span className={className} data-avatar={code} aria-hidden="true"><img src={avatarArt[code]} alt="" draggable={false} /></span>;
}
