import { isTauri } from '@tauri-apps/api/core';

import { confirmHumanClick, confirmWithTouchId } from './notch.tsx';
import type { ButtonClick, HumanAction } from './notch.tsx';

export const touchIdFailedText = '沒有通過 Touch ID 或密碼確認，沒有送出。';

/** The app did not take the press as the person's own; `message` says what to do. Nothing was sent. */
export class HumanPressRefused extends Error {
  override name = 'HumanPressRefused';
}

/** Resolves when the desktop app confirmed this press as the person's own; rejects with the words to show
 * otherwise. Call it first thing in the button's onClick and send only after it resolves:
 *   onClick={event => { const human = pressedByHuman('approve', event); act(() => human.then(send)); }} */
export function pressedByHuman(action: HumanAction, event: ButtonClick): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  const click = confirmHumanClick(action, event);
  return click.then(async result => {
    if (result.ok) return;
    if (result.code !== 'not_mouse') throw new HumanPressRefused(result.message);
    if (!await confirmWithTouchId(action, '')) throw new HumanPressRefused(touchIdFailedText);
  });
}
