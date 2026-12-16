
/** For every index i, the first index ≥ i whose code unit is in `stop` (text.length when none). */
function nextStop(text: string, stop: (code: number) => boolean): Int32Array {
  const next = new Int32Array(text.length + 1);
  next[text.length] = text.length;
  for (let index = text.length - 1; index >= 0; index -= 1) {
    next[index] = stop(text.charCodeAt(index)) ? index : next[index + 1] ?? text.length;
  }
  return next;
}

const OPEN = 0x5b; // [
const CLOSE = 0x5d; // ]
const PIPE = 0x7c; // |
const HASH = 0x23; // #
const PAREN_OPEN = 0x28; // (
const PAREN_CLOSE = 0x29; // )
const whitespace = /\s/;
const isSpace = (code: number) => whitespace.test(String.fromCharCode(code));

export interface WikiLinkMatch { target: string; anchor: string | undefined }
export interface WikiLinkSpan extends WikiLinkMatch { start: number; end: number }

/** [[target#anchor|alias]] in order, as the wiki pattern's groups 1 and 2. */
export function wikiLinks(text: string): WikiLinkMatch[] {
  return wikiLinkSpans(text).map(({ target, anchor }) => ({ target, anchor }));
}

/** wikiLinks with the target's position in the text. */
export function wikiLinkSpans(text: string): WikiLinkSpan[] {
  const out: WikiLinkSpan[] = [];
  if (!text.includes('[[')) return out;
  const targetEnd = nextStop(text, (code) => code === CLOSE || code === PIPE || code === HASH);
  const anchorEnd = nextStop(text, (code) => code === CLOSE || code === PIPE);
  const closeAt = nextStop(text, (code) => code === CLOSE);
  const at = (index: number, array: Int32Array) => array[index] ?? text.length;
  let index = 0;
  while (index + 1 < text.length) {
    if (text.charCodeAt(index) !== OPEN || text.charCodeAt(index + 1) !== OPEN) {
      index += 1;
      continue;
    }
    const start = index + 2;
    const targetStop = at(start, targetEnd);
    let end = -1;
    let anchor: string | undefined;
    if (targetStop > start) {
      let pos = targetStop;
      let ok = true;
      if (text.charCodeAt(pos) === HASH) {
        const anchorStop = at(pos + 1, anchorEnd);
        if (anchorStop > pos + 1) {
          anchor = text.slice(pos + 1, anchorStop);
          pos = anchorStop;
        } else ok = false;
      }
      if (ok && text.charCodeAt(pos) === PIPE) pos = at(pos + 1, closeAt);
      if (ok && text.charCodeAt(pos) === CLOSE && text.charCodeAt(pos + 1) === CLOSE) end = pos + 2;
    }
    if (end < 0) {
      index += 1;
      continue;
    }
    out.push({ target: text.slice(start, targetStop), anchor, start, end: targetStop });
    index = end;
  }
  return out;
}

const lower = (code: number) => (code >= 0x41 && code <= 0x5a ? code + 0x20 : code);
/** Whether text[index..index+3) is 「.md」 (any case, like the i flag on ASCII). */
const isMd = (text: string, index: number) => text.charCodeAt(index) === 0x2e
  && lower(text.charCodeAt(index + 1)) === 0x6d && lower(text.charCodeAt(index + 2)) === 0x64;

/** [label](path.md#anchor) in order, as the markdown pattern's group 1 (the link target as written). */
export function markdownLinkTargets(text: string): string[] {
  return markdownLinkSpans(text).map((link) => link.target);
}

export function markdownLinkSpans(text: string): { target: string; start: number; end: number }[] {
  const out: { target: string; start: number; end: number }[] = [];
  if (!text.includes('](')) return out;
  const closeAt = nextStop(text, (code) => code === CLOSE);
  const targetEnd = nextStop(text, (code) => code === PAREN_CLOSE || isSpace(code));
  // mdHash[i] = how many k < i start 「.md#」, to ask in O(1) whether a target holds one.
  const mdHash = new Int32Array(text.length + 1);
  for (let index = 0; index < text.length; index += 1) {
    mdHash[index + 1] = (mdHash[index] ?? 0) + (isMd(text, index) && text.charCodeAt(index + 3) === HASH ? 1 : 0);
  }
  const at = (index: number, array: Int32Array) => array[index] ?? text.length;
  let index = 0;
  while (index < text.length) {
    if (text.charCodeAt(index) !== OPEN) {
      index += 1;
      continue;
    }
    const close = at(index + 1, closeAt);
    const start = close + 2;
    let end = -1;
    if (close < text.length && text.charCodeAt(close + 1) === PAREN_OPEN) {
      const stop = at(start, targetEnd);
      const length = stop - start;
      if (text.charCodeAt(stop) === PAREN_CLOSE && length >= 4) {
        const endsMd = isMd(text, stop - 3);
        const from = start + 1;
        const to = stop - 5; // last k with k + 4 < stop
        const hasMdHash = to >= from && (mdHash[to + 1] ?? 0) - (mdHash[from] ?? 0) > 0;
        if (endsMd || hasMdHash) end = stop + 1;
      }
    }
    if (end < 0) {
      index += 1;
      continue;
    }
    out.push({ target: text.slice(start, end - 1), start, end: end - 1 });
    index = end;
  }
  return out;
}
