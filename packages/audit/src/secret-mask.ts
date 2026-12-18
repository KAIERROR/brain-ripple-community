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

function maskString(text: string, exact: readonly { code: MaskRule; value: string }[], add: (code: MaskRule) => void) {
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
      add(code);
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
    add(code);
    from = end;
    pattern.lastIndex = end;
  }
  return from === 0 ? out : result + out.slice(from);
}

/**
 * Masks every string value in `value` (objects, arrays, nested), returning a copy and the rule codes it hit.
 * Exact values go first (longest first), then the shapes. Linear in the input: the rules have no nested
 * quantifiers, the JWT header is capped, a PEM block is closed with one search, and at most 1 MB is scanned.
 */
export function maskSecrets<T>(value: T, options: MaskOptions = {}): MaskResult<T> {
  const exact = [
    ...(options.bridgeToken ? [{ code: 'bridge_token' as const, value: options.bridgeToken }] : []),
    ...(options.serverSecrets ?? []).map(secret => ({ code: 'server_secret' as const, value: secret })),
  ].filter(entry => entry.value.length >= minExactLength).sort((left, right) => right.value.length - left.value.length);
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
