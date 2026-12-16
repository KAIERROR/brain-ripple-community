import { afterEach, expect, test, vi } from 'vitest';

import { ApiFailure, apiFailure, onUnauthorized, request } from './api.ts';
import { httpDmChanges } from './dm-changes.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const answer = (status: number) => vi.fn(() => Promise.resolve(new Response(status === 204 ? null : '{}', { status })));

test('a 401 from any request calls the registered handler once, then rejects with the expired message', async () => {
  const handler = vi.fn();
  const off = onUnauthorized(handler);
  vi.stubGlobal('fetch', answer(401));
  const problem = await request('/api/decisions').catch((error: unknown) => error);
  expect(problem).toBeInstanceOf(ApiFailure);
  expect((problem as ApiFailure).status).toBe(401);
  expect(handler).toHaveBeenCalledOnce();
  off();
});

test('a 401 on a DM file upload (its own fetch, not request) reaches the handler too', async () => {
  const handler = vi.fn();
  const off = onUnauthorized(handler);
  vi.stubGlobal('fetch', answer(401));
  const upload = httpDmChanges.upload('00000000-0000-4000-8000-000000000001', new File(['x'], 'a.txt', { type: 'text/plain' }));
  await expect(upload).rejects.toBeInstanceOf(ApiFailure);
  expect(handler).toHaveBeenCalledOnce();
  off();
});

test('other failures and successes never call it; after unregistering a 401 does not either', async () => {
  const handler = vi.fn();
  const off = onUnauthorized(handler);
  for (const status of [400, 403, 404, 409, 500, 503]) {
    vi.stubGlobal('fetch', answer(status));
    await expect(request('/api/work-items')).rejects.toBeInstanceOf(ApiFailure);
  }
  vi.stubGlobal('fetch', answer(200));
  await request('/api/work-items');
  expect(handler).not.toHaveBeenCalled();
  off();
  apiFailure(401);
  expect(handler).not.toHaveBeenCalled();
});

test('unregistering an older handler leaves the newer one in place', () => {
  const first = vi.fn();
  const second = vi.fn();
  const offFirst = onUnauthorized(first);
  const offSecond = onUnauthorized(second);
  offFirst();
  apiFailure(401);
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledOnce();
  offSecond();
});
