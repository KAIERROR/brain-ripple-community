declare const crypto: { subtle: { digest(name: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer> } };
declare const TextEncoder: new () => { encode(text: string): Uint8Array };
declare const URL: new (text: string) => { protocol: string; hostname: string; port: string; pathname: string };

export type McpServerSpec =
  | { transport: 'stdio'; argv: readonly string[] }
  | { transport: 'http' | 'sse'; url: string };
export type McpTransport = McpServerSpec['transport'];

async function sha256(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// ---- Canonical JSON ----------------------------------------------------------
// An MCP server writes the schemas: a very deep one is refused instead of filling the stack.
const maxDepth = 64;

/** JSON with sorted keys and no white space. Throws on anything JSON cannot hold, and past 64 levels. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > maxDepth) throw new Error('JSON nested too deep');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item, depth + 1)).join(',') + ']';
  if (typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item, depth + 1)).join(',') + '}';
  }
  throw new Error('not a JSON value');
}

// ---- Masking -----------------------------------------------------------------
// A key that is left in is shown and stored; two servers masked into the same text count as one server. So both too
// little and too much masking does harm. Masking a masked text again changes nothing (the server checks that way).
const plainMask = '[secret]';
/**
 * 20 characters or more: a label that keeps two keys apart. Shorter, or chosen by a person: no label, because an
 * unsalted hash of a weak password can be guessed.
 */
const mask = async (value: string) => (value.length < 20 ? plainMask : '[secret:' + (await sha256(value)).slice(0, 12) + ']');
const labels = /\[secret(?::[0-9a-f]{12})?\]/g;

// Key shapes. Group 1 is kept, the rest is the key. At least every rule of packages/audit/src/credentials.ts
// (scripts/mcp-secret-shapes.test.mjs holds the two lists together); its url_password rule is maskUrl below.
const keyShapes = [
  /()(?:-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|---- BEGIN SSH2 (?:ENCRYPTED )?PRIVATE KEY ----|PuTTY-User-Key-File-[0-9]{1,2}:)[\s\S]*/g,
  // As long as the audit rules ask, wherever it stands.
  /()(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{22,}|glpat-[\w-]{20,}|xox[a-z]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ(?:(?!eyJ)[\w-])+\.[\w-]+\.[\w-]+|ya29\.[\w-]{20,}|AIza[\w-]{35}|GOCSPX-[\w-]{20,})/g,
  /()\b(?:hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36,}|SG\.[\w-]{22}\.[\w-]{43})/g,
  // The same length after a line break or a character written as an escape, which ends in a letter or a digit.
  /()(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}))(?:ntn_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36,}|SG\.[\w-]{22}\.[\w-]{43}|sk-(?=[\w-]*[0-9])[\w-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})[\w.~+-]*/g,
  // A start that only a key has, at the start of a word, whatever its length.
  /()(?<![A-Za-z0-9])(?:ntn_|gh[pousr]_|github_pat_|glpat-|sk-|[sr]k_(?:live|test)_|whsec_|xox[a-z]-|xapp-|AKIA|AIza|eyJ|ya29\.|GOCSPX-)[\w.~+-]+/gi,
];
const bearerValue = {
  plain: /(bearer[ \t]+(?!--)["'`]?)(?!\[secret(?::[0-9a-f]{12})?\](?:[\s"'`]|$))[^\s"'`]+/gi,
  shell: /(bearer[ \t]+(?!--)["'`]?)(?!\[secret(?::[0-9a-f]{12})?\](?:[\s"'`;&|<>()\\]|$))(?:\\[^\s"'`]|[^\s"'`;&|<>()\\])+/gi,
};
// "Basic " holds user:password, which a person may have chosen: never a label.
const basicValue = /(basic[ \t]+)(?=[A-Za-z0-9+/][a-z]*[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}/gi;

async function maskShapes(text: string, reading: keyof typeof bearerValue = 'plain') {
  let masked = text.replace(basicValue, (_all, kept: string) => kept + plainMask);
  for (const shape of [bearerValue[reading], ...keyShapes]) {
    let done = '';
    let from = 0;
    for (const match of masked.matchAll(shape)) {
      const kept = match[1] ?? '';
      done += masked.slice(from, match.index) + kept + await mask(match[0].slice(kept.length));
      from = match.index + match[0].length;
    }
    masked = done + masked.slice(from);
  }
  return masked;
}

const secretWord = /^(?:pat|auth|authorization|credentials?|key|cookies?|j?sessionid|\w*(?:token|secret|password|passwd|passphrase|pwd|(?:api|private|secret|access|signing|client|master)key))$/;
function isSecretName(name: string) {
  // The end is enough, and keeps a very long name cheap. A label already in place is not a word of the name.
  const words = name.slice(-64).replace(/\[secret[^\]]*\]/g, ' x ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/).map(word => word.replace(/\d+$/, '')).filter(Boolean);
  const tail = words.slice(-2).map(word => word.toLowerCase());
  return secretWord.test(tail.at(-1) ?? '') || secretWord.test(tail.join(''));
}

// 32 characters or more is a pass code (UUID, 32 hex digits, a webhook token) unless it reads as plain words:
// lower-case words of at most 20 letters joined by - _ or a dot. Masking a harmless name costs only readability.
const plainWords = /^[a-z]{1,20}(?:[-_.][a-z]{1,20})+$/;
// A key masked right after a line break or a character written as an escape: what stands before it in the segment goes too.
const labelAfterEscape = /\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})\[secret(?::[0-9a-f]{12})?\]/;

async function maskSegment(segment: string) {
  let text = segment;
  try {
    text = decodeURIComponent(segment);
  } catch { /* not valid percent-encoding: judged as written */ }
  const unmasked = text.replace(labels, '');
  const secret = (unmasked.length >= 32 && !plainWords.test(unmasked)) || labelAfterEscape.test(text) || await maskShapes(text) !== text;
  if (secret) return mask(segment);
  // Path parameters: /mcp;token=…
  return segment.replace(/([^;=]+)=([^;]+)/g, (all, name: string) => (isSecretName(name) ? name + '=' + plainMask : all));
}
async function maskPath(path: string) {
  const lead = /^;*/.exec(path)?.[0] ?? ''; // jdbc:sqlserver://host;password=…
  return lead + (await Promise.all(path.slice(lead.length).split('/').map(maskSegment))).join('/');
}

const urlStart = /^[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\//;
// Schemes a browser parses itself (WHATWG "special"): there the authority ends at the first / ? or #.
const webScheme = /^(?:[a-z0-9.-]+\+)?(?:https?|wss?|ftp):\/\/$/i;
// Ends at a space, a double quote or a closing single quote.
const urlInText = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/(?:[^\s"']|'(?![\s,;}\])]|$))*/g;
/** host, host:port, [::1]:port, or several of them with commas (database URLs). */
const hostList = /^(?:(?:\[[^\]]*\]|[^:,[\]])*(?::\d*)?(?:,|$))*$/;
const isHosts = (text: string) => hostList.test(text)
  && text.split(',').every(host => Number(/:(\d*)$/.exec(host)?.[1] ?? 0) <= 65535);
const settingsScheme = /^sqlserver:\/\/$/i;

/** A URL of any scheme inside an argument: no user:password, no query values; everything else as it was written. */
async function maskUrl(url: string) {
  const start = urlStart.exec(url)?.[0] ?? '';
  let rest = url.slice(start.length);
  const end = rest.search(/[/?#;]/);
  let host = end < 0 ? rest : rest.slice(0, end);
  const beforePath = rest.split('/', 1)[0] ?? '';
  // Not in sqlserver://host;user=a@b.test;password=…, where ; starts the settings and @ is in one of them.
  const userinfo = beforePath.slice(0, Math.max(beforePath.lastIndexOf('@'), 0));
  if (!webScheme.test(start) && beforePath.includes('@') && !(settingsScheme.test(start) && /;[\w ]+=/.test(userinfo))) {
    host = beforePath;
  }
  if (host.includes('@')) rest = rest.slice(host.lastIndexOf('@') + 1);
  // "user:pa/ss@host": the password holds one of / ? # ; as it is, so what looks like the host is not one.
  else if (!isHosts(host)) rest = rest.includes('@') ? rest.slice(rest.lastIndexOf('@') + 1) : plainMask + rest.slice(host.length);
  const [, authority = '', path = '', query, fragment] = /^([^/?#;]*)([^?#]*)(?:\?([^#]*))?(?:#([\s\S]*))?$/.exec(rest) ?? [];
  // Key shapes in the host were masked over the whole text before (maskText is the only caller).
  host = isHosts(authority) ? authority : plainMask;
  let masked = start + host + await maskPath(path);
  if (query !== undefined) {
    masked += '?' + (await Promise.all(query.split('&').map(async item => {
      const at = item.indexOf('=');
      return at < 0 ? maskSegment(item) : await maskSegment(item.slice(0, at)) + '=' + plainMask;
    }))).join('&');
  }
  // Kept: in git+https://…#branch it decides which program runs.
  if (fragment !== undefined) {
    masked += '#' + (await Promise.all(fragment.split('&').map(async item => {
      const at = item.indexOf('=');
      if (at < 0) return maskPath(item);
      const name = item.slice(0, at);
      return await maskPath(name) + '=' + (isSecretName(name) ? plainMask : await maskPath(item.slice(at + 1)));
    }))).join('&');
  }
  return masked;
}

const headerFlag = /^(?:-H|--?headers?)$/;
/** "Name: value" keeps the name only. Which header it is does not matter: any of them can carry a key. */
async function maskHeader(text: string) {
  const name = /^[\w-]{1,64}\s*[:=]\s*/.exec(text)?.[0];
  return name === undefined || await maskShapes(name) !== name ? plainMask : name + plainMask;
}

const tokenLike = /^(?!-)[\w.~+-]{32,}={0,2}$/;
const isToken = (text: string) => tokenLike.test(text) && !plainWords.test(text.toLowerCase());

const jsonTokens = /"(?:[^"\\]|\\[\s\S])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
/**
 * An object or a list written as JSON, as in --config {"apiKey":"…"}, with its strings and numbers tagged as above;
 * undefined for anything else.
 */
function jsonOf(text: string): object | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    const value: unknown = JSON.parse(text.replace(jsonTokens, token => (token.startsWith('"') ? '"s' + token.slice(1) : '"n' + token + '"')));
    return value !== null && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}
/**
 * Inside JSON, a name says what its value is, as in name=value: every string and number under a key name is masked,
 * also in a list or an object below it. true, false and null stay: they say how, not with what.
 */
/** sh: the words of a command sh, bash, zsh… runs; pwsh: of one pwsh runs; null: of anything else (cmd too). */
type Shell = 'sh' | 'pwsh' | null;
function maskAroundRuns(text: string, shell: Shell) {
  if (shell === null) return plainMask;
  const spans: [number, number][] = [];
  const dollar = text.indexOf('$(');
  if (dollar >= 0) {
    const close = text.lastIndexOf(')');
    if (close <= dollar + 1) return plainMask;
    spans.push([dollar, close]);
  }
  const tick = shell === 'sh' ? text.indexOf('`') : -1;
  if (tick >= 0) {
    if (text.split('`').length % 2 === 0) return plainMask;
    spans.push([tick, text.lastIndexOf('`')]);
  }
  if (spans.length === 0) return plainMask;
  const from = Math.min(...spans.map(([start]) => start));
  const to = Math.max(...spans.map(([, end]) => end));
  return (from > 0 ? plainMask : '') + text.slice(from, to + 1) + (to + 1 < text.length ? plainMask : '');
}

async function maskJson(value: unknown, secret: boolean, shell: Shell, depth = 0): Promise<string> {
  if (depth > 32) return JSON.stringify(plainMask);
  if (secret && typeof value === 'string') return JSON.stringify(value.startsWith('n') ? plainMask : maskAroundRuns(value.slice(1), shell));
  // A number is written back with the digits it was given.
  if (typeof value === 'string') return value.startsWith('n') ? value.slice(1) : JSON.stringify(await maskText(value.slice(1), shell));
  if (Array.isArray(value)) return '[' + (await Promise.all(value.map(item => maskJson(item, secret, shell, depth + 1)))).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  // A key used as a name is masked too. Two names masked alike are one name, the last value kept, as JSON.parse
  // does (so masking again changes nothing); a name such as __proto__ stays a name.
  const items = new Map<string, string>();
  for (const [tagged, item] of Object.entries(value)) {
    const name = tagged.slice(1);
    items.set(JSON.stringify(await maskShapes(name)), await maskJson(item, secret || isSecretName(name), shell, depth + 1));
  }
  return '{' + [...items].map(([name, item]) => name + ':' + item).join(',') + '}';
}

/**
 * One argument: name=value (also nested, as in --env=DB_PASSWORD=…), JSON, URLs and key shapes. `shell`: the argument
 * is a word of a command that sh, bash or pwsh runs, where $(…) and `…` run commands.
 */
async function maskText(text: string, shell: Shell = null) {
  let masked = '';
  const json = jsonOf(text);
  if (json !== undefined) return maskJson(json, false, shell);
  let rest = await maskShapes(text);
  for (;;) {
    const value = jsonOf(rest);
    if (value !== undefined) return masked + await maskJson(value, false, shell);
    if (isToken(rest)) return masked + await mask(rest);
    if (urlStart.test(rest)) return masked + await maskUrl(rest);
    const at = rest.indexOf('=');
    const name = rest.slice(0, Math.max(at, 0));
    if (at < 0 || name.includes('://')) break;
    masked += name + '=';
    rest = rest.slice(at + 1);
    if (headerFlag.test(name)) return masked + await maskHeader(rest);
    if (isSecretName(name)) return masked + plainMask;
  }
  let from = 0;
  for (const match of rest.matchAll(urlInText)) {
    masked += rest.slice(from, match.index) + await maskUrl(match[0]);
    from = match.index + match[0].length;
  }
  return masked + rest.slice(from);
}

const commandFlag = /^(?:-[a-z]*c|\/[ckr]|-co(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)$/i;
const dialects = {
  sh: {
    parts: /#[^\n]*|(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\s;&|()<>`"'\\])+|[\s;&|()<>`]+|["'\\]/g,
    lone: /^["'\\]$/, space: /^[\s;&|()<>`]/, quoted: /^"([^"\\]*)"$|^'([^']*)'$/,
    json: /^"((?:\\[\s\S]|[^"\\])*)"$/, unescape: /\\([$`"\\])/g, escape: (text: string) => text.replace(/[$`"\\]/g, '\\$&'),
  },
  pwsh: {
    parts: /#[^\n]*|(?:`[\s\S]|"(?:`[\s\S]|""|[^"`])*"|'(?:''|[^'])*'|[^\s;&|()<>`"'])+|[\s;&|()<>]+|["'`]/g,
    lone: /^["'`]$/, space: /^[\s;&|()<>]/, quoted: /^"([^"`]*)"$|^'((?:''|[^'])*)'$/,
    json: /^"((?:`[\s\S]|""|[^"`])*)"$/, unescape: /`([$`"])|"(")/g, escape: (text: string) => text.replace(/[$`"]/g, '`$&'),
  },
  cmd: {
    parts: /(?:"[^"]*"|[^\s;&|()<>`"])+|[\s;&|()<>`]+|"/g,
    lone: /^"$/, space: /^[\s;&|()<>`]/, quoted: /^"([^"]*)"$/, json: null, unescape: null, escape: null,
  },
} as const;
async function maskCutUrls(text: string) {
  let shown = '';
  let from = 0;
  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s"'`)]+/g)) {
    if (!/[@?#]/.test(match[0]) || !/[;&|(<>]/.test(match[0])) continue;
    shown += text.slice(from, match.index) + await maskText(match[0]);
    from = match.index + match[0].length;
  }
  return shown + text.slice(from);
}
// "…"}, as in a line of JSON: the quotes and what closes the line stay (not ]: a mask ends with one).
function maskPairValue(value: string, shell: Shell) {
  const [, body = '', tail = ''] = /^(.*?)([,}]*)$/s.exec(value) ?? [];
  const quoted = /^"([^"\\]*)"$/.exec(body);
  return (quoted ? '"' + maskAroundRuns(quoted[1] ?? '', shell) + '"' : maskAroundRuns(body, shell)) + tail;
}
const escapedSign: Record<string, string> = { '$': '\uE000', '`': '\uE001' };
const signOf: Record<string, string> = { '\uE000': '$', '\uE001': '`' };
async function maskCommand(text: string, shell: 'sh' | 'pwsh' | 'cmd') {
  const dialect = dialects[shell];
  const parts = (await maskCutUrls(await maskShapes(text, 'shell'))).match(dialect.parts) ?? [];
  if (parts.some(part => dialect.lone.test(part))) return null;
  if (shell === 'sh' && parts.filter(part => dialect.space.test(part)).join('').split('`').length % 2 === 0) return null;
  const kinds = parts.map(part => (shell !== 'cmd' && part.startsWith('#') ? 'comment' : dialect.space.test(part) ? 'space' : 'word'));
  const words: { text: string, shell: Shell, quote: string, json: boolean }[] = [];
  const wordParts: number[] = [];
  for (const [index, part] of parts.entries()) {
    if (kinds[index] !== 'word') continue;
    wordParts.push(index);
    const bare = shell === 'sh' && part.includes('\\') && /^(?:\\[\s\S]|[^"'\\])+$/.test(part);
    const inner = bare ? part : dialect.json?.exec(part)?.[1];
    const marks = inner !== undefined && !/[\uE000\uE001]/.test(inner);
    const escapes = bare ? /\\([\s\S])/g : dialect.unescape;
    const read = inner === undefined || escapes === null ? undefined
      : inner.replace(escapes, (_all, sign?: string, quote?: string) => (sign && marks ? escapedSign[sign] ?? sign : sign ?? quote ?? ''));
    const quoted = dialect.quoted.exec(part);
    if (read !== undefined && jsonOf(read) !== undefined) words.push({ text: read, shell: shell === 'cmd' ? null : shell, quote: '"', json: true });
    // A word in quotes is masked without them. Nothing in '…' runs, and cmd has no $(…) or `…` at all.
    else if (quoted) {
      const single = part.startsWith("'");
      words.push({ text: quoted[1] ?? quoted[2] ?? '', shell: single || shell === 'cmd' ? null : shell, quote: single ? "'" : '"', json: false });
    } else words.push({ text: part, shell: shell === 'cmd' ? null : shell, quote: '', json: false });
  }
  const masked = await maskArgv(words.map(word => word.text), words.map(word => word.shell));
  for (const [at, word] of words.entries()) {
    const index = wordParts[at] ?? -1;
    if (word.quote !== '' || word.text !== parts[index]) continue;
    const pair = /^([{[,]*)("[^"\\]*"):(.*)$/s.exec(word.text);
    if (!pair || !isSecretName((pair[2] ?? '').replace(/"/g, ''))) continue;
    const value = pair[3] ?? '';
    if (value !== '') masked[at] = (pair[1] ?? '') + (pair[2] ?? '') + ':' + maskPairValue(value, word.shell);
    else if (/^[ \t]+$/.test(parts.slice(index + 1, wordParts[at + 1] ?? index + 1).join(''))) {
      const next = words[at + 1];
      if (next) masked[at + 1] = next.quote === '' ? maskPairValue(next.text, next.shell) : maskAroundRuns(next.text, next.shell);
    }
  }
  let word = 0;
  const shown = parts.map(async (part, index) => {
    if (kinds[index] === 'comment') return maskText(part);
    if (kinds[index] !== 'word') return part;
    const { quote, json } = words[word] ?? { quote: '', json: false };
    const text = masked[word++] ?? '';
    if (json && dialect.escape) return quote + dialect.escape(text.replace(/[\uE000\uE001]/g, mark => signOf[mark] ?? mark)) + quote;
    return quote + text + quote;
  });
  return (await Promise.all(shown)).join('');
}

const mysqlTools = /^(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)(?:\.exe)?$/i;
const shellTools = /^(?:sh|bash|zsh|dash|ksh|mksh|ash|csh|tcsh|fish|pwsh|powershell|cmd)(?:\.exe)?$/i;
const programOf = (argument: string) => argument.split(/[\\/]/).at(-1) ?? '';
const shellOf = (program: string) => (/^cmd(?:\.exe)?$/i.test(program) ? 'cmd' : /^(?:pwsh|powershell)(?:\.exe)?$/i.test(program) ? 'pwsh' : 'sh');

/** The command and its arguments with every key masked. `inShell`: they are the words of a command a shell runs. */
export async function maskArgv(argv: readonly string[], inShell: Shell | readonly Shell[] = null): Promise<string[]> {
  const shellAt = (index: number): Shell => (typeof inShell === 'string' || inShell === null ? inShell : inShell[index] ?? null);
  const masked: string[] = [];
  let next: 'value' | 'mysqlValue' | 'header' | 'command' | 'cmd' | null = null;
  let mysql = false;
  let mysqlMaybeValue = false;
  let shell: 'sh' | 'pwsh' | 'cmd' | null = null;
  let rest: 'sh' | 'pwsh' | 'cmd' | null = null;
  let restDone = false;
  let positional: Shell = null;
  let cmdQuotes: boolean | null = null;
  let previous = '';
  for (const [index, argument] of argv.entries()) {
    let shown: string;
    if (next === 'value') shown = plainMask;
    else if (next === 'mysqlValue') shown = mysqlMaybeValue && /^\d+$/.test(argument) ? argument : plainMask;
    else if (mysql && /^-p./.test(argument)) shown = mysqlMaybeValue && /^-p\d+$/.test(argument) ? argument : '-p' + plainMask;
    else if (next === 'header') shown = await maskHeader(argument);
    // curl's short form in one piece: -HX-Key:…
    else if (/^-H[\w-]+:/.test(argument)) shown = '-H' + await maskHeader(argument.slice(2));
    else if (rest !== null) {
      // A command sh or pwsh cannot read (a quote not closed) runs nothing: masked whole. cmd runs it anyway.
      if (rest === 'cmd' && cmdQuotes === true && /[ \t]/.test(argument) && !argument.includes('"')) shown = await maskText(argument);
      else shown = await maskCommand(argument, rest) ?? (rest === 'cmd' ? await maskText(argument) : plainMask);
      if (rest === 'cmd' && cmdQuotes === null) cmdQuotes = !/[ \t"]/.test(argument);
      if (rest === 'sh' && argument !== '--') [rest, restDone, positional] = [null, true, 'sh'];
    }
    else if ((next === 'command' || next === 'cmd') && (jsonOf(argument) === undefined || /[\r\n]/.test(argument))) {
      shown = await maskCommand(argument, next === 'cmd' ? 'cmd' : 'sh') ?? await maskText(argument);
    } else shown = await maskText(argument, positional ?? shellAt(index));
    masked.push(shown);
    // After a masked value its own text counts: in "--auth --token x" the x is a key too.
    const flag: string = next === 'value' || next === 'mysqlValue' ? argument : shown;
    if (headerFlag.test(flag)) next = 'header';
    else if (commandFlag.test(flag)) next = flag.startsWith('/') ? 'cmd' : 'command';
    else if (mysql && flag === '-p') next = 'mysqlValue';
    else next = /^(?!--no-)--?[^\s=:/]+$/.test(flag) && isSecretName(flag) ? 'value' : null;
    if (!mysql && mysqlTools.test(programOf(argument))) {
      mysql = true;
      mysqlMaybeValue = /^--[^=]+$/.test(previous);
    }
    if (shell !== null && rest === null && !restDone && (next === 'command' || next === 'cmd')) rest = shell;
    if (shell === null && shellTools.test(programOf(argument))) shell = shellOf(programOf(argument));
    previous = argument;
  }
  return masked;
}

// ---- Code written in the command ---------------------------------------------
// A command that holds its own program (python -c "…") is not accepted: the program is to be a file. Only the flag is
// looked for. What stands after it is not read, so it does not matter what it says.
interface Runner {
  /** In lower case, but for R: a lone r is no program. */
  names: readonly string[];
  /** The letters that take code. They may stand behind other letters and in front of the code: -Ic, -0777pe, -ea(). */
  code: string;
  /** The letters whose value is the rest of the word, so no flag follows them. A letter nobody listed takes none. */
  value: string;
  /** The letters whose value is the next character, whichever it is. */
  one: string;
  /** Read as whole words: these programs do not join short flags. */
  words: readonly string[];
  long: readonly string[];
  /** Whether -m names a module, whose own flags follow it. */
  modules: boolean;
}
const runner = (names: readonly string[], rest: Partial<Runner>): Runner =>
  ({ names, code: '', value: '', one: '', words: [], long: [], modules: false, ...rest });
const runners: readonly Runner[] = [
  runner(['python', 'pythonw', 'py', 'pypy'], { code: 'c', value: 'WXm', modules: true }),
  runner(['ipython'], { code: 'c', value: 'WXm', long: ['--c'], modules: true }),
  runner(['bun'], { code: 'ep', value: 'rFdlc', long: ['--eval', '--print'] }),
  runner(['tsx', 'ts-node'], { code: 'ep', long: ['--eval', '--print'] }),
  runner(['ruby'], { code: 'e', value: 'CEFIrxXi', one: 'K' }),
  runner(['perl'], { code: 'eE', value: 'CDFIMmVxi' }),
  runner(['osascript'], { code: 'e', value: 'ls' }),
  runner(['lua', 'luajit'], { code: 'e', value: 'ljO' }),
  runner(['php'], { code: 'rRBE', value: 'cdfFSt', long: ['--run', '--process-code', '--process-begin', '--process-end'] }),
  runner(['node', 'nodejs'], { words: ['-e', '-p', '-pe'], long: ['--eval', '--print'] }),
  runner(['rscript', 'R'], { words: ['-e'] }),
  runner(['deno'], { words: ['eval'], long: ['--eval'] }),
];

/** The program a word names: /usr/bin/python3.12, python.exe, node:20, tsx@4 and --entrypoint=python name one too. */
function runnerOf(word: string) {
  const file = programOf(word.slice(word.lastIndexOf('=') + 1)).split(/[@:]/)[0] ?? '';
  const name = /^([a-z-]+)(?:\d+(?:\.\d+)*t?)?(?:\.exe)?$/i.exec(file)?.[1] ?? '';
  return runners.find(({ names }) => names.includes(name === 'R' ? name : name.toLowerCase()));
}

/** Whether `text`, from a flag on, has a letter that takes code before one that takes the rest of the word. */
function hasCodeLetter(text: string, { code, value, one }: Runner) {
  for (let at = 1; at < text.length; at++) {
    const letter = text.charAt(at);
    if (code.includes(letter)) return true;
    if (one.includes(letter)) at++;
    else if (value.includes(letter) || !/[A-Za-z0-9]/.test(letter)) return false;
  }
  return false;
}
/** `rest`: the argument from this word on, because the one character a letter takes may also end the word. */
const takesCode = (named: Runner, word: string, rest: string) =>
  (word.startsWith('-') && hasCodeLetter(rest, named))
  || named.words.some(flag => word === flag || (flag.startsWith('-') && word.startsWith(flag + '=')))
  || named.long.some(flag => word === flag || (word.startsWith(flag) && /^[=:.]/.test(word.slice(flag.length))));

/** The file after one of these is loaded first, or is a folder, a mount or a name for docker: not the program's own. */
const otherFileFlags: ReadonlySet<string> = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--preload', '--env-file',
  '-v', '--volume', '-w', '--workdir', '--name',
]);
const isProgramFile = (word: string, previous: string) =>
  /\.(?:pyw?|pyz|[cm]?js|jsx|[cm]?ts|tsx|rb|pl|lua|php|R)$/.test(word) && !word.startsWith('-') && !word.includes('=') && !otherFileFlags.has(previous);

/**
 * Whether a program's name is followed by a flag of it that takes code. The flags after the program's own file, or after
 * `python -m module`, are for that program and not looked at, until another name.
 *
 * Only the programs and flags above are known: this is not a complete check.
 */
function hasCode(argv: readonly string[]) {
  const named = new Set<Runner>();
  let last: Runner | undefined;
  let previous = '';
  for (const [index, argument] of argv.entries()) {
    // Asked of the whole argument: in a path with a space, only the first word stands next to the flag.
    const ofFlag = argument.startsWith('-') || otherFileFlags.has(argv[index - 1] ?? '');
    for (const match of argument.matchAll(/[^\s"'`;&|()]+/g)) {
      const word = match[0];
      const rest = argument.slice(match.index);
      if ([...named].some(one => takesCode(one, word, rest))) return true;
      const found = runnerOf(word);
      if (found) {
        named.add(found);
        last = found;
      } else if ((!ofFlag && isProgramFile(word, previous)) || (last?.modules && previous === '-m' && /^[A-Za-z_]/.test(word))) named.clear();
      previous = word;
    }
  }
  return false;
}
/**
 * The masked command, or null when it has code in it. Asked of both: a mask can hide the flag, and it can hide the file
 * after which flags are not looked at. The server only has the masked one, and has to come to the same answer.
 */
async function storedArgv(argv: readonly string[]) {
  const masked = await maskArgv(argv);
  return hasCode(argv) || hasCode(masked) ? null : masked;
}
/** Whether a local server is refused because its command has code in it. Asked first, to tell it from a bad URL or a change. */
export const mcpCommandHasCode = async (spec: McpServerSpec) => spec.transport === 'stdio' && await storedArgv(spec.argv) === null;

// ---- Server identity ---------------------------------------------------------
/**
 * target_norm: what identifies the server, with no key in it. Null when the command has code in it, or the URL is not
 * accepted (unreadable, or not https; http only for localhost and 127.0.0.1). Neither is ever in an error.
 */
export async function mcpTargetNorm(spec: McpServerSpec): Promise<string | null> {
  if (spec.transport === 'stdio') {
    const argv = await storedArgv(spec.argv);
    return argv && canonicalJson(argv);
  }
  let url;
  try {
    url = new URL(spec.url); // lower-cases the scheme and host, and turns the host into ASCII (IDNA)
  } catch {
    return null;
  }
  const local = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (url.protocol !== 'https:' && !local) return null;
  // The path as the request sends it, never percent-decoded. The query, fragment and user:password are left out.
  const path = await maskPath(url.pathname);
  return url.protocol + '//' + url.hostname + ':' + (url.port || (local ? '80' : '443')) + path;
}

/** The server checks a received target again: false when it is not in its normal form or a key shape is still in it. */
export async function mcpTargetIsClean(transport: McpTransport, target: string) {
  if (transport !== 'stdio') return await mcpTargetNorm({ transport, url: target }) === target;
  try {
    const argv: unknown = JSON.parse(target);
    return Array.isArray(argv) && argv.length > 0 && argv.every(item => typeof item === 'string')
      && await mcpTargetNorm({ transport, argv }) === target;
  } catch {
    return false;
  }
}

export const mcpServerKey = async (transport: McpTransport, targetNorm: string) =>
  (await sha256(transport + '\n' + targetNorm)).slice(0, 32);

// ---- What a person reads before a change ----------------------------------------
export type McpChangeContent =
  | { op: 'accept'; server: { name: string; transport: McpTransport; target: string }; tools: readonly McpTool[] }
  | { op: 'mark_readonly'; server_key: string; tool: string; schema_hash: string };
/**
 * The desktop App signs this over what it showed the person, and the API works it out again from what it kept: another
 * name, address, tool, format or order is another fingerprint. The App's own copy of this is mcp_change.rs, and both
 * are tested on apps/desktop/src-tauri/mcp-fingerprints.json.
 */
export function mcpChangeFingerprint(change: McpChangeContent) {
  return sha256(canonicalJson(change.op === 'accept'
    ? { op: change.op, server: { name: change.server.name, transport: change.server.transport, target: change.server.target },
        tools: change.tools.map(({ tool, schema_hash }) => ({ tool, schema_hash })) }
    : { op: change.op, server_key: change.server_key, tool: change.tool, schema_hash: change.schema_hash }));
}

// ---- Tool identity -----------------------------------------------------------
export const isMcpToolName = (name: string) => /^[A-Za-z0-9_.-]{1,128}$/.test(name) && !name.includes('__');

/**
 * A target kept for the Computer Use driver: a stdio server whose command's file name is cua-driver (any folder, any
 * case, with or without .exe). Such a server is never accepted, and a row of one already written is unknown when called.
 * Only the command itself counts: a cua-driver started by another program (sh -c, npx) is that program's server.
 */
export function mcpReservedTarget(transport: McpTransport, targetNorm: string) {
  if (transport !== 'stdio') return false;
  let argv: unknown;
  try {
    argv = JSON.parse(targetNorm);
  } catch {
    return false;
  }
  if (!Array.isArray(argv) || typeof argv[0] !== 'string') return false;
  const name = argv[0].split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.exe$/, '');
  return name === 'cua-driver';
}

export const mcpAction = ({ server_key, tool }: { server_key: string; tool: string }) => 'mcp.' + server_key + '.' + tool;

/** What one call sends, before anything is masked: an approval is for exactly these arguments. Throws as canonicalJson. */
export const mcpArgsHash = (args: unknown) => sha256(canonicalJson(args));

/** A tool as its MCP server lists it. Every field is the server's own word. */
export interface McpListedTool { name: string; description?: unknown; inputSchema?: unknown; annotations?: unknown }
export interface McpTool { tool: string; schema_hash: string }

/** Any change to the name, description, input schema or annotations gives another hash; the order of keys does not. */
export async function mcpSchemaHash({ name, description, inputSchema, annotations }: McpListedTool) {
  const fields = Object.entries({ name, description, inputSchema, annotations }).filter(([, value]) => value !== undefined);
  return sha256(canonicalJson(Object.fromEntries(fields)));
}

/**
 * The tools of one server that can have an identity. Refused, by position in the list (the name is not safe to
 * show): a bad name, a definition that cannot be hashed, and every tool whose name is listed more than once.
 */
export async function mcpTools(listed: readonly McpListedTool[]) {
  const tools: McpTool[] = [];
  const refused: { index: number; reason: 'bad_name' | 'bad_schema' | 'duplicate_name' }[] = [];
  const seen = new Map<string, number>();
  for (const { name } of listed) seen.set(name, (seen.get(name) ?? 0) + 1);
  for (const [index, item] of listed.entries()) {
    if (!isMcpToolName(item.name)) refused.push({ index, reason: 'bad_name' });
    else if (seen.get(item.name) !== 1) refused.push({ index, reason: 'duplicate_name' });
    else {
      try {
        tools.push({ tool: item.name, schema_hash: await mcpSchemaHash(item) });
      } catch {
        refused.push({ index, reason: 'bad_schema' });
      }
    }
  }
  return { tools, refused };
}

/** What differs from the tools the user accepted. Any entry means the list has to be accepted again. */
export function compareMcpTools(accepted: readonly McpTool[], current: readonly McpTool[]) {
  const before = new Map(accepted.map(item => [item.tool, item.schema_hash]));
  const now = new Map(current.map(item => [item.tool, item.schema_hash]));
  return {
    added: [...now.keys()].filter(tool => !before.has(tool)),
    removed: [...before.keys()].filter(tool => !now.has(tool)),
    changed: [...now].filter(([tool, hash]) => before.has(tool) && before.get(tool) !== hash).map(([tool]) => tool),
  };
}
