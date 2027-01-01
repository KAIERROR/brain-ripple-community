// A long paste goes with the message as a text file instead of filling the box, and can be put back into the box.
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

import { draftStore } from '../mentions.tsx';

/** Pasted text this long becomes a file; anything shorter is typed into the box and read in place. */
const longPaste = 4000;

/** The text of a paste that is long enough to become a file, with the box's own line breaks; null for any other paste. */
export function longPasteIn(data: Pick<DataTransfer, 'getData'> | null): string | null {
  const text = (data?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
  return text.length >= longPaste && text.trim() !== '' ? text : null;
}

/** The pastes as files, each under the first name that no listed file has: 「貼上的文字.txt」, then 「貼上的文字 2.txt」. */
export function pastedFiles(texts: readonly string[], listed: readonly { name: string }[]): File[] {
  const taken = listed.map(file => file.name);
  return texts.map(text => {
    let name = '貼上的文字.txt';
    for (let at = 2; taken.includes(name); at++) name = `貼上的文字 ${String(at)}.txt`;
    taken.push(name);
    return new File([text], name, { type: 'text/plain' });
  });
}

interface Listed { status: string; pasted?: string | undefined }
interface Box<Item> {
  files: readonly Item[];
  sending: boolean;
  relist: (texts: readonly string[]) => void;
  drop: ((file: Item) => void) | undefined;
  open: boolean;
  /** The session the first listed paste came in. */
  session: number;
}

function relistKept(box: Pick<Box<never>, 'sending' | 'relist'>, key: string) {
  // The answer to a message clears the files listed while it was on its way.
  const texts = box.sending ? [] : draftStore.takePastes(key);
  if (texts.length > 0) box.relist(texts);
}

function keepListed<Item extends Listed>(box: Box<Item>, key: string) {
  const left = box.files.filter(file => file.pasted !== undefined);
  box.files = [];
  // Signed out since: nothing is written back.
  if (box.session !== draftStore.session()) return;
  for (const file of left) box.drop?.(file);
  draftStore.keepPastes(key, left.flatMap(file => file.pasted ?? []));
}

/**
 * Keeps the pastes listed on a message box when it closes before they are sent, as its typed text is kept, and lists them
 * again (`relist`) in the box that opens next under the same key. `drop` lets go of the file that a kept paste had here.
 * Pastes on a message that is on its way wait for its answer: call what this returns with the files that went with it, none when it failed.
 */
export function useKeptPastes<Item extends Listed>(
  key: string, files: readonly Item[], sending: boolean, relist: (texts: readonly string[]) => void, drop?: (file: Item) => void,
) {
  const box = useRef<Box<Item>>({ files, sending, relist, drop, open: false, session: 0 });
  useEffect(() => {
    if (!box.current.files.some(file => file.pasted !== undefined)) box.current.session = draftStore.session();
    Object.assign(box.current, { files, sending, relist, drop });
  });
  useEffect(() => {
    const here = box.current;
    here.open = true;
    relistKept(here, key);
    const stop = draftStore.subscribe(() => { relistKept(here, key); });
    return () => {
      stop();
      here.open = false;
      if (!here.sending) keepListed(here, key);
    };
  }, [key]);
  return (went: readonly Item[]) => {
    const here = box.current;
    here.sending = false;
    here.files = here.files.filter(file => !went.includes(file));
    if (here.open) relistKept(here, key); else keepListed(here, key);
  };
}

/** What the box holds with the paste put back after what is typed there; null when that is over the box's limit. */
export function withPasteBack(typed: string, pasted: string, limit: number): string | null {
  const text = typed === '' ? pasted : typed + '\n' + pasted;
  return text.length <= limit ? text : null;
}

/** On a file made from a paste. The box would cut what is over its limit, so then the button says why it does nothing. */
export function BackToText({ name, pasted, typed, limit, disabled = false, onBack }: {
  name: string; pasted: string; typed: string; limit: number; disabled?: boolean; onBack: (text: string) => void;
}) {
  const text = withPasteBack(typed, pasted, limit);
  return (
    <>
      {text === null && <small className="reason">放回去會超過 {limit.toLocaleString('zh-TW')} 字的上限</small>}
      <button type="button" className="link back-to-text" aria-label={'變回文字：' + name} disabled={disabled || text === null}
        onClick={() => { if (text !== null) onBack(text); }}>變回文字</button>
    </>
  );
}

/** Says where the paste went while such a file is listed: the box itself stays as it was. */
export function PastedNote({ files, children }: { files: readonly { status: string; pasted?: string | undefined }[]; children?: ReactNode }) {
  if (!files.some(file => file.pasted !== undefined && file.status !== 'rejected')) return null;
  return <p className="files-audience" role="status">貼上的長文變成附檔了。{children}</p>;
}

