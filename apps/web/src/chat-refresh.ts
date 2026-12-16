import type { Channel, Dm, Member, UnreadEntry } from '@brain-ripple/contracts/chat';

import { ApiFailure } from './api.ts';
import type { ChatApi } from './chat-api.ts';

export type Part<T> = { ok: true; value: T } | { ok: false; problem: unknown };

/** Worth one more try at once: a proxy in front of a restarting server (502, 504), or the network dropped. Not 503:
 *  fetchWithLimits already sent a retryable one again, and one that is not retryable will not change at once. */
export function retryable(problem: unknown) {
  if (problem instanceof ApiFailure) return problem.status === 502 || problem.status === 504;
  return problem instanceof TypeError; // fetch's network failure
}

/** One read, tried once more at once when the failure is retryable. Never throws. */
export async function readPart<T>(read: () => Promise<T>): Promise<Part<T>> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return { ok: true, value: await read() };
    } catch (problem) {
      if (attempt >= 1 || !retryable(problem)) return { ok: false, problem };
    }
  }
}

export interface Snapshot {
  unread: Part<UnreadEntry[]>;
  channels: Part<Channel[]>;
  dms: Part<Dm[]>;
  members: Part<Member[]>;
}

/** The four reads side by side; one failing does not lose the others. */
export async function readSnapshot(api: Pick<ChatApi, 'unread' | 'channels' | 'dms' | 'members'>): Promise<Snapshot> {
  const [unread, channels, dms, members] = await Promise.all([
    readPart(() => api.unread()), readPart(() => api.channels()), readPart(() => api.dms()), readPart(() => api.members()),
  ]);
  return { unread, channels, dms, members };
}

export const catchUpGapMs = 5_000;

/**
 * When a missing part is read again. A realtime event may start it, but not within catchUpGapMs of the last read:
 * with a list that keeps failing, ten DMs in a row used to send ten whole snapshots (50 requests), and an Agent's
 * stream events come faster still. Coming back to the window (focus) always reads: the person is looking. No timer:
 * a skipped event leaves it to the next event or focus.
 */
export function catchUpGate(gapMs = catchUpGapMs, now = () => Date.now()) {
  let last = Number.NEGATIVE_INFINITY;
  return {
    /** A snapshot read started (any reason): the gap counts from here. */
    started() { last = now(); },
    /** Whether a catch-up for this trigger may start now. */
    may(trigger: 'event' | 'focus') { return trigger === 'focus' || now() - last >= gapMs; },
  };
}

/** The failure to report for a snapshot (a 401 first, so the session expires), or undefined when all four came in. */
export function snapshotProblem(snapshot: Snapshot): unknown {
  const problems = [snapshot.unread, snapshot.channels, snapshot.dms, snapshot.members]
    .flatMap(part => part.ok ? [] : [part.problem]);
  return problems.find(problem => problem instanceof ApiFailure && problem.status === 401) ?? problems[0];
}
