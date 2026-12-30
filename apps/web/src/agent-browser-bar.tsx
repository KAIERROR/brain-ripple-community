// The Agent's own browser on this Mac (a separate Google Chrome window), as the person meets it.
// - stopped: the helper found a password or a code of the vault on the page, so the Agent may not look any more. Why, and
//   what to press, in plain words.
// - person: the person took it over; the Agent sees nothing and does nothing in it until 「交還」.
// A waiting 「請你接手」 card needs its own 「完成了，繼續」, which also gives the browser back; 「交還」 alone leaves the Agent
// waiting for the card. So both sentences say which one to press, and where the window is: it never comes to the front.
// The app checks each press itself (agent_browser_press, the same checks as desktop_confirm), so the page asks nothing
// first. Only the desktop app has this browser: elsewhere nothing shows and nothing is asked.
import { useEffect, useState } from 'react';
import type { MouseEvent } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import type { AgentBrowserState } from '@brain-ripple/contracts/desktop';

import { DesktopMismatch } from './desktop-ipc.tsx';
import { clickOf, DesktopFailure, tauriDesktop } from './this-mac/desktop-api.ts';

export const agentBrowserText = {
  stopped: 'Agent 的瀏覽器已停住。網頁上出現密碼庫裡的密碼或驗證碼，所以 Agent 暫時看不到畫面。請按「接手」，再從 Dock 或 Mission Control 找另一個 Google Chrome 視窗（它不會自己跳到最前面），把那一步做完。做完回來按「交還」；對話裡若有「請你接手」卡片，改按卡片上的「完成了，繼續」。',
  person: '現在由你操作 Agent 的瀏覽器。它是另一個 Google Chrome 視窗，不會自己跳到最前面，請從 Dock 或 Mission Control 找。Agent 看不到畫面，也不能動。做完請按「交還」；對話裡若有「請你接手」卡片，改按卡片上的「完成了，繼續」。',
} as const;
const pressFailedText: Record<string, string> = {
  not_found: 'Agent 的瀏覽器已經關閉，不用再接手或交還。',
  not_mouse: '沒有通過 Touch ID 或密碼確認，請再按一次。',
  refused: '這台 Mac 沒有完成，請重新整理頁面再試一次。',
};
const failed = (problem: unknown) =>
  problem instanceof DesktopFailure ? pressFailedText[problem.code] ?? problem.message
    : problem instanceof DesktopMismatch ? problem.message : '這台 Mac 沒有完成，請再試一次。';

/** The state, asked every two seconds while `asking`; undefined while unknown. `press` is for a button's onClick. */
export function useAgentBrowser(asking = true) {
  const [state, setState] = useState<AgentBrowserState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const on = asking && isTauri();

  useEffect(() => {
    if (!on) return;
    let active = true;
    const ask = () => {
      tauriDesktop().call('agent_browser_state', {}).then(
        answer => { if (active) setState(answer.state); },
        () => { if (active) setState(undefined); },
      );
    };
    ask();
    const timer = setInterval(ask, 2000);
    return () => { active = false; clearInterval(timer); };
  }, [on]);

  const press = (op: 'take_over' | 'hand_back', event: MouseEvent<HTMLElement>) => {
    const click = clickOf(event); // Read now: React clears currentTarget once onClick returns.
    setBusy(true);
    setError('');
    tauriDesktop().call('agent_browser_press', { op, click })
      .then(answer => { setState(answer.state); }, (problem: unknown) => { setError(failed(problem)); })
      .finally(() => { setBusy(false); });
  };
  return { state: on ? state : undefined, busy, error, press };
}

/** Over the workspace while the browser waits for the person. */
export function AgentBrowserBar() {
  const { state, busy, error, press } = useAgentBrowser();
  if (state !== 'stopped' && state !== 'person') return null;
  return (
    <div className="agent-browser-bar" role={state === 'stopped' ? 'alert' : 'status'}>
      <p>{agentBrowserText[state]}</p>
      {state === 'stopped'
        ? <button type="button" className="primary" disabled={busy} onClick={event => { press('take_over', event); }}>接手</button>
        : <button type="button" className="primary" disabled={busy} onClick={event => { press('hand_back', event); }}>交還</button>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

/** In a waiting 「請你接手」 card: the Agent's browser is open on this Mac, so the person can take it over from here. */
export function TakeOverHere({ waiting }: { waiting: boolean }) {
  const { state, busy, error, press } = useAgentBrowser(waiting);
  if (!waiting || (state !== 'agent' && !error)) return null;
  return <>
    {state === 'agent' && <p>
      那個網頁若開在 Agent 的瀏覽器，請先接手。它是另一個 Google Chrome 視窗，不會自己跳到最前面，請從 Dock 或 Mission Control 找。{' '}
      <button type="button" disabled={busy} onClick={event => { press('take_over', event); }}>接手 Agent 的瀏覽器</button>
    </p>}
    {error && <p className="error" role="alert">{error}</p>}
  </>;
}

