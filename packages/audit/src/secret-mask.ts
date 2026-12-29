// Copyright (c) 2026 貝爾科技有限公司
// masks keys and tokens in what an engine writes (Bridge events, the result, cloud steps) before it is
// stored. The shapes are credentials.ts's rule set (one list for the audit guard and for this; `sk` and `bearer`
// mask a narrower shape than the guard refuses) plus the local key; exact values (this request's Bridge token, the server's own secrets) are masked wherever they appear.
// Only string values are masked, one by one; keys and the object's shape stay as they are.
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
const pemRule = credentialRules.filter(rule => rule.code === 'pem');
const pemStart = credentialPattern(pemRule);
const pemEnd = /-----END [A-Z ]*PRIVATE KEY-----/g;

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

/** Where a masked piece lies: `text` with the exact values already masked, and the piece from `from` up to `to`. */
interface MaskedPiece { text: string; from: number; to: number }

function maskString(text: string, exact: readonly { code: MaskRule; value: string }[],
  add: (code: MaskRule, piece?: MaskedPiece) => void) {
  let out = text;
  for (const { code, value } of exact) {
    if (!out.includes(value)) continue;
    const parts = out.split(value);
    for (let index = 1; index < parts.length; index += 1) add(code);
    out = parts.join(maskedText);
  }
  const pattern = credentialPattern(maskRules, 'g');
  let result = '';
  let from = 0;
  for (let match = pattern.exec(out); match; match = pattern.exec(out)) {
    const code = matchedRule(match, maskRules);
    if (code === 'basic' && !basicCredential(match[0])) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    let end = match.index + match[0].length;
    if (code === 'url_password') {
      // Only the password: scheme://user: and @host stay readable.
      const colon = match[0].indexOf(':', match[0].indexOf('://') + 3);
      result += out.slice(from, match.index + colon + 1) + maskedText + '@';
      add(code, { text: out, from: match.index + colon + 1, to: end - 1 });
      from = end;
      pattern.lastIndex = end;
      continue;
    }
    if (code === 'pem') {
      // The key follows its header: mask through the END line, or to the end when there is none.
      pemEnd.lastIndex = end;
      const close = pemEnd.exec(out);
      end = close ? close.index + close[0].length : out.length;
    } else {
      while (end < out.length && tokenChar.test(out[end] ?? '')) end += 1;
    }
    result += out.slice(from, match.index) + maskedText;
    add(code, { text: out, from: match.index, to: end });
    from = end;
    pattern.lastIndex = end;
  }
  return from === 0 ? out : result + out.slice(from);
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
 * Exact values go first (longest first), then the shapes. Linear in the input: the rules have no nested
 * quantifiers, the JWT header is capped, a PEM block is closed with one search, and at most 1 MB is scanned.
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

/** True when a private key begins in `text` and does not end there: its other lines may lie in the next text. */
export function privateKeyOpen(text: string) {
  let last = -1;
  for (const start of text.matchAll(credentialPattern(pemRule, 'g'))) last = start.index + start[0].length;
  if (last < 0) return false;
  pemEnd.lastIndex = last;
  return !pemEnd.test(text);
}

/** True when `text` can be the next lines of a private key: a long run of base64, or the key's last line. */
export function privateKeyRest(text: string) {
  pemEnd.lastIndex = 0;
  return /[A-Za-z0-9+/=]{40}/.test(text) || pemEnd.test(text);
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
  let fits = !pemStart.test(text);
  let hostAt: ((place: number) => boolean) | undefined;
  const shown = maskString(text, exactOf(options), (code, piece) => {
    count += 1;
    if (!piece) { fits = false; return; } // an exact value
    const { text: whole, from, to } = piece;
    const hidden = whole.slice(from, to);
    if (code === 'url_password') {
      if (!plainPassword.test(hidden)) fits = false;
      return;
    }
    if (code === 'pem') return; // looked for above, also where another key swallowed its first line
    const key = code === 'bearer' || code === 'basic' ? hidden.replace(/^[A-Za-z]+[ \t]+/, '') : hidden;
    if (!plainKey.test(key)) fits = false;
    if (key.startsWith('-')) fits = false; // an option of the command, not a key
    hostAt ??= hostReader(whole);
    if (hostAt(from)) fits = false;
    if (whole[from - 1] === '@') fits = false;
    if (whole[to] === ':' || whole[to] === '@') fits = false;
  });
  // eslint-disable-next-line no-control-regex -- exactly what a browser drops from an address, and the space.
  if (options.url && count > 0 && /[\x00-\x20\x7f-\x9f]/.test(text)) fits = false;
  return { text: shown, count, fits };
}

export const maxStreamHold = 4096;

export function streamHoldStart(text: string, exact: readonly string[] = []): number {
  let start = text.length;
  while (start > 0 && /[!-~]/.test(text[start - 1] ?? '')) start -= 1;
  const keyword = /[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+$|[Bb][Aa][Ss][Ii][Cc][ \t]+$/.exec(text.slice(Math.max(0, start - 64), start));
  if (keyword) start -= keyword[0].length;
  const begin = text.lastIndexOf('-----BEGIN');
  if (begin >= 0 && begin < start && !text.includes('-----END', begin)) start = begin;
  start = Math.min(start, Math.max(0, text.length - exactHold(exact)));
  // Nothing found may be cut by the hold: a whole exact value or a match (with a space inside, like 「Bearer x」 or a
  // secret with spaces) that starts before it and ends after it, or that reaches the end and may go on, is kept whole.
  const spans = secretSpans(text, exact);
  for (let moved = true; moved;) {
    moved = false;
    for (const [from, to] of spans) {
      if (from < start && (start < to || to === text.length)) {
        start = from;
        moved = true;
      }
    }
  }
  // Never between the two halves of a character outside the BMP (an emoji): the half would be sent broken.
  const code = text.charCodeAt(start - 1);
  if (start > 0 && code >= 0xd800 && code <= 0xdbff) start -= 1;
  return start;
}

export function exactHold(exact: readonly string[]) {
  const longest = Math.max(0, ...exact.filter((value) => value.length >= minExactLength && /[^!-~]/.test(value))
    .map((value) => value.length));
  return longest === 0 ? 0 : Math.ceil(longest / 64) * 64;
}

/** Where the exact values and the rules' matches (widened as maskString widens them) lie in `text`. */
function secretSpans(text: string, exact: readonly string[]): [number, number][] {
  const spans: [number, number][] = [];
  for (const value of exact) {
    if (value.length < minExactLength) continue;
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) spans.push([at, at + value.length]);
  }
  const pattern = credentialPattern(maskRules, 'g');
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (matchedRule(match, maskRules) === 'basic' && !basicCredential(match[0])) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    let end = match.index + match[0].length;
    if (matchedRule(match, maskRules) === 'pem') {
      pemEnd.lastIndex = end;
      const close = pemEnd.exec(text);
      end = close ? close.index + close[0].length : text.length;
    } else {
      while (end < text.length && tokenChar.test(text[end] ?? '')) end += 1;
    }
    spans.push([match.index, end]);
    pattern.lastIndex = end;
  }
  return spans;
}

