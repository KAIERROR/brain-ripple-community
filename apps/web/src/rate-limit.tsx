import { useEffect, useState } from 'react';

import { RateLimited } from './api.ts';

const secondsUntil = (at: number) => Math.max(0, Math.ceil((at - Date.now()) / 1000));

/** Seconds until `retryAt`, ticking down; 0 once it has passed. A new `retryAt` needs a new component (key). */
export function useSecondsLeft(retryAt: number) {
  const [seconds, setSeconds] = useState(() => secondsUntil(retryAt));
  useEffect(() => {
    const timer = setInterval(() => {
      const next = secondsUntil(retryAt);
      setSeconds(next);
      if (next === 0) clearInterval(timer);
    }, 250);
    return () => { clearInterval(timer); };
  }, [retryAt]);
  return seconds;
}

/** The latest 429 of one form; `take` keeps it and says whether the problem was one. */
export function useRateLimit() {
  const [limited, setLimited] = useState<RateLimited>();
  return {
    limited,
    take(problem: unknown) {
      if (!(problem instanceof RateLimited)) return false;
      setLimited(problem);
      return true;
    },
    clear() { setLimited(undefined); },
  };
}

export function RateLimitNotice({ limited, busy = false, onRetry }: {
  limited: RateLimited | undefined; busy?: boolean; onRetry: () => void;
}) {
  return limited ? <Countdown key={limited.retryAt} retryAt={limited.retryAt} busy={busy} onRetry={onRetry} /> : null;
}

function Countdown({ retryAt, busy, onRetry }: { retryAt: number; busy: boolean; onRetry: () => void }) {
  const seconds = useSecondsLeft(retryAt);
  return (
    <div className="rate-limit" role="status">
      <span>{seconds > 0 ? `操作太頻繁，${String(seconds)} 秒後可以再送。` : '現在可以再送了。'}</span>
      <button type="button" disabled={seconds > 0 || busy} onClick={onRetry}>重試</button>
    </div>
  );
}
