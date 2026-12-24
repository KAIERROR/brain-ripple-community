
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface ServerAddress {
  webOrigin: string;
  apiHost: string;
}

export function serverAddress(env: Record<string, string | undefined>, webPort: number): ServerAddress {
  const webOrigin = env.WEB_ORIGIN ?? 'http://localhost:' + String(webPort);
  let parsed: URL;
  try {
    parsed = new URL(webOrigin);
  } catch {
    throw new Error('WEB_ORIGIN must be an origin such as https://brain.example.com');
  }
  // An origin only: no path, query, user or trailing slash, so it matches the browser's Origin header exactly.
  if (parsed.origin !== webOrigin) throw new Error('WEB_ORIGIN must be an origin such as https://brain.example.com, with no path or trailing slash');
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && localHosts.has(parsed.hostname))) {
    throw new Error('WEB_ORIGIN must use https (plain http only on localhost)');
  }
  const apiHost = env.API_HOST ?? '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0', '::', '::1'].includes(apiHost)) throw new Error('API_HOST must be 127.0.0.1, 0.0.0.0, :: or ::1');
  return { webOrigin, apiHost };
}

export function publicApiBase(env: Record<string, string | undefined>, webOrigin: string, apiPort: number): string {
  return env.WEB_ORIGIN ? webOrigin : 'http://localhost:' + String(apiPort);
}

export function checkProductionAuth(env: Record<string, string | undefined>) {
  if (env.NODE_ENV !== 'production') return;
  let url: URL | undefined;
  try {
    url = new URL(env.BETTER_AUTH_URL ?? '');
  } catch {
    url = undefined;
  }
  if (url?.protocol !== 'https:') throw new Error('In production BETTER_AUTH_URL must be an https URL (the session cookie is Secure only then)');
  const pepper = env.BRIDGE_TOKEN_PEPPER;
  if (!pepper || pepper.length < 32) throw new Error('In production set BRIDGE_TOKEN_PEPPER to its own random value of at least 32 characters');
  if (pepper === env.BETTER_AUTH_SECRET) throw new Error('BRIDGE_TOKEN_PEPPER must not be the same as BETTER_AUTH_SECRET');
  // The email addresses in a source's lists are kept as hashes made with it. A new key only means the lists must be read again.
  const emailKey = env.KB_SOURCE_EMAIL_HMAC_KEY;
  if (!emailKey || emailKey.length < 32) throw new Error('In production set KB_SOURCE_EMAIL_HMAC_KEY to its own random value of at least 32 characters');
  if (emailKey === env.BETTER_AUTH_SECRET || emailKey === pepper) {
    throw new Error('KB_SOURCE_EMAIL_HMAC_KEY must not be the same as BETTER_AUTH_SECRET or BRIDGE_TOKEN_PEPPER');
  }
}
