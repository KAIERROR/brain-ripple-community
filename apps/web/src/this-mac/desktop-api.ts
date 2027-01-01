import { isTauri } from '@tauri-apps/api/core';
import { desktopCommands, desktopError, humanClickRefusal } from '@brain-ripple/contracts/desktop';
import type { DesktopCommand, DesktopInput, DesktopOutput } from '@brain-ripple/contracts/desktop';

import type { MouseEvent } from 'react';

import { desktopInvoke } from '../desktop-ipc.tsx';
import { notNotedText, restartText } from './folder-words.ts';
import { createMockDesktop } from './mock-desktop.ts';

export type DomClick = NonNullable<DesktopInput<'computer_use_set'>['click']>;
export const clickOf = (event: MouseEvent<HTMLElement>): DomClick => {
  const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
  return { detail: event.detail, x: event.clientX, y: event.clientY, rect: { left, top, width, height } };
};

export interface DesktopApi {
  call<C extends DesktopCommand>(command: C, input: DesktopInput<C>): Promise<DesktopOutput<C>>;
}

export class DesktopFailure extends Error {
  constructor(readonly code: string) {
    super(desktopFailureText[code] ?? '這台 Mac 沒有完成這項設定，請再試一次。');
  }
}

const stillStoppingText = `設定已經改了，但無法確認之前的工作是否停下來了，可能還在讀寫這個資料夾。${restartText}`;
const desktopFailureText: Record<string, string> = {
  not_found: '找不到這個項目，可能已經被移除。',
  refused: '這台 Mac 不允許這項設定。',
  in_use: '有工作正在使用，要先停止它們。',
  still_stopping: stillStoppingText,
  still_stopping_not_noted: stillStoppingText + notNotedText,
  no_permission: 'macOS 沒有給 Brain Ripple 權限。',
  bridge_offline: '這台電腦的連線沒有在執行，請稍後再試。',
  local_not_allowed: '你的身分不能用本機資料夾。',
  invalid: '設定內容不正確。',
  unsupported: '這個版本還不支援。',
  not_noted: '沒有更改：這台 Mac 沒辦法留下紀錄。請確認磁碟還有空間再試；還是不行，請找公司的技術人員。',
  mcp_running: '沒有更改：這台 Mac 上有 MCP 正在執行，現在不能讓 Agent 改資料夾。請等用到它的工作結束再試。',
  // Turning on an own MCP server (mcp-switch.ts).
  off_waiting: '伺服器還沒有收到上次的關掉，現在不能打開。',
  too_many_tools: '這個 MCP 的工具太多，沒辦法一次列給你看，所以不能打開。',
  not_paired: '這台 Mac 還沒有配對，請先在設定裡配對。',
  other_account: '這台 Mac 配對的是另一個帳號，請用那個帳號登入。',
  // K-5 refusals (notch.rs Refusal::message): a widening Computer Use change the app did not take as the person's.
  no_click: '請直接用滑鼠或觸控板按這個按鈕。',
  other_window: '請直接用滑鼠或觸控板按這個按鈕。',
  stale: '請直接用滑鼠或觸控板按這個按鈕。',
  moved: '請直接用滑鼠或觸控板按這個按鈕。',
  outside_button: '請直接用滑鼠或觸控板按這個按鈕。',
  not_mouse: '沒有通過 Touch ID 或密碼確認，沒有改。',
  not_human: '這個點擊不是真人操作，已拒絕。',
  too_soon: '剛打開，請再按一次。',
  hidden: '畫面鎖定時不能操作。',
  only_in_app: '請到 Brain Ripple 中操作。',
  computer_use_running: 'Agent 正在操作這台 Mac，請等它停下來再按；要停下它可以按「停止」。',
};

export function tauriDesktop(): DesktopApi {
  return {
    async call(command, input) {
      const shape = desktopCommands[command];
      const parsed = shape.input.parse(input);
      try {
        return shape.output.parse(await desktopInvoke(command, { input: parsed })) as DesktopOutput<typeof command>;
      } catch (problem) {
        const code = desktopError.or(humanClickRefusal).safeParse(problem);
        throw code.success ? new DesktopFailure(code.data) : problem;
      }
    },
  };
}

/** The desktop app, the FAKE preview, or nothing (ordinary browser). */
export function currentDesktop(): DesktopApi | undefined {
  if (isTauri()) return tauriDesktop();
  if (import.meta.env.VITE_CHAT_MOCK === '1') return createMockDesktop();
  return undefined;
}

