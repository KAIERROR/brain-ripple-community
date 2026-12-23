import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { defaultRateLimits } from '../src/chat.ts';
import { fixtureRateFactor, fixtureRateLimits, userOfKey } from './fixture-rate-limits.ts';

const lena = 'tnt_belltech:user-lena';
const alice = 'tnt_belltech:user-alice';
const limits = () => fixtureRateLimits((key) => key === lena);
/** How many takes in a row a limiter accepts for a key, up to `most`. */
const accepted = (take: (key: string) => boolean, key: string, most = 10_000) => {
  let count = 0;
  while (count < most && take(key)) count += 1;
  return count;
};

void test('fixture people get 10 times the production post and channel limits; the strict person keeps them', () => {
  const { post, create } = limits();
  assert.equal(fixtureRateFactor, 10);
  assert.equal(accepted((key) => post.take(key), alice), 200);
  assert.equal(accepted((key) => create.take(key), alice), 100);
  assert.equal(accepted((key) => post.take(key), lena), 20);
  assert.equal(accepted((key) => create.take(key), lena), 10);
});

void test('every production bucket has a fixture limiter, 10 times as wide', () => {
  const fixture = limits();
  const production = defaultRateLimits();
  assert.deepEqual(Object.keys(fixture).sort(), Object.keys(production).sort());
  const pinned = { post: 20, upload: 20, document: 30, create: 10, member: 30, read: 120, agent: 30, search: 60,
    webhook: 60, invitation: 60, badToken: 30, importPreview: 10, levelSuggest: 10, share: 20 };
  const fresh = defaultRateLimits();
  assert.deepEqual(Object.fromEntries(Object.entries(fresh).map(([bucket, limiter]) =>
    [bucket, accepted((key) => limiter.take(key), alice)])), pinned);
  for (const bucket of Object.keys(production) as (keyof typeof production)[]) {
    const strict = production[bucket];
    const once = accepted((key) => strict.take(key), alice);
    const limiter = fixture[bucket]; // read once: each read is a new limiter, like each route group in createApp
    assert.equal(accepted((key) => limiter.take(key), alice), once * 10, bucket);
    assert.equal(accepted((key) => limiter.take(key), lena), once, bucket);
  }
});

void test('the wide limit is a window like production\'s: full, then open again once the window has passed', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const { post } = limits();
    assert.equal(accepted((key) => post.take(key), alice), 200);
    mock.timers.tick(9_999);
    assert.equal(post.take(alice), false);
    mock.timers.tick(1);
    assert.equal(accepted((key) => post.take(key), alice), 200);
    assert.equal(accepted((key) => post.take(key), lena), 20);
  } finally {
    mock.timers.reset();
  }
});

void test('the production windows are pinned: post 10 s, every other bucket 60 s', () => {
  const windows = { post: 10_000, upload: 60_000, document: 60_000, create: 60_000, member: 60_000, read: 60_000, agent: 60_000, search: 60_000,
    webhook: 60_000, invitation: 60_000, badToken: 60_000, importPreview: 60_000,
    levelSuggest: 60_000, share: 60_000 };
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const production = defaultRateLimits();
    assert.deepEqual(Object.keys(production).sort(), Object.keys(windows).sort());
    for (const [bucket, windowMs] of Object.entries(windows)) {
      const limiter = production[bucket as keyof typeof production];
      const key = 'tnt_belltech:user-' + bucket;
      assert.ok(accepted((each) => limiter.take(each), key) > 0, bucket);
      mock.timers.tick(windowMs - 1);
      assert.equal(limiter.take(key), false, bucket + ': still shut 1 ms before its window ends');
      mock.timers.tick(1);
      assert.equal(limiter.take(key), true, bucket + ': open once its window has passed');
    }
  } finally {
    mock.timers.reset();
  }
});

void test('each read of a bucket counts on its own, as each route group\'s defaultRateLimits() does in createApp', () => {
  const fixture = limits();
  const first = fixture.post;
  const second = fixture.post;
  assert.equal(accepted((key) => first.take(key), lena), 20);
  assert.equal(accepted((key) => second.take(key), lena), 20);
  // The strict decision is per key: one person's use does not reach another.
  assert.equal(accepted((key) => first.take(key), alice), 200);
});

void test('the user id in a limiter key', () => {
  assert.equal(userOfKey('tnt_belltech:abc'), 'abc');
  assert.equal(userOfKey('t:u:v'), 'u:v');
});
