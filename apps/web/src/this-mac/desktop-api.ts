import { isTauri } from '@tauri-apps/api/core';
import { desktopCommands, desktopError, humanClickRefusal, vaultOpenRefusal } from '@brain-ripple/contracts/desktop';
import type { DesktopCommand, DesktopInput, DesktopOutput } from '@brain-ripple/contracts/desktop';

import type { MouseEvent } from 'react';

import { desktopInvoke } from '../desktop-ipc.tsx';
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

const desktopFailureText: Record<string, string> = {
  not_found: '找不到這個項目，可能已經被移除。',
  refused: '這台 Mac 不允許這項設定。',
  in_use: '有工作正在使用，要先停止它們。',
  no_permission: 'macOS 沒有給 Brain Ripple 權限。',
  bridge_offline: '這台電腦的連線沒有在執行，請稍後再試。',
  local_not_allowed: '你的身分不能用本機資料夾。',
  invalid: '設定內容不正確。',
  unsupported: '這個版本還不支援。',
  vault_open: '密碼庫的視窗開著。關掉以後再試一次。',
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
  not_signed_in: '還沒確認登入的是配對這台 Mac 的人。請先用配對時的帳號登入，再回來按一次。',
  vault_wiping: '可能有離開工作區的人的登入資料還沒刪完，所以先不打開密碼庫。App 每十分鐘會再試一次。',
  vault_in_use: '你自己加的 MCP 伺服器正在這台 Mac 上跑，所以先不打開密碼庫。等用到它的工作做完，或先停掉那個工作，再按一次。',
  vault_not_checked: '現在確認不了這台 Mac 上沒有別的程式在跑，所以先不打開密碼庫。等幾秒再按一次；還是不行，請重新啟動 App。',
};

export function tauriDesktop(): DesktopApi {
  return {
    async call(command, input) {
      const shape = desktopCommands[command];
      const parsed = shape.input.parse(input);
      try {
        return shape.output.parse(await desktopInvoke(command, { input: parsed })) as DesktopOutput<typeof command>;
      } catch (problem) {
        const code = desktopError.or(humanClickRefusal).or(vaultOpenRefusal).safeParse(problem);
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
