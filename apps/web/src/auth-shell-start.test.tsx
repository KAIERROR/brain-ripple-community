// The sign-in shell (auth-shell.tsx) around the start page: which page it shows, and where signing in comes back to.
import { beforeEach, expect, test, vi } from 'vitest';

import { downloadHash } from './start-page.tsx';
import { openPage } from './test-page.ts';

const productText = '和同事在同一個工作區聊天';
const googleButton = '用 Google 帳號登入';

beforeEach(() => { vi.resetModules(); });

/** Answers for someone who is not signed in. `signIn` answers each press on a sign-in button; it gets the address to come back to. */
function signedOutServer(signIn: (comeBackTo: string) => Promise<Response>) {
  vi.stubGlobal('fetch', (path: string, init?: { body?: string }) => path === '/api/auth/sign-in/social'
    ? signIn((JSON.parse(init?.body ?? '{}') as { callbackURL: string }).callbackURL)
    : Promise.resolve(new Response('null', { status: 200 })));
}
const stillWaiting = () => new Promise<Response>(() => undefined);

test('someone not signed in goes from the start page to the download page and back, in the real sign-in shell', async () => {
  const page = openPage('');
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('null', { status: 200 })));
  const { createRoot } = await import('react-dom/client');
  const { AuthShell } = await import('./auth-shell.tsx');
  const root = createRoot(page.root);
  try {
    root.render(<AuthShell inviteApi={vi.fn()}>{() => <p>裡面</p>}</AuthShell>);
    await vi.waitFor(() => { expect(page.shown()).toContain('和同事在同一個工作區聊天'); }, 10_000);
    page.go(downloadHash);
    await vi.waitFor(() => { expect(page.shown()).toContain('下載 Brain Ripple Mac App'); }, 10_000);
    expect(page.shown()).not.toContain('用 Google 帳號登入');
    page.go('#/');
    await vi.waitFor(() => { expect(page.shown()).toContain('用 Google 帳號登入'); }, 10_000);
    expect(page.shown()).not.toContain('裡面');
  } finally {
    root.unmount();
  }
});

test('someone signed in without a workspace gets the page that says what to do, not the start page', async () => {
  const page = openPage('');
  const session = { user: { id: 'usr_new', name: '小新' }, session: { activeOrganizationId: null } };
  vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify(session), { status: 200 })));
  const { createRoot } = await import('react-dom/client');
  const { AuthShell, withoutWorkspaceText } = await import('./auth-shell.tsx');
  const root = createRoot(page.root);
  try {
    root.render(<AuthShell inviteApi={vi.fn()}>{() => <p>裡面</p>}</AuthShell>);
    await vi.waitFor(() => { expect(page.shown()).toContain('用 Google 帳號登入'); }, 10_000);
    expect(page.shown()).toContain(withoutWorkspaceText);
    expect(page.shown()).toContain('登出');
  } finally {
    root.unmount();
  }
});

test('signing in from the start page after the download page comes back to the bare address, where a newcomer is shown the first step', async () => {
  const page = openPage(downloadHash);
  const comeBackTo: string[] = [];
  signedOutServer(address => { comeBackTo.push(address); return stillWaiting(); });
  const { createRoot } = await import('react-dom/client');
  const { AuthShell } = await import('./auth-shell.tsx');
  const root = createRoot(page.root);
  try {
    root.render(<AuthShell inviteApi={vi.fn()}>{() => <p>裡面</p>}</AuthShell>);
    await vi.waitFor(() => { expect(page.shown()).toContain('下載 Brain Ripple Mac App'); }, 10_000);
    page.go('#/');
    await vi.waitFor(() => { expect(page.shown()).toContain(productText); }, 10_000);
    page.press(googleButton);
    await vi.waitFor(() => { expect(comeBackTo).toHaveLength(1); }, 10_000);
    expect(comeBackTo).toEqual(['http://localhost/']);
  } finally {
    root.unmount();
  }
});

test('signing in leaves out the address of the start and download pages only; an address inside the workspace is kept', async () => {
  const page = openPage('');
  const comeBackTo: string[] = [];
  signedOutServer(address => { comeBackTo.push(address); return stillWaiting(); });
  const { signInHere } = await import('./auth-shell.tsx');
  for (const hash of ['', '#/', downloadHash, '#/channel/chn_x']) {
    page.go(hash);
    void signInHere();
  }
  await vi.waitFor(() => { expect(comeBackTo).toHaveLength(4); }, 10_000);
  expect(comeBackTo).toEqual(['http://localhost/', 'http://localhost/', 'http://localhost/', 'http://localhost/#/channel/chn_x']);
});

test('signing in again after a message stays on the sign-in page instead of going back to the start page', async () => {
  const page = openPage('');
  let presses = 0;
  signedOutServer(() => {
    presses += 1;
    return presses === 1 ? Promise.resolve(new Response('{}', { status: 503 })) : stillWaiting();
  });
  const { createRoot } = await import('react-dom/client');
  const { AuthShell } = await import('./auth-shell.tsx');
  const { signInMessages } = await import('./api.ts');
  const root = createRoot(page.root);
  try {
    root.render(<AuthShell inviteApi={vi.fn()}>{() => <p>裡面</p>}</AuthShell>);
    await vi.waitFor(() => { expect(page.shown()).toContain(productText); }, 10_000);
    page.press(googleButton);
    await vi.waitFor(() => { expect(page.shown()).toContain(signInMessages[503]); }, 10_000);
    expect(page.shown()).not.toContain(productText);
    page.press(googleButton);
    await vi.waitFor(() => { expect(page.shown()).not.toContain(signInMessages[503]); }, 10_000);
    expect(presses).toBe(2);
    expect(page.shown()).not.toContain(productText);
  } finally {
    root.unmount();
  }
});
