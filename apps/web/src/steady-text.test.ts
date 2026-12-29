// How a reply is given out, step by step: no timer and no page here (those are in agent-thread/live-reply.test.tsx).
import { expect, test } from 'vitest';

import { tokens } from './agent-text.tsx';
import { showMore } from './steady-text.ts';
import type { Shown } from './steady-text.ts';

const nothing: Shown = { upTo: 0, owed: 0 };

/** Every place where the text stops on its way out, in steps of this many milliseconds. */
function stops(text: string, stepMs: number) {
  const found: number[] = [];
  let shown = nothing;
  for (let step = 0; shown.upTo < text.length; step += 1) {
    if (step > 10_000) throw new Error(`stuck at ${String(shown.upTo)} of ${String(text.length)}`);
    shown = showMore(text, shown, stepMs);
    if (shown.upTo !== (found.at(-1) ?? 0)) found.push(shown.upTo);
  }
  return found;
}

test('a short text comes out at the same speed whatever the length of a step', () => {
  for (const [stepMs, steps] of [[5, 60], [33, 9], [100, 3]] as const) {
    let shown = nothing;
    for (let step = 0; step < steps; step += 1) shown = showMore('字'.repeat(36), shown, stepMs);
    // 0.3 seconds at 90 letters a second.
    expect(shown.upTo).toBeGreaterThanOrEqual(26);
    expect(shown.upTo).toBeLessThanOrEqual(27);
  }
});

test('bursts come out evenly: no step gives out a burst, no step stands still, and it stays close behind', () => {
  let text = '';
  let shown = nothing;
  const grown: number[] = [];
  const behind: number[] = [];
  // 50 letters every 250 ms, for 5 seconds.
  for (let step = 0; step < 200; step += 1) {
    if (step % 10 === 0) text += '字'.repeat(50);
    const next = showMore(text, shown, 25);
    grown.push(next.upTo - shown.upTo);
    behind.push(text.length - next.upTo);
    shown = next;
  }
  expect(Math.min(...grown)).toBeGreaterThanOrEqual(1);
  expect(Math.max(...grown)).toBeLessThanOrEqual(10);
  expect(Math.max(...behind)).toBeLessThanOrEqual(130);
});

test('a long text that comes at once is out within three seconds, and not in one step', () => {
  const found = stops('字'.repeat(4000), 25);
  expect(found.length).toBeGreaterThan(20);
  expect(found.length).toBeLessThan(120);
});

test('a letter is never shown in part: rare characters, accents, voicing marks, emoji and flags', () => {
  const text = '難字𠮷𠮷野 cafe\u0301 か\u3099き 👩\u200d👩\u200d👧 1\ufe0f\u20e3 🇹🇼 完成';
  const whole = new Set([...new Intl.Segmenter('zh-Hant', { granularity: 'grapheme' }).segment(text)].map(letter => letter.index));
  const found = stops(text, 5);
  expect(found.slice(0, -1).filter(at => !whole.has(at))).toEqual([]);
  expect(found.length).toBeGreaterThan(15);
});

test('a link or a mention comes whole, never as its raw text', () => {
  const text = '看 [[kb:kbd_a#第一節|預算表]]、[[drive:file_1|會議紀錄]]，問 @[小明](usr_1)，或 https://example.com/a/b?c=1 就好';
  const found = stops(text, 5);
  const inside = [...text.matchAll(tokens)].filter(token => found.some(at => at > token.index && at < token.index + token[0].length));
  expect([...text.matchAll(tokens)]).toHaveLength(4);
  expect(inside.map(token => token[0])).toEqual([]);
  // The words before the first link do not wait for it.
  expect(found[0]).toBe(1);
});

test('a word comes whole, but a long run of letters does not wait for its end', () => {
  expect(stops('plain words here', 5)).toEqual([5, 6, 11, 12, 16]);
  expect(stops('a'.repeat(60), 5)).toEqual([24, 48, 60]);
});
