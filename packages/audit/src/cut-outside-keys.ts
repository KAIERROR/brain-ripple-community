// Copyright (c) 2026 貝爾科技有限公司
// Shortens a text without cutting through a key: one that does not fit is left out, and one that fits stays whole, for
// handover-mask.ts to mask.
import { cutText } from '@brain-ripple/contracts/text';
import { exactOf, findSecrets, privateKeyRest } from './secret-mask.ts';
import type { MaskOptions, SecretRange } from './secret-mask.ts';

/** How far past the cut the text is read, to see whether a key goes on there. */
const lookAhead = 64 * 1024;

/** Where a part that would start at `start` starts instead: behind the key that is there. */
function startOutside(text: string, start: number, ranges: readonly SecretRange[]) {
  let from = start;
  // Where no key follows a first line, none follows a later one: the rest of the text is read for one of them only.
  let noKeyAfter = Infinity;
  for (const range of [...ranges].sort((left, right) => left.matchFrom - right.matchFrom)) {
    if (range.matchFrom >= from || from >= range.to) continue;
    if (range.key?.closed !== false) from = range.to;
    // A private key without its end goes on to the end of the text: with its first line in the part, the rest is masked.
    // A first line that no key follows is only mentioned. The key may be far behind it, so all that follows counts.
    else if (range.key.markerEnd < noKeyAfter) {
      if (privateKeyRest(text.slice(range.key.markerEnd))) from = range.matchFrom;
      else noKeyAfter = range.key.markerEnd;
    }
  }
  return from;
}

/** Where a part that would end at `end` ends instead: in front of the key that is there. */
function endOutside(end: number, ranges: readonly SecretRange[]) {
  let to = end;
  for (const range of [...ranges].sort((left, right) => right.from - left.from)) {
    // A private key is recognised by its first line alone, so only that line stays whole.
    if (range.from < to && to < (range.key?.markerEnd ?? range.matchTo)) to = range.from;
  }
  return to;
}

/**
 * The part of `text` of at most `max` characters from `start` on that neither starts nor ends inside a key. It may be
 * shorter than `max`, and start later; before `start` only for a private key without an end.
 */
export function partOutsideKeys(text: string, start: number, max: number, options: MaskOptions = {}): { from: number; to: number } {
  const exact = exactOf(options);
  const length = Math.max(0, max);
  const read = (end: number) => text.slice(0, end + lookAhead);
  let seen = read(start + length);
  let { ranges } = findSecrets(seen, exact);
  const from = startOutside(seen, start, ranges);
  if (from > start) {
    seen = read(from + length);
    ({ ranges } = findSecrets(seen, exact));
  }
  return { from, to: Math.max(from, endOutside(Math.min(text.length, from + length), ranges)) };
}

/** cutText that leaves a key out instead of cutting through it. A text that is short enough is not searched. */
export function cutOutsideKeys(text: string, max: number, options: MaskOptions = {}): string {
  return cutText(text, text.length > max ? partOutsideKeys(text, 0, max, options).to : max);
}
