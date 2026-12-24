// A long paste goes with the message as a text file instead of filling the box, and can be put back into the box.
import type { ReactNode } from 'react';

/** Pasted text this long becomes a file; anything shorter is typed into the box and read in place. */
const longPaste = 4000;

/** The text of a paste that is long enough to become a file, with the box's own line breaks; null for any other paste. */
export function longPasteIn(data: Pick<DataTransfer, 'getData'> | null): string | null {
  const text = (data?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
  return text.length >= longPaste && text.trim() !== '' ? text : null;
}

/** The paste as a file, under the first name that no listed file has: 「貼上的文字.txt」, then 「貼上的文字 2.txt」. */
export function pastedFile(text: string, taken: readonly string[]): File {
  let name = '貼上的文字.txt';
  for (let at = 2; taken.includes(name); at++) name = `貼上的文字 ${String(at)}.txt`;
  return new File([text], name, { type: 'text/plain' });
}

/** What the box holds with the paste put back after what is typed there; null when that is over the box's limit. */
export function withPasteBack(typed: string, pasted: string, limit: number): string | null {
  const text = typed === '' ? pasted : typed + '\n' + pasted;
  return text.length <= limit ? text : null;
}

/** On a file made from a paste. The box would cut what is over its limit, so then the button says why it does nothing. */
export function BackToText({ name, pasted, typed, limit, disabled, onBack }: {
  name: string; pasted: string; typed: string; limit: number; disabled: boolean; onBack: (text: string) => void;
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
