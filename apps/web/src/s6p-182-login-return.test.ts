import { afterEach, expect, test, vi } from 'vitest';

import { signIn } from './api.ts';
import { forgetPage, signInHere } from './auth-shell.tsx';

const origin = 'https://brain.example.com';

/** A browser at this address; returns the callbackURL values sent to the server. */
function browserAt(pathname: string, search = '', hash = '') {
  const sent: unknown[] = [];
  const assign = vi.fn();
  const replaceState = vi.fn();
  vi.stubGlobal('window', { location: { origin, pathname, search, hash, assign }, history: { replaceState } });
  vi.stubGlobal('fetch', vi.fn((_url: string, init: { body: string }) => {
    sent.push((JSON.parse(init.body) as { callbackURL: unknown }).callbackURL);
    return Promise.resolve(Response.json({ url: 'https://accounts.google.com/o/oauth2/v2/auth', redirect: true }));
  }));
  return { sent, assign, replaceState };
}

afterEach(() => { vi.unstubAllGlobals(); });

test('signing in on a deep address asks to come back to the same path, query and hash', async () => {
  const { sent, assign } = browserAt('/', '?as=alice', '#/org-unit/unt_1');
  expect(await signInHere()).toBe('google');
  expect(sent).toEqual([origin + '/?as=alice#/org-unit/unt_1']);
  expect(assign).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth');
});

test('signing in with GitHub comes back to the same page too', async () => {
  const { sent } = browserAt('/', '', '#/org-unit/unt_1');
  await signInHere('github');
  expect(sent).toEqual([origin + '/#/org-unit/unt_1']);
  const [, init] = vi.mocked(fetch).mock.calls[0] ?? [];
  expect(JSON.parse(init?.body as string)).toMatchObject({ provider: 'github' });
});

test('signing in again after a refused sign-in does not carry the old error along', async () => {
  const { sent } = browserAt('/', '?as=alice&error=access_denied&error_description=no', '#/home');
  await signInHere();
  expect(sent).toEqual([origin + '/?as=alice#/home']);
});

test('signing in on the home page still comes back to the home page', async () => {
  const { sent } = browserAt('/');
  await signInHere();
  expect(sent).toEqual([origin + '/']);
});

test('an address that leads to another site falls back to this site, in every spelling', async () => {
  const { sent } = browserAt('/');
  const outside = ['//evil.com', '//evil.com/#/home', 'https://evil.com', '/\\evil.com', '/\\/evil.com', '/\t/evil.com', 'javascript:alert(1)', ''];
  for (const path of outside) await signIn(path);
  expect(sent.map(url => new URL(String(url)).href)).toEqual(outside.map(() => origin + '/'));
});

test('a page whose own path starts with // (brain.example.com//evil.com) does not send the visitor away', async () => {
  const { sent } = browserAt('//evil.com', '', '#/home');
  await signInHere();
  expect(sent.map(url => new URL(String(url)).origin)).toEqual([origin]);
});

test('signing out drops the page from the address, so the next person starts at home', () => {
  const { replaceState } = browserAt('/', '?as=alice', '#/search/q%3Dsecret');
  forgetPage();
  expect(replaceState).toHaveBeenCalledWith(null, '', '/?as=alice');
});
