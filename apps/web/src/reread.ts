import { ApiFailure, timing } from './api.ts';

/** How long to wait before the second, third and fourth try: at most three more, further apart each time (each wait is then `jittered`). */
export const rereadWaits: readonly number[] = [1_000, 2_000, 4_000];

export const jitter = { random: (): number => Math.random() };

/** `wait` plus or minus up to a quarter of it. */
export function jittered(wait: number): number {
  return Math.round(wait * (0.75 + 0.5 * jitter.random()));
}

export const maybeStale = '（畫面可能不是最新）';

export function worthAgain(problem: unknown) {
  return !(problem instanceof ApiFailure) || problem.status >= 500;
}

/**
 * `read`, tried again after each wait of `waits` while it fails with something `worthAgain`. `wanted` says whether
 * the answer is still the one to show (no newer read has started, the view is still there): once it is not, nothing
 * more is sent. Throws the last failure.
 */
export async function rereadWithRetries<T>(read: () => Promise<T>, wanted: () => boolean, waits = rereadWaits): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (problem) {
      const wait = waits[attempt];
      if (wait === undefined || !worthAgain(problem) || !wanted()) throw problem;
      await timing.wait(jittered(wait));
      if (!wanted()) throw problem;
    }
  }
}
