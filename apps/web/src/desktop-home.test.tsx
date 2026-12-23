import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));
const { invoke } = await import('@tauri-apps/api/core');

const {
  asksBeforeTokenEnd, BridgePairing, desktopHomeAt, KeptDataQuestion, keptQuestionText, pickSurface, ServerForm, serverConnection,
  openVault, startTokenEnd, VaultSection, vaultText,
} =
  await import('./desktop-home.tsx');
const { DESKTOP_PROTOCOL, resetDesktopReady } = await import('./desktop-ipc.tsx');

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

test('a damaged token offers 「清除權杖」; a locked keychain only says to unlock it', () => {
  const clear = vi.fn();
  const page = (phase: 'token_damaged' | 'keychain_unreadable', error = '') =>
    BridgePairing({ bridge: { phase, running: 0 }, error, onDisconnect: clear });
  const damaged = page('token_damaged', '無法清除權杖，請再試一次。');
  const html = renderToStaticMarkup(damaged);
  expect(html).toContain('權杖壞了');
  expect(html).toContain('>清除權杖</button>');
  expect(html).toContain('無法清除權杖，請再試一次。');
  const locked = renderToStaticMarkup(page('keychain_unreadable'));
  expect(locked).toContain('解鎖');
  expect(locked).not.toContain('<button');
});

test('after leaving with data kept, a disconnect or a server change asks first; otherwise it goes on', () => {
  const kept = { phase: 'member_left_data_kept', running: 0 } as const;
  const url = 'https://brain.bell-tech.com';
  expect(asksBeforeTokenEnd(kept, { action: 'disconnect' }, url)).toBe(true);
  expect(asksBeforeTokenEnd(kept, { action: 'server', url: 'https://other.bell-tech.com' }, url)).toBe(true);
  expect(asksBeforeTokenEnd(kept, { action: 'server', url: 'https://other.bell-tech.com' }, null)).toBe(true);
  // The same address keeps the token: nothing to ask.
  expect(asksBeforeTokenEnd(kept, { action: 'server', url: ` ${url} ` }, url)).toBe(false);
  for (const phase of ['running', 'member_left', 'not_paired', 'stopped'] as const) {
    expect(asksBeforeTokenEnd({ phase, running: 0 }, { action: 'disconnect' }, url), phase).toBe(false);
    expect(asksBeforeTokenEnd({ phase, running: 0 }, { action: 'server', url: 'https://other.bell-tech.com' }, url), phase).toBe(false);
  }
  expect(asksBeforeTokenEnd(undefined, { action: 'disconnect' }, url)).toBe(false);
});

test('the page asks with the kept folders instead of disconnecting; with nothing kept it goes straight on', async () => {
  const kept = { phase: 'member_left_data_kept', running: 0 } as const;
  vi.mocked(invoke).mockReset().mockResolvedValue(['/Users/fake/kept']);
  const end = vi.fn();
  const show = vi.fn();
  await startTokenEnd(kept, { action: 'disconnect' }, null, end, show);
  expect(end).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith('bridge_kept');
  expect(show).toHaveBeenCalledWith({ end: { action: 'disconnect' }, kept: ['/Users/fake/kept'] });
  // A broken answer still asks, with the place unknown.
  vi.mocked(invoke).mockReset().mockResolvedValue([7]);
  await startTokenEnd(kept, { action: 'server', url: 'https://other.bell-tech.com' }, null, end, show);
  expect(end).not.toHaveBeenCalled();
  expect(show).toHaveBeenLastCalledWith({ end: { action: 'server', url: 'https://other.bell-tech.com' }, kept: [] });
  vi.mocked(invoke).mockReset();
  await startTokenEnd({ phase: 'member_left', running: 0 }, { action: 'disconnect' }, null, end, show);
  expect(end).toHaveBeenCalledWith({ action: 'disconnect' });
  expect(invoke).not.toHaveBeenCalled();
  expect(show).toHaveBeenCalledTimes(2);
});

test('the question says the deletion will not be retried and lists the kept folders', () => {
  const html = renderToStaticMarkup(<KeptDataQuestion end={{ action: 'disconnect' }}
    kept={['/Users/fake/.claude/projects/a', '/Users/fake/tmp/b']} onConfirm={vi.fn()} onCancel={vi.fn()} />);
  expect(html).toContain(keptQuestionText);
  expect(html).toContain('不會再自動刪除');
  expect(html).toContain('/Users/fake/.claude/projects/a');
  expect(html).toContain('/Users/fake/tmp/b');
  expect(html).toContain('仍要中斷配對');
  expect(html).toContain('取消');
  const server = renderToStaticMarkup(<KeptDataQuestion end={{ action: 'server', url: 'https://other.bell-tech.com' }}
    kept={[]} onConfirm={vi.fn()} onCancel={vi.fn()} />);
  expect(server).toContain('仍要變更伺服器');
  expect(server).toContain('（位置不明）');
});

test('the vault opens only from a paired Mac, and the page says what happened', () => {
  const page = (phase: Parameters<typeof BridgePairing>[0]['bridge'], said = {}, busy = false) =>
    renderToStaticMarkup(<VaultSection bridge={phase} said={said} busy={busy} onOpen={vi.fn()} />);
  expect(page(undefined)).toBe('');
  for (const phase of ['not_paired', 'keychain_unreadable', 'token_damaged', 'member_left', 'member_left_data_kept'] as const) {
    expect(page({ phase, running: 0 }), phase).toBe('');
  }
  const html = page({ phase: 'running', running: 0 });
  expect(html).toContain('>打開密碼庫</button>');
  expect(html).toContain('視窗開著時，Agent 不能操作這台 Mac，也不能用你自己加的本機 MCP 伺服器（由 App 啟動，或用 localhost 這類本機網址連線）。');
  expect(page({ phase: 'running', running: 0 }, { notice: vaultText.open })).toContain(`role="status">${vaultText.open}`);
  expect(page({ phase: 'running', running: 0 }, { error: vaultText.unsigned })).toContain(`role="alert">${vaultText.unsigned}`);
  expect(page({ phase: 'running', running: 0 }, {}, true), 'one press at a time').toContain('disabled');
});

test('the press goes to the app once, names nobody, and a refusal is said in plain words', async () => {
  let answer: () => Promise<unknown> = () => Promise.resolve({ vault: 'open' });
  resetDesktopReady();
  vi.mocked(invoke).mockReset().mockImplementation(command => command === 'desktop_protocol' ? Promise.resolve(DESKTOP_PROTOCOL) : answer());
  /** The press as React gives it: currentTarget is gone once onClick returns. */
  const press = () => {
    const event: { currentTarget: unknown } & Record<string, unknown> = {
      detail: 1, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 5, width: 80, height: 24 }) },
    };
    const said = openVault(event as unknown as Parameters<typeof openVault>[0]);
    event.currentTarget = null;
    return said;
  };
  expect(await press()).toEqual({ notice: vaultText.open });
  const click = { detail: 1, x: 30, y: 12, rect: { left: 10, top: 5, width: 80, height: 24 } };
  expect(vi.mocked(invoke).mock.calls.filter(([name]) => name !== 'desktop_protocol')).toEqual([['vault_open', { input: { click } }]]);

  for (const vault of ['unsigned', 'failed'] as const) {
    answer = () => Promise.resolve({ vault });
    expect(await press()).toEqual({ error: vaultText[vault] });
  }
  for (const [code, says] of [['vault_wiping', '還沒刪完'], ['not_signed_in', '用配對時的帳號登入'], ['not_paired', '配對不完整'],
    ['computer_use_running', 'Agent 正在操作'],
    ['vault_in_use', '你自己加的 MCP 伺服器正在這台 Mac 上跑'], ['vault_not_checked', '現在確認不了'], ['another problem', vaultText.failed]] as const) {
    // Tauri rejects with the command's error value, a plain string.
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    answer = () => Promise.reject(code);
    expect((await press()).error, code).toContain(says);
  }
  // An answer with more in it than the word is no answer.
  answer = () => Promise.resolve({ vault: 'open', title: 'bank.example' });
  expect(await press()).toEqual({ error: vaultText.failed });
  vi.mocked(invoke).mockReset();
  resetDesktopReady();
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
