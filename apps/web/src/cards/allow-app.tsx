import { useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';

import type { ButtonClick } from '../notch.tsx';
import { tauriDesktop } from '../this-mac/desktop-api.ts';

export const allowAppLabel = '這次對話、這個 App：看、捲動、打字都允許';

export const allowAppNote = '24 小時內，這位 Agent 在這段對話裡對這個 App 看畫面、捲動、在文字欄打字或填帳號名稱，不會再問。點按、按鍵、開網址、開 App、有換行的文字，以及從密碼庫填密碼和驗證碼，照樣每次問。要收回：到「設定 › 這台 Mac › 讓 AI 操作電腦」按「收回」，或回到交辦這件工作的那段對話，開新對話並送出第一則訊息。';

/** Whether this is the desktop app on that Mac, with a key the server takes. Whatever cannot be told (an app of another
 *  version too) is a no. */
export function openedOnThisMac(bridgeId: string): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  return tauriDesktop().call('this_bridge', {}).then(here => here.bridge_id === bridgeId && !here.repair_needed, () => false);
}

/** 「這次對話、這個 App：看、捲動、打字都允許」 on a Computer Use step card, under its other buttons: only when `mac` is the Mac that may
 *  offer it (card-rules allowAppMac) and this is the app on that Mac. Elsewhere nothing is shown and the card keeps its
 *  other buttons. `onPress` only gets the press itself: the card signs and sends it (agent-thread/inline-decision.tsx). */
export function AllowApp({ cardId, mac, disabled, onPress }: {
  cardId: string; mac: string | null; disabled: boolean; onPress: (event: ButtonClick) => void;
}) {
  const [here, setHere] = useState<string>();
  useEffect(() => {
    if (mac === null) return undefined;
    let active = true;
    void openedOnThisMac(mac).then(yes => { if (active) setHere(yes ? mac : undefined); });
    return () => { active = false; };
  }, [mac]);
  if (mac === null || here !== mac) return null;
  const note = 'allow-app-' + cardId;
  return (
    <div className="allow-app">
      <button type="button" disabled={disabled} aria-describedby={note}
        onClick={event => { onPress(event); }}>{allowAppLabel}</button>
      <span id={note} className="muted">{allowAppNote}</span>
    </div>
  );
}

