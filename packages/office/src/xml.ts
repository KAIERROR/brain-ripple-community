
export interface XmlElement {
  /** Text between the tag name and the closing 「>」 (attributes). */
  attrs: string;
  /** Text between the start and end tags; '' for 「<tag/>」. */
  inner: string;
  /** Where the element starts (its 「<」) and ends (just past its last 「>」) in the scanned text. */
  start: number;
  end: number;
}

const nameChar = (code: number) =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
  || code === 0x2d || code === 0x2e || code === 0x5f || code === 0x3a || code > 0x7f;

/**
 * Every 「<tag …>…</tag>」 or 「<tag …/>」 in order, with or without a namespace prefix (「<x:c>」 counts as 「c」).
 * Elements of the same name are not nested in the parts the readers use (cells, rows, shared strings, sheets).
 */
export function* elements(xml: string, tag: string): Generator<XmlElement, undefined> {
  let at = 0;
  while (at < xml.length) {
    const open = xml.indexOf('<', at);
    if (open < 0) return;
    let end = open + 1;
    while (end < xml.length && nameChar(xml.charCodeAt(end))) end += 1;
    const name = xml.slice(open + 1, end);
    const local = name.slice(name.lastIndexOf(':') + 1);
    if (local !== tag || name.length === 0) { at = end > open + 1 ? end : open + 1; continue; }
    const close = xml.indexOf('>', end);
    if (close < 0) return;
    if (xml.charCodeAt(close - 1) === 0x2f) {
      yield { attrs: xml.slice(end, close - 1), inner: '', start: open, end: close + 1 };
      at = close + 1;
      continue;
    }
    const endTag = `</${name}>`;
    const stop = xml.indexOf(endTag, close + 1);
    if (stop < 0) return;
    yield { attrs: xml.slice(end, close), inner: xml.slice(close + 1, stop), start: open, end: stop + endTag.length };
    at = stop + endTag.length;
  }
}

/** The first element called `tag`, or undefined. */
export const element = (xml: string, tag: string): XmlElement | undefined => elements(xml, tag).next().value;

/** The value of attribute `name` (prefix ignored, so 「r:id」 is found as 「id」), decoded; undefined when missing. */
export function attr(attrs: string, name: string): string | undefined {
  let at = 0;
  while (at < attrs.length) {
    while (at < attrs.length && !nameChar(attrs.charCodeAt(at))) at += 1;
    const start = at;
    while (at < attrs.length && nameChar(attrs.charCodeAt(at))) at += 1;
    const key = attrs.slice(start, at);
    while (at < attrs.length && attrs.charCodeAt(at) <= 0x20) at += 1;
    if (attrs[at] !== '=') continue;
    at += 1;
    while (at < attrs.length && attrs.charCodeAt(at) <= 0x20) at += 1;
    const quote = attrs[at];
    if (quote !== '"' && quote !== "'") continue;
    const close = attrs.indexOf(quote, at + 1);
    if (close < 0) return undefined;
    const value = attrs.slice(at + 1, close);
    at = close + 1;
    if (key.slice(key.lastIndexOf(':') + 1) === name) return decode(value);
  }
  return undefined;
}

const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** XML entities and character references, then Office's 「_xHHHH_」 escapes (「_x005F_」 stands for a plain 「_」). */
export function decode(text: string): string {
  const xml = !text.includes('&') ? text : text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (whole, ref: string) => {
    if (ref.startsWith('#')) {
      const code = ref[1] === 'x' ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : '';
    }
    return named[ref] ?? whole;
  });
  return !xml.includes('_x') ? xml : xml.replace(/_x([0-9a-fA-F]{4})_/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** The text runs 「<t>」 inside a string item, joined; phonetic guides 「<rPh>」 (furigana) are left out. */
export function runText(inner: string): string {
  let rest = '';
  let at = 0;
  for (const phonetic of elements(inner, 'rPh')) { rest += inner.slice(at, phonetic.start); at = phonetic.end; }
  rest += inner.slice(at);
  let text = '';
  for (const run of elements(rest, 't')) text += decode(run.inner);
  return text;
}
