// Text that looks like an API key, a token or a password in an address. The boxes that talk to an Agent refuse it: what
// is typed there is kept in the conversation and goes to a model. The shapes are the ones the server masks
// (packages/audit secret-mask.ts); scripts/key-shapes.test.mjs fails when the two lists differ.
export const keyShapes: readonly string[] = [
  String.raw`(?<![A-Za-z0-9_-])sk-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}`,
  String.raw`eyJ(?:(?!eyJ)[A-Za-z0-9_-])+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`,
  String.raw`[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+(?=[A-Za-z0-9._~+/-]*[0-9])[A-Za-z0-9._~+/-]{16,}`,
  String.raw`[Bb][Aa][Ss][Ii][Cc][ \t]+(?=[A-Za-z0-9+/][a-z]*[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}`,
  String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}`,
  String.raw`gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}`,
  String.raw`glpat-[A-Za-z0-9_-]{20,}`,
  String.raw`\bhf_[A-Za-z0-9]{30,}`,
  String.raw`\bnpm_[A-Za-z0-9]{36,}`,
  String.raw`\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{24,}`,
  String.raw`xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}`,
  String.raw`\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}`,
  String.raw`-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----`,
  String.raw`ya29\.[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35}|GOCSPX-[A-Za-z0-9_-]{20,}`,
  String.raw`(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}://[^\s:/@]{1,256}:[^\s@/]{8,}@`,
  String.raw`lk_[0-9a-f]{32}`,
];
const keyLike = new RegExp(keyShapes.map(shape => `(?:${shape})`).join('|'));

export const looksLikeKey = (text: string) => keyLike.test(text);
export const keyPastedText = '這段文字像是金鑰或密碼，沒有貼上。不要把金鑰放進對話：對話會留下紀錄，也會送給 AI。';
export const keyNotSentText = '這段文字裡有像金鑰或密碼的字，沒有送出。請先刪掉那一段。';
