import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

const invoke = vi.fn();
// The app answers the version check (desktop-ipc.tsx) with the same version; other calls go to the mock.
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, ...args: unknown[]) => command === 'desktop_protocol' ? import('./desktop-ipc.tsx').then(ipc => ipc.DESKTOP_PROTOCOL) : invoke(command, ...args) as unknown,
  isTauri: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => undefined) }));

const { confirmHumanClick, confirmWithTouchId, isNotchSurface, notchLine, NotchShell, notchView } = await import('./notch.tsx');
const { DesktopMismatch } = await import('./desktop-ipc.tsx');

const full = notchView.parse({ expanded: false, content: 'full', has_notch: true, approve_here: true });
const running = { phase: 'running', running: 2 } as const;

afterEach(() => { invoke.mockReset(); });

test('the notch page is chosen by the surface flag the desktop panel sets', () => {
  expect(isNotchSurface()).toBe(false);
});

test('collapsed shows one line; sharing the screen shows only the count', () => {
  expect(notchLine(full, running)).toBe('2 件工作進行中');
  expect(notchLine({ ...full, content: 'count_only' }, running)).toBe('2 件工作進行中');
  expect(notchLine(full, { phase: 'no_node', running: 0 })).toContain('Node 22');
  // Sharing: no Bridge details either, only the count or the name.
  expect(notchLine({ ...full, content: 'count_only' }, { phase: 'no_node', running: 0 })).toBe('Brain Ripple');
});

test('a locked keychain and a damaged token are told apart, short when collapsed', () => {
  expect(notchLine(full, { phase: 'keychain_unreadable', running: 0 })).toBe('讀不到鑰匙圈，請先解鎖');
  expect(notchLine(full, { phase: 'token_damaged', running: 0 })).toBe('配對權杖壞了，請清除後重新配對');
  expect(notchLine({ ...full, expanded: true }, { phase: 'token_damaged', running: 0 })).toContain('清除權杖');
});

test('after leaving, the collapsed bar says so in one short line and the card says what happened to the data', () => {
  for (const phase of ['member_left', 'member_left_data_kept'] as const) {
    const bridge = { phase, running: 0 };
    expect(notchLine(full, bridge)).toBe('你已離開這個工作區');
    expect(notchLine({ ...full, content: 'count_only' }, bridge)).toBe('Brain Ripple');
  }
  expect(notchLine({ ...full, expanded: true }, { phase: 'member_left', running: 0 })).toContain('工作資料已刪除');
  expect(notchLine({ ...full, expanded: true }, { phase: 'member_left_data_kept', running: 0 })).toContain('下次開啟 App 會再試一次');
});

test('local work that may still be running is told in every phase: short when collapsed, in full when open, not while the screen is shared', () => {
  for (const phase of ['not_paired', 'starting', 'running', 'restarting', 'stopped'] as const) {
    const bridge = { phase, running: 2, work_may_run: true };
    expect(notchLine(full, bridge), phase).toBe('本機工作可能沒停，請重新開機');
    expect(notchLine({ ...full, expanded: true }, bridge), phase).toBe('這台電腦的連線已停止。之前的本機工作可能還在讀寫檔案。請把這台 Mac 重新開機，才能確定停了。');
    expect(notchLine({ ...full, content: 'count_only' }, bridge), phase).toBe('2 件工作進行中');
  }
  expect(notchLine(full, { ...running, work_may_run: false })).toBe('2 件工作進行中');
});

test('the shell renders nothing on the lock screen and says why it cannot approve while sharing', () => {
  const props = { bridge: running, onExpand: vi.fn(), onCollapse: vi.fn(), onOpenApp: vi.fn() };
  expect(renderToStaticMarkup(<NotchShell view={{ ...full, content: 'hidden' }} {...props} />)).toBe('');
  const sharing = renderToStaticMarkup(<NotchShell view={{ ...full, expanded: true, content: 'count_only' }} {...props} />);
  expect(sharing).toContain('不能在這裡核准');
  expect(sharing).toContain('在 App 中看');
  // Rendering never expands it.
  expect(props.onExpand).not.toHaveBeenCalled();
});

const rect = { left: 80, top: 40, width: 60, height: 24 };
const mouseClick = { detail: 1, clientX: 100, clientY: 50, currentTarget: { getBoundingClientRect: () => ({ ...rect, x: 80, y: 40 }) } };

test('K-5: an action goes ahead only when the app confirms a real click, and sends the page\'s view of it', async () => {
  invoke.mockResolvedValueOnce(null);
  expect(await confirmHumanClick('approve', mouseClick)).toEqual({ ok: true });
  expect(invoke).toHaveBeenCalledWith('confirm_human_click', {
    action: 'approve', click: { detail: 1, x: 100, y: 50, rect },
  });
  // The space bar on a focused button: detail 0, refused natively with a code the page can act on.
  invoke.mockRejectedValueOnce({ code: 'not_mouse', message: '請用滑鼠或觸控板按這個按鈕。' });
  expect(await confirmHumanClick('approve', { ...mouseClick, detail: 0 })).toEqual({
    ok: false, code: 'not_mouse', message: '請用滑鼠或觸控板按這個按鈕。',
  });
  expect(invoke).toHaveBeenLastCalledWith('confirm_human_click', { action: 'approve', click: { detail: 0, x: 100, y: 50, rect } });
  invoke.mockRejectedValueOnce('something else');
  expect(await confirmHumanClick('stop', mouseClick)).toMatchObject({ ok: false, code: 'unknown' });
});

test('K-5: when the app and server versions differ the click is refused and says to update, not to use the mouse', async () => {
  invoke.mockRejectedValueOnce(new DesktopMismatch('update_app'));
  expect(await confirmHumanClick('stop', mouseClick)).toEqual({
    ok: false, code: 'desktop_mismatch', message: '桌面版需要更新才能使用這些功能。請下載最新的 Brain Ripple 桌面版。',
  });
});

test('Touch ID: the page sends the action and a subject; the app writes the prompt', async () => {
  invoke.mockResolvedValueOnce(true);
  expect(await confirmWithTouchId('approve', '部署預覽環境')).toBe(true);
  expect(invoke).toHaveBeenCalledWith('confirm_with_touch_id', { action: 'approve', subject: '部署預覽環境' });
  invoke.mockResolvedValueOnce(false);
  expect(await confirmWithTouchId('reject', '部署預覽環境')).toBe(false);
  invoke.mockRejectedValueOnce(new Error('not in the desktop app'));
  expect(await confirmWithTouchId('stop', '')).toBe(false);
});
