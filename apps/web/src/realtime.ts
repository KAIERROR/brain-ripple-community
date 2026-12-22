import { closeCodes, heartbeatMs, serverEvent } from '@brain-ripple/contracts/realtime';
import type { ClientEvent, ServerEvent } from '@brain-ripple/contracts/realtime';

import { watchReturn } from './hooks/core.ts';

const steps = [1000, 2000, 4000, 8000, 16000];
export function backoffMs(attempt: number) {
  return steps[attempt] ?? 30000;
}
/** How long a tab waits by itself after the server said this person has too many connections open. */
export const tooManyRetryMs = 5 * 60_000;

/** `too_many`: the server closed the connection because this person has too many open; the page waits before it tries again. */
export type ConnectionStatus = 'connecting' | 'open' | 'offline' | 'too_many';

export interface SocketLike {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}

export interface RealtimeOptions {
  url: string;
  onEvent: (event: ServerEvent) => void;
  onResync: () => void;
  onStatus: (status: ConnectionStatus) => void;
  onUnauthorized: () => void;
  createSocket?: (url: string) => SocketLike;
  timers?: { set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
  /** Calls `run` when the person comes back to this tab, until the returned function is called. */
  onReturn?: (run: () => void) => () => void;
}

export function connectRealtime(options: RealtimeOptions): () => void {
  const create = options.createSocket ?? ((url: string) => new WebSocket(url));
  const timers = options.timers ?? {
    set: (run: () => void, ms: number) => setTimeout(run, ms),
    clear: (handle: unknown) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
  };
  const onReturn = options.onReturn ?? ((run: () => void) => watchReturn(run));
  let socket: SocketLike | undefined;
  let attempt = 0;
  let stopped = false;
  let retry: unknown;
  let watchdog: unknown;
  let stopWatching: (() => void) | undefined;

  // The server pings every 25 s; if nothing arrives for well over that, treat the socket as dead.
  function armWatchdog() {
    timers.clear(watchdog);
    watchdog = timers.set(() => { socket?.close(4000); }, heartbeatMs * 2 + 5000);
  }

  // Whichever comes first, the timer or the person, ends the other: one try each time.
  function tryAgain() {
    timers.clear(retry);
    stopWatching?.();
    stopWatching = undefined;
    open();
  }

  function open() {
    if (stopped) return;
    options.onStatus('connecting');
    const current = create(options.url);
    socket = current;
    current.onopen = () => { armWatchdog(); };
    current.onmessage = (message) => {
      armWatchdog();
      let data: unknown;
      try {
        data = typeof message.data === 'string' ? JSON.parse(message.data) : undefined;
      } catch {
        data = undefined;
      }
      const parsed = serverEvent.safeParse(data);
      if (!parsed.success) {
        console.warn('Dropped a realtime frame that does not match the contract.');
        return;
      }
      const event = parsed.data;
      if (event.type === 'ping') {
        const pong: ClientEvent = { type: 'pong' };
        current.send(JSON.stringify(pong));
        return;
      }
      if (event.type === 'hello') {
        attempt = 0;
        options.onStatus('open');
        // The server sends events from here on. Whatever happened since the page's own read (the first one too) came
        // as no event: read again.
        options.onResync();
      }
      options.onEvent(event);
    };
    current.onclose = (event) => {
      timers.clear(watchdog);
      if (socket !== current || stopped) return;
      socket = undefined;
      if (event.code === closeCodes.unauthorized) {
        options.onStatus('offline');
        options.onUnauthorized();
        return;
      }
      // Other tabs of this person hold every connection they may have. Trying again soon changes nothing until one of
      // them closes, so this tab waits for the person to come back to it, or for minutes.
      if (event.code === closeCodes.tooManyConnections) {
        options.onStatus('too_many');
        retry = timers.set(tryAgain, tooManyRetryMs);
        stopWatching = onReturn(tryAgain);
        return;
      }
      options.onStatus('offline');
      retry = timers.set(open, backoffMs(attempt));
      attempt += 1;
    };
  }

  open();
  return () => {
    stopped = true;
    timers.clear(retry);
    timers.clear(watchdog);
    stopWatching?.();
    socket?.close(1000);
    socket = undefined;
  };
}
