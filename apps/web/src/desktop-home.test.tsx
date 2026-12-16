import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));

const { BridgePairing, desktopHomeAt, pickSurface, ServerForm, serverConnection } = await import('./desktop-home.tsx');

const render = (phase: 'none' | 'checking' | 'unreachable' | 'connected', url: string | null = 'https://brain.bell-tech.com') =>
  renderToStaticMarkup(<ServerForm connection={serverConnection.parse({ url, host: url && new URL(url).host, phase })}
    error="" onSave={vi.fn()} onRetry={vi.fn()} />);

test('no server yet: the person types the address', () => {
  const html = render('none', null);
  expect(html).toContain('伺服器網址');
  expect(html).toContain('只接受 https');
});

test('the server cannot be reached: the error, retry and change the address', () => {
  const html = render('unreachable');
  expect(html).toContain('連不上 brain.bell-tech.com');
  expect(html).toContain('重試');
  expect(html).toContain('變更網址');
});

test('connected and checking', () => {
  expect(render('connected')).toContain('已連線到 brain.bell-tech.com');
  expect(render('checking')).toContain('正在連線到 brain.bell-tech.com');
});

test('the connection answer from the app is checked', () => {
  expect(() => serverConnection.parse({ url: null, host: null, phase: 'other' })).toThrow();
});

test('unpairing is on the app\'s own page, only when paired', () => {
  expect(renderToStaticMarkup(<BridgePairing bridge={{ phase: 'not_paired', running: 0 }} error="" onDisconnect={vi.fn()} />)).toBe('');
  expect(renderToStaticMarkup(<BridgePairing bridge={undefined} error="" onDisconnect={vi.fn()} />)).toBe('');
  const html = renderToStaticMarkup(<BridgePairing bridge={{ phase: 'running', running: 1 }} error="" onDisconnect={vi.fn()} />);
  expect(html).toContain('中斷配對');
  expect(html).toContain('先在這裡中斷');
});

test('the app\'s own page: tauri://localhost, or the tauri dev Vite; never the server\'s page or a browser', () => {
  const at = (protocol: string, port: string) => ({ protocol, port });
  expect(desktopHomeAt(at('tauri:', ''), true)).toBe(true);
  expect(desktopHomeAt(at('tauri:', ''), true, '5173')).toBe(true);
  // The server's web app inside the desktop app: the product, not the connection page.
  expect(desktopHomeAt(at('https:', ''), true)).toBe(false);
  expect(desktopHomeAt(at('https:', ''), true, '5173')).toBe(false);
  expect(desktopHomeAt(at('http:', '4310'), true, '5173')).toBe(false);
  // tauri dev: the Vite it started (5173, or WEB_PORT), and only that port.
  expect(desktopHomeAt(at('http:', '5173'), true, '5173')).toBe(true);
  expect(desktopHomeAt(at('http:', '5174'), true, '5174')).toBe(true);
  expect(desktopHomeAt(at('http:', '5174'), true, '5173')).toBe(false);
  // A production build never treats a port as home.
  expect(desktopHomeAt(at('http:', '5173'), true)).toBe(false);
  // A browser is never the desktop page.
  expect(desktopHomeAt(at('tauri:', ''), false, '5173')).toBe(false);
  expect(desktopHomeAt(at('http:', '5173'), false, '5173')).toBe(false);
});

test('main.tsx renders the notch, the app\'s own page or the product', async () => {
  expect(pickSurface(true, true)).toBe('notch');
  expect(pickSurface(false, true)).toBe('desktop_home');
  expect(pickSurface(false, false)).toBe('app');
  const { readFileSync } = await import('node:fs');
  const main = readFileSync(new URL('./main.tsx', import.meta.url), 'utf8');
  expect(main).toContain('pickSurface(isNotchSurface(), isDesktopHome())');
  expect(main).toMatch(/surface === 'notch'\) createRoot\(container\)\.render\(<NotchSurface \/>\)/);
  expect(main).toMatch(/surface === 'desktop_home'\) createRoot\(container\)\.render\(<DesktopHome \/>\)/);
});

test('the app\'s own page offers signing in through the browser once the server answers', async () => {
  const { BrowserSignIn } = await import('./desktop-home.tsx');
  expect(renderToStaticMarkup(<BrowserSignIn connected={false} onStart={vi.fn()} />)).toBe('');
  const html = renderToStaticMarkup(<BrowserSignIn connected onStart={vi.fn()} />);
  expect(html).toContain('用瀏覽器登入');
  expect(html).toContain('Google 不允許在 App 視窗裡登入');
});
