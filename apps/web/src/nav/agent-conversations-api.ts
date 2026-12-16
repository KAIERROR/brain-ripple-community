import { useEffect, useState, useSyncExternalStore } from 'react';
import { agentConversationList, agentConversationRecord, sidebarApiPaths } from '@brain-ripple/contracts/sidebar';
import type { AgentConversation } from '@brain-ripple/contracts/sidebar';

import { ApiFailure, request } from '../api.ts';
import type { ChatState } from '../use-chat.ts';

export type { AgentConversation };
export type Conversations = ReadonlyMap<string, AgentConversation>;

export interface AgentConversationsApi {
  list(): Promise<AgentConversation[]>;
  /** I have read this thread up to that message. Answers its entry after that. */
  read(agentId: string, messageId: string): Promise<AgentConversation>;
}

export const httpAgentConversationsApi: AgentConversationsApi = {
  list: async () => agentConversationList.parse(await request(sidebarApiPaths.conversations)).items,
  read: async (agentId, messageId) => agentConversationRecord.parse(
    await request(sidebarApiPaths.conversationRead(agentId), { message_id: messageId })),
};

/** The thread on screen: an Agent's id, 'staff' for 我的幕僚, undefined for none (or the window is hidden). */
export type OpenThread = string | undefined;

/**
 * The entries on screen. undefined: not read yet, or the last read failed. The list then shows no second line, because
 * an old preview could be of a message removed since, and 「還沒有訊息」 could be untrue.
 */
export function createConversationStore(api: AgentConversationsApi, onProblem: (problem: unknown) => void = () => undefined,
  retryMs = 30_000) {
  let entries: Conversations | undefined;
  let open: OpenThread;
  let latest = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The last message each thread was marked read to; the same one is not sent twice unless that failed. */
  const sent = new Map<string, string>();
  /** Entries that came by realtime, with the number of their arrival: newer than any answer asked for before it. */
  let arrivals = 0;
  const arrived = new Map<string, { entry: AgentConversation; at: number }>();
  const listeners = new Set<() => void>();
  const show = (next: Conversations | undefined) => {
    entries = next;
    for (const listener of listeners) listener();
  };

  /** Opening a thread reads it, and so does a reply that comes while it is on screen. */
  const readOpen = () => {
    const entry = open === 'staff' ? [...entries?.values() ?? []].find(item => item.staff) : open ? entries?.get(open) : undefined;
    const last = entry?.last_message;
    if (!entry || !last || entry.unread === 0 || sent.get(entry.agent_id) === last.id) return;
    const { agent_id: id } = entry;
    const [ticket, asked] = [latest, arrivals];
    sent.set(id, last.id);
    api.read(id, last.id).then(
      answer => {
        // Newer news of this thread came by realtime in the meantime, or everything was cleared.
        if (!entries || ticket !== latest || (arrived.get(id)?.at ?? 0) > asked) return;
        show(new Map(entries).set(id, answer));
        readOpen();
      },
      (problem: unknown) => {
        // Sent again with the next news, or when the thread is opened again; never in a loop.
        if (sent.get(id) === last.id) sent.delete(id);
        onProblem(problem);
      },
    );
  };

  const load = async () => {
    clearTimeout(timer);
    const ticket = ++latest;
    const asked = arrivals;
    try {
      const items = await api.list();
      if (ticket !== latest) return;
      const next = new Map(items.map(item => [item.agent_id, item]));
      for (const [id, { entry, at }] of arrived) if (at > asked) next.set(id, entry);
      show(next);
      readOpen();
    } catch (problem) {
      if (ticket !== latest) return;
      // Nothing is on screen until the next answer, which is newer than all of these: keep no preview meanwhile.
      arrived.clear();
      show(undefined);
      onProblem(problem);
      if (!(problem instanceof ApiFailure && problem.status === 401)) timer = setTimeout(() => { void load(); }, retryMs);
    }
  };

  return {
    load,
    /** agent_conversation.changed: this entry replaces the one on screen whole, also when it has no message any more. */
    changed: (entry: AgentConversation) => {
      arrived.set(entry.agent_id, { entry, at: ++arrivals });
      if (!entries) return;
      show(new Map(entries).set(entry.agent_id, entry));
      readOpen();
    },
    look: (thread: OpenThread) => {
      open = thread;
      readOpen();
    },
    /** Leaves nothing behind: no entry, no timer, and an answer still on its way is dropped. */
    stop: () => {
      clearTimeout(timer);
      latest += 1;
      arrived.clear();
      sent.clear();
      show(undefined);
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    current: () => entries,
  };
}

/** `agentIds`: the Agents I can use now, undefined until they are read; another set reads the conversations again. */
export function useAgentConversations(api: AgentConversationsApi, { subscribe, resync, fail }: Pick<ChatState, 'subscribe' | 'resync' | 'fail'>,
  agentIds: readonly string[] | undefined, open: OpenThread): Conversations | undefined {
  // Only an expired session matters to the rest of the page; without the rest the list still works.
  const [store] = useState(() => createConversationStore(api, problem => {
    if (problem instanceof ApiFailure && problem.status === 401) fail(problem);
  }));
  const usable = agentIds && [...agentIds].sort().join(' ');
  useEffect(() => () => { store.stop(); }, [store]);
  useEffect(() => subscribe(event => {
    if (event.type === 'agent_conversation.changed') store.changed(event.conversation);
  }), [store, subscribe]);
  useEffect(() => { if (usable !== undefined) void store.load(); }, [store, usable, resync]);
  useEffect(() => {
    const look = () => { store.look(document.visibilityState === 'hidden' ? undefined : open); };
    look();
    document.addEventListener('visibilitychange', look);
    return () => { document.removeEventListener('visibilitychange', look); };
  }, [store, open]);
  return useSyncExternalStore(store.subscribe, store.current, store.current);
}
