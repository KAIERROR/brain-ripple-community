import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { ApiFailure } from '../api.ts';
import { createLoader, type FocusTargets, reloadOnConflict, startPolling, subscribeLatest, type Timers, watchReturn } from './core.ts';
import { useFocusRefetch, usePolling, useResource } from './use-resource.ts';
import { useSubscription } from './use-subscription.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (problem: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = () => new Promise(resolve => { setTimeout(resolve, 0); });

function recorder() {
  const reads: { signal: AbortSignal; answer: ReturnType<typeof deferred<string>> }[] = [];
  const seen: string[] = [];
  const loader = createLoader<string>({
    load: signal => { const answer = deferred<string>(); reads.push({ signal, answer }); return answer.promise; },
    onStart: () => { seen.push('start'); },
    onData: data => { seen.push('data:' + data); },
    onError: problem => { seen.push('error:' + (problem instanceof Error ? problem.message : String(problem))); },
  });
  return { loader, reads, seen };
}

test('newest read wins: an older answer that comes later is dropped and its read was aborted', async () => {
  const { loader, reads, seen } = recorder();
  loader.run();
  loader.run();
  expect(reads[0]?.signal.aborted).toBe(true);
  expect(reads[1]?.signal.aborted).toBe(false);
  reads[1]?.answer.resolve('new');
  await settle();
  reads[0]?.answer.resolve('old');
  await settle();
  expect(seen).toEqual(['start', 'start', 'data:new']);
});

test('a failure of a replaced read is dropped too; the newest read\'s failure is reported', async () => {
  const { loader, reads, seen } = recorder();
  loader.run();
  loader.run();
  reads[0]?.answer.reject(new Error('old failed'));
  reads[1]?.answer.reject(new Error('503'));
  await settle();
  expect(seen).toEqual(['start', 'start', 'error:503']);
});

test('after stop nothing reaches the screen and run does nothing', async () => {
  const { loader, reads, seen } = recorder();
  loader.run();
  loader.stop();
  expect(reads[0]?.signal.aborted).toBe(true);
  reads[0]?.answer.resolve('late');
  await settle();
  loader.run();
  expect(reads).toHaveLength(1);
  expect(seen).toEqual(['start']);
});

test('a load that throws at once is a failure, not a crash', async () => {
  const seen: unknown[] = [];
  const loader = createLoader({ load: () => { throw new Error('bad input'); }, onData: () => undefined, onError: problem => { seen.push(problem); } });
  loader.run();
  await settle();
  expect(seen).toHaveLength(1);
  expect((seen[0] as Error).message).toBe('bad input');
});

test('409 reads again; other failures are left to the caller', () => {
  let reloads = 0;
  const reload = () => { reloads += 1; };
  expect(reloadOnConflict(new ApiFailure(409), reload)).toBe(true);
  expect(reloadOnConflict(new ApiFailure(403), reload)).toBe(false);
  expect(reloadOnConflict(new Error('409'), reload)).toBe(false);
  expect(reloads).toBe(1);
});

function fakeTimers() {
  const ticks = new Map<number, () => void>();
  let next = 0;
  const timers: Timers = {
    set: (run) => { next += 1; ticks.set(next, run); return next; },
    clear: handle => { ticks.delete(handle as number); },
  };
  return { timers, tick: () => { for (const run of ticks.values()) run(); }, count: () => ticks.size };
}

test('polling runs on each tick, skips ticks while the page is hidden, and stops', () => {
  const { timers, tick, count } = fakeTimers();
  let hidden = false;
  let runs = 0;
  const stop = startPolling(() => { runs += 1; }, 5000, { timers, hidden: () => hidden });
  tick();
  hidden = true;
  tick();
  hidden = false;
  tick();
  expect(runs).toBe(2);
  stop();
  expect(count()).toBe(0);
});

function fakeTargets(): FocusTargets & { fire: (target: 'window' | 'document', type: string) => void; listeners: () => number } {
  const make = () => {
    const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    return {
      listeners,
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => {
        if (listener) listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
      },
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => {
        if (listener) listeners.get(type)?.delete(listener);
      },
    };
  };
  const win = make();
  const doc = { ...make(), visibilityState: 'visible' };
  const fire = (target: 'window' | 'document', type: string) => {
    for (const listener of (target === 'window' ? win : doc).listeners.get(type) ?? []) {
      if (typeof listener === 'function') listener(new Event(type));
    }
  };
  const size = (listeners: Map<string, Set<unknown>>) => [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
  return { window: win, document: doc, fire, listeners: () => size(win.listeners) + size(doc.listeners) };
}

test('coming back reads once: focus and the tab shown again together are one return; a hidden tab never reads', () => {
  const targets = fakeTargets();
  let now = 0;
  let runs = 0;
  const stop = watchReturn(() => { runs += 1; }, { targets, now: () => now });
  targets.fire('document', 'visibilitychange');
  targets.fire('window', 'focus');
  expect(runs).toBe(1);
  now += 5000;
  targets.document.visibilityState = 'hidden';
  targets.fire('document', 'visibilitychange');
  expect(runs).toBe(1);
  targets.document.visibilityState = 'visible';
  targets.fire('document', 'visibilitychange');
  expect(runs).toBe(2);
  stop();
  expect(targets.listeners()).toBe(0);
  now += 5000;
  targets.fire('window', 'focus');
  expect(runs).toBe(2);
});

test('subscribeLatest: one subscription; each event goes to the handler current at the time; none after unsubscribe', () => {
  const listeners = new Set<(event: string) => void>();
  let subscriptions = 0;
  const subscribe = (onEvent: (event: string) => void) => {
    subscriptions += 1;
    listeners.add(onEvent);
    return () => { listeners.delete(onEvent); };
  };
  const emit = (event: string) => { for (const listener of [...listeners]) listener(event); };
  const seen: string[] = [];
  const handler = { current: (event: string) => { seen.push('first:' + event); } };
  const unsubscribe = subscribeLatest(subscribe, handler);
  emit('a');
  handler.current = event => { seen.push('second:' + event); };
  emit('b');
  unsubscribe();
  emit('c');
  expect(seen).toEqual(['first:a', 'second:b']);
  expect(subscriptions).toBe(1);
  expect(listeners.size).toBe(0);

  // A source that still delivers an event already on its way after unsubscribe: it is dropped.
  const late: ((event: string) => void)[] = [];
  const stop = subscribeLatest(onEvent => { late.push(onEvent); return () => undefined; }, handler);
  stop();
  late[0]?.('d');
  expect(seen).toEqual(['first:a', 'second:b']);
});

test('on the server (first render) the hooks show loading with no data and read nothing', () => {
  let reads = 0;
  const load = () => { reads += 1; return Promise.resolve('x'); };
  function View() {
    const once = useResource('k', load);
    const polled = usePolling('k', load, 5000);
    const focused = useFocusRefetch('k', load);
    useSubscription(() => () => undefined, () => undefined);
    return <p>{[once, polled, focused].map(item => `${String(item.loading)}:${String(item.data)}`).join(' ')}</p>;
  }
  expect(renderToStaticMarkup(<View />)).toBe('<p>true:undefined true:undefined true:undefined</p>');
  expect(reads).toBe(0);
});
