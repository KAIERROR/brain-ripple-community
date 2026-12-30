// The words on a card that waits for a person's decision, shown exactly as written: no link, no name in place of a
// token, line breaks and runs of spaces kept. The person who decides must see everything the card holds, so a card never
// shows its words with the chat's AgentText.
import type { ReactNode } from 'react';

import type { TypedText } from './card-rules.ts';

/**
 * Characters that do not show, look like an ordinary space, turn the reading direction, or look different on each
 * computer. Not a line break (\r\n is one), a tab, an ordinary space or the full-width space. Emoji are no exception:
 * the joiners inside them are marked too. U+16FE4 stands first in the set: it is a combining mark, and after another
 * character the two would read as one.
 */
const unseen = /(?!\r\n)(?![\n\t \u3000])[\u{16fe4}\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Co}\p{Default_Ignorable_Code_Point}\u2800\uFFFC\u{13441}\u{13442}\u{1d159}]/gu;
/** The same characters without `g`: with it, `test` goes on from where the last call stopped. */
const hasUnseen = new RegExp(unseen.source, 'u');

const codeOf = (character: string) => 'U+' + (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');

/** The text itself, with each of the characters above replaced in place by its code. Goes inside a line. */
export function PlainWords({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(unseen)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(<mark key={match.index} className="unseen">{codeOf(match[0])}</mark>);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <bdi dir="ltr" className="plain-words">{parts}</bdi>;
}

const markedNote = '這張卡有看不見或會改變文字方向的字，已在原處標成 U+ 開頭的代號。';
const inBoxNote = '框裡的字有看不見或會改變文字方向的字，框裡標不出來。不放心就整段刪掉重打，或不要核准。';

/** One line when any of the texts has such a character, nothing otherwise. `inBox`: for a text box, which marks nothing. */
export function UnseenNote({ texts, inBox = false }: { texts: readonly string[]; inBox?: boolean }) {
  return texts.some(text => hasUnseen.test(text)) ? <p className="muted">{inBox ? inBoxNote : markedNote}</p> : null;
}

/** A card's detail and, on a card that types something, the words to type; one note for both. */
export function PlainDetail({ text, typed }: { text: string; typed?: TypedText | null | undefined }) {
  return (
    <>
      {text && <p className="detail"><PlainWords text={text} /></p>}
      {typed && <>
        <p className="muted detail-label">{typed.label}：</p>
        <p className="detail typed"><PlainWords text={typed.text} /></p>
      </>}
      <UnseenNote texts={typed ? [text, typed.text] : [text]} />
    </>
  );
}

const opening = /^@\[([^\]\n]{1,80})\]\((agt_[A-Za-z0-9_-]{1,64})\)/;

/** Such a card's message in the chat: the Agent the server opens it with by name, then the words as the card shows them. */
export function CardMessage({ text }: { text: string }) {
  const [token = '', name = '', id = ''] = opening.exec(text) ?? [];
  return (
    <p className="body">
      {token && <span className="mention agent" data-agent={id}>@<PlainWords text={name} /></span>}
      <PlainWords text={text.slice(token.length)} />
    </p>
  );
}

