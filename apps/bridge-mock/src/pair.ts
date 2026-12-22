import { bridgePairAsked, bridgePaths, bridgePairResult } from '@brain-ripple/contracts/bridge';
import type { z } from 'zod';

export type PairResult = z.infer<typeof bridgePairResult>;

export class PairingPending extends Error {
  constructor() {
    super('POST /api/bridges/confirmations is not available yet (pending).');
  }
}

class CookieJar {
  private readonly cookies = new Map<string, string>();
  take(response: Response) {
    for (const header of response.headers.getSetCookie()) {
      const [pair = ''] = header.split(';');
      const index = pair.indexOf('=');
      if (index > 0) this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  }
  header() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

// Same sign-in the browser does on the fixture API (apps/api/test/desktop-fixture.ts), without a browser.
export async function fixtureSignIn(apiUrl: string, webUrl: string, person: string): Promise<CookieJar> {
  const jar = new CookieJar();
  const api = new URL(apiUrl);
  const web = new URL(webUrl);
  const signIn = await fetch(new URL('/api/auth/sign-in/social', api), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: web.origin, referer: `${web.origin}/?as=${person}` },
    body: JSON.stringify({ provider: 'google', callbackURL: `${web.origin}/` }),
    redirect: 'manual',
  });
  if (!signIn.ok) throw new Error(`fixture sign-in failed: HTTP ${String(signIn.status)}`);
  jar.take(signIn);
  const { url } = await signIn.json() as { url?: unknown };
  if (typeof url !== 'string') throw new Error('fixture sign-in returned no URL');
  // The fixture redirects through the web origin (Vite proxy); go to the API directly.
  let next = new URL(url);
  for (let hop = 0; hop < 4; hop += 1) {
    const target = new URL(next.pathname + next.search, api);
    const response = await fetch(target, { headers: { cookie: jar.header(), origin: web.origin }, redirect: 'manual' });
    jar.take(response);
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400 || !location) break;
    next = new URL(location, target);
    if (!next.pathname.startsWith('/api/')) break; // back at the web app: signed in
  }
  if (!jar.header().includes('session_token')) throw new Error(`fixture sign-in for ${person} did not create a session`);
  return jar;
}

/** What a browser tab opened by the person sends: a page, typed into the address bar. */
const page = (jar: CookieJar) => ({ cookie: jar.header(), 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' });

/**
 * The browser part of a pairing on the fixture API: the sign-in it starts, then the one button on the page it ends on.
 * Redirects through the web origin are followed on the API directly, as in fixtureSignIn.
 */
export async function confirmInBrowser(apiUrl: string, jar: CookieJar, startPath: string) {
  const api = new URL(apiUrl);
  let target = new URL(startPath, api);
  for (let hop = 0; hop < 8; hop += 1) {
    const response = await fetch(target, { headers: page(jar), redirect: 'manual' });
    jar.take(response);
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      const next = new URL(location, target);
      target = new URL(next.pathname + next.search, api);
      continue;
    }
    const text = await response.text();
    if (response.status !== 200) throw new Error(`pairing confirmation failed: HTTP ${String(response.status)}`);
    const button = /href="(\/api\/auth\/pair\/finish\?confirm=[^"]+)"/.exec(text)?.[1];
    if (button === undefined) return; // the page that says it is confirmed
    target = new URL(button.replaceAll('&amp;', '&'), api);
  }
  throw new Error('pairing confirmation did not finish');
}

async function post(apiUrl: string, webUrl: string, jar: CookieJar, path: string, body: object) {
  return fetch(new URL(path, apiUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: jar.header(), origin: new URL(webUrl).origin },
    body: JSON.stringify(body),
  });
}

export async function pairBridge(apiUrl: string, webUrl: string, jar: CookieJar, deviceName: string): Promise<PairResult> {
  const device = { device_name: deviceName };
  const asked = await post(apiUrl, webUrl, jar, bridgePaths.confirmations, device);
  if (asked.status === 404 || asked.status === 405) {
    await asked.body?.cancel();
    throw new PairingPending();
  }
  if (asked.status !== 201) throw new Error(`asking to pair failed: HTTP ${String(asked.status)}`);
  const { id, secret, start_path: startPath } = bridgePairAsked.parse(await asked.json());
  await confirmInBrowser(apiUrl, jar, startPath);
  const response = await post(apiUrl, webUrl, jar, bridgePaths.pair, { ...device, confirmation: { id, secret } });
  if (!response.ok) throw new Error(`pairing failed: HTTP ${String(response.status)}`);
  return bridgePairResult.parse(await response.json());
}
