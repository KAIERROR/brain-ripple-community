import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

const invoke = vi.fn();
let inApp = false;
const { DESKTOP_PROTOCOL } = await import('./desktop-ipc.tsx');
let appProtocol = DESKTOP_PROTOCOL;
// The app answers the version check (desktop-ipc.tsx) with appProtocol (the same version unless a test changes it);
// other calls go to the mock.
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, ...args: unknown[]) => command === 'desktop_protocol' ? Promise.resolve(appProtocol) : invoke(command, ...args) as unknown,
  isTauri: () => inApp }));

const {
  alreadyPairedText, memberLeftKeptPairText, tokenDamagedPairText, bridgeStatus, builtInBridgeText, BuiltInBridgeRefused, desktopSettings,
  BuiltInBridgeStatus, DesktopBehaviorForm, DesktopBehaviorSettings, KeepAwakeSuggestionView, KeysLeft, KeysNotMoved, leftBehindText, pairAgainSignedInText,
  pairThisComputer,
} = await import('./desktop-settings.tsx');
const { DesktopMismatch, resetDesktopReady } = await import('./desktop-ipc.tsx');
const { setSigner } = await import('./human-press.ts');

const defaults = desktopSettings.parse({
  launch_at_login: false, restore_workspace: true, hold_to_quit: 'when_busy',
  menu_bar: true, keep_awake: false, keep_awake_on_battery: false,
  notch: { show: true, show_when_idle: false, external_displays: false, approve_in_notch: true, hide_when_sharing: true },
});

afterEach(() => { invoke.mockReset(); inApp = false; appProtocol = DESKTOP_PROTOCOL; resetDesktopReady(); setSigner(undefined); });

test('shows the design 3-1 labels with the spec defaults', () => {
  const html = renderToStaticMarkup(<DesktopBehaviorForm settings={defaults} onChange={vi.fn()} />);
  for (const label of ['登入 Mac 時自動啟動', '開啟時恢復上次的工作區', '按住 ⌘Q 才退出', '在選單列常駐',
    '保持這台 Mac 喚醒，讓排程準時', '使用電池時也保持', '有工作時', '一律', '不用',
    '瀏海狀態', '在瀏海顯示 Agent 狀態', '空閒時也顯示', '在外接螢幕顯示', '可以直接在瀏海核准', '分享或錄製螢幕時隱藏內容', '鎖定畫面']) {
    expect(html).toContain(label);
  }
  expect(html).toMatch(/checked="" value="when_busy"/);
  // On battery needs keep-awake first.
  expect(html).toMatch(/使用電池時也保持.*disabled=""/s);
});

test('rejects settings the desktop app would not accept', () => {
  expect(() => desktopSettings.parse({ ...defaults, extra: true })).toThrow();
  expect(() => desktopSettings.parse({ ...defaults, hold_to_quit: 'sometimes' })).toThrow();
});

test('the web (outside the desktop app) shows nothing', () => {
  expect(renderToStaticMarkup(<DesktopBehaviorSettings />)).toBe('');
  expect(renderToStaticMarkup(<BuiltInBridgeStatus />)).toBe('');
  expect(invoke).not.toHaveBeenCalled();
});

test('describes the built-in Bridge', () => {
  expect(builtInBridgeText({ phase: 'running', running: 2 })).toBe('這台電腦已連線，2 件工作進行中。');
  expect(builtInBridgeText({ phase: 'no_node', running: 0 })).toContain('Node 22');
  for (const phase of ['member_left', 'member_left_data_kept'] as const) {
    expect(bridgeStatus.parse({ phase, running: 0 }).phase).toBe(phase);
  }
  expect(builtInBridgeText({ phase: 'member_left', running: 0 })).toContain('工作資料已刪除');
  expect(builtInBridgeText({ phase: 'member_left_data_kept', running: 0 })).toContain('有本機工作資料沒刪掉');
  expect(builtInBridgeText({ phase: 'member_left_data_kept', running: 0 })).not.toContain('已刪除');
});

test('unpairing that left keys in the keychain says so, next to the state of the Bridge', () => {
  const said = (status: unknown) => renderToStaticMarkup(<KeysLeft bridge={bridgeStatus.parse(status)} />);
  const told = said({ phase: 'not_paired', running: 0, keys_left: true });
  expect(told).toContain('金鑰還沒刪掉');
  expect(told).toContain('下次開啟 Brain Ripple 時會自動再刪一次');
  expect(told).toContain('替擴充工具保管的金鑰');
  expect(told).toContain('你的電腦上');
  // Extensions, never MCP, on settings screens; and not "this" computer, which can point at the wrong device.
  expect(told).not.toContain('MCP');
  expect(told).not.toContain('這台');
  // Only the app can open the place it keeps them in: the Keychain Access app does not show them.
  expect(told).not.toContain('鑰匙圈存取');
  // Paired again: the next unpairing or server change deletes them, not the next start.
  for (const phase of ['running', 'starting', 'restarting'] as const) {
    const paired = said({ phase, running: 0, keys_left: true });
    expect(paired).toContain('金鑰還沒刪掉');
    expect(paired).toContain('下次中斷配對或變更伺服器時會一起刪掉');
    expect(paired).not.toContain('下次開啟');
    expect(paired).not.toContain('MCP');
    expect(paired).not.toContain('這台');
    expect(paired).not.toContain('鑰匙圈存取');
  }
  expect(said({ phase: 'not_paired', running: 0, keys_left: false })).toBe('');
  // An app from before this field.
  expect(said({ phase: 'not_paired', running: 0 })).toBe('');
  expect(renderToStaticMarkup(<KeysLeft bridge={undefined} />)).toBe('');
});

test('keys that did not move out of the old place are named on the settings page', () => {
  const said = (status: unknown) => renderToStaticMarkup(<KeysNotMoved bridge={bridgeStatus.parse(status)} />);
  const told = said({ phase: 'running', running: 0, keys_not_moved: true });
  expect(told).toContain('還留在舊的位置');
  expect(told).toContain('如果有擴充工具不能用，請到設定的「擴充工具（進階）」把它關掉再打開');
  // The app has no place to set the Claude API key, so nobody is asked to.
  expect(told).not.toContain('API 金鑰');
  expect(told).toContain('role="status"');
  // Behavior only: no keychain names, no "this" computer, no MCP.
  for (const word of ['MCP', '這台', '鑰匙圈', 'keychain']) expect(told).not.toContain(word);
  expect(said({ phase: 'running', running: 0, keys_not_moved: false })).toBe('');
  // An app from before this field.
  expect(said({ phase: 'running', running: 0 })).toBe('');
  expect(renderToStaticMarkup(<KeysNotMoved bridge={undefined} />)).toBe('');
});

test('suggests keep-awake with a button, never turning it on by itself', () => {
  const onTurnOn = vi.fn();
  const html = renderToStaticMarkup(<KeepAwakeSuggestionView onTurnOn={onTurnOn} />);
  expect(html).toContain('打開「保持這台 Mac 喚醒」');
  expect(onTurnOn).not.toHaveBeenCalled();
});

test("the desktop settings form is only the app's own, editable one; the server's page points at the menu", () => {
  const html = renderToStaticMarkup(<DesktopBehaviorForm settings={defaults} onChange={vi.fn()} />);
  expect(html).toContain('<fieldset class="setting-group"><h2>應用行為</h2>');
  expect(html).not.toContain('伺服器與桌面設定…');
  // Without a way to turn it on (the server's page), the suggestion points at the menu instead of a button.
  const hint = renderToStaticMarkup(<KeepAwakeSuggestionView />);
  expect(hint).not.toContain('<button');
  expect(hint).toContain('伺服器與桌面設定…');
});

function pairingApi() {
  return {
    pairBridge: vi.fn<(name: string, desktopKey?: string) => Promise<never>>(name => Promise.resolve({
      bridge: { id: 'brg_1', device_name: name }, token: 'brb_secret' } as never)),
    revokeBridge: vi.fn(() => Promise.resolve()),
  };
}
const key = 'K'.repeat(43);
const desktop = (status: string, connect: () => Promise<unknown>, newKey: () => Promise<unknown> = () => Promise.resolve({ desktop_key: key })) => {
  inApp = true;
  setSigner({ tenant_id: 'tnt_belltech', user_id: 'usr_alice' });
  invoke.mockImplementation((command: string) =>
    command === 'bridge_status' ? Promise.resolve({ phase: status, running: 0 })
      : command === 'desktop_key_new' ? newKey()
      : command === 'bridge_connect' ? connect() : Promise.reject(new Error(`unexpected ${command}`)));
};

test('pairing on the web shows the token once', async () => {
  const api = pairingApi();
  expect(await pairThisComputer(api, 'Alice 的 MacBook')).toEqual({ device: 'Alice 的 MacBook', token: 'brb_secret' });
  expect(api.pairBridge).toHaveBeenCalledWith('Alice 的 MacBook');
  expect(invoke).not.toHaveBeenCalled();
  expect(api.revokeBridge).not.toHaveBeenCalled();
});

test('pairing in the desktop app registers a new key and hands token, device and person to the app, not the screen', async () => {
  const api = pairingApi();
  desktop('not_paired', () => Promise.resolve(null));
  expect(await pairThisComputer(api, 'Mac')).toEqual({ device: 'Mac' });
  expect(api.pairBridge).toHaveBeenCalledWith('Mac', key);
  expect(invoke.mock.calls.map(([command]) => command as string)).toEqual(['bridge_status', 'desktop_key_new', 'bridge_connect']);
  expect(invoke).toHaveBeenCalledWith('bridge_connect', {
    token: 'brb_secret', bridge_id: 'brg_1', tenant_id: 'tnt_belltech', user_id: 'usr_alice',
  });
  expect(api.revokeBridge).not.toHaveBeenCalled();
});

test('no new key, or nobody known to be signed in: says why, and creates no device on the server', async () => {
  const api = pairingApi();
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  desktop('not_paired', () => Promise.resolve(null), () => Promise.reject('正在更新伺服器連線，請稍後再試。'));
  await expect(pairThisComputer(api, 'Mac')).rejects.toEqual(new BuiltInBridgeRefused('正在更新伺服器連線，請稍後再試。'));
  desktop('not_paired', () => Promise.resolve(null));
  setSigner(undefined);
  await expect(pairThisComputer(api, 'Mac')).rejects.toEqual(new BuiltInBridgeRefused(pairAgainSignedInText));
  expect(api.pairBridge).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalledWith('bridge_connect', expect.anything());
});

test('Touch ID not passed: the app\'s words are shown and the new device is revoked', async () => {
  const api = pairingApi();
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  desktop('not_paired', () => Promise.reject('沒有通過 Touch ID 或密碼確認，沒有配對。'));
  await expect(pairThisComputer(api, 'Mac')).rejects.toEqual(new BuiltInBridgeRefused('沒有通過 Touch ID 或密碼確認，沒有配對。'));
  expect(api.revokeBridge).toHaveBeenCalledWith('brg_1');
});

test('a Mac that is already paired: says how to unpair, and creates no device on the server', async () => {
  for (const phase of ['running', 'starting', 'restarting', 'stopped', 'no_node']) {
    const api = pairingApi();
    desktop(phase, () => Promise.reject(new Error('must not be called')));
    const refused = pairThisComputer(api, 'Mac');
    await expect(refused).rejects.toBeInstanceOf(BuiltInBridgeRefused);
    await expect(refused).rejects.toThrow(alreadyPairedText);
    expect(api.pairBridge).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('bridge_connect', expect.anything());
  }
});

test('after leaving, pairing again: straight on when all was deleted, else says where to disconnect', async () => {
  const api = pairingApi();
  desktop('member_left', () => Promise.resolve(null));
  expect(await pairThisComputer(api, 'Mac')).toEqual({ device: 'Mac' });
  expect(invoke).toHaveBeenCalledWith('bridge_connect', expect.objectContaining({ token: 'brb_secret', bridge_id: 'brg_1' }));
  const kept = pairingApi();
  desktop('member_left_data_kept', () => Promise.reject(new Error('must not be called')));
  const refused = pairThisComputer(kept, 'Mac');
  await expect(refused).rejects.toThrow(memberLeftKeptPairText);
  expect(kept.pairBridge).not.toHaveBeenCalled();
  expect(memberLeftKeptPairText).toContain('中斷配對');
  expect(memberLeftKeptPairText).not.toContain('已經配對');
});

test('no token, a locked keychain and a damaged token read differently; only the damaged one is refused here', async () => {
  const texts = (['not_paired', 'keychain_unreadable', 'token_damaged'] as const).map(phase => {
    expect(bridgeStatus.parse({ phase, running: 0 }).phase).toBe(phase);
    return builtInBridgeText({ phase, running: 0 });
  });
  expect(new Set(texts).size).toBe(3);
  expect(texts[1]).toContain('解鎖');
  expect(texts[2]).toContain('清除權杖');
  expect(texts[2]).not.toContain('解鎖');
  const damaged = pairingApi();
  desktop('token_damaged', () => Promise.reject(new Error('must not be called')));
  await expect(pairThisComputer(damaged, 'Mac')).rejects.toThrow(tokenDamagedPairText);
  expect(damaged.pairBridge).not.toHaveBeenCalled();
  expect(tokenDamagedPairText).not.toContain('解鎖');
  // The phase can be old: the app itself reads the keychain again and answers.
  const unlocked = pairingApi();
  desktop('keychain_unreadable', () => Promise.resolve(null));
  expect(await pairThisComputer(unlocked, 'Mac')).toEqual({ device: 'Mac' });
});

test('the desktop app refuses the token: its words are shown and the new device is revoked', async () => {
  const api = pairingApi();
  // Tauri rejects with the command's Err value, a plain string (bridge.rs may_pair), not an Error.
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  desktop('not_paired', () => Promise.reject('讀不到鑰匙圈，沒有配對。請確認鑰匙圈已解鎖，再試一次。'));
  const refused = pairThisComputer(api, 'Mac');
  await expect(refused).rejects.toBeInstanceOf(BuiltInBridgeRefused);
  await expect(refused).rejects.toThrow('讀不到鑰匙圈');
  expect(api.revokeBridge).toHaveBeenCalledWith('brg_1');
});

test('an app of another version: the version notice, and no device on the server', async () => {
  const api = pairingApi();
  desktop('not_paired', () => Promise.resolve(null));
  appProtocol = 99;
  await expect(pairThisComputer(api, 'Mac')).rejects.toBeInstanceOf(DesktopMismatch);
  expect(api.pairBridge).not.toHaveBeenCalled();
});

test('the app refuses and the new device cannot be revoked either: say so, never count it as revoked', async () => {
  const api = pairingApi();
  api.revokeBridge.mockImplementation(() => Promise.reject(new Error('503')));
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  desktop('not_paired', () => Promise.reject('讀不到鑰匙圈，沒有配對。請確認鑰匙圈已解鎖，再試一次。'));
  const refused = pairThisComputer(api, 'Bob 的 Mac');
  await expect(refused).rejects.toMatchObject({ leftBehind: true });
  await expect(refused).rejects.toThrow('讀不到鑰匙圈');
  await expect(refused).rejects.toThrow(leftBehindText('Bob 的 Mac'));
  expect(api.revokeBridge).toHaveBeenCalledWith('brg_1');
  // When revoking works, nothing is said about it.
  const fine = pairingApi();
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  desktop('not_paired', () => Promise.reject('拒絕'));
  await expect(pairThisComputer(fine, 'Mac')).rejects.toMatchObject({ leftBehind: false, message: '拒絕' });
});

test('signing in inside the desktop app opens the system browser through the app, never Google in the window', async () => {
  const { DesktopSignInFailed, signIn, signInProblem } = await import('./api.ts');
  inApp = true;
  invoke.mockImplementation((command: string) => command === 'desktop_login_start' ? Promise.resolve(null) : Promise.reject(new Error(command)));
  const assign = vi.fn();
  vi.stubGlobal('window', { location: { origin: 'https://brain.bell-tech.com', assign } });
  try {
    expect(await signIn()).toBe('browser');
    expect(invoke).toHaveBeenCalledWith('desktop_login_start', undefined);
    expect(assign).not.toHaveBeenCalled();
    // The app's refusal (a plain string from Rust) is shown as it is.
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    invoke.mockImplementation(() => Promise.reject('請先設定伺服器網址。'));
    const failed = signIn();
    await expect(failed).rejects.toBeInstanceOf(DesktopSignInFailed);
    expect(signInProblem(await failed.catch((problem: unknown) => problem))).toBe('請先設定伺服器網址。');
    // An app without the command (older): the version check passes, the call fails; a plain message, not a crash.
    invoke.mockImplementation(() => Promise.reject(new Error('command desktop_login_start not found')));
    expect(signInProblem(await signIn().catch((problem: unknown) => problem))).toBe('目前無法登入，請稍後再試。');
  } finally {
    vi.unstubAllGlobals();
  }
});

test('GitHub inside the desktop app says to use the web version; it neither opens Google nor leaves the window', async () => {
  const { desktopGithubText, signIn, signInProblem } = await import('./api.ts');
  inApp = true;
  invoke.mockImplementation(() => Promise.resolve(null));
  const assign = vi.fn();
  const fetch = vi.fn(() => Promise.resolve(Response.json({ url: 'https://github.com/login/oauth/authorize', redirect: true })));
  vi.stubGlobal('window', { location: { origin: 'https://brain.bell-tech.com', assign } });
  vi.stubGlobal('fetch', fetch);
  try {
    expect(signInProblem(await signIn('/', 'github').catch((problem: unknown) => problem))).toBe(desktopGithubText);
    expect(invoke).not.toHaveBeenCalledWith('desktop_login_start', undefined);
    // No GitHub authorization: nothing asked the server to start a sign-in, and the window went nowhere.
    expect(fetch).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
