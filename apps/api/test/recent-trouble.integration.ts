import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AuthzUnavailable, memoryAuthz, withTimeout } from '../src/authz.ts';
import { RecentTrouble } from './recent-trouble.ts';

void test('the report names the error the permission service gave, though the caller only learns it is unavailable', async () => {
  const trouble = new RecentTrouble(1000);
  const inner = memoryAuthz();
  inner.listReadableKbDocs = () => Promise.reject(new TypeError('connection reset'));
  const authz = withTimeout(trouble.authz(inner), 1000);
  await assert.rejects(authz.listReadableKbDocs('tnt_x', 'usr_x'), AuthzUnavailable);
  assert.match(trouble.report(), /permission service listReadableKbDocs failed after \d+ ms: TypeError: connection reset/);
});

void test('the report names a call that is still open after the caller gave up', async () => {
  const trouble = new RecentTrouble(1000);
  const inner = memoryAuthz();
  let answer: () => void = () => undefined;
  inner.ensureStore = () => new Promise<void>((resolve) => { answer = resolve; });
  // The timer of withTimeout does not keep Node running, and nothing else here waits.
  const running = setInterval(() => undefined, 1000);
  try {
    await assert.rejects(withTimeout(trouble.authz(inner), 50).ensureStore('tnt_x'), AuthzUnavailable);
  } finally {
    clearInterval(running);
  }
  assert.match(trouble.report(), /permission service ensureStore still open after \d+ ms/);
  answer();
  await delay(0);
  assert.doesNotMatch(trouble.report(), /still open/);
});

void test('a call that worked but took long is listed', async () => {
  const trouble = new RecentTrouble(20);
  assert.equal(await trouble.watch('quick step', () => Promise.resolve(1)), 1);
  assert.equal(trouble.report(), '  nothing noted');
  assert.equal(await trouble.watch('slow step', () => delay(60, 2)), 2);
  assert.equal(trouble.slow.length, 1);
  assert.match(trouble.slow[0], /^slow step answered after \d+ ms$/);
});
