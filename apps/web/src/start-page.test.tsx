// What someone sees before signing in (start-page.tsx): the start page, the download page, or the plain sign-in page.
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, test, vi } from 'vitest';

import { DownloadPage, downloadHash, runsOnMac, signedOutView, StartPage } from './start-page.tsx';
import { openPage } from './test-page.ts';

const macTitle = '有 Apple 晶片的 Mac</h2>';
const webTitle = '沒有 Apple 晶片的 Mac</h2>';
const start = (mac: boolean) => renderToStaticMarkup(<StartPage mac={mac} busy={false} onSignIn={vi.fn()} />);

beforeEach(() => { vi.resetModules(); });

test('the start page says what the product is, who may join, and offers both sign-ins', () => {
  const page = start(true);
  expect(page).toContain('和同事在同一個工作區聊天、放檔案、查知識庫，讓 AI Agent 幫你做事。');
  expect(page).toContain('要有邀請才能加入。還沒收到的話，請向公司的管理員要邀請連結。');
  expect(page).toContain('用 Google 帳號登入');
  expect(page).toContain('用 GitHub 帳號登入');
});

test('a Mac sees the Mac app first; any other device sees the web version first, and both see both', () => {
  // The web title contains the Mac title's words, so the Mac one is found by the tag before it.
  const at = (page: string) => ({ app: page.indexOf('>' + macTitle), web: page.indexOf('>' + webTitle) });
  const mac = at(start(true));
  const other = at(start(false));
  expect(mac.app).toBeGreaterThan(-1);
  expect(mac.web).toBeGreaterThan(mac.app);
  expect(other.web).toBeGreaterThan(-1);
  expect(other.app).toBeGreaterThan(other.web);
});

test('while there is no installer, no page offers one: no file, version or checksum, only that it is not open yet', () => {
  for (const page of [start(true), start(false), renderToStaticMarkup(<DownloadPage mac />)]) {
    expect(page).toContain('Mac App 還沒開放下載。可以先用網頁版。');
  }
  for (const page of [start(true), start(false), renderToStaticMarkup(<DownloadPage mac />), renderToStaticMarkup(<DownloadPage mac={false} />)]) {
    const addresses = [...page.matchAll(/<a [^>]*href="([^"]*)"/g)].map(found => found[1]);
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) expect(['#/', '#/download']).toContain(address);
    expect(page).not.toMatch(/SHA-256|檢查碼|版本 \d/);
  }
});

test('the download page tells a device that is not a Mac that the app cannot be installed there', () => {
  const other = renderToStaticMarkup(<DownloadPage mac={false} />);
  expect(other).toContain('這台裝置不能安裝 Mac App。');
  expect(other).not.toContain('關於這台 Mac');
  const mac = renderToStaticMarkup(<DownloadPage mac />);
  expect(mac).toContain('關於這台 Mac');
  expect(mac).toContain('App 目前只支援 Google 登入。');
  expect(mac).not.toContain('這台裝置不能安裝 Mac App。');
});

test('only a Mac counts as one: not an iPhone, not an iPad that calls itself a Macintosh, not Windows', () => {
  const safari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  expect(runsOnMac({ userAgent: safari, maxTouchPoints: 0 })).toBe(true);
  expect(runsOnMac({ userAgent: safari, maxTouchPoints: 5 })).toBe(false);
  expect(runsOnMac({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5 })).toBe(false);
  expect(runsOnMac({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', maxTouchPoints: 0 })).toBe(false);
});

test('the start page is only for the bare address; the desktop app, a message and an address inside keep the sign-in page', () => {
  const plain = { desktop: false, said: false };
  expect(signedOutView({ ...plain, hash: '' })).toBe('start');
  expect(signedOutView({ ...plain, hash: '#/' })).toBe('start');
  expect(signedOutView({ ...plain, hash: downloadHash })).toBe('download');
  expect(signedOutView({ ...plain, hash: '#/channel/chn_x' })).toBe('sign-in');
  for (const hash of ['', '#/', downloadHash]) {
    expect(signedOutView({ desktop: true, said: false, hash })).toBe('sign-in');
    expect(signedOutView({ desktop: false, said: true, hash })).toBe('sign-in');
  }
});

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
