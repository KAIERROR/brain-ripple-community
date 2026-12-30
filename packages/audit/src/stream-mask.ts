// Copyright (c) 2026 貝爾科技有限公司
// a stream's pieces (text_delta) are masked together. A Bridge sends what the model wrote every
// 250 ms or 4000 characters, so a key is usually cut between two pieces; masked one by one, the half without the
// prefix was stored, pushed and read back. Each task keeps back the end of its stream that may still be the start of
// a key (streamHoldStart) and masks it with the next piece; when the task ends, the rest is masked and sent.
//
// The kept part lives in this process's memory only, never in the database, so that no unmasked text is stored; the
// final result is masked whole. This assumes that one API process sees a task's stream from its first piece to its last
// (this runs as a single instance); with several behind a balancer, a task's pieces would have to reach the same
// process, or the tail move to shared storage that holds it encrypted.
import { longHoldTail, maskedText, maxStreamHold, streamHoldStart } from './secret-mask.ts';
import type { MaskResult } from './secret-mask.ts';

type Counts = MaskResult<unknown>['counts'];
type Mask = (text: string) => MaskResult<string>;

/** Tails untouched this long belong to runs that never reported an end (or whose end was refused, 409); dropped. */
const staleMs = 60 * 60_000;

export interface StreamStep {
  /** The masked text to store and push now ('' when everything is kept back). */
  emit: string;
  /** What to keep for this task once the write has committed (commit). */
  tail: string;
  counts: Counts;
}

function add(into: Counts, from: Counts) {
  for (const [rule, count] of Object.entries(from) as [keyof Counts, number][]) into[rule] = (into[rule] ?? 0) + count;
}

export class StreamTails {
  private readonly tails = new Map<string, { text: string; at: number }>();
  private readonly queues = new Map<string, Promise<unknown>>();

  async serial<T>(taskId: string, work: () => Promise<T>): Promise<T> {
    const before = this.queues.get(taskId) ?? Promise.resolve();
    const run = before.then(work);
    const ended = run.then(() => undefined, () => undefined);
    this.queues.set(taskId, ended);
    try {
      return await run;
    } finally {
      if (this.queues.get(taskId) === ended) this.queues.delete(taskId);
    }
  }

  /** The task's kept text (before this batch). */
  tail(taskId: string) {
    return this.tails.get(taskId)?.text ?? '';
  }

  /**
   * One piece: the kept text and the piece, masked together up to where a key may still continue. Pure: nothing is
   * kept until commit, so a batch whose write fails (and is sent again) does not shift the tail.
   */
  step(tail: string, piece: string, mask: Mask, exact: readonly string[]): StreamStep {
    const text = tail + piece;
    const start = streamHoldStart(text, exact);
    const counts: Counts = {};
    const done = mask(text.slice(0, start));
    add(counts, done.counts);
    if (text.length - start > maxStreamHold) {
      // A run this long without a break is no sentence: masked whole rather than kept or sent as it is. Of a private key
      // that has not ended yet, enough is kept to mask the lines that follow (longHoldTail).
      add(counts, { too_long: 1 });
      return { emit: done.value + maskedText, tail: longHoldTail(text.slice(start)), counts };
    }
    return { emit: done.value, tail: text.slice(start), counts };
  }

  /** The rest of the stream when the task ends: masked as it is. */
  finish(tail: string, mask: Mask): StreamStep {
    if (!tail) return { emit: '', tail: '', counts: {} };
    const done = mask(tail);
    return { emit: done.value, tail: '', counts: done.counts };
  }

  commit(taskId: string, tail: string) {
    const now = Date.now();
    for (const [id, entry] of this.tails) if (now - entry.at > staleMs) this.tails.delete(id);
    if (tail) this.tails.set(taskId, { text: tail, at: now });
    else this.tails.delete(taskId);
  }
}
