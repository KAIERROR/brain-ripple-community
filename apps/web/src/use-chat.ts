import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Channel, Dm, Member, UnreadEntry } from '@brain-ripple/contracts/chat';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { ApiFailure } from './api.ts';
import type { AutoSpeakState } from './channel-agent-settings.tsx';
import type { ChatApi } from './chat-api.ts';
import { catchUpGate, readSnapshot, snapshotProblem } from './chat-refresh.ts';

export type Listener = (event: ServerEvent) => void;
export type ConnectionStatus = 'connecting' | 'open' | 'offline';

function upsert<T extends { id: string }>(list: readonly T[], item: T) {
  return list.some(current => current.id === item.id)
    ? list.map(current => current.id === item.id ? item : current) : [...list, item];
}

export function useSnapshotList<T>() {
  const [list, setList] = useState<T[]>([]);
  const [handlers] = useState(() => {
    const reads = new Set<((list: T[]) => T[])[]>();
    return {
      change: (next: (list: T[]) => T[]) => { for (const since of reads) since.push(next); setList(next); },
      /** Call when the read starts; call the result once, with the list it brought (nothing when it brought none). */
      read: () => {
        const since: ((list: T[]) => T[])[] = [];
        reads.add(since);
        return (snapshot?: T[]) => {
          reads.delete(since);
          if (snapshot) setList(since.reduce((current, next) => next(current), snapshot));
        };
      },
    };
  });
  return [list, handlers] as const;
}

export function useChat(api: ChatApi, me: string, onUnauthorized: () => void) {
  const [members, setMembers] = useState<Member[]>([]);
  const [channels, channelList] = useSnapshotList<Channel>();
  const [dms, dmList] = useSnapshotList<Dm>();
  const [unread, setUnread] = useState(new Map<string, UnreadEntry>());
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  // Whether both my channels and my DMs have come in once (until then, an empty list means nothing yet).
  const [listed, setListed] = useState(false);
  const came = useRef({ channels: false, dms: false });
  const [resync, setResync] = useState(0);
  const [error, setError] = useState('');
  const listeners = useRef(new Set<Listener>());
  const unauthorized = useRef(onUnauthorized);
  useEffect(() => { unauthorized.current = onUnauthorized; }, [onUnauthorized]);

  const fail = useCallback((problem: unknown) => {
    if (problem instanceof ApiFailure && problem.status === 401) unauthorized.current();
    else if (problem instanceof ApiFailure && problem.status === 404) setError('這個環境的聊天服務尚未啟用。');
    else setError(problem instanceof ApiFailure ? problem.message : '目前無法連上聊天服務，請確認本機服務已啟動。');
  }, []);

  const unreadVersions = useRef(new Map<string, number>());
  const refreshVersion = useRef(0);
  const appliedRefresh = useRef(0);
  // This survives topic changes, unlike the individual ConversationView.
  const pendingReads = useRef(new Map<string, { count: number; reconcile: boolean }>());
  // The newest line reported as read per conversation and topic, until its answer is in the unread list.
  const readsSent = useRef(new Map<string, Map<string, string>>());

  const applyUnread = useCallback((entry: UnreadEntry) => {
    const id = entry.conversation_id;
    const versions = unreadVersions.current;
    versions.set(id, (versions.get(id) ?? 0) + 1);
    setUnread(current => new Map(current).set(id, entry));
  }, []);

  // A snapshot that came back with a part missing (still failing after one more try): read again on the next event.
  const incomplete = useRef(false);
  const gate = useRef(catchUpGate());

  const refresh = useCallback(async () => {
    const request = ++refreshVersion.current;
    const versionsAtStart = new Map(unreadVersions.current);
    gate.current.started();
    const applyChannels = channelList.read();
    const applyDms = dmList.read();
    const snapshot = await readSnapshot(api);
    // A newer read is on its way: this one is dropped.
    if (request !== refreshVersion.current) { applyChannels(); applyDms(); return; }
    const problem = snapshotProblem(snapshot);
    incomplete.current = problem !== undefined;
    if (snapshot.unread.ok) {
      appliedRefresh.current = request;
      const nextUnread = snapshot.unread.value;
      const updatedWhileFetching = [...unreadVersions.current]
        .filter(([id, version]) => version !== versionsAtStart.get(id))
        .map(([id]) => id);
      setUnread(current => {
        // A full snapshot removes missing entries unless they were updated while it was in flight.
        const merged = new Map(nextUnread.map(entry => [entry.conversation_id, entry]));
        for (const id of updatedWhileFetching) {
          const entry = current.get(id);
          if (entry) merged.set(id, entry);
        }
        return merged;
      });
    }
    // Each part that came in is shown; a part that failed keeps what was there.
    applyChannels(snapshot.channels.ok ? snapshot.channels.value : undefined);
    applyDms(snapshot.dms.ok ? snapshot.dms.value : undefined);
    if (snapshot.channels.ok) came.current.channels = true;
    if (snapshot.dms.ok) came.current.dms = true;
    if (came.current.channels && came.current.dms) setListed(true);
    if (snapshot.members.ok) setMembers(snapshot.members.value);
    if (problem === undefined) setError('');
    else fail(problem);
  }, [api, fail, channelList, dmList]);

  const markRead = useCallback(async (id: string, request: () => Promise<UnreadEntry>,
    read?: { messageId: string; topic?: string | undefined }) => {
    const pending = pendingReads.current.get(id) ?? { count: 0, reconcile: false };
    pendingReads.current.set(id, pending);
    if (read) {
      const sent = readsSent.current.get(id) ?? new Map<string, string>();
      readsSent.current.set(id, sent.set(read.topic ?? '', read.messageId));
    }
    pending.count += 1;
    if (pending.count > 1) pending.reconcile = true;
    const version = unreadVersions.current.get(id);
    const snapshot = appliedRefresh.current;

    try {
      const entry = await request();
      // Overlapping POST responses do not tell us the order of the server commits.
      // A snapshot applied during the POST may be newer than its response, or predate its commit.
      if (appliedRefresh.current !== snapshot) pending.reconcile = true;
      if (!pending.reconcile && unreadVersions.current.get(id) === version) applyUnread(entry);
    } finally {
      pending.count -= 1;
      if (pending.count === 0) {
        pendingReads.current.delete(id);
        try {
          if (pending.reconcile) await refresh();
        } finally {
          if (!pendingReads.current.has(id)) readsSent.current.delete(id);
        }
      }
    }
  }, [applyUnread, refresh]);

  /** The line last reported as read here while its answer is still on its way, so a view opened meanwhile starts from it. */
  const readInFlight = useCallback((id: string, topic?: string) => readsSent.current.get(id)?.get(topic ?? ''), []);

  useEffect(() => {
    // REST first, independent of the socket, so lists load even when realtime is down.
    void Promise.resolve().then(refresh);
    // A part still missing is read again on the next realtime event (below) or when the person comes back here, so
    // a quiet workspace does not keep an empty member list either. No timer; events no more often than catchUpGapMs.
    const catchUp = (trigger: 'event' | 'focus') => {
      if (!incomplete.current || !gate.current.may(trigger)) return;
      incomplete.current = false;
      void refresh();
    };
    const onFocus = () => { catchUp('focus'); };
    window.addEventListener('focus', onFocus);
    const disconnect = api.connect({
      onStatus: setStatus,
      onUnauthorized: () => { unauthorized.current(); },
      onResync: () => {
        void refresh();
        setResync(count => count + 1);
      },
      onEvent: event => {
        catchUp('event');
        switch (event.type) {
          case 'unread.changed':
            applyUnread(event.entry);
            break;
          case 'dm.created':
            dmList.change(current => upsert(current, event.dm));
            break;
          case 'channel.joined':
            channelList.change(current => upsert(current, event.channel));
            break;
          case 'channel.agent_auto_speak_changed':
            channelList.change(current => current.map(channel => channel.id === event.channel_id
              ? { ...channel, agent_auto_speak: event.enabled } : channel));
            break;
          case 'channel.left':
            channelList.change(current => current.filter(channel => channel.id !== event.channel_id));
            break;
          case 'dm_message.created':
            dmList.change(current => current.map(dm => dm.id === event.message.dm_id
              ? { ...dm, last_message_at: event.message.created_at } : dm));
            break;
          default:
            break;
        }
        for (const listener of listeners.current) listener(event);
      },
    });
    return () => {
      window.removeEventListener('focus', onFocus);
      disconnect();
    };
  }, [api, applyUnread, refresh, channelList, dmList]);

  const subscribe = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);

  const memberMap = useMemo(() => new Map(members.map(member => [member.id, member])), [members]);
  const sortedDms = useMemo(() => [...dms].sort((a, b) =>
    (b.last_message_at ?? b.created_at).localeCompare(a.last_message_at ?? a.created_at)), [dms]);

  return {
    me, members, memberMap, channels, dms: sortedDms, listed, unread, status, resync, error, setError, fail,
    subscribe, refresh, markRead, readInFlight,
    addChannel: (channel: Channel) => { channelList.change(current => upsert(current, channel)); },
    /** Puts a saved setting into the list, the only place the screen reads it from. A channel left meanwhile stays out. */
    changeChannel: (id: string, change: AutoSpeakState) => {
      channelList.change(current => current.map(channel => channel.id === id ? { ...channel, ...change } : channel));
    },
    addDm: (dm: Dm) => { dmList.change(current => upsert(current, dm)); },
  };
}

export type ChatState = ReturnType<typeof useChat>;
