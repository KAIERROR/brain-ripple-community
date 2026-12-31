import { useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';

import { approveOf, signedByHuman } from '../human-press.ts';
import { tauriDesktop } from '../this-mac/desktop-api.ts';

export interface AllowToolCard { id: string; created_at: string; kind?: string | undefined; allow_tool_bridge_id?: string | undefined }

export const allowToolNote = '24 小時內，這位 Agent 在這段對話裡用這個工具時，不管內容是什麼都不會再問。讀過機密資料或雲端硬碟的工作，仍然每次都問。要收回：到「設定 › 這台 Mac › 讓 AI 操作電腦」按「收回」，或回到交辦這件工作的那段對話，開新對話並送出第一則訊息。';

/** Whether this is the desktop app on that Mac, with a key the server takes. Whatever cannot be told (an app of another
 *  version too) is a no. */
export function onThisMac(bridgeId: string): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  return tauriDesktop().call('this_bridge', {}).then(here => here.bridge_id === bridgeId && !here.repair_needed, () => false);
}

/** 「這次對話、這個工具都允許」 on an MCP card: only in the app on the Mac that opened the card. Elsewhere the card keeps its
 *  other buttons. `onPress` gets the app's proof; it rejects when there is none. */
export function AllowTool({ card, disabled, onPress }: {
  card: AllowToolCard; disabled: boolean; onPress: (human: Promise<string | undefined>) => void;
}) {
  const opener = card.allow_tool_bridge_id;
  const [here, setHere] = useState<string>();
  useEffect(() => {
    if (opener === undefined) return undefined;
    let active = true;
    void onThisMac(opener).then(yes => { if (active) setHere(yes ? opener : undefined); });
    return () => { active = false; };
  }, [opener]);
  if (opener === undefined || here !== opener) return null;
  const note = 'allow-tool-' + card.id;
  return (
    <div className="allow-tool">
      <button type="button" disabled={disabled} aria-describedby={note}
        onClick={event => { onPress(signedByHuman('approve', approveOf(card), event, 'conversation_tool')); }}>這次對話、這個工具都允許</button>
      <span id={note} className="muted">{allowToolNote}</span>
    </div>
  );
}
