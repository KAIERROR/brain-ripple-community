import { expect, test } from '@playwright/test';

import { asBridge } from './synced-read.ts';

const answer = (status: number, body: unknown = {}) => ({ status: () => status, text: () => Promise.resolve(JSON.stringify(body)) });
const refused = (status: number, code: string, retryable: boolean) => answer(status, { error: { code, retryable } });
const busy = () => refused(503, 'UNAVAILABLE', true);

/** Gives these answers in order, the last one again and again, on a clock that only moves when asBridge waits. */
function service(answers: [ReturnType<typeof answer>, ...ReturnType<typeof answer>[]], callTakes = 0) {
  let now = 0;
  const waits: number[] = [];
  const given: ReturnType<typeof answer>[] = [];
  const call = () => {
    const next = answers[Math.min(given.length, answers.length - 1)] ?? answers[0];
    given.push(next);
    now += callTakes;
    return Promise.resolve(next);
  };
  const clock = { now: () => now, wait: (ms: number) => { waits.push(ms); now += ms; return Promise.resolve(); } };
  return { call, clock, waits, given, elapsed: () => now };
}

test('a retryable 503 is sent again, and the next answer is returned', async () => {
  const accepted = answer(200);
  const { call, clock, waits, given } = service([busy(), accepted]);
  expect(await asBridge(call, 10_000, clock)).toBe(accepted);
  expect(given).toHaveLength(2);
  expect(waits).toEqual([250]);
});

for (const [name, final] of [
  ['200', answer(200)],
  ['503 that is not retryable', refused(503, 'UNAVAILABLE', false)],
  ['503 with another code', refused(503, 'INTERNAL', true)],
  ['503 without an error body', answer(503, null)],
  ['409', refused(409, 'CONFLICT', false)],
  ['409 marked retryable', refused(409, 'CONFLICT', true)],
  ['500', refused(500, 'INTERNAL', false)],
  ['500 marked retryable', refused(500, 'UNAVAILABLE', true)],
] as const) {
  test(`sent once: ${name}`, async () => {
    const { call, clock, waits, given } = service([final, answer(200)]);
    expect(await asBridge(call, 10_000, clock)).toBe(final);
    expect(given).toHaveLength(1);
    expect(waits).toEqual([]);
  });
}

test('a 503 that does not end stops at the time limit and returns the last answer', async () => {
  const last = busy();
  const { call, clock, waits, given, elapsed } = service([busy(), busy(), busy(), busy(), busy(), busy(), last]);
  expect(await asBridge(call, 10_000, clock)).toBe(last);
  expect(given).toHaveLength(7);
  // The last pause is cut short at the limit.
  expect(waits).toEqual([250, 500, 1000, 2000, 4000, 2250]);
  expect(elapsed()).toBe(10_000);
});

test('slow answers count towards the time limit', async () => {
  const { call, clock, waits, given } = service([busy()], 6000);
  expect((await asBridge(call, 10_000, clock)).status()).toBe(503);
  expect(given).toHaveLength(2);
  expect(waits).toEqual([250]);
});
