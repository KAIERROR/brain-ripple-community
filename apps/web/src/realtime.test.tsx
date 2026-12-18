import { expect, test, vi } from 'vitest';

import { backoffMs, connectRealtime } from './realtime.ts';
import type { SocketLike } from './realtime.ts';

class FakeSocket implements SocketLike {
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sent: string[] = [];
  send(data: string) { this.sent.push(data); }
  close(code = 1000) { this.onclose?.({ code } as CloseEvent); }
  receive(data: unknown) { this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent); }
}

function setup() {
  const sockets: FakeSocket[] = [];
  const timers: { run: () => void; ms: number }[] = [];
  const events: string[] = [];
  const onResync = vi.fn();
  const onUnauthorized = vi.fn();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => { /* Expected warning. */ });
  const stop = connectRealtime({
    url: 'ws://test/api/realtime',
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    timers: { set: (run, ms) => { const timer = { run, ms }; timers.push(timer); return timer; }, clear: handle => {
      const index = timers.indexOf(handle as never);
      if (index >= 0) timers.splice(index, 1);
    } },
    onEvent: event => { events.push(event.type); }, onResync, onUnauthorized, onStatus: vi.fn(),
  });
  return { sockets, timers, events, onResync, onUnauthorized, warn, stop };
}
const hello = { type: 'hello', user_id: 'usr_alice', server_time: '2026-12-04T01:00:00.000Z' };

test('answers ping with pong and drops frames that do not match the contract', () => {
  const { sockets, events, warn } = setup();
  const socket = sockets[0];
  socket?.receive(hello);
  socket?.receive({ type: 'ping' });
  socket?.receive({ type: 'subscribe', channel: 'chn_x' });
  socket?.receive('not json');
  expect(socket?.sent).toEqual([JSON.stringify({ type: 'pong' })]);
  expect(events).toEqual(['hello']);
  expect(warn).toHaveBeenCalledTimes(2);
});

test('reconnects with 1, 2, 4, 8 … 30 s backoff and resyncs through REST once per connection, the first one too', () => {
  expect([0, 1, 2, 3, 4, 5, 9].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  const { sockets, timers, onResync } = setup();
  expect(onResync).not.toHaveBeenCalled();
  sockets[0]?.receive(hello);
  expect(onResync).toHaveBeenCalledTimes(1);
  sockets[0]?.receive({ type: 'ping' });
  expect(onResync).toHaveBeenCalledTimes(1);
  sockets[0]?.close(1006);
  const retry = timers.find(timer => timer.ms === 1000);
  expect(retry).toBeDefined();
  retry?.run();
  sockets[1]?.close(1006);
  expect(timers.some(timer => timer.ms === 2000)).toBe(true);
  timers.find(timer => timer.ms === 2000)?.run();
  expect(onResync).toHaveBeenCalledTimes(1);
  sockets[2]?.receive(hello);
  expect(onResync).toHaveBeenCalledTimes(2);
  sockets[2]?.close(1006);
  expect(timers.some(timer => timer.ms === 1000)).toBe(true);
});

test('stops on 4401 and asks the user to sign in again', () => {
  const { sockets, timers, onUnauthorized } = setup();
  sockets[0]?.close(4401);
  expect(onUnauthorized).toHaveBeenCalledOnce();
  expect(timers.filter(timer => timer.ms <= 30000)).toHaveLength(0);
});
