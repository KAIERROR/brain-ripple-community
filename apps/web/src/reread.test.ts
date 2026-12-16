import { afterEach, beforeEach, expect, test } from 'vitest';

import { ApiFailure, RateLimited, timing } from './api.ts';
import { jitter, jittered, maybeStale, rereadWaits, rereadWithRetries, worthAgain } from './reread.ts';

const waits: number[] = [];
const originalWait = timing.wait;
const originalRandom = jitter.random;
beforeEach(() => {
  waits.length = 0;
  timing.wait = ms => { waits.push(ms); return Promise.resolve(); };
  // The middle of the range: no change to the wait, so the tests below can say the exact waits.
  jitter.random = () => 0.5;
});
afterEach(() => { timing.wait = originalWait; jitter.random = originalRandom; });

/** A read that fails with each of `problems` in turn, then answers 'page'. */
function failing(problems: readonly Error[]) {
  const state = { asked: 0 };
  const read = () => {
    const problem = problems[state.asked];
    state.asked += 1;
    return problem ? Promise.reject(problem) : Promise.resolve('page');
  };
  return { read, state };
}
const always = () => true;

test('a failed reread is tried again up to three times, further apart each time, and the answer that comes is used', async () => {
  const twice = failing([new ApiFailure(502), new TypeError('Failed to fetch')]);
  await expect(rereadWithRetries(twice.read, always)).resolves.toBe('page');
  expect(twice.state.asked).toBe(3);
  expect(waits).toEqual([1_000, 2_000]);

  waits.length = 0;
  const thrice = failing([new ApiFailure(500), new ApiFailure(503), new ApiFailure(504)]);
  await expect(rereadWithRetries(thrice.read, always)).resolves.toBe('page');
  expect(thrice.state.asked).toBe(4);
  expect(waits).toEqual([...rereadWaits]);
  expect(rereadWaits).toHaveLength(3);
  expect([...rereadWaits].sort((a, b) => a - b)).toEqual([...rereadWaits]);
  expect(new Set(rereadWaits).size).toBe(3);
});

test('after the third retry the last failure is thrown: no fifth request', async () => {
  const last = new ApiFailure(504);
  const four = failing([new ApiFailure(502), new ApiFailure(502), new ApiFailure(502), last, new ApiFailure(502)]);
  await expect(rereadWithRetries(four.read, always)).rejects.toBe(last);
  expect(four.state.asked).toBe(4);
  expect(waits).toEqual([...rereadWaits]);
});

test('an answer that will not change is not asked for again: signed out, not mine to read, gone; nor a read still limited after its own retries', async () => {
  for (const problem of [...[400, 401, 403, 404, 409, 429].map(status => new ApiFailure(status)), new RateLimited(2_000, 0, true)]) {
    const status = problem.status;
    expect(worthAgain(problem), String(status)).toBe(false);
    const once = failing([problem]);
    await expect(rereadWithRetries(once.read, always)).rejects.toBe(problem);
    expect(once.state.asked, String(status)).toBe(1);
  }
  expect(waits).toEqual([]);
  for (const problem of [new ApiFailure(500), new ApiFailure(502), new ApiFailure(503), new TypeError('x'), new Error('x')]) {
    expect(worthAgain(problem)).toBe(true);
  }
});

test('a reread that is no longer wanted (a newer one started, the view closed) sends nothing more', async () => {
  // Not wanted when the failure comes: no wait, no second request.
  const first = failing([new ApiFailure(502)]);
  await expect(rereadWithRetries(first.read, () => false)).rejects.toBeInstanceOf(ApiFailure);
  expect(first.state.asked).toBe(1);
  expect(waits).toEqual([]);

  const second = failing([new ApiFailure(502)]);
  const answers = [true, false];
  await expect(rereadWithRetries(second.read, () => answers.shift() ?? false)).rejects.toBeInstanceOf(ApiFailure);
  expect(second.state.asked).toBe(1);
  expect(waits).toEqual([1_000]);
});

test('each wait is the planned one plus or minus up to a quarter, and it is the waiting that gets it', async () => {
  expect(jittered(1_000)).toBe(1_000);
  jitter.random = () => 0;
  expect(jittered(1_000)).toBe(750);
  expect(jittered(4_000)).toBe(3_000);
  jitter.random = () => 1;
  expect(jittered(1_000)).toBe(1_250);
  expect(jittered(4_000)).toBe(5_000);

  // Every wait of a failing read goes through it: the first at the low end, the next two at the high end.
  const answers = [0, 1, 1];
  jitter.random = () => answers.shift() ?? 0.5;
  const thrice = failing([new ApiFailure(502), new ApiFailure(502), new ApiFailure(502)]);
  await expect(rereadWithRetries(thrice.read, always)).resolves.toBe('page');
  expect(waits).toEqual([750, 2_500, 5_000]);

  // Over many draws no wait leaves the range and they are not all the same.
  jitter.random = originalRandom;
  const drawn = Array.from({ length: 200 }, () => jittered(2_000));
  expect(Math.min(...drawn)).toBeGreaterThanOrEqual(1_500);
  expect(Math.max(...drawn)).toBeLessThanOrEqual(2_500);
  expect(new Set(drawn).size).toBeGreaterThan(20);
});

test('the note that the screen may be out of date is a short phrase in parentheses', () => {
  expect(maybeStale).toBe('（畫面可能不是最新）');
});
