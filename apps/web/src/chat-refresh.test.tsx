import { afterEach, expect, test, vi } from 'vitest';
import type { Member } from '@brain-ripple/contracts/chat';

import { ApiFailure, signIn, signInMessages } from './api.ts';
import { catchUpGapMs, catchUpGate, readPart, readSnapshot, retryable, snapshotProblem } from './chat-refresh.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const bob: Member = { id: 'usr_bob', name: 'Bob', image: null };

/** A read answering each value in turn: an Error is thrown, anything else returned. */
function answers<T>(...replies: (T | Error)[]) {
  let calls = 0;
  const read = () => {
    const reply = replies[Math.min(calls, replies.length - 1)];
    calls += 1;
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply as T);
  };
  return { read, calls: () => calls };
}
const api = (members: () => Promise<Member[]>) => ({
  unread: () => Promise.resolve([]), channels: () => Promise.resolve([]), dms: () => Promise.resolve([]), members,
});

test('a 502 on the member list is read once more at once, and the list comes in', async () => {
  const members = answers<Member[]>(new ApiFailure(502), [bob]);
  const snapshot = await readSnapshot(api(members.read));
  expect(snapshot.members).toEqual({ ok: true, value: [bob] });
  expect(members.calls()).toBe(2);
  expect(snapshotProblem(snapshot)).toBeUndefined();
});

test('a 503 reads as busy; only signing in says Google is not set up', () => {
  expect(new ApiFailure(503).message).toBe('服務暫時忙碌，請稍後再試。');
  expect(new ApiFailure(503, signInMessages).message).toBe('此環境尚未設定 Google 登入，請聯絡工作區管理員。');
});

test('a 503 is not read again here (fetchWithLimits already did): the other three parts still arrive, and it is reported', async () => {
  const members = answers<Member[]>(new ApiFailure(503));
  const channels = [{ id: 'chn_1' }] as never;
  const snapshot = await readSnapshot({ ...api(members.read), channels: () => Promise.resolve(channels) });
  expect(snapshot.channels).toEqual({ ok: true, value: channels });
  expect(snapshot.unread.ok && snapshot.dms.ok).toBe(true);
  expect(snapshot.members.ok).toBe(false);
  expect(members.calls()).toBe(1);
  expect((snapshotProblem(snapshot) as ApiFailure).status).toBe(503);
});

test('only busy or dropped answers are retried; a 401 is reported before any other failure', async () => {
  expect(retryable(new ApiFailure(503))).toBe(false);
  expect(retryable(new ApiFailure(502))).toBe(true);
  expect(retryable(new ApiFailure(504))).toBe(true);
  expect(retryable(new TypeError('Failed to fetch'))).toBe(true);
  expect(retryable(new ApiFailure(403))).toBe(false);
  expect(retryable(new ApiFailure(401))).toBe(false);
  const forbidden = answers<number>(new ApiFailure(403), 1);
  expect((await readPart(forbidden.read)).ok).toBe(false);
  expect(forbidden.calls()).toBe(1);

  const snapshot = await readSnapshot({ ...api(() => Promise.reject(new ApiFailure(503))),
    dms: () => Promise.reject(new ApiFailure(401)) });
  expect((snapshotProblem(snapshot) as ApiFailure).status).toBe(401);
});

test('a 502 is read once more, never a third time', async () => {
  const members = answers<Member[]>(new ApiFailure(502), new ApiFailure(502), [bob]);
  const part = await readPart(members.read);
  expect(part.ok).toBe(false);
  expect(members.calls()).toBe(2);
});

test('signing in that answers 503 says Google is not set up, and is not sent again', async () => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost', assign: vi.fn() } });
  for (const retryable of [false, true]) {
    const fetched = vi.fn(() => Promise.resolve(Response.json({ error: { code: 'UNAVAILABLE', message: 'x', retryable } }, { status: 503 })));
    vi.stubGlobal('fetch', fetched);
    await expect(signIn()).rejects.toThrow(signInMessages[503]);
    expect(fetched).toHaveBeenCalledTimes(1);
  }
});

test('realtime events start a catch-up at most every few seconds; focus always does', () => {
  let clock = 0;
  const gate = catchUpGate(catchUpGapMs, () => clock);
  expect(gate.may('event')).toBe(true);
  gate.started();
  clock = 1_000;
  expect([gate.may('event'), gate.may('focus')]).toEqual([false, true]);
  clock = catchUpGapMs - 1;
  expect(gate.may('event')).toBe(false);
  clock = catchUpGapMs;
  expect(gate.may('event')).toBe(true);
  // Any read restarts the gap, also one that a focus started.
  gate.started();
  clock += 10;
  expect(gate.may('event')).toBe(false);
  expect(catchUpGapMs).toBeGreaterThanOrEqual(3_000);
});
