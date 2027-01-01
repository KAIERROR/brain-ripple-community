// Keyboard shortcuts that work on every page, in one place: what the page listens for and what the list of shortcuts
// shows (shortcut-list.tsx) are the same entry.
import { useEffect, useRef } from 'react';

import { imeComposing } from './mentions.tsx';

/** One key, always held with ⌘ (Ctrl when not on a Mac): a key on its own is how a person types. Nothing that approves,
 * rejects, stops, deletes or invites gets a shortcut. */
export const shortcuts = {
  menu: { key: 'k', label: '打開指令選單' },
  list: { key: '/', label: '打開快捷鍵清單' },
} as const satisfies Record<string, { key: string; label: string }>;

/** A key event, as far as it is read here (a DOM KeyboardEvent fits). */
export interface KeyPress {
  /** Not there when no key made the event: a browser that fills in a saved value sends such a keydown. */
  key?: string; code?: string;
  metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean; keyCode: number;
}

const onMac = () => navigator.userAgent.includes('Mac');
/** The key held with a shortcut's own key, as the person's keyboard names it. */
export const holdKey = () => onMac() ? '⌘' : 'Ctrl';

/** The key a press means: what it writes, or where it is on the keyboard when the layout writes another script there
 * (ㄥ on the / key of a Zhuyin keyboard). */
function keyOf({ key = '', code = '' }: KeyPress) {
  const written = key.toLowerCase();
  if (written.length !== 1 || written.charCodeAt(0) < 0x80) return written;
  return code === 'Slash' ? '/' : /^Key([A-Z])$/.exec(code)?.[1]?.toLowerCase() ?? written;
}

/** Whether this press is ⌘ (Ctrl) and `key`, with no other key held, and not one for the input method. */
export function pressesShortcut(event: KeyPress, key: string) {
  if (imeComposing({ nativeEvent: event, keyCode: event.keyCode })) return false;
  const mac = onMac();
  return keyOf(event) === key && event.metaKey === mac && event.ctrlKey === !mac && !event.shiftKey && !event.altKey;
}

/** Runs `run` when the shortcut is pressed anywhere on the page, once for a key that is held down. */
export function useShortcut(name: keyof typeof shortcuts, run: () => void) {
  const latest = useRef(run);
  useEffect(() => { latest.current = run; });
  useEffect(() => {
    const press = (event: KeyboardEvent) => {
      if (!pressesShortcut(event, shortcuts[name].key)) return;
      event.preventDefault();
      if (!event.repeat) latest.current();
    };
    document.addEventListener('keydown', press);
    return () => { document.removeEventListener('keydown', press); };
  }, [name]);
}

export { onMac };

