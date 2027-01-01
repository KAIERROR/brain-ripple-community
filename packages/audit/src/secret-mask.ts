// Copyright (c) 2026 貝爾科技有限公司
// masks keys and tokens in what an engine writes (Bridge events, the result, cloud steps) before it is
// stored. The shapes are credentials.ts's rule set (one list for the audit guard and for this; `sk` and `bearer`
// mask a narrower shape than the guard refuses) plus the local key; exact values (this request's Bridge token, the server's own secrets) are masked wherever they appear.
// Only string values are masked, one by one; keys and the object's shape stay as they are.
import { stripInvisible } from '@brain-ripple/contracts/sidebar';
import { credentialPattern, credentialRules, matchedRule } from './credentials.ts';
import type { CredentialRule } from './credentials.ts';

/** What replaces a masked value. Fixed text: never a piece of the value. */
export const maskedText = '[已遮蔽]';

const maskRules = [
  ...credentialRules.map(rule => ({ code: rule.code, source: 'mask' in rule ? rule.mask : rule.source })),
  // The opaque "user + workspace" key (contracts bridge.ts LocalKey); never meant for engine output.
  { code: 'local_key', source: String.raw`lk_[0-9a-f]{32}` },
] as const;

export type MaskRule = CredentialRule | 'local_key' | 'bridge_token' | 'server_secret' | 'too_long';
/** Every code maskSecrets can report (the audit record's metadata accepts these only). */
export const maskRuleCodes: readonly [MaskRule, ...MaskRule[]] = ['bridge_token', 'server_secret', 'too_long',
  ...maskRules.map(rule => rule.code)];

const tokenChar = /[A-Za-z0-9._~+/=-]/;
// A private key: where it starts (searched on its own, below) and where it ends, by how its first line begins. A PuTTY
// file has no END line; its last line is a checksum.
const pemRules = maskRules.filter(rule => rule.code === 'pem');
const shapeRules = maskRules.filter(rule => rule.code !== 'pem');
const keyEnds: readonly (readonly [begin: string, end: RegExp])[] = [
  ['-----BEGIN PGP', /-----END PGP PRIVATE KEY BLOCK-----/g],
  ['-----BEGIN', /-----END [A-Z ]*PRIVATE KEY-----/g],
  ['---- BEGIN', /---- END SSH2 (?:ENCRYPTED )?PRIVATE KEY ----/g],
  ['PuTTY', /Private-(?:MAC|Hash): [0-9a-f]{40,64}/g],
];

/** Exact values shorter than this are not masked (they would hit ordinary words). */
export const minExactLength = 16;
/** Characters scanned per call. Strings past it are replaced whole (fail closed); contracts cap each at 20 000. */
export const maxScanChars = 1024 * 1024;

export interface MaskOptions {
  /** Values masked wherever they appear, e.g. this request's Bridge token. Shorter than 16 characters: ignored. */
  bridgeToken?: string;
  /** The server's own secrets, read once at start (server-options.ts serverSecrets). */
  serverSecrets?: readonly string[];
}

export interface MaskResult<T> {
  value: T;
  /** Rule code → how many values were masked. Empty when nothing was. Codes and counts only. */
  counts: Partial<Record<MaskRule, number>>;
}

export function basicCredential(match: string) {
  const token = match.replace(/^[Bb][Aa][Ss][Ii][Cc][ \t]+/, '').replace(/=+$/, '');
  if (token.length % 4 === 1) return false;
  let decoded: string;
  try {
    const bytes = Uint8Array.from(atob(token + '='.repeat((4 - (token.length % 4)) % 4)), (char) => char.charCodeAt(0));
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  // A line break at the end is how `echo user:password | base64` writes it: still a user and a password.
  // Walked back by hand: a pattern anchored at the end retries from every line break, slow on a long run of them.
  let end = decoded.length;
  while (end > 0 && (decoded[end - 1] === '\n' || decoded[end - 1] === '\r')) end--;
  const text = decoded.slice(0, end);
  // A tab may be part of a password. Other control characters are exactly what ordinary words decode to.
  // eslint-disable-next-line no-control-regex -- see above.
  return text.length >= 2 && text.includes(':') && !/[\x00-\x08\x0a-\x1f\x7f]/.test(text);
}

/** `add` is told each masked piece; a private key inside a piece of another code is told once more, without a piece. */
function maskString(text: string, exact: readonly { code: MaskRule; value: string }[],
  add: (code: MaskRule, piece?: MergedRange) => void) {
  let result = '';
  let from = 0;
  for (const range of mergeSecretRanges(findSecrets(text, exact).ranges)) {
    result += text.slice(from, range.from) + maskedText;
    add(range.code, range);
    if (range.withKey) add('pem');
    from = range.to;
  }
  return result + text.slice(from);
}

/** A value to look for as it is written, and the code to report for it. */
export interface ExactValue {
  code: MaskRule;
  value: string;
}

/** One key, token or password found in a text. Positions count from the start of the text that was given (string length). */
export interface SecretRange {
  code: MaskRule;
  /** What to mask. */
  from: number;
  to: number;
  /** All that the rule matched. The same as from and to, except for an address with a password in it: the whole address. */
  matchFrom: number;
  matchTo: number;
  /** A private key only: where its first line's marker ends, and whether an end was found (without one, `to` is the text's end). */
  key?: { markerEnd: number; closed: boolean };
}

/** The text without the characters that show as nothing, and where a position in it is in the text that was given. */
export interface VisibleText {
  text: string;
  /** Also takes the position after the last character: the end of the text that was given. */
  at: (position: number) => number;
}

function visibleText(text: string): VisibleText {
  const visible = stripInvisible(text);
  if (visible === text) return { text, at: (position) => position };
  const positions: number[] = [];
  let index = 0;
  for (const char of text) {
    // ASCII always shows; the look at every other character is what takes time.
    if (char < '\u0080' || stripInvisible(char) !== '') {
      for (let unit = 0; unit < char.length; unit += 1) positions.push(index + unit);
    }
    index += char.length;
  }
  // The position after the last character is not in the list: it is the end of the text that was given.
  return { text: visible, at: (position) => positions.at(position) ?? text.length };
}

/**
 * Every exact value and every rule's match in `text`, not merged: ranges may overlap, and the same key can be there twice,
 * because both the text and the text without invisible characters are searched, each also with its exact values blanked.
 * Merge them with mergeSecretRanges. Linear in the input: each search only moves forward, and the end of a private key is
 * searched for once.
 */
export function findSecrets(text: string, exact: readonly ExactValue[] = []): { ranges: SecretRange[]; visible: VisibleText } {
  const visible = visibleText(text);
  const same: VisibleText = { text, at: (position) => position };
  const copies = visible.text === text ? [same] : [same, visible];
  const ranges: SecretRange[] = [];
  for (const copy of copies) for (const entry of exact) findExact(copy, entry, ranges);
  for (const copy of copies) findPrivateKeys(copy, text, ranges);
  for (const copy of copies) {
    findShapes(copy, ranges);
    // Some rules look at the character in front of a key: right after an exact value, that is not part of a longer word.
    const blanked = blankExact(copy.text, exact);
    if (blanked !== copy.text) findShapes({ text: blanked, at: copy.at }, ranges);
  }
  return { ranges, visible };
}

/** The text with every exact value replaced by as many characters that no rule takes for a letter or a space. */
function blankExact(text: string, exact: readonly ExactValue[]) {
  let blanked = text;
  for (const { value } of exact) {
    if (value.length >= minExactLength && blanked.includes(value)) blanked = blanked.split(value).join('已'.repeat(value.length));
  }
  return blanked;
}

function findExact({ text, at }: VisibleText, { code, value }: ExactValue, ranges: SecretRange[]) {
  if (value.length < minExactLength) return;
  let last: SecretRange | undefined;
  let lastEnd = 0;
  for (let index = text.indexOf(value); index >= 0; index = text.indexOf(value, index + 1)) {
    const end = index + value.length;
    // A value that overlaps itself is one long range, not one for each character.
    if (last && index < lastEnd) {
      last.to = at(end);
      last.matchTo = last.to;
    } else {
      last = { code, from: at(index), to: at(end), matchFrom: at(index), matchTo: at(end) };
      ranges.push(last);
    }
    lastEnd = end;
  }
}

/**
 * Private keys, each from its first line's marker through its end, or to the end of the text when there is none. Searched
 * apart from the other rules, so that a token right in front of the marker does not take the marker with it. The search
 * goes on right after each marker: a key without an end does not hide the next one. The end is that of the same kind of
 * key, looked for in the text that was given.
 */
function findPrivateKeys({ text, at }: VisibleText, given: string, ranges: SecretRange[]) {
  const pattern = credentialPattern(pemRules, 'g');
  // The end found last serves every marker of its kind in front of it. null: none from here to the end of the text.
  const ends = new Map<RegExp, { from: number; to: number } | null>();
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const from = at(match.index);
    const markerEnd = at(match.index + match[0].length - 1) + 1;
    const first = match[0];
    const pemEnd = keyEnds.find(([begin]) => first.startsWith(begin))?.[1];
    let end = pemEnd ? ends.get(pemEnd) : null;
    if (pemEnd && (end === undefined || (end !== null && end.from < markerEnd))) {
      pemEnd.lastIndex = markerEnd;
      const found = pemEnd.exec(given);
      end = found ? { from: found.index, to: found.index + found[0].length } : null;
      ends.set(pemEnd, end);
    }
    const to = end ? end.to : given.length;
    ranges.push({ code: 'pem', from, to, matchFrom: from, matchTo: to, key: { markerEnd, closed: Boolean(end) } });
  }
}

/** The other rules' matches, a token widened to its last character. Reads the text from its start to its end, keys included. */
function findShapes({ text, at }: VisibleText, ranges: SecretRange[]) {
  const pattern = credentialPattern(shapeRules, 'g');
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const code = matchedRule(match, shapeRules);
    let end = match.index + match[0].length;
    if (code === 'basic' && !basicCredential(match[0])) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    if (code === 'url_password') {
      // Only the password: scheme://user: and @host stay readable. The search goes on at the user, which may be a key.
      const user = match.index + match[0].indexOf('://') + 3;
      ranges.push({ code, from: at(text.indexOf(':', user) + 1), to: at(end - 1), matchFrom: at(match.index), matchTo: at(end) });
      pattern.lastIndex = user;
      continue;
    }
    while (end < text.length && tokenChar.test(text[end] ?? '')) end += 1;
    ranges.push({ code, from: at(match.index), to: at(end), matchFrom: at(match.index), matchTo: at(end) });
    pattern.lastIndex = end;
  }
}

export interface MergedRange {
  from: number;
  to: number;
  /** What to report: an exact value's code before a rule's, then the code of the range that starts first. */
  code: MaskRule;
  /** There is a private key in it under another code: reported as well. */
  withKey: boolean;
}

const isExact = (code: MaskRule) => code === 'bridge_token' || code === 'server_secret';

/** What to mask, in order: ranges that overlap become one. */
export function mergeSecretRanges(ranges: readonly SecretRange[]): MergedRange[] {
  const merged: MergedRange[] = [];
  let hasKey = false;
  for (const range of [...ranges].sort((left, right) => left.from - right.from)) {
    const last = merged.at(-1);
    if (last && range.from < last.to) {
      last.to = Math.max(last.to, range.to);
      if (isExact(range.code) && !isExact(last.code)) last.code = range.code;
      hasKey ||= range.code === 'pem';
      last.withKey = hasKey && last.code !== 'pem';
    } else {
      hasKey = range.code === 'pem';
      merged.push({ from: range.from, to: range.to, code: range.code, withKey: false });
    }
  }
  return merged;
}

/** The exact values to mask, longest first. */
function exactOf(options: MaskOptions) {
  return [
    ...(options.bridgeToken ? [{ code: 'bridge_token' as const, value: options.bridgeToken }] : []),
    ...(options.serverSecrets ?? []).map(secret => ({ code: 'server_secret' as const, value: secret })),
  ].filter(entry => entry.value.length >= minExactLength).sort((left, right) => right.value.length - left.value.length);
}

/**
 * Masks every string value in `value` (objects, arrays, nested), returning a copy and the rule codes it hit.
 * Linear in the input: the rules have no nested quantifiers, the JWT header is capped, each search only moves
 * forward (findSecrets), and at most 1 MB is scanned.
 */
export function maskSecrets<T>(value: T, options: MaskOptions = {}): MaskResult<T> {
  const exact = exactOf(options);
  const counts: Partial<Record<MaskRule, number>> = {};
  const add = (code: MaskRule) => { counts[code] = (counts[code] ?? 0) + 1; };
  let budget = maxScanChars;
  const walk = (entry: unknown): unknown => {
    if (typeof entry === 'string') {
      if (entry.length > budget) {
        budget = 0;
        add('too_long');
        return maskedText;
      }
      budget -= entry.length;
      return maskString(entry, exact, add);
    }
    if (Array.isArray(entry)) return entry.map(walk);
    if (entry !== null && typeof entry === 'object' && Object.getPrototypeOf(entry) === Object.prototype) {
      return Object.fromEntries(Object.entries(entry).map(([key, inner]) => [key, walk(inner)]));
    }
    return entry;
  };
  return { value: walk(value) as T, counts };
}

/** True when maskSecrets changed something. */
export function masked(counts: MaskResult<unknown>['counts']) {
  return Object.keys(counts).length > 0;
}

/** True when a private key of any kind begins in `text` and does not end there: its other lines may lie in the next text. */
export function privateKeyOpen(text: string) {
  return findSecrets(text).ranges.some((range) => range.key?.closed === false);
}

/** True when `text` can be the next lines of a private key: a long run of base64, or the last line of any kind of key. */
export function privateKeyRest(text: string) {
  const visible = stripInvisible(text);
  return /[A-Za-z0-9+/=]{40}/.test(visible) || keyEnds.some(([, end]) => {
    end.lastIndex = 0;
    return end.test(visible);
  });
}

/** The only characters a hidden password of an address may hold on a card: none that a shell or a browser gives a meaning. */
const plainPassword = /^[A-Za-z0-9._~%+=:-]*$/;
/** The same for any other hidden key. With a dot or a slash it could be a host or a path, not only a key. */
const plainKey = /^[A-Za-z0-9_~+=-]*$/;

/**
 * Tells, for places in `text` asked in rising order, whether each one is where an address has its host: after the last
 * space there is `//` (or `\\`, or `http:`, `ws:` or `ftp:` with fewer slashes) and since then no `/`, `?` or `#`. Read once, forward.
 * Only the ASCII spaces end an address: a browser drops others, like U+FEFF, and goes on reading the same host.
 */
function hostReader(text: string) {
  let at = 0;
  let open = false;
  /** Where the last `http:`, `https:`, `ws:`, `wss:` or `ftp:` has its colon. */
  let scheme = -2;
  return (place: number) => {
    for (; at < place; at += 1) {
      const char = text[at] ?? '';
      const slashBefore = at > 0 && (text[at - 1] === '/' || text[at - 1] === '\\');
      if (/[ \t\n\v\f\r?#]/.test(char)) open = false;
      else if (char === ':' && /(?:https?|wss?|ftp)$/i.test(text.slice(Math.max(0, at - 5), at))) { open = true; scheme = at; }
      else if (char === '/') open = slashBefore || scheme === at - 1;
      // A shell reads one `\` as part of the host, so it opens a host but never ends one.
      else if (char === '\\') open ||= slashBefore;
    }
    return open;
  };
}

/** What makes a key the receiver, the host or the user of something: an @ in front of it, a colon or an @ behind it. */
const afterAt = /(?<=@\p{Default_Ignorable_Code_Point}*)/uy;
const beforeColonOrAt = /\p{Default_Ignorable_Code_Point}*[:@]/uy;
const standsAt = (pattern: RegExp, text: string, place: number) => {
  pattern.lastIndex = place;
  return pattern.test(text);
};

export interface CardText {
  text: string;
  /** How many places were masked. */
  count: number;
  /** False when a person could be misled by what is hidden: no card may be made with this text. */
  fits: boolean;
}

/**
 * Masks one text that a person reads before saying yes, and says whether a card may show it so. It may not when what is
 * hidden could change what the action does: a private key (its lines can be a command's), the server's own secrets, a
 * password or a key with a character that means something to a shell or a browser, or a key where the host or the
 * receiver of the action stands. `url`: the text is one address; a browser drops the control characters inside it.
 */
export function maskForCard(text: string, options: MaskOptions & { url?: boolean } = {}): CardText {
  if (text.length > maxScanChars) return { text: maskedText, count: 1, fits: false };
  let count = 0;
  let fits = true;
  let hostAt: ((place: number) => boolean) | undefined;
  const shown = maskString(text, exactOf(options), (code, piece) => {
    if (piece) count += 1;
    // A private key, also one inside another piece (told without a piece), or an exact value.
    if (!piece || code === 'pem' || isExact(code)) { fits = false; return; }
    const { from, to } = piece;
    const hidden = text.slice(from, to);
    if (code === 'url_password') {
      if (!plainPassword.test(hidden)) fits = false;
      return;
    }
    const key = code === 'bearer' || code === 'basic' ? hidden.replace(/^[A-Za-z]+[ \t]+/, '') : hidden;
    if (!plainKey.test(key)) fits = false;
    if (key.startsWith('-')) fits = false; // an option of the command, not a key
    hostAt ??= hostReader(text);
    if (hostAt(from)) fits = false;
    if (standsAt(afterAt, text, from)) fits = false;
    if (standsAt(beforeColonOrAt, text, to)) fits = false;
  });
  // eslint-disable-next-line no-control-regex -- exactly what a browser drops from an address, and the space.
  if (options.url && count > 0 && /[\x00-\x20\x7f-\x9f]/.test(text)) fits = false;
  return { text: shown, count, fits };
}

/** Does the text hold something maskSecrets would mask? For text a person sends: it is refused, never stored masked. */
export function holdsSecret(text: string, options: MaskOptions = {}) {
  return masked(maskSecrets(text, options).counts);
}

export const maxStreamHold = 4096;

/** Where a key may start that the text ends in the middle of: what looks like one, whether or not a rule matches yet. */
function openStart(text: string, exact: readonly string[]): number {
  let start = text.length;
  while (start > 0 && /[!-~]/.test(text[start - 1] ?? '')) start -= 1;
  const keyword = /[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+$|[Bb][Aa][Ss][Ii][Cc][ \t]+$|---- $/.exec(text.slice(Math.max(0, start - 64), start));
  if (keyword) start -= keyword[0].length;
  // Four dashes are also a line people draw: only one that goes on as an SSH2 key does, as far as it has come.
  for (const [first, next, last] of [['-----BEGIN', '', '-----END'], ['---- BEGIN', ' SSH2 ', '---- END']] as const) {
    const begin = text.lastIndexOf(first);
    const follows = begin + first.length;
    if (begin >= 0 && begin < start && next.startsWith(text.slice(follows, follows + next.length)) && !text.includes(last, begin)) start = begin;
  }
  start = Math.min(start, Math.max(0, text.length - exactHold(exact)));
  // Not inside an escape such as `\n` or `\u000a`: a key right after one is found only while the escape is whole.
  const cut = /\\(?:u[0-9A-Fa-f]{0,4}|x[0-9A-Fa-f]{0,2}|[nrt])?$/.exec(text.slice(Math.max(0, start - 6), start));
  return cut ? start - cut[0].length : start;
}

export function streamHoldStart(text: string, exact: readonly string[] = []): number {
  const { ranges, visible } = findSecrets(text, exact.map((value) => ({ code: 'server_secret' as const, value })));
  let start = Math.min(openStart(text, exact), visible.at(openStart(visible.text, exact)));
  // Nothing found may be cut by the hold: a whole exact value or a match (with a space inside, like 「Bearer x」 or a
  // secret with spaces) that starts before it and ends after it, or that reaches the end and may go on, is kept whole.
  for (let moved = true; moved;) {
    moved = false;
    for (const { matchFrom, matchTo } of ranges) {
      if (matchFrom < start && (start < matchTo || matchTo === text.length)) {
        start = matchFrom;
        moved = true;
      }
    }
  }
  // Never between the two halves of a character outside the BMP (an emoji): the half would be sent broken.
  const code = text.charCodeAt(start - 1);
  if (start > 0 && code >= 0xd800 && code <= 0xdbff) start -= 1;
  return start;
}

/** What to keep of the end of a private key that is too long to hold: enough to recognise its last line when it is cut. */
const keyTail = 64;

/**
 * What a stream keeps of `held` when it is longer than the hold: for a private key without its end yet, the marker of its
 * first line and its last characters, so that the lines that follow are still masked and the end is still found. '' for
 * anything else.
 */
export function longHoldTail(held: string): string {
  const open = findSecrets(held).ranges.find((range) => range.key?.closed === false);
  if (!open?.key) return '';
  return held.slice(open.from, open.key.markerEnd) + held.slice(Math.max(open.key.markerEnd, held.length - keyTail));
}

export function exactHold(exact: readonly string[]) {
  const longest = Math.max(0, ...exact.filter((value) => value.length >= minExactLength && /[^!-~]/.test(value))
    .map((value) => value.length));
  return longest === 0 ? 0 : Math.ceil(longest / 64) * 64;
}

// For handover-mask.ts, which decides on its own how far a private key is masked.
export { exactOf, keyEnds };

