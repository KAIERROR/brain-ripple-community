import { bridgePaths, bridgePairResult } from '@brain-ripple/contracts/bridge';
import type { z } from 'zod';

export type PairResult = z.infer<typeof bridgePairResult>;

export class PairingPending extends Error {
  constructor() {
    super('POST /api/bridges is not available yet (pending).');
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

export async function pairBridge(apiUrl: string, webUrl: string, jar: CookieJar, deviceName: string): Promise<PairResult> {
  const response = await fetch(new URL(bridgePaths.pair, apiUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: jar.header(), origin: new URL(webUrl).origin },
    body: JSON.stringify({ device_name: deviceName }),
  });
  if (response.status === 404 || response.status === 405) {
    await response.body?.cancel();
    throw new PairingPending();
  }
  if (!response.ok) throw new Error(`pairing failed: HTTP ${String(response.status)}`);
  return bridgePairResult.parse(await response.json());
}
