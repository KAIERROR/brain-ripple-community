import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ApiFailure, RateLimited, request, retryDelay, timing, unavailableRetryMs } from './api.ts';
import { RateLimitNotice } from './rate-limit.tsx';

const waits: number[] = [];
const originalWait = timing.wait;
beforeEach(() => {
  waits.length = 0;
  timing.wait = ms => { waits.push(ms); return Promise.resolve(); };
});
afterEach(() => {
  timing.wait = originalWait;
  vi.unstubAllGlobals();
});

/** fetch answering each call from the list in turn: a status, with Retry-After when given (for 503: 'final' = not
 *  retryable). */
function answers(list: readonly (readonly [number, string?])[]) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', (_path: string, init: RequestInit) => {
    const [status, after] = list[calls.length] ?? [200];
    calls.push(init.method ?? 'GET');
    const headers: Record<string, string> = after === undefined ? {} : { 'Retry-After': after };
    const body = status === 200 ? '{"ok":true}'
      : status === 503 ? JSON.stringify({ error: { code: 'UNAVAILABLE', message: '服務暫時無法使用，請稍後再試。', retryable: after !== 'final' } })
      : null;
    return Promise.resolve(new Response(body, { status, headers }));
  });
  return calls;
}

test('Retry-After in seconds or as a date; without it 2 s, then doubling', () => {
  const now = Date.parse('2026-12-06T04:00:00Z');
  expect(retryDelay('3', 0, now)).toBe(3000);
  expect(retryDelay(new Date(now + 4000).toUTCString(), 0, now)).toBe(4000);
  expect(retryDelay(new Date(now - 4000).toUTCString(), 0, now)).toBe(0);
  expect([0, 1, 2].map(attempt => retryDelay(null, attempt, now))).toEqual([2000, 4000, 8000]);
  expect(retryDelay('soon', 1, now)).toBe(4000);
});

test('a read that gets 429 is sent again after the wait and the screen gets the answer', async () => {
  const calls = answers([[429, '1'], [200]]);
  await expect(request('/api/things')).resolves.toEqual({ ok: true });
  expect(calls).toEqual(['GET', 'GET']);
  expect(waits).toEqual([1000]);
});

test('a read is retried at most 3 times and never waits more than 10 s in all', async () => {
  let calls = answers([[429, '1'], [429, '1'], [429, '1'], [429, '1'], [200]]);
  await expect(request('/api/things')).rejects.toBeInstanceOf(RateLimited);
  expect(calls).toHaveLength(4);
  expect(waits).toEqual([1000, 1000, 1000]);

  waits.length = 0;
  calls = answers([[429], [429], [429], [200]]); // 2 s + 4 s, then 8 s would pass 10 s
  await expect(request('/api/things')).rejects.toBeInstanceOf(RateLimited);
  expect(calls).toHaveLength(3);
  expect(waits).toEqual([2000, 4000]);

  waits.length = 0;
  calls = answers([[429, '30'], [200]]);
  await expect(request('/api/things')).rejects.toThrow('讀取太頻繁，請 30 秒後重新整理。');
  expect(calls).toHaveLength(1);
  expect(waits).toEqual([]);
});

test('a send, change or delete that gets 429 is never sent again by itself', async () => {
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    waits.length = 0;
    const calls = answers([[429, '5'], [200]]);
    const before = Date.now();
    const problem = await request('/api/things', method === 'DELETE' ? undefined : { a: 1 }, method).catch((error: unknown) => error);
    expect(problem).toBeInstanceOf(RateLimited);
    expect((problem as RateLimited).status).toBe(429);
    expect((problem as RateLimited).message).toBe('操作太頻繁，5 秒後可以再送。');
    expect((problem as RateLimited).retryAt).toBeGreaterThanOrEqual(before + 5000);
    expect(calls).toEqual([method]);
    expect(waits).toEqual([]);
  }
});

test('the notice: the wait in seconds and 重試, which opens only after the wait', () => {
  const waiting = renderToStaticMarkup(<RateLimitNotice limited={new RateLimited(3000)} onRetry={() => undefined} />);
  expect(waiting).toContain('操作太頻繁，3 秒後可以再送。');
  expect(waiting).toMatch(/<button type="button" disabled="">重試<\/button>/);
  const over = renderToStaticMarkup(<RateLimitNotice limited={new RateLimited(1000, Date.now() - 5000)} onRetry={() => undefined} />);
  expect(over).toContain('現在可以再送了。');
  expect(over).toMatch(/<button type="button">重試<\/button>/);
  expect(renderToStaticMarkup(<RateLimitNotice limited={undefined} onRetry={() => undefined} />)).toBe('');
});

test('a read that gets 503 retryable is sent once more after a short wait', async () => {
  let calls = answers([[503], [200]]);
  await expect(request('/api/things')).resolves.toEqual({ ok: true });
  expect(calls).toEqual(['GET', 'GET']);
  expect(waits).toEqual([unavailableRetryMs]);

  waits.length = 0;
  calls = answers([[503], [503], [200]]);
  const problem = await request('/api/things').catch((error: unknown) => error);
  expect(problem).toBeInstanceOf(ApiFailure);
  expect((problem as ApiFailure).status).toBe(503);
  expect(calls).toHaveLength(2);
  expect(waits).toEqual([unavailableRetryMs]);
});

test('a 503 that is not retryable, or one on a send, change or delete, is not sent again', async () => {
  let calls = answers([[503, 'final'], [200]]);
  await expect(request('/api/things')).rejects.toBeInstanceOf(ApiFailure);
  expect(calls).toEqual(['GET']);
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    calls = answers([[503], [200]]);
    await expect(request('/api/things', method === 'DELETE' ? undefined : { a: 1 }, method)).rejects.toBeInstanceOf(ApiFailure);
    expect(calls).toEqual([method]);
  }
  expect(waits).toEqual([]);
});
