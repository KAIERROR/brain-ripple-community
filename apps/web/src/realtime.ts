import { closeCodes, heartbeatMs, serverEvent } from '@brain-ripple/contracts/realtime';
import type { ClientEvent, ServerEvent } from '@brain-ripple/contracts/realtime';

const steps = [1000, 2000, 4000, 8000, 16000];
export function backoffMs(attempt: number) {
  return steps[attempt] ?? 30000;
}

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
  onStatus: (status: 'connecting' | 'open' | 'offline') => void;
  onUnauthorized: () => void;
  createSocket?: (url: string) => SocketLike;
  timers?: { set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
}

export function connectRealtime(options: RealtimeOptions): () => void {
  const create = options.createSocket ?? ((url: string) => new WebSocket(url));
  const timers = options.timers ?? {
    set: (run: () => void, ms: number) => setTimeout(run, ms),
    clear: (handle: unknown) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
  };
  let socket: SocketLike | undefined;
  let attempt = 0;
  let connectedBefore = false;
  let stopped = false;
  let retry: unknown;
  let watchdog: unknown;

  // The server pings every 25 s; if nothing arrives for well over that, treat the socket as dead.
  function armWatchdog() {
    timers.clear(watchdog);
    watchdog = timers.set(() => { socket?.close(4000); }, heartbeatMs * 2 + 5000);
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
        if (connectedBefore) options.onResync();
        connectedBefore = true;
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
      options.onStatus('offline');
      // A reconnect always resyncs, even when the old socket never said hello.
      connectedBefore = true;
      retry = timers.set(open, backoffMs(attempt));
      attempt += 1;
    };
  }

  open();
  return () => {
    stopped = true;
    timers.clear(retry);
    timers.clear(watchdog);
    socket?.close(1000);
    socket = undefined;
  };
}
