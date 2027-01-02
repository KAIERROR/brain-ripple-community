// What happens to an Agent's reply around Markdown. Our own marks are set aside before it reads the reply, and the parts
// that we draw ourselves are made after it.
import { marks, tokens } from '../agent-text.tsx';
import { opens } from '../outside-link.tsx';

// Markdown would read our marks as its own: @[name](id) as a link, the | in [[kb:id|title]] as the end of a table's cell.
// Before it reads the reply, each is written in letters that no text uses (Unicode's private ones): a start, four letters
// for each character, an end. Markdown takes that for one word. Code shows the mark as it was written. The same letters
// in the reply itself, also as a character reference (&#xE000;), are rewritten in the same way, so nothing written in a
// reply can pass for a mark we made.
const hidden = /\uE000([\uE010-\uE01F]*)\uE001/g;
const firstLetter = 0xE010;

const hide = (text: string) => '\uE000' + Array.from({ length: text.length }, (_, at) => text.charCodeAt(at).toString(16).padStart(4, '0')).join('')
  .replace(/./g, digit => String.fromCharCode(firstLetter + parseInt(digit, 16))) + '\uE001';

/** The text as it was written. */
export const reveal = (text: string) => text.replace(hidden, (_, letters: string) => letters.replace(/.{4}/g, four =>
  String.fromCharCode(parseInt(Array.from(four, letter => (letter.charCodeAt(0) - firstLetter).toString(16)).join(''), 16))));

const wide = '\\u3001-\\u303f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65“”‘’…—';
const hiding = new RegExp([
  marks.source,
  // In a table, Markdown's own way to write a | that ends no cell.
  String.raw`\[\[(?:kb|drive):[^\]\n|\\]{1,265}\\\|[^\]\n]{1,200}\]\]`,
  // An address without < before it (Markdown reads that one). It ends at Chinese punctuation, which Markdown would take in.
  String.raw`(?<!<)https?:\/\/[^\s<>()[\]"'|*\\\x60${wide}]+(?<![.,:;!?_~])`,
  // Formulas are shown as written.
  '\\$\\$[^$`]{1,2000}\\$\\$', String.raw`(?<![\\$\w])\$(?=\S)[^$\n\x60]{1,200}(?<=[^\s\\])\$(?!\d)`,
  String.raw`\\\([^\n\x60]{1,500}?\\\)`, String.raw`\\\[\s[^\x60]{1,2000}?\s\\\]`,
  // Markdown does not end the bold in「**重點：**說明」, because it wants a space after punctuation. As a letter it does.
  `[${wide}](?=\\*)`, `(?<=\\*)[${wide}]`,
  '[\\uE000\\uE001\\uE010-\\uE01F]+',
  // U+E000 to U+E01F as Markdown would read them, in hexadecimal and in decimal.
  String.raw`&#(?:[xX]0*[eE]0[01][0-9a-fA-F]|0*573(?:4[4-9]|[56]\d|7[0-5]));`,
].join('|'), 'g');
const escapedBar = /^\[\[(?:kb|drive):[^|]*\\\|/;

/** How many signs of emphasis (* _ ~) a reply may have, wherever they are. */
export const mostSigns = 2000;
export const tooManySigns = (reply: string) => (reply.match(/[*_~]/g)?.length ?? 0) > mostSigns;
/** How many table cells a reply may have, counted as its lines times the most parts that | cuts one of them into. */
export const mostCells = 10_000;
export const tooManyCells = (reply: string) => {
  const written = reply.split(/\r\n?|\n/);
  return written.length * written.reduce((most, line) => Math.max(most, line.split('|').length), 0) > mostCells;
};
/** How many characters the addresses of [text][1] and ![text][1] may come to, each use counted. */
export const mostAddressCharacters = 10_000;
// A line that may be such an address ([1]: https://…), also in a quote, a list or a footnote. A line of code can match too.
const mayBeAddress = /^[ \t>*+\d.)-]*\[(?:\\[[\]\\]|\\(?![[\]\\])|[^[\]\\]){1,999}\]:/m;
const asOnePart = (reply: string) => [reply];
/**
 * How a reply that is still being written is cut into parts, each of which is read on its own. One with such an address
 * is not cut, so that every use of it is counted together. Without a way of ours, Streamdown has its own.
 */
export const partsOf = (reply: string) => mayBeAddress.test(reply) ? asOnePart : undefined;

/** The reply, ready for Markdown. */
export const hideMarks = (reply: string) =>
  reply.replace(hiding, (found: string) => hide(escapedBar.test(found) ? found.replace('\\|', '|') : found));

/** A part of a reply as the Markdown reader gives it (mdast), as far as it is used here. */
interface Part {
  type: string;
  value?: string;
  children?: Part[];
  url?: string;
  alt?: string | null | undefined;
  lang?: string | null | undefined;
  identifier?: string;
  label?: string | null | undefined;
  checked?: boolean | null | undefined;
  position?: { start: { offset?: number | undefined }; end: { offset?: number | undefined } } | undefined;
  data?: { hName?: string; hProperties?: Record<string, string | number | boolean> };
}

const wholeToken = new RegExp(`^(?:${tokens.source})$`);
const paragraph = (children: Part[]): Part => ({ type: 'paragraph', children });
/** Something agent-reply.tsx draws, under the name it has there. */
const drawn = (hName: string, hProperties: Record<string, string | number | boolean>): Part =>
  ({ type: 'reply', children: [], data: { hName, hProperties } });

/** Plain text that keeps its line breaks. */
const lines = (text: string): Part[] => text.split('\n').flatMap((line, at): Part[] =>
  [...(at > 0 ? [{ type: 'break' }] : []), ...(line ? [{ type: 'text', value: line }] : [])]);

/** Text with our marks in it. Each becomes a part of its own. */
function pieces(text: string): Part[] {
  const parts: Part[] = [];
  let plain = '';
  let last = 0;
  for (const found of text.matchAll(hidden)) {
    plain += text.slice(last, found.index);
    last = found.index + found[0].length;
    const written = reveal(found[0]);
    if (!wholeToken.test(written)) { plain += written; continue; }
    parts.push(...lines(plain), drawn('reply-mark', { text: written }));
    plain = '';
  }
  return [...parts, ...lines(plain + text.slice(last))];
}

/** Only the words, as a person reads them. */
function words(part: Part): string {
  if (part.type === 'image' || part.type === 'imageReference') return reveal(part.alt ?? '');
  if (part.type === 'break') return ' ';
  if (part.value === undefined) return (part.children ?? []).map(words).join('');
  return part.value.replace(hidden, mark => {
    const written = reveal(mark);
    const [, name, , , , page, , file] = wholeToken.exec(written) ?? [];
    return name === undefined ? page ?? file ?? written : '@' + name;
  });
}

const aNumber = /^[-+＋－]\d[\d,]*(?:\.\d+)?%?$/;
/**
 * One cell for a spreadsheet, which would run a text that starts like a formula, and take the marks off a quoted one. The
 * same signs in full width (＝＋－＠) count too.
 */
export function sheetCell(text: string): string {
  const cell = text.replace(/\s+/g, ' ').trim();
  if (cell.startsWith('"')) return '"' + cell.replaceAll('"', '""') + '"';
  return /^[=@＝＠]/.test(cell) || (/^[-+＋－]/.test(cell) && !aNumber.test(cell)) ? "'" + cell : cell;
}

const holdsParagraphs = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition']);

/**
 * A step after the Markdown reader. HTML, formulas and footnotes go back to text. Links, pictures, code and our own marks
 * become what agent-reply.tsx draws. `live` says that the reply is still being written, so its end may be half of something.
 */
export function replyMarks({ live = false }: { live?: boolean } = {}) {
  return (tree: Part, file: { toString: () => string }) => {
    const reply = file.toString();
    const written = (part: Part) => reveal(reply.slice(part.position?.start.offset ?? 0, part.position?.end.offset ?? 0));

    // [text][1] and, somewhere else, [1]: https://…
    const addresses = new Map<string, string>();
    const used = new Set<string>();
    const look = (part: Part) => {
      const id = part.identifier ?? '';
      if (part.type === 'definition' && !addresses.has(id)) addresses.set(id, reveal(part.url ?? ''));
      if (part.type === 'linkReference' || part.type === 'imageReference') used.add(id);
      part.children?.forEach(look);
    };
    look(tree);
    let characters = 0;
    const addressOf = (part: Part) => {
      if (part.url !== undefined) return reveal(part.url);
      const address = addresses.get(part.identifier ?? '') ?? '';
      characters += address.length;
      if (characters > mostAddressCharacters) throw new Error('This reply is shown as it was written');
      return address;
    };

    const inside = (part: Part) => (part.children ?? []).flatMap(child => replace(child, holdsParagraphs.has(part.type)));
    const startWith = (mark: Part, [first, ...rest]: Part[]) => first?.type === 'paragraph'
      ? [paragraph([mark, ...(first.children ?? [])]), ...rest] : [paragraph([mark]), ...(first ? [first] : []), ...rest];
    const picture = (part: Part) => drawn('reply-picture', { address: addressOf(part), label: words(part) });
    const pictures = (part: Part): Part[] =>
      part.type === 'image' || part.type === 'imageReference' ? [picture(part)] : (part.children ?? []).flatMap(pictures);
    // A picture in a link comes after it, because its box has a button.
    const link = (part: Part) => {
      const address = addressOf(part);
      const label = words(part).trim();
      const shown = opens(address) ? [drawn('reply-link', { address, label: label || address })] : lines(written(part) || label);
      return [...shown, ...pictures(part)];
    };
    const code = (part: Part) => {
      const block = written(part);
      const fence = /^(?:`{3,}|~{3,})/.exec(block)?.[0];
      const closed = fence === undefined || new RegExp(`\\n[ \\t>]*${fence}+\\s*$`).test(block);
      return [drawn('reply-code', { text: reveal(part.value ?? ''), language: reveal(part.lang ?? ''), open: live && !closed })];
    };
    const table = (part: Part) => {
      // Finished once an empty line follows it.
      if (live && !/^[ \t]*\n[ \t]*\n/.test(reply.slice(part.position?.end.offset ?? 0))) return [paragraph(lines(written(part)))];
      const rows = part.children ?? [];
      const sheet = rows.map(row => (row.children ?? []).map(cell => sheetCell(words(cell))).join('\t')).join('\n');
      return [{ ...part, children: inside(part), data: { hProperties: { sheet, rows: rows.length - 1 } } }];
    };

    function replace(part: Part, flow: boolean): Part[] {
      switch (part.type) {
        case 'text': return pieces(part.value ?? '');
        case 'inlineCode': return [{ ...part, value: reveal(part.value ?? '') }];
        case 'html': return flow ? [paragraph(lines(reveal(part.value ?? '')))] : lines(reveal(part.value ?? ''));
        case 'code': return code(part);
        case 'table': return table(part);
        case 'link': case 'linkReference': return link(part);
        case 'image': case 'imageReference': return [picture(part)];
        // One that nothing points to, or whose link is shown as written, would be lost.
        case 'definition': return used.has(part.identifier ?? '') && opens(addressOf(part)) ? [] : [paragraph(lines(written(part)))];
        case 'footnoteReference': return lines(written(part));
        case 'footnoteDefinition': return startWith({ type: 'text', value: `[^${reveal(part.label ?? '')}]: ` }, inside(part));
        case 'listItem': return [typeof part.checked === 'boolean'
          ? { ...part, checked: null, children: startWith(drawn('reply-task', { done: part.checked }), inside(part)) }
          : { ...part, children: inside(part) }];
        default: return [part.children ? { ...part, children: inside(part) } : part];
      }
    }
    tree.children = inside(tree);
  };
}
