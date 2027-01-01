import { useEffect, useRef, useState } from 'react';

import { useReducedMotion } from './agent-avatar/reduced-motion.ts';
import { tokens } from './agent-text.tsx';

/** The usual speed. */
export const lettersPerSecond = 90;
/** With more left than the usual speed shows in this time, it goes faster: what is left, over this time. */
export const catchUpMs = 400;
/** What is there when the reply comes on screen: up to this many letters are paced, more is shown at once. */
export const longStart = 200;
const tickMs = 33;
/** A long link or word waits no longer than this many letters would. */
const longestWait = 24;

const token = new RegExp(tokens, 'y');
// Without its last letter when an accent or a joiner follows: that letter goes with what follows.
const word = /[A-Za-z0-9]{1,24}(?![\p{M}\u200d])/uy;
const letters = new Intl.Segmenter('zh-Hant', { granularity: 'grapheme' });

const lengthOf = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0].length ?? 0;
};
/** How long the piece at `at` is that is only shown whole: a link or a mention, a word, or one letter as a person sees it. */
const pieceLength = (text: string, at: number) => lengthOf(token, text, at) || lengthOf(word, text, at)
  || (letters.segment(text.slice(at, at + 64))[Symbol.iterator]().next().value?.segment.length ?? 1);

/** How much of the text is on screen, and the part of a letter that time has already paid for. */
export interface Shown { upTo: number; owed: number }

export function showMore(text: string, { upTo, owed }: Shown, elapsedMs: number): Shown {
  let at = upTo;
  let due = owed + elapsedMs * Math.max(lettersPerSecond / 1000, (text.length - upTo) / catchUpMs);
  while (at < text.length) {
    const length = pieceLength(text, at);
    const cost = Math.min(length, longestWait);
    if (due < cost) return { upTo: at, owed: due };
    due -= cost;
    at += length;
  }
  return { upTo: at, owed: 0 };
}

/**
 * Text that arrives in bursts, given out at a steady speed. All of it at once when `live` is false or the system asks
 * for reduced motion. On a timer, not on animation frames: those stop in a window that nobody can see.
 */
export function useSteadyText(text: string, live: boolean) {
  const atOnce = useReducedMotion() || !live;
  const [shown, setShown] = useState<Shown>(() => ({ upTo: text.length > longStart ? text.length : 0, owed: 0 }));
  if (atOnce && shown.upTo !== text.length) setShown({ upTo: text.length, owed: 0 });
  const behind = shown.upTo < text.length;

  const newest = useRef(text);
  useEffect(() => { newest.current = text; }, [text]);
  useEffect(() => {
    if (!behind) return undefined;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const elapsed = now - last;
      const arrived = newest.current;
      last = now;
      setShown(was => showMore(arrived, was, elapsed));
    }, tickMs);
    return () => { clearInterval(timer); };
  }, [behind]);

  return { words: text.slice(0, shown.upTo), behind };
}

