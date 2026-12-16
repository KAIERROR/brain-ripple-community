import { useSyncExternalStore } from 'react';

const query = '(prefers-reduced-motion: reduce)';
const media = (): MediaQueryList | null => ('matchMedia' in globalThis ? globalThis.matchMedia(query) : null);

function subscribe(changed: () => void) {
  const list = media();
  list?.addEventListener('change', changed);
  return () => { list?.removeEventListener('change', changed); };
}

// Without matchMedia (server render), nothing moves.
export const reducedMotionNow = () => media()?.matches ?? true;
export const useReducedMotion = () => useSyncExternalStore(subscribe, reducedMotionNow, () => true);
