import { heartbeatMs } from '@brain-ripple/contracts/realtime';
import { expect, test, vi } from 'vitest';

import { backoffMs, connectRealtime, firstTooManyRetryMs, tooManyRetryMs } from './realtime.ts';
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
  const watching = new Set<() => void>();
  const events: string[] = [];
  const onResync = vi.fn();
  const onUnauthorized = vi.fn();
  const onStatus = vi.fn();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => { /* Expected warning. */ });
  const stop = connectRealtime({
    url: 'ws://test/api/realtime',
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    timers: { set: (run, ms) => { const timer = { run, ms }; timers.push(timer); return timer; }, clear: handle => {
      const index = timers.indexOf(handle as never);
      if (index >= 0) timers.splice(index, 1);
    } },
    onReturn: run => { watching.add(run); return () => { watching.delete(run); }; },
    onEvent: event => { events.push(event.type); }, onResync, onUnauthorized, onStatus,
  });
  /** The person comes back to the tab. */
  const comeBack = () => { for (const run of [...watching]) run(); };
  /** The server refuses twice in a row: the first try and the one after the first wait. */
  const refuseTwice = () => {
    sockets[0]?.close(4429);
    timers.find(timer => timer.ms === firstTooManyRetryMs)?.run();
    sockets[1]?.close(4429);
  };
  return { sockets, timers, watching, comeBack, refuseTwice, events, onResync, onUnauthorized, onStatus, warn, stop };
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

test('after one 4429 it waits until the server has dropped dead connections, then tries once and is back', () => {
  const { sockets, timers, watching, comeBack, onStatus, onResync } = setup();
  // The server drops a connection that was silent for 60 s, and looks every heartbeat.
  expect(firstTooManyRetryMs).toBeGreaterThan(60_000 + heartbeatMs);
  expect(firstTooManyRetryMs).toBeLessThanOrEqual(2 * 60_000);
  sockets[0]?.close(4429);
  expect(timers.map(timer => timer.ms)).toEqual([firstTooManyRetryMs]);
  expect(watching.size).toBe(0);
  comeBack();
  expect(sockets).toHaveLength(1);
  timers[0]?.run();
  expect(sockets).toHaveLength(2);
  expect(timers).toHaveLength(0);
  sockets[1]?.receive(hello);
  expect(onStatus.mock.calls.flat()).toEqual(['connecting', 'offline', 'connecting', 'open']);
  expect(onResync).toHaveBeenCalledTimes(1);
});

test('a connection in between starts the count again: the next 4429 is a first one', () => {
  const { sockets, timers, refuseTwice, comeBack, onStatus } = setup();
  refuseTwice();
  comeBack();
  sockets[2]?.receive(hello);
  sockets[2]?.close(4429);
  expect(timers.map(timer => timer.ms)).toEqual([firstTooManyRetryMs]);
  expect(onStatus).toHaveBeenLastCalledWith('offline');
});

test('after a second 4429 in a row it waits minutes before it tries again by itself, once each time', () => {
  const { sockets, timers, watching, refuseTwice } = setup();
  refuseTwice();
  expect(tooManyRetryMs).toBeGreaterThanOrEqual(3 * 60_000);
  expect(timers.map(timer => timer.ms)).toEqual([tooManyRetryMs]);
  timers[0]?.run();
  expect(sockets).toHaveLength(3);
  expect([timers.length, watching.size]).toEqual([0, 0]);
  sockets[2]?.close(4429);
  expect(timers.map(timer => timer.ms)).toEqual([tooManyRetryMs]);
  expect(sockets).toHaveLength(3);
});

test('after a second 4429 it tries again once when the person comes back to the tab', () => {
  const { sockets, timers, refuseTwice, comeBack, onResync } = setup();
  refuseTwice();
  comeBack();
  expect(sockets).toHaveLength(3);
  // The timer it waited for is gone, and coming back again while it connects opens nothing more.
  expect(timers).toHaveLength(0);
  comeBack();
  expect(sockets).toHaveLength(3);
  sockets[2]?.receive(hello);
  expect(onResync).toHaveBeenCalledTimes(1);
});

test('any other close keeps the usual backoff, after 4429 too, and does not wait for the person', () => {
  const { sockets, timers, watching, refuseTwice, comeBack } = setup();
  refuseTwice();
  comeBack();
  for (const [index, code] of [1006, 1011, 4403].entries()) {
    sockets[index + 2]?.close(code);
    const next = timers.find(timer => timer.ms === backoffMs(index));
    expect(next, String(code)).toBeDefined();
    expect(watching.size, String(code)).toBe(0);
    timers.splice(0);
    next?.run();
  }
  expect(sockets).toHaveLength(6);
});

test('only a second 4429 says that too many are open; the next try and any other close say what they are', () => {
  const { sockets, refuseTwice, comeBack, onStatus } = setup();
  refuseTwice();
  comeBack();
  sockets[2]?.close(1006);
  expect(onStatus.mock.calls.flat()).toEqual(['connecting', 'offline', 'connecting', 'too_many', 'connecting', 'offline']);
});

test('a page that is left while it waits after 4429 does not connect again', () => {
  const first = setup();
  first.sockets[0]?.close(4429);
  first.stop();
  expect(first.timers).toHaveLength(0);
  const { sockets, timers, watching, refuseTwice, comeBack, stop } = setup();
  refuseTwice();
  stop();
  expect([timers.length, watching.size]).toEqual([0, 0]);
  comeBack();
  expect(sockets).toHaveLength(2);
});
