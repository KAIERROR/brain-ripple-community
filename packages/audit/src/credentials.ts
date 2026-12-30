// Copyright (c) 2026 貝爾科技有限公司
type PathSegment = { readonly key: string; readonly ordinal: number } | { readonly index: number } | { readonly ordinal: number };

function credentialFree(text: string): boolean {
  try { assertNoCredentialPatterns(text); return true; } catch { return false; }
}

/** Internal helper; only structural segments, never the scanned value. [#n] denotes a suppressed key. */
export function renderPath(segments: readonly PathSegment[], safe: (text: string) => boolean = credentialFree): string {
  // The gh[pousr]_ rule can match credentials made entirely from lowercase
  // letters, underscores and digits, all permitted by the key whitelist. The old
  // proof that those characters cannot reconstruct a pattern no longer holds.
  // Rechecking the whole path below is the fallback that keeps diagnostics safe.
  const path = '$' + segments.map(segment => {
    if ('index' in segment) return `[${String(segment.index)}]`;
    return 'key' in segment && /^[a-z][a-z0-9_]{0,63}$/.test(segment.key) ? `.${segment.key}` : `.[#${String(segment.ordinal)}]`;
  }).join('');
  // Reuse the detector on the WHOLE path: a future lowercase/underscore rule
  // could invalidate the whitelist proof, including across segment boundaries.
  return safe(path) ? path : '$' + segments.map(segment => `.[#${String('index' in segment ? segment.index : segment.ordinal)}]`).join('');
}

// Some rules ask that no letter stands right before the key. A line break or a character written as an escape
// (`\n`, `\t`, `\x0a`, `\u000a`) ends in a letter or a digit, and the key starts after it all the same.
export const credentialRules = [
  { code: 'sk', source: String.raw`sk-[A-Za-z0-9_-]{8,}`,
    mask: String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))sk-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}` },
  { code: 'jwt', source: String.raw`eyJ(?:(?!eyJ)[A-Za-z0-9_-])+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+` },
  { code: 'bearer', source: String.raw`[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/-]+`,
    mask: String.raw`[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+(?=[A-Za-z0-9._~+/-]*[0-9])[A-Za-z0-9._~+/-]{16,}` },
  // Basic credentials (base64 of user:password). After its first character the body must hold an upper-case letter, a
  // digit, `+`, `/` or `=`, so 「Basic authentication」 stays ordinary text; the lookahead runs once per 「basic」.
  { code: 'basic', source: String.raw`[Bb][Aa][Ss][Ii][Cc][ \t]+(?=[A-Za-z0-9+/][a-z]*[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}` },
  { code: 'akia', source: String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}` },
  { code: 'github', source: String.raw`gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}` },
  { code: 'gitlab', source: String.raw`glpat-[A-Za-z0-9_-]{20,}` },
  { code: 'huggingface', source: String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))hf_[A-Za-z0-9]{30,}` },
  { code: 'npm', source: String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))npm_[A-Za-z0-9]{36,}` },
  { code: 'stripe', source: String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))whsec_[A-Za-z0-9]{24,}` },
  { code: 'slack', source: String.raw`xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}` },
  { code: 'sendgrid', source: String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})))SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}` },
  { code: 'pem', source: String.raw`-----BEGIN (?:(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|---- BEGIN SSH2 (?:ENCRYPTED )?PRIVATE KEY ----|PuTTY-User-Key-File-[0-9]{1,2}:` },
  { code: 'google', source: String.raw`ya29\.[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35}|GOCSPX-[A-Za-z0-9_-]{20,}` },
  { code: 'url_password', source: String.raw`(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}://[^\s:/@]{1,256}:[^\s@/]{8,}@` },
] as const;

export type CredentialRule = (typeof credentialRules)[number]['code'];

/** One pattern with a group per rule; `flags` 'g' for maskSecrets. */
export function credentialPattern(rules: readonly { source: string }[] = credentialRules, flags = '') {
  return new RegExp(rules.map(rule => `(${rule.source})`).join('|'), flags);
}

/** The rule whose group matched: a fixed code from the list, never the matched text. */
export function matchedRule<Code extends string>(match: RegExpExecArray, rules: readonly { code: Code }[]): Code {
  // Groups of rules that did not take part are undefined at run time (the DOM types say string).
  const index = match.slice(1).findIndex((group) => (group as string | undefined) !== undefined);
  const rule = index < 0 ? undefined : rules.at(index);
  if (!rule) throw new Error('Credential pattern matched without a rule');
  return rule.code;
}

const guardPattern = credentialPattern();

/** Scan keys as well as values. Errors contain only rule codes and safe structural paths. */
export function assertNoCredentialPatterns(value: unknown, segments: readonly PathSegment[] = []): void {
  if (typeof value === 'string') {
    // No /g: exec has no lastIndex state and the same semantics as test.
    // Adding /g would start skipping odd-numbered matches (奇數次命中).
    const match = guardPattern.exec(value);
    const rule = match ? matchedRule(match, credentialRules) : undefined; // Only a fixed rule code escapes.
    if (rule) {
      const last = segments.at(-1);
      // Only scanning an object key appends an ordinal-only segment; value
      // paths end in a named key or array index (or are empty at the root).
      const target = last && !('key' in last) && !('index' in last) ? 'key' : 'value';
      throw new Error(`Credential pattern detected in JSON (rule=${rule}, target=${target}, at ${renderPath(segments)})`);
    }
  } else if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) assertNoCredentialPatterns(entry, [...segments, { index }]);
  } else if (value !== null && typeof value === 'object') {
    for (const [ordinal, [key, entry]] of Object.entries(value).entries()) {
      assertNoCredentialPatterns(key, [...segments, { ordinal }]);
      assertNoCredentialPatterns(entry, [...segments, { key, ordinal }]);
    }
  }
}

const credentialFields = ['secret', 'handle', 'ciphertext', 'api_key', 'token', 'password', 'authorization', 'hash_key', 'hash_iv', 'cookie', 'check_value', 'check_mac_value', 'trade_sha', 'trade_info'] as const;

/** New credential events are id-only, including nested resource scopes. */
export function assertNoCredentialFields(value: unknown, segments: readonly PathSegment[] = []): void {
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) assertNoCredentialFields(entry, [...segments, { index }]);
  } else if (value !== null && typeof value === 'object') {
    for (const [ordinal, [key, entry]] of Object.entries(value).entries()) {
      const match = /(^|_)(secret|handle|ciphertext|api_key|token|password|authorization|hash_key|hash_iv|cookie|check_value|check_mac_value|trade_sha|trade_info)($|_)/i.exec(key);
      if (match) {
        // Select the source-code literal, never echo the input's capture or key.
        const field = credentialFields.find(category => category === match.at(2)?.toLowerCase());
        throw new Error(`Credential field detected in JSON (field=${field ?? 'unknown'}, target=key, at ${renderPath([...segments, { ordinal }])})`);
      }
      assertNoCredentialFields(entry, [...segments, { key, ordinal }]);
    }
  }
}
