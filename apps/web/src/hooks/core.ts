import { ApiFailure } from '../api.ts';

export interface Loader {
  /** Start a read. A read still running is aborted and its answer, if it comes anyway, is dropped. */
  run: () => void;
  /** No answer reaches the screen any more (the view went away or its key changed). */
  stop: () => void;
}

export function createLoader<T>(options: {
  load: (signal: AbortSignal) => Promise<T>;
  onStart?: () => void;
  onData: (data: T) => void;
  onError: (problem: unknown) => void;
}): Loader {
  let current = 0;
  let controller: AbortController | undefined;
  let stopped = false;
  return {
    run: () => {
      if (stopped) return;
      controller?.abort();
      const mine = ++current;
      const own = new AbortController();
      controller = own;
      options.onStart?.();
      const fresh = () => !stopped && mine === current && !own.signal.aborted;
      let reading: Promise<T>;
      try {
        reading = options.load(own.signal);
      } catch (problem) {
        reading = Promise.reject(problem instanceof Error ? problem : new Error(String(problem)));
      }
      reading.then(
        data => { if (fresh()) options.onData(data); },
        (problem: unknown) => { if (fresh()) options.onError(problem); },
      );
    },
    stop: () => {
      stopped = true;
      controller?.abort();
    },
  };
}

/**
 * A change was refused with 409 (someone changed it first, or it is no longer pending): what is on screen is out of
 * date, so read it again. True when it did; other failures are the caller's to show.
 */
export function reloadOnConflict(problem: unknown, reload: () => void) {
  if (!(problem instanceof ApiFailure) || problem.status !== 409) return false;
  reload();
  return true;
}

export interface Timers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}
const realTimers: Timers = {
  set: (run, ms) => setInterval(run, ms),
  clear: handle => { clearInterval(handle as ReturnType<typeof setInterval>); },
};

/**
 * Run every everyMs. While the page is hidden the ticks are skipped (nobody is looking, and a background tab should
 * not keep the server busy); the first tick after it is shown again runs. Returns stop.
 */
export function startPolling(run: () => void, everyMs: number, options: { timers?: Timers; hidden?: () => boolean } = {}) {
  const timers = options.timers ?? realTimers;
  const hidden = options.hidden ?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  const handle = timers.set(() => { if (!hidden()) run(); }, everyMs);
  return () => { timers.clear(handle); };
}

export interface FocusTargets {
  window: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  document: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & { visibilityState: string };
}

export function watchReturn(run: () => void, options: { targets?: FocusTargets; now?: () => number; gapMs?: number } = {}) {
  const targets = options.targets ?? { window, document };
  const now = options.now ?? (() => Date.now());
  const gapMs = options.gapMs ?? 1000;
  let last = -Infinity;
  const back = () => {
    if (targets.document.visibilityState === 'hidden') return;
    const at = now();
    if (at - last < gapMs) return;
    last = at;
    run();
  };
  targets.window.addEventListener('focus', back);
  targets.document.addEventListener('visibilitychange', back);
  return () => {
    targets.window.removeEventListener('focus', back);
    targets.document.removeEventListener('visibilitychange', back);
  };
}

/**
 * Subscribe once and send each event to whatever handler is current when it arrives, so a handler that changes on
 * every render (it reads the latest state) neither resubscribes nor misses events in between. Returns unsubscribe.
 */
export function subscribeLatest<E>(subscribe: (onEvent: (event: E) => void) => () => void,
  handler: { readonly current: (event: E) => void }) {
  let active = true;
  const unsubscribe = subscribe(event => { if (active) handler.current(event); });
  return () => { active = false; unsubscribe(); };
}
