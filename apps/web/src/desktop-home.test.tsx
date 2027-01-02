import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));
const { invoke } = await import('@tauri-apps/api/core');

const {
  asksBeforeTokenEnd, BlockedFolderNotice, BridgePairing, desktopHomeAt, KeptDataQuestion, keptQuestionText, pickSurface, ServerForm, serverConnection,
  startTokenEnd,
} =
  await import('./desktop-home.tsx');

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
  expect(html).toContain('之後重新連接，資料夾要再選一次。');
});

test('a local task that did not start: which folder, why, and what to do; nothing when none is in the way', () => {
  const path = '/Users/fake/work';
  const words = (why: string) => renderToStaticMarkup(<BlockedFolderNotice blocked={{ why, path }} />).replace(/<[^>]+>/g, '|');
  const after = '處理好後再交辦一次，這裡就會消失。';
  for (const why of ['git', 'head', 'authorized', 'link', 'not_private', 'other']) {
    expect(words(why), why).toContain('有一件本機工作沒有開始');
    expect(words(why), why).toContain('|' + path + '|');
    expect(words(why), why).toContain(after);
  }
  expect(words('git')).toContain('再把 |.git| 移到別的地方。' + after);
  expect(words('head')).toContain('有一個叫 |HEAD| 的檔案或資料夾。');
  expect(words('authorized')).toContain('請撤銷這個授權。' + after);
  for (const why of ['link', 'not_private', 'other', 'toString']) expect(words(why), why).toContain('請把這個位置給公司的技術人員看。' + after);
  expect(renderToStaticMarkup(<BlockedFolderNotice blocked={null} />)).toBe('');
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

test('the question shows its whole text above the kept folders', () => {
  const html = renderToStaticMarkup(<KeptDataQuestion end={{ action: 'disconnect' }}
    kept={['/Users/fake/kept']} onConfirm={vi.fn()} onCancel={vi.fn()} />);
  expect(html).toContain('<p id="desktop-kept-text">還有本機工作資料沒刪掉。中斷之後，App 不會再自動刪除這些資料。裡面可能有捷徑或別人的資料，請不要自己刪。先不要結束 App，請把這段字和下面的清單一起拍下來，交給公司的技術人員。給技術人員：確定拍好以後，再關掉這台電腦上還開著的 Bridge；路徑結尾是「brain-ripple-conversations」的，不管是捷徑還是資料夾，都不要移走或刪掉，請找這台電腦的管理員。其他是捷徑的，只移走捷徑本身，不要刪它指到的地方（打指令時，路徑結尾不要多打「/」）。路徑裡有「.claude/projects」的捷徑例外：它指到的地方可能還有這個工作區的舊對話，移走捷徑以前先打開看，只清確定是這個工作區的舊對話；分不出來就先別動，請找這台電腦的管理員。沒刪掉的資料：</p><ul><li><code>/Users/fake/kept</code></li></ul>');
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
