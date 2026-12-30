// What a person with no computer connected is told: the App can connect this computer, a web page on a Mac can only name
// the App, and any other device cannot run an AI at all. Someone who has a computer, on or off, never reads this.
import { isTauri } from '@tauri-apps/api/core';

import { onMac } from './shortcuts.ts';

export type AiDevice = 'app' | 'mac' | 'other';

/** Where this page is open. An iPhone says 「like Mac」, and an iPad says it is a Mac but has a touch screen, which no Mac has.
 * A browser does not tell an Intel Mac from an Apple one, so the words for a Mac say which one it takes. */
export function aiDevice(): AiDevice {
  if (isTauri()) return 'app';
  return onMac() && !navigator.userAgent.includes('like Mac') && !(navigator.maxTouchPoints > 1) ? 'mac' : 'other';
}

/** The page the Mac App is downloaded from. While there is none, no button or link to it is drawn,
 * and the words below say that the App cannot be downloaded yet. */
export const macAppPage: string | undefined = undefined;

/** The first step's reason, where it is not the App's own (`aiReason`). */
export const startWords: Record<Exclude<AiDevice, 'app'>, string> = {
  mac: '還沒有連接電腦。連接要用 Mac App（限 Apple 晶片的 Mac，macOS 13.3 以上），目前還沒開放下載，先跳過就好。',
  other: '這台裝置接不了 AI。要 AI 替你做事，需要一台 Apple 晶片的 Mac（macOS 13.3 以上）和 Mac App；Mac App 目前還沒開放下載。可以先跳過，聊天、檔案、知識庫照常能用。',
};

/** The line above the work on the home page. */
export const homeWords: Record<Exclude<AiDevice, 'app'>, string> = {
  mac: '還沒有連接電腦，Agent 現在不能替你做事。',
  other: '還沒有能跑 AI 的電腦，Agent 現在不能替你做事。需要一台裝好 App 並連接的 Apple 晶片 Mac。',
};

export const settingsWords = {
  mac: '只有 Apple 晶片的 Mac 能接。',
  other: 'Agent 在你自己的 Apple 晶片 Mac 上執行，用你的 AI 帳號。這台裝置不能接；連接要用 Mac App，目前還沒開放下載。',
} as const;

/** A Mac is connected but has no AI, read on a device where nobody can sign one in. */
export const macNoAiText = '你的 Mac 已連線，但沒有可用的 AI。請在那台 Mac 登入 Claude 或 Codex。';

/** The state of my waiting work while I have no computer. */
export const notYetStatus = '還不能做';

const connectWords: Record<AiDevice, string> = {
  app: '到「設定」連接這台電腦。',
  other: '需要一台 Apple 晶片的 Mac 和 Mac App；Mac App 目前還沒開放下載。',
  mac: '連接要用 Apple 晶片 Mac 上的 Mac App，目前還沒開放下載。',
};

/** Why my work waits while I have no computer. `canStop`: the 「停止」 the last words name is on the screen. */
export function notYetText(canStop: boolean, device = aiDevice()) {
  return `現在做不了：你還沒有接上能跑 AI 的電腦。${connectWords[device]}這件工作先留著，接上以後會自動開始${
    canStop ? '；不想做了可以按「停止」。' : '。'}`;
}

