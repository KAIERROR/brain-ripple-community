// The jump menu of the signed-in app: its shortcut, and what it lists, taken from what the page has read already.
import { useState } from 'react';

import { windowOpen } from '../shortcut-list.tsx';
import { useShortcut } from '../shortcuts.ts';
import type { AgentsState } from '../use-agents.ts';
import type { ChatState } from '../use-chat.ts';
import { CommandMenu } from './command-menu.tsx';
import type { MenuSource, MenuTarget } from './menu-list.ts';

type Missing = 'chat' | 'agents';

export function JumpMenu({ open, onOpen, onPick, me, chat, agents, units, can }: {
  open: boolean; onOpen: (open: boolean) => void; onPick: (to: MenuTarget) => void; me: string;
  chat: Pick<ChatState, 'channels' | 'dms' | 'memberMap' | 'unread' | 'listed' | 'error' | 'refresh'>;
  agents: Pick<AgentsState, 'agents' | 'openTasksRead' | 'refresh'>;
} & Pick<MenuSource, 'units' | 'can'>) {
  useShortcut('menu', () => { if (open || !windowOpen()) onOpen(!open); });
  // Asked for again with 「重試」, no answer yet.
  const [asking, setAsking] = useState<readonly Missing[]>([]);
  const retry = (what: Missing) => {
    setAsking(current => [...current, what]);
    void (what === 'chat' ? chat : agents).refresh().finally(() => { setAsking(current => current.filter(one => one !== what)); });
  };
  const reading = (what: Missing, came: boolean, failed: boolean) =>
    came ? 'ready' : failed && !asking.includes(what) ? 'error' : 'loading';
  const source: MenuSource = {
    me, units, can, channels: chat.channels, dms: chat.dms, members: chat.memberMap, unread: chat.unread,
    chatReading: reading('chat', chat.listed, chat.error !== ''),
    // The 幕僚 of someone else is not in the sidebar either.
    agents: agents.agents.filter(agent => agent.kind !== 'staff' || agent.owner_id === me),
    // The Agents come in one read with the open tasks. A list read before a failure stays.
    agentsReading: reading('agents', agents.agents.length > 0 || agents.openTasksRead === 'ok', agents.openTasksRead === 'failed'),
  };
  return <CommandMenu open={open} onOpen={onOpen} onPick={onPick} source={source} onRetry={retry} />;
}
