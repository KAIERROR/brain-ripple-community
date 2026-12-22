import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { desktopOnlyApproveText } from '@brain-ripple/contracts/desktop';

import { ApiFailure } from './api.ts';
import { httpMembersApi, tierRetry } from './members-api.ts';

const change = {
  id: 'tch_1', kind: 'downgrade', target_id: 'usr_bob', target_name: 'Bob', from_tier: 'core', to_tier: 'inner',
  requested_by: 'usr_alice', requested_by_name: 'Alice', status: 'confirmed', created_at: '2026-12-06T04:00:00.000Z',
};
const waits: number[] = [];
const originalWait = tierRetry.wait;
beforeEach(() => {
  waits.length = 0;
  tierRetry.wait = ms => { waits.push(ms); return Promise.resolve(); };
});
afterEach(() => {
  tierRetry.wait = originalWait;
  vi.unstubAllGlobals();
});

/** fetch answering each call with the next status; 200 carries the change. */
function answers(statuses: readonly number[]) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    const status = statuses[calls.length] ?? 200;
    calls.push((init.method ?? 'GET') + ' ' + path);
    return Promise.resolve(new Response(status === 200 ? JSON.stringify(change) : null, { status }));
  });
  return calls;
}

test('confirm, reject and withdraw: one 503 is sent again after 1 s and succeeds', async () => {
  for (const action of ['confirm', 'reject', 'withdraw'] as const) {
    waits.length = 0;
    const calls = answers([503, 200]);
    const call = action === 'confirm' ? httpMembersApi.confirmTierChange('tch_1')
      : action === 'reject' ? httpMembersApi.rejectTierChange('tch_1') : httpMembersApi.withdrawTierChange('tch_1');
    await expect(call).resolves.toMatchObject({ id: 'tch_1' });
    expect(calls).toEqual([`POST /api/tier-changes/tch_1/${action}`, `POST /api/tier-changes/tch_1/${action}`]);
    expect(waits).toEqual([1000]);
  }
});

test('confirm: a 400 after the retry still says what the server said', async () => {
  let calls = 0;
  vi.stubGlobal('fetch', () => {
    calls += 1;
    return Promise.resolve(calls === 1 ? new Response(null, { status: 503 })
      : Response.json({ error: { code: 'BAD_REQUEST', message: desktopOnlyApproveText, retryable: false } }, { status: 400 }));
  });
  await expect(httpMembersApi.confirmTierChange('tch_1')).rejects.toThrow(desktopOnlyApproveText);
  expect(calls).toBe(2);
});

test('changing a tier: two 503s in a row say 系統忙碌 and stop there', async () => {
  const calls = answers([503, 503, 200]);
  const problem = await httpMembersApi.setTier('usr_bob', 'inner').catch((error: unknown) => error);
  expect(problem).toBeInstanceOf(ApiFailure);
  expect((problem as ApiFailure).message).toBe('系統忙碌，請稍後再試。');
  expect(calls).toHaveLength(2);
  expect(waits).toEqual([1000]);
});

test('other failures and the lists are not retried', async () => {
  let calls = answers([409, 200]);
  await expect(httpMembersApi.confirmTierChange('tch_1')).rejects.toBeInstanceOf(ApiFailure);
  expect(calls).toHaveLength(1);
  calls = answers([503, 200]);
  await expect(httpMembersApi.tierChanges()).rejects.toBeInstanceOf(ApiFailure);
  expect(calls).toHaveLength(1);
  expect(waits).toEqual([]);
});
