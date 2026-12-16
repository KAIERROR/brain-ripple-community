import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { createLoader, startPolling, type Timers, watchReturn } from './core.ts';

export interface Resource<T> {
  /** The newest answer for this key; undefined until the first one (never another key's answer). */
  data: T | undefined;
  /** The newest read's failure; cleared by the next answer. The last data stays shown. */
  error: unknown;
  loading: boolean;
  /** Read again now, e.g. after a change was refused with 409 (see reloadOnConflict). */
  reload: () => void;
}

interface State<T> { key: string; data?: T; error?: unknown; loading: boolean }

/**
 * Read once per key, newest answer wins. key names what is read (e.g. 'members' or 'channel:' + id): a new key reads
 * again and drops what the old key's reads still bring. load may change every render; the latest one is used.
 * attach, when given, gets the read and returns its own cleanup (polling, focus); keep it stable (useCallback).
 */
export function useResource<T>(key: string, load: (signal: AbortSignal) => Promise<T>,
  attach?: (read: () => void) => () => void): Resource<T> {
  const [state, setState] = useState<State<T>>({ key, loading: true });
  const latest = useRef(load);
  useLayoutEffect(() => { latest.current = load; });
  const read = useRef<() => void>(() => undefined);

  useEffect(() => {
    const loader = createLoader<T>({
      load: signal => latest.current(signal),
      onStart: () => { setState(old => ({ ...old.key === key ? old : { key }, loading: true })); },
      onData: data => { setState({ key, data, loading: false }); },
      onError: error => { setState(old => ({ ...old.key === key ? old : { key }, error, loading: false })); },
    });
    read.current = loader.run;
    loader.run();
    const detach = attach?.(loader.run);
    return () => {
      detach?.();
      loader.stop();
      read.current = () => undefined;
    };
  }, [key, attach]);

  const reload = useCallback(() => { read.current(); }, []);
  const mine = state.key === key;
  return { data: mine ? state.data : undefined, error: mine ? state.error : undefined, loading: !mine || state.loading, reload };
}

/** useResource, read again every everyMs while the page is shown. */
export function usePolling<T>(key: string, load: (signal: AbortSignal) => Promise<T>, everyMs: number, timers?: Timers) {
  const attach = useCallback((read: () => void) => startPolling(read, everyMs, timers ? { timers } : {}), [everyMs, timers]);
  return useResource(key, load, attach);
}

/** useResource, read again once each time the person comes back to the page (focus or the tab shown again). */
export function useFocusRefetch<T>(key: string, load: (signal: AbortSignal) => Promise<T>) {
  const attach = useCallback((read: () => void) => watchReturn(read), []);
  return useResource(key, load, attach);
}

export function useLoad<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>,
  onData: (data: T) => void, onError: (problem: unknown) => void) {
  const latest = useRef({ load, onData, onError });
  useLayoutEffect(() => { latest.current = { load, onData, onError }; });
  useEffect(() => {
    if (key === null) return;
    const loader = createLoader<T>({
      load: signal => latest.current.load(signal),
      onData: data => { latest.current.onData(data); },
      onError: problem => { latest.current.onError(problem); },
    });
    loader.run();
    return () => { loader.stop(); };
  }, [key]);
}
