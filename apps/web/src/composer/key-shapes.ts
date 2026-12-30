import { stripInvisible } from '@brain-ripple/contracts/sidebar';

// Text that looks like an API key, a token or a password in an address. The boxes that talk to an Agent refuse it: what
// is typed there is kept in the conversation and goes to a model. The shapes are the ones the server masks
// (packages/audit secret-mask.ts); scripts/key-shapes.test.mjs fails when the two lists differ.
export const keyShapes: readonly string[] = [
  String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))sk-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}`,
  String.raw`eyJ(?:(?!eyJ)[A-Za-z0-9_-])+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`,
  String.raw`[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+(?=[A-Za-z0-9._~+/-]*[0-9])[A-Za-z0-9._~+/-]{16,}`,
  String.raw`[Bb][Aa][Ss][Ii][Cc][ \t]+(?=[A-Za-z0-9+/][a-z]*[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}`,
  String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}`,
  String.raw`gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}`,
  String.raw`glpat-[A-Za-z0-9_-]{20,}`,
  String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))hf_[A-Za-z0-9]{30,}`,
  String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))npm_[A-Za-z0-9]{36,}`,
  String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))whsec_[A-Za-z0-9]{24,}`,
  String.raw`xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}`,
  String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}`,
  String.raw`-----BEGIN (?:(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|---- BEGIN SSH2 (?:ENCRYPTED )?PRIVATE KEY ----|PuTTY-User-Key-File-[0-9]{1,2}:`,
  String.raw`ya29\.[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35}|GOCSPX-[A-Za-z0-9_-]{20,}`,
  String.raw`(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}://[^\s:/@]{1,256}:[^\s@/]{8,}@`,
  String.raw`lk_[0-9a-f]{32}`,
];
// One group per shape, so a match tells which shape it was. None of the shapes has a group of its own.
const keyLike = new RegExp(keyShapes.map(shape => `(${shape})`).join('|'), 'g');
const basicGroup = keyShapes.findIndex(shape => shape.startsWith('[Bb][Aa][Ss][Ii][Cc]')) + 1;

/**
 * The server's second look at a 「Basic」 match (packages/audit secret-mask.ts basicCredential): it counts only when the
 * token decodes to 「user:password」, so 「Basic JavaScript」 is a sentence. scripts/key-shapes.test.mjs fails when the
 * two answer differently.
 */
export function basicCredential(match: string) {
  const token = match.replace(/^[Bb][Aa][Ss][Ii][Cc][ \t]+/, '').replace(/=+$/, '');
  if (token.length % 4 === 1) return false;
  let decoded: string;
  try {
    const bytes = Uint8Array.from(atob(token + '='.repeat((4 - (token.length % 4)) % 4)), char => char.charCodeAt(0));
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

/** Every match is looked at: a sentence with 「Basic」 in it does not let a key later in the text through. */
function holdsKey(text: string) {
  keyLike.lastIndex = 0;
  for (let match = keyLike.exec(text); match; match = keyLike.exec(text)) {
    if (basicGroup === 0 || match[basicGroup] === undefined || basicCredential(match[0])) return true;
    keyLike.lastIndex = match.index + 1;
  }
  return false;
}

/** The text as it is, and as it reads without the characters nobody sees: a key in either is a key, as on the server. */
export function looksLikeKey(text: string) {
  return holdsKey(text) || holdsKey(stripInvisible(text));
}
export const keyPastedText = '這段文字像是金鑰或密碼，沒有貼上。不要把金鑰放進對話：對話會留下紀錄，也會送給 AI。';
export const keyNotSentText = '這段文字裡有像金鑰或密碼的字，沒有送出。請先刪掉那一段。';
