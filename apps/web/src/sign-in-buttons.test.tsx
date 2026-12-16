import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { githubSignInMessages, signIn, signInMessages } from './api.ts';
import { githubSignInFailedText, SignInPage, signInFailedFor, signInFailedText } from './auth-shell.tsx';
import { SignInButtons } from './sign-in-buttons.tsx';

afterEach(() => { vi.unstubAllGlobals(); });

test('the sign-in page has a Google and a GitHub button, each starting its own provider', () => {
  const page = renderToStaticMarkup(<SignInPage error="" busy={false} onSignIn={vi.fn()} />);
  expect(page).toContain('用 Google 帳號登入');
  expect(page).toContain('用 GitHub 帳號登入');
  const onSignIn = vi.fn();
  const buttons = (SignInButtons({ busy: false, onSignIn }).props as { children: ReactElement<{ onClick: () => void }>[] }).children;
  for (const button of buttons) button.props.onClick();
  expect(onSignIn.mock.calls).toEqual([['google'], ['github']]);
  expect(renderToStaticMarkup(<SignInButtons busy onSignIn={vi.fn()} />).match(/disabled=""/g)).toHaveLength(2);
});

test('signIn sends the chosen provider; a 503 names the provider that is not set up', async () => {
  const assign = vi.fn();
  vi.stubGlobal('window', { location: { origin: 'http://localhost', assign } });
  const bodies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn((_path: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    return Promise.resolve(Response.json({ url: 'https://github.com/login/oauth/authorize?state=x' }));
  }));
  await signIn('/invite/inv_1', 'github');
  expect(bodies).toEqual([{ provider: 'github', callbackURL: 'http://localhost/invite/inv_1' }]);
  expect(assign).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?state=x');
  await signIn();
  expect(bodies[1]).toEqual({ provider: 'google', callbackURL: 'http://localhost/' });

  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(
    { error: { code: 'LOGIN_PROVIDER_UNAVAILABLE', message: 'x', retryable: false } }, { status: 503 }))));
  await expect(signIn('/', 'github')).rejects.toThrow(githubSignInMessages[503]);
  await expect(signIn('/', 'google')).rejects.toThrow(signInMessages[503]);
});

test('a refused GitHub sign-in says to check the GitHub public email; Google and unknown never do', () => {
  expect(signInFailedFor('github')).toBe(githubSignInFailedText);
  expect(githubSignInFailedText).toContain('GitHub 的公開 email');
  for (const provider of ['google', undefined] as const) {
    expect(signInFailedFor(provider)).toBe(signInFailedText);
    expect(signInFailedFor(provider)).not.toContain('GitHub');
  }
  expect(renderToStaticMarkup(<SignInPage error={githubSignInFailedText} busy={false} onSignIn={vi.fn()} />)).toContain('role="alert"');
});

test('the button that started the sign-in is remembered once for the refused return', async () => {
  const { signIn, takeSignInProvider } = await import('./api.ts');
  const kept = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); },
    removeItem: (key: string) => { kept.delete(key); } });
  vi.stubGlobal('window', { location: { origin: 'https://brain.bell-tech.com', assign: vi.fn() } });
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ url: 'https://github.com/login/oauth/authorize?x=1', redirect: true }))));
  try {
    await signIn('/', 'github');
    expect(takeSignInProvider()).toBe('github');
    expect(takeSignInProvider()).toBeUndefined();
    await signIn('/', 'google');
    expect(takeSignInProvider()).toBe('google');
  } finally {
    vi.unstubAllGlobals();
  }
});
