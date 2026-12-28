import { isTauri } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { z } from 'zod';

import type { BridgePairAsked, BridgePairConfirmation, BridgePairResult } from './agents-api.ts';
import { DesktopMismatch, DesktopMismatchNotice, desktopInvoke, useDesktopReady } from './desktop-ipc.tsx';
import { signedInAs } from './human-press.ts';
import { tauriDesktop } from './this-mac/desktop-api.ts';

/** Where the person changes desktop settings and the server (the native menu opens the app's own page). */
export const desktopMenuHint = '要變更，請從選單「Brain Ripple → 伺服器與桌面設定…」打開。';

export const holdToQuit = z.enum(['when_busy', 'always', 'never']);
export const notchSettings = z.strictObject({
  show: z.boolean(),
  show_when_idle: z.boolean(),
  external_displays: z.boolean(),
  approve_in_notch: z.boolean(),
  hide_when_sharing: z.boolean(),
});
export const desktopSettings = z.strictObject({
  launch_at_login: z.boolean(),
  restore_workspace: z.boolean(),
  hold_to_quit: holdToQuit,
  menu_bar: z.boolean(),
  keep_awake: z.boolean(),
  keep_awake_on_battery: z.boolean(),
  notch: notchSettings,
});
export type DesktopSettings = z.infer<typeof desktopSettings>;
export const bridgeStatus = z.object({
  phase: z.enum(['not_paired', 'keychain_unreadable', 'token_damaged', 'no_node', 'starting', 'running', 'restarting', 'stopped', 'member_left', 'member_left_data_kept']),
  running: z.number().int().nonnegative(),
  keys_left: z.boolean().optional(),
});
export type BuiltInBridge = z.infer<typeof bridgeStatus>;

export const builtInBridgeText = (status: BuiltInBridge) => ({
  not_paired: '這台電腦還沒有連線。',
  keychain_unreadable: '讀不到鑰匙圈，這台電腦還沒連線。請先解鎖鑰匙圈，大約半分鐘內會自動再試。',
  token_damaged: '這台 Mac 存的配對權杖壞了，這台電腦沒辦法連線。請從選單「Brain Ripple → 伺服器與桌面設定…」按「清除權杖」，再重新連接。',
  no_node: '電腦連線需要 Node 22 以上，請先安裝 Node。',
  starting: '這台電腦連線中…',
  restarting: '這台電腦重新連線中…',
  stopped: '這台電腦的連線已停止。',
  member_left: '你已離開這個工作區，這台電腦上的工作資料已刪除，這台電腦停止接工作。',
  member_left_data_kept: '你已離開這個工作區，這台電腦停止接工作。有本機工作資料沒刪掉，下次開啟 App 會再試一次（中斷配對或變更伺服器之後就不會再自動刪除）。',
  running: status.running ? `這台電腦已連線，${String(status.running)} 件工作進行中。` : '這台電腦已連線。',
})[status.phase];

export const KeysLeft = ({ bridge }: { bridge: BuiltInBridge | undefined }) => bridge?.keys_left
  ? <p className="warning" role="status">金鑰還沒刪掉：Brain Ripple 替擴充工具保管的金鑰可能還留在你的電腦上。下次開啟 Brain Ripple 時會自動再刪一次。</p>
  : null;

export class BuiltInBridgeRefused extends Error {
  constructor(message: string, readonly leftBehind = false) { super(message); }
}

export const leftBehindText = (device: string) =>
  `剛建立的裝置「${device}」也沒能自動撤銷（伺服器連不上或回了錯誤）。請到網頁版設定頁的「已連線的電腦」手動撤銷這台電腦。`;

/** Same words as bridge.rs may_pair. */
export const alreadyPairedText = '這台 Mac 已經配對。要換帳號，請先從選單「Brain Ripple → 伺服器與桌面設定…」中斷配對。';

export const memberLeftKeptPairText = '你已離開這個工作區，這台 Mac 還有本機工作資料沒刪掉。要重新配對，請先從選單「Brain Ripple → 伺服器與桌面設定…」按「中斷配對」（那裡會列出沒刪掉的資料），再回來這裡配對。';

export const tokenDamagedPairText = '這台 Mac 存的配對權杖壞了，沒有配對。請先從選單「Brain Ripple → 伺服器與桌面設定…」按「清除權杖」，再回來這裡配對。';

export function pairingRefusal(phase: BuiltInBridge['phase']): string | undefined {
  if (phase === 'not_paired' || phase === 'member_left' || phase === 'keychain_unreadable') return undefined;
  if (phase === 'token_damaged') return tokenDamagedPairText;
  return phase === 'member_left_data_kept' ? memberLeftKeptPairText : alreadyPairedText;
}

/** The page does not know who is signed in: the pairing could not say whose approvals this Mac signs. */
export const pairAgainSignedInText = '還沒讀到你的帳號，沒有配對。請重新整理頁面，再試一次。';

export const pairExpiredText = '這次確認已逾時或已經用過，沒有配對。請再按一次「連接這台電腦」。';
export const pairCancelledText = '已取消，沒有配對。';

export interface PairingApi {
  askPairing(deviceName: string, desktopKey?: string): Promise<BridgePairAsked>;
  pairingState(id: string): Promise<'waiting' | 'confirmed' | 'gone'>;
  pairBridge(deviceName: string, desktopKey: string | undefined, confirmation: BridgePairConfirmation): Promise<BridgePairResult>;
  revokeBridge(id: string): Promise<void>;
}
/** The browser step: `show` gets the address to open there, then undefined when it is over either way. */
/** `origin`: where the start address points; this page's own when not given. */
export interface PairingBrowser { show(url: string | undefined): void; signal?: AbortSignal; pollMs?: number; origin?: string }

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancelled = () => { clearTimeout(timer); reject(new BuiltInBridgeRefused(pairCancelledText)); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', cancelled); resolve(); }, ms);
    if (signal?.aborted) cancelled();
    else signal?.addEventListener('abort', cancelled, { once: true });
  });
}

/** Waits until the person confirmed in the browser. A failed read is tried again: the person can still cancel. */
async function confirmedInBrowser(api: PairingApi, id: string, browser: PairingBrowser) {
  for (;;) {
    await pause(browser.pollMs ?? 2000, browser.signal);
    const state = await api.pairingState(id).catch(() => 'waiting' as const);
    if (state === 'confirmed') return;
    if (state === 'gone') throw new BuiltInBridgeRefused(pairExpiredText);
  }
}

/**
 * Nothing pairs until the person signs in again in a browser and confirms there: a page or a script that only borrows
 * this window cannot pair a computer of its own.
 */
async function confirmedPairing(api: PairingApi, deviceName: string, desktopKey: string | undefined, browser: PairingBrowser) {
  const asked = await api.askPairing(deviceName, desktopKey);
  try {
    browser.show(new URL(asked.start_path, browser.origin ?? window.location.origin).href);
    await confirmedInBrowser(api, asked.id, browser);
  } finally {
    browser.show(undefined);
  }
  return api.pairBridge(deviceName, desktopKey, { id: asked.id, secret: asked.secret });
}

export async function pairThisComputer(api: PairingApi, deviceName: string, browser: PairingBrowser): Promise<{ device: string; token?: string }> {
  if (!isTauri()) {
    const { bridge, token } = await confirmedPairing(api, deviceName, undefined, browser);
    return { device: bridge.device_name, token };
  }
  // desktopInvoke throws DesktopMismatch first when the versions differ.
  const status = bridgeStatus.parse(await desktopInvoke('bridge_status'));
  const refusal = pairingRefusal(status.phase);
  if (refusal) throw new BuiltInBridgeRefused(refusal);
  const who = signedInAs();
  if (!who) throw new BuiltInBridgeRefused(pairAgainSignedInText);
  const { desktop_key } = await tauriDesktop().call('desktop_key_new', {}).catch((problem: unknown) => {
    throw typeof problem === 'string' && problem ? new BuiltInBridgeRefused(problem) : problem;
  });
  const result = await confirmedPairing(api, deviceName, desktop_key, browser);
  try {
    await desktopInvoke('bridge_connect', { token: result.token, bridge_id: result.bridge.id, ...who });
  } catch (problem) {
    const revoked = await api.revokeBridge(result.bridge.id).then(() => true, () => false);
    const reason = typeof problem === 'string' && problem ? problem : undefined;
    if (!revoked) throw new BuiltInBridgeRefused([reason ?? '沒有配對。', leftBehindText(result.bridge.device_name)].join(' '), true);
    throw reason ? new BuiltInBridgeRefused(reason) : problem;
  }
  return { device: result.bridge.device_name };
}

export async function readBuiltInBridge() {
  if (!isTauri()) return undefined;
  try {
    return bridgeStatus.parse(await desktopInvoke('bridge_status'));
  } catch (error) {
    if (error instanceof DesktopMismatch) return undefined;
    throw error;
  }
}

const holdLabels: Record<DesktopSettings['hold_to_quit'], string> = { when_busy: '有工作時', always: '一律', never: '不用' };

function Toggle({ label, hint, checked, disabled = false, onChange }: {
  label: string; hint: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void;
}) {
  return (
    <label className="setting-row">
      <span><strong>{label}</strong><small>{hint}</small></span>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled}
        onChange={event => { onChange(event.currentTarget.checked); }} />
    </label>
  );
}

export function DesktopBehaviorForm({ settings, onChange }: { settings: DesktopSettings; onChange: (next: DesktopSettings) => void }) {
  const set = (patch: Partial<DesktopSettings>) => { onChange({ ...settings, ...patch }); };
  const setNotch = (patch: Partial<DesktopSettings['notch']>) => { set({ notch: { ...settings.notch, ...patch } }); };
  return (
    <section aria-label="應用行為">
      <fieldset className="setting-group">
      <h2>應用行為</h2>
      <p className="muted">只影響這台 Mac。</p>
      <h3>啟動和退出</h3>
      <Toggle label="登入 Mac 時自動啟動" hint="開機登入後在背景開啟，不搶畫面" checked={settings.launch_at_login}
        onChange={value => { set({ launch_at_login: value }); }} />
      <Toggle label="開啟時恢復上次的工作區" hint="回到上次的視窗位置和大小" checked={settings.restore_workspace}
        onChange={value => { set({ restore_workspace: value }); }} />
      <fieldset className="setting-row">
        <legend><strong>按住 ⌘Q 才退出</strong><small>避免手滑關掉正在做事的 Agent</small></legend>
        {holdToQuit.options.map(option => (
          <label key={option}>
            <input type="radio" name="hold_to_quit" value={option} checked={settings.hold_to_quit === option}
              onChange={() => { set({ hold_to_quit: option }); }} />
            {holdLabels[option]}
          </label>
        ))}
      </fieldset>
      <h3>背景</h3>
      <Toggle label="在選單列常駐" hint="關掉視窗後 Agent 繼續跑；從選單列開啟或退出" checked={settings.menu_bar}
        onChange={value => { set({ menu_bar: value }); }} />
      <Toggle label="保持這台 Mac 喚醒，讓排程準時" hint="接電源時有效；螢幕仍可關閉" checked={settings.keep_awake}
        onChange={value => { set({ keep_awake: value, keep_awake_on_battery: value && settings.keep_awake_on_battery }); }} />
      <Toggle label="使用電池時也保持" hint="電量消耗較快" checked={settings.keep_awake_on_battery} disabled={!settings.keep_awake}
        onChange={value => { set({ keep_awake_on_battery: value }); }} />
      <p className="muted">闔上螢幕、手動睡眠或關機時，Mac 仍會停。排程會排隊，回來後補跑。</p>
      <h2>瀏海狀態</h2>
      <Toggle label="在瀏海顯示 Agent 狀態" hint="沒有瀏海的螢幕顯示在頂端中央" checked={settings.notch.show}
        onChange={value => { setNotch({ show: value }); }} />
      <Toggle label="空閒時也顯示" hint="沒有工作時顯示標誌" checked={settings.notch.show_when_idle}
        onChange={value => { setNotch({ show_when_idle: value }); }} />
      <Toggle label="在外接螢幕顯示" hint="沒有內建螢幕時才用" checked={settings.notch.external_displays}
        onChange={value => { setNotch({ external_displays: value }); }} />
      <Toggle label="可以直接在瀏海核准" hint="關掉後瀏海只能看、停止、開啟 App" checked={settings.notch.approve_in_notch}
        onChange={value => { setNotch({ approve_in_notch: value }); }} />
      <Toggle label="分享或錄製螢幕時隱藏內容" hint="只顯示件數" checked={settings.notch.hide_when_sharing}
        onChange={value => { setNotch({ hide_when_sharing: value }); }} />
      <p className="setting-row"><span><strong>鎖定畫面</strong><small>一律不顯示內容、不能操作</small></span><span className="badge">固定</span></p>
      </fieldset>
    </section>
  );
}

/** Schedules run only on the owner's computer: once there are schedules, suggest keep-awake (off by default). */
export function KeepAwakeSuggestionView({ onTurnOn }: { onTurnOn?: () => void }) {
  return (
    <aside className="notice" role="note" aria-label="保持喚醒建議">
      <p>你有排程，它們只在這台 Mac 上執行。Mac 睡著時排程會延後。</p>
      {onTurnOn
        ? <button type="button" onClick={onTurnOn}>打開「保持這台 Mac 喚醒」</button>
        : <p className="muted">{desktopMenuHint.replace('要變更', '要打開「保持這台 Mac 喚醒」')}</p>}
    </aside>
  );
}

export function KeepAwakeSuggestion({ hasSchedules }: { hasSchedules: boolean }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void desktopInvoke('keep_awake_suggested', { hasSchedules }).then(value => { if (active) setShow(value === true); }, () => undefined);
    return () => { active = false; };
  }, [hasSchedules]);
  if (!show) return null;
  return <KeepAwakeSuggestionView />;
}

/** The built-in Bridge's state and any keys left behind by unpairing. Shown on the settings page and, above the form,
 *  on the app's own page; nothing outside the desktop app. */
export function BuiltInBridgeStatus() {
  const ready = useDesktopReady();
  const [bridge, setBridge] = useState<BuiltInBridge>();
  useEffect(() => {
    if (ready !== 'ready') return;
    let active = true;
    const poll = () => { void readBuiltInBridge().then(value => { if (active) setBridge(value); }, () => undefined); };
    poll();
    const timer = setInterval(poll, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [ready]);
  if (!isTauri()) return null;
  return (
    <>
      <DesktopMismatchNotice ready={ready} />
      {bridge && <p role="status">{builtInBridgeText(bridge)}</p>}
      <KeysLeft bridge={bridge} />
    </>
  );
}

/** Only on the app's own page (desktop-home.tsx): the settings page shows the Bridge's state alone. */
export function DesktopBehaviorSettings() {
  const ready = useDesktopReady();
  const [settings, setSettings] = useState<DesktopSettings>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (ready !== 'ready') return;
    let active = true;
    void desktopInvoke('desktop_settings').then(value => { if (active) setSettings(desktopSettings.parse(value)); },
      () => { if (active) setError('無法讀取桌面設定。'); });
    return () => { active = false; };
  }, [ready]);
  if (!isTauri()) return null;
  return (
    <>
      <BuiltInBridgeStatus />
      {error && <p className="error" role="alert">{error}</p>}
      {settings && <DesktopBehaviorForm settings={settings} onChange={next => {
        setError('');
        void desktopInvoke('set_desktop_settings', { settings: next }).then(
          value => { setSettings(desktopSettings.parse(value)); },
          () => { setError('無法儲存桌面設定。'); },
        );
      }} />}
    </>
  );
}
