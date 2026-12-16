import { useEffect, useLayoutEffect, useRef } from 'react';

import { subscribeLatest } from './core.ts';

/**
 * Listen to subscribe's events while mounted. onEvent may change every render (it can read the latest state); it is
 * not a reason to subscribe again. A new subscribe (another socket or source) subscribes again.
 */
export function useSubscription<E>(subscribe: (onEvent: (event: E) => void) => () => void, onEvent: (event: E) => void) {
  const handler = useRef(onEvent);
  useLayoutEffect(() => { handler.current = onEvent; });
  useEffect(() => subscribeLatest(subscribe, handler), [subscribe]);
}
