import { desktopKeyRepairText } from '@brain-ripple/contracts/desktop';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useState } from 'react';
import { z } from 'zod';

import { DesktopMismatch, desktopInvoke as invoke } from './desktop-ipc.tsx';
import { builtInBridgeText, readBuiltInBridge } from './desktop-settings.tsx';
import type { BuiltInBridge } from './desktop-settings.tsx';
import { createLoader } from './hooks/core.ts';
import { tauriDesktop } from './this-mac/desktop-api.ts';

declare global {
  interface Window { __BRAIN_RIPPLE_SURFACE__?: string }
}

export const isNotchSurface = () => typeof window !== 'undefined' && window.__BRAIN_RIPPLE_SURFACE__ === 'notch';

export const notchView = z.object({
  expanded: z.boolean(),
  content: z.enum(['full', 'count_only', 'hidden']),
  has_notch: z.boolean(),
  approve_here: z.boolean(),
});
export type NotchView = z.infer<typeof notchView>;
/** `stop` stops one's own work; `stop_all` stops everyone's (always with the mouse or Touch ID). */
export type HumanAction = 'approve' | 'reject' | 'stop' | 'stop_all' | 'decide';

export const readNotchView = async () => notchView.parse(await invoke('notch_view'));
export const notchExpand = async () => notchView.parse(await invoke('notch_expand'));
export const notchCollapse = async () => notchView.parse(await invoke('notch_collapse'));
export const notchResize = (height: number) => invoke('notch_resize', { height });
export const notchReport = (active: boolean) => invoke('notch_report', { active });
export const notchOpenApp = () => invoke('notch_open_app');

/** The parts of a button's click event K-5 needs (a React or DOM MouseEvent fits). */
export interface ButtonClick {
  detail: number;
  clientX: number;
  clientY: number;
  currentTarget: { getBoundingClientRect: () => { left: number; top: number; width: number; height: number } };
}

const refused = z.object({ code: z.string(), message: z.string() });
export type HumanClickResult = { ok: true } | { ok: false; code: string; message: string };

/** K-5: true only for the person's own mouse press of this button; otherwise the reason to show. Works in the main
 * window too. Call it first thing in the button's onClick, with that event. `keyboard`: the page saw the person's own
 * Return or Space on this button just now (human-press.ts); the app then also takes a stop without a mouse. */
export async function confirmHumanClick(action: HumanAction, event: ButtonClick, keyboard = false): Promise<HumanClickResult> {
  const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
  const click = { detail: event.detail, x: event.clientX, y: event.clientY, rect: { left, top, width, height } };
  try {
    await invoke('confirm_human_click', { action, click: keyboard ? { ...click, keyboard } : click });
    return { ok: true };
  } catch (error) {
    if (error instanceof DesktopMismatch) return { ok: false, code: 'desktop_mismatch', message: error.message };
    const parsed = refused.safeParse(error);
    return parsed.success
      ? { ok: false, ...parsed.data }
      : { ok: false, code: 'unknown', message: '請直接用滑鼠或觸控板按這個按鈕。' };
  }
}

export async function confirmWithTouchId(action: HumanAction, subject: string): Promise<boolean> {
  try {
    return (await invoke('confirm_with_touch_id', { action, subject })) === true;
  } catch {
    return false;
  }
}

const collapsedText: Partial<Record<BuiltInBridge['phase'], string>> = {
  member_left: '你已離開這個工作區',
  member_left_data_kept: '你已離開這個工作區',
  keychain_unreadable: '讀不到鑰匙圈，請先解鎖',
  token_damaged: '配對權杖壞了，請清除後重新配對',
};

/** What the collapsed bar says (design 4-1); count only while the screen is shared. */
export function notchLine(view: NotchView, bridge: BuiltInBridge | undefined, repairNeeded = false) {
  const running = bridge?.running ?? 0;
  if (view.content === 'count_only') return running ? `${String(running)} 件工作進行中` : 'Brain Ripple';
  if (bridge?.work_may_run) return view.expanded ? builtInBridgeText(bridge) : '本機工作可能沒停，請重新開機';
  if (bridge && bridge.phase !== 'running') return (view.expanded ? undefined : collapsedText[bridge.phase]) ?? builtInBridgeText(bridge);
  if (repairNeeded && !running) return desktopKeyRepairText;
  return running ? `${String(running)} 件工作進行中` : 'Brain Ripple';
}

/** Asks the app for a window as high as the expanded card needs: when the card opens, and again whenever its content takes
 * more or less room. The card is never lower than the window, so what is measured is the end of its content. */
function askForHeight(content: HTMLDivElement | null) {
  const card = content?.parentElement;
  if (!content || !card) return undefined;
  const observer = new ResizeObserver(() => {
    const end = content.getBoundingClientRect().bottom + parseFloat(getComputedStyle(card).paddingBottom);
    void notchResize(Math.ceil(end - card.getBoundingClientRect().top)).catch(() => undefined);
  });
  observer.observe(content);
  return () => { observer.disconnect(); };
}

export function NotchShell({ view, bridge, repairNeeded = false, onExpand, onCollapse, onOpenApp }: {
  view: NotchView; bridge: BuiltInBridge | undefined; repairNeeded?: boolean;
  onExpand: () => void; onCollapse: () => void; onOpenApp: () => void;
}) {
  if (view.content === 'hidden') return null;
  const line = notchLine(view, bridge, repairNeeded);
  if (!view.expanded) {
    return (
      <button type="button" className="notch-bar" aria-label="展開 Brain Ripple 狀態" onClick={onExpand}>
        <span className="notch-dot" aria-hidden="true" />{line}
      </button>
    );
  }
  return (
    <section className="notch-card" aria-label="Brain Ripple 狀態">
      <div ref={askForHeight}>
        <p>{line}</p>
        {view.content === 'full' && repairNeeded && bridge?.phase === 'running' && bridge.running > 0 &&
          <p>{desktopKeyRepairText}</p>}
        {view.content === 'count_only' && <p className="muted">分享畫面時不顯示內容，也不能在這裡核准。</p>}
        <div className="form-actions">
          <button type="button" onClick={onOpenApp}>在 App 中看</button>
          <button type="button" onClick={onCollapse}>收起</button>
        </div>
      </div>
    </section>
  );
}

export function NotchSurface() {
  const [view, setView] = useState<NotchView>();
  const [bridge, setBridge] = useState<BuiltInBridge>();
  const [repairNeeded, setRepairNeeded] = useState(false);
  useEffect(() => {
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    let active = true;
    void readNotchView().then(value => { if (active) setView(value); }, () => undefined);
    const stop = listen('notch://view', event => { if (active) setView(notchView.parse(event.payload)); });
    const desktop = tauriDesktop();
    const repair = createLoader({
      load: () => desktop.call('this_bridge', {}),
      onData: value => { setRepairNeeded(value.repair_needed); },
      // A failed read keeps the last answer.
      onError: () => undefined,
    });
    const poll = () => {
      repair.run();
      void readBuiltInBridge().then(value => {
        if (!active || !value) return;
        setBridge(value);
        // Only the minimal shell reports activity from the Bridge; the real content will add waiting cards.
        void notchReport(value.running > 0);
      }, () => undefined);
    };
    poll();
    const timer = setInterval(poll, 3000);
    return () => { active = false; clearInterval(timer); repair.stop(); void stop.then(unlisten => { unlisten(); }); };
  }, []);
  if (!view) return null;
  return <NotchShell view={view} bridge={bridge} repairNeeded={repairNeeded}
    onExpand={() => { void notchExpand().then(setView, () => undefined); }}
    onCollapse={() => { void notchCollapse().then(setView, () => undefined); }}
    onOpenApp={() => { void notchOpenApp(); }} />;
}
