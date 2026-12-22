// Explicit test process only. Runs the real API against a disposable local database,
// replacing Google's network exchanges with a signed fixture identity.
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { audit } from '@brain-ripple/audit';
import { serve } from '@hono/node-server';

import type { Server } from 'node:http';
import { createAuthenticated } from '../src/auth.ts';
import { withTimeout } from '../src/authz.ts';
import { openFgaFromEnv } from '../src/authz-openfga.ts';
import { openDb } from '../src/db.ts';
import { fixtureDriveClient, fixtureDriveToken } from '../src/drive.ts';
import type { FixtureDriveFile } from '../src/drive.ts';
import { driveScope } from '@brain-ripple/contracts/drive';
import { TierChanges } from '../src/members.ts';
import { pairPaths } from '../src/pair-confirm.ts';
import { attachRealtime, createPgRealtimeBus } from '../src/realtime.ts';
import { fixtureRateLimits, userOfKey } from './fixture-rate-limits.ts';
import { fakeSourceEmailKey, previewingMemoryAuthz } from './kb-space-fixture.ts';

const databaseUrl = process.env.E2E_APP_DATABASE_URL;
const database = databaseUrl ? URL.parse(databaseUrl) : null;
if (database?.hostname !== '127.0.0.1' || database.port === '54329') {
  throw new Error('Set E2E_APP_DATABASE_URL to a disposable database on 127.0.0.1 (separate from port 54329).');
}
const port = Number(process.env.API_PORT ?? '4311');
const webPort = Number(process.env.WEB_PORT ?? '5184');
if (![port, webPort].every(value => Number.isInteger(value) && value > 0 && value < 65536)) {
  throw new Error('API_PORT and WEB_PORT must be valid ports.');
}
const baseURL = 'http://localhost:' + String(port);
const webOrigin = 'http://localhost:' + String(webPort);
const clientId = 'fixture.apps.googleusercontent.com';
const identities = {
  default: { sub: 'desktop-fixture', email: 'desktop-fixture@example.test', name: '桌面測試使用者' },
  alice: { sub: 'fixture-alice', email: 'alice@example.test', name: 'Alice' },
  bob: { sub: 'fixture-bob', email: 'bob@example.test', name: 'Bob' },
  carol: { sub: 'fixture-carol', email: 'carol@example.test', name: 'Carol' },
  dave: { sub: 'fixture-dave', email: 'dave@example.test', name: 'Dave' },
  erin: { sub: 'fixture-erin', email: 'erin@example.test', name: 'Erin' },
  frank: { sub: 'fixture-frank', email: 'frank@example.test', name: 'Frank' },
  grace: { sub: 'fixture-grace', email: 'grace@example.test', name: 'Grace' },
  heidi: { sub: 'fixture-heidi', email: 'heidi@example.test', name: 'Heidi' },
  gina: { sub: 'fixture-gina', email: 'gina@example.test', name: 'Gina' },
  ivan: { sub: 'fixture-ivan', email: 'ivan@example.test', name: 'Ivan' },
  judy: { sub: 'fixture-judy', email: 'judy@example.test', name: 'Judy' },
  lena: { sub: 'fixture-lena', email: 'lena@example.test', name: 'Lena' },
  mina: { sub: 'fixture-mina', email: 'mina@example.test', name: 'Mina' },
  nora: { sub: 'fixture-nora', email: 'nora@example.test', name: 'Nora' },
  mallory: { sub: 'fixture-mallory', email: 'mallory@example.test', name: 'Mallory' },
} as const;
type IdentityKey = keyof typeof identities;
interface Identity { sub: string; email: string; name: string }
const invitee = /^invitee-[a-z0-9]{4,16}$/;
function identityFor(value: string | null | undefined): Identity {
  if (value && invitee.test(value)) return { sub: 'fixture-' + value, email: value + '@example.test', name: 'Invitee ' + value.slice(8) };
  return identities[identityKey(value)];
}
// Everyone e2e/join.setup.ts joins before the first spec (the same list, checked by scripts/test-files-collected.test.mjs).
const joinedFirst = ['default', 'alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'heidi', 'gina', 'ivan', 'judy', 'lena', 'mina'];
const joinLater = ['nora'];
const allowedEmails = new Set([...joinedFirst, ...joinLater].map(key => identities[key as IdentityKey].email));
function knownIdentity(value: string | null | undefined): IdentityKey | undefined {
  return value && Object.hasOwn(identities, value) ? value as IdentityKey : undefined;
}
const fallbackIdentity = knownIdentity(process.env.FIXTURE_DEFAULT_AS) ?? 'default';
function identityKey(value: string | null | undefined): IdentityKey {
  return knownIdentity(value) ?? fallbackIdentity;
}
function requestedIdentity(request: Request): string {
  const referer = URL.parse(request.headers.get('referer') ?? '');
  const as = referer?.origin === webOrigin ? referer.searchParams.get('as') : null;
  return as && invitee.test(as) ? as : identityKey(as);
}
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-google', alg: 'RS256', use: 'sig' };
const codes = new Map<string, { idToken: string; email: string; drive: boolean }>();
const driveFiles = (JSON.parse(readFileSync(new URL('../../../fixtures/drive/files.json', import.meta.url), 'utf8')) as
  { files: FixtureDriveFile[] }).files;

const githubCodes = new Map<string, Identity>();
const githubTokens = new Map<string, Identity>();
const githubId = (identity: Identity) => Number.parseInt(createHash('sha256').update(identity.sub).digest('hex').slice(0, 8), 16);

function encode(value: object) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

globalThis.fetch = async (input, init) => {
  const href = input instanceof Request ? input.url : String(input);
  if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
  if (href === 'https://oauth2.googleapis.com/token') {
    const body = input instanceof Request ? await input.text()
      : init?.body instanceof URLSearchParams || typeof init?.body === 'string' ? init.body : '';
    const form = new URLSearchParams(body);
    const refresh = /^fixture-refresh:(.+)$/.exec(form.get('refresh_token') ?? '')?.[1];
    if (form.get('grant_type') === 'refresh_token') {
      return refresh
        ? Response.json({ access_token: fixtureDriveToken(refresh), token_type: 'Bearer', expires_in: 3600, scope: driveScope })
        : Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    const code = form.get('code') ?? '';
    const issued = codes.get(code);
    codes.delete(code);
    if (!issued) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    return Response.json(issued.drive ? {
      id_token: issued.idToken, access_token: fixtureDriveToken(issued.email), refresh_token: 'fixture-refresh:' + issued.email,
      token_type: 'Bearer', expires_in: 3600, scope: 'openid email profile ' + driveScope,
    } : { id_token: issued.idToken, access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 });
  }
  if (href === 'https://github.com/login/oauth/access_token') {
    const body = input instanceof Request ? await input.text()
      : init?.body instanceof URLSearchParams || typeof init?.body === 'string' ? init.body : '';
    const code = new URLSearchParams(body).get('code') ?? '';
    const identity = githubCodes.get(code);
    githubCodes.delete(code);
    if (!identity) return Response.json({ error: 'bad_verification_code' });
    const token = 'fixture-github-' + randomUUID();
    githubTokens.set(token, identity);
    return Response.json({ access_token: token, token_type: 'bearer', scope: 'read:user,user:email' });
  }
  if (href === 'https://api.github.com/user' || href === 'https://api.github.com/user/emails') {
    const bearer = new Headers(input instanceof Request ? input.headers : init?.headers).get('authorization') ?? '';
    const identity = githubTokens.get(bearer.replace(/^Bearer /i, ''));
    if (!identity) return Response.json({ message: 'Bad credentials' }, { status: 401 });
    return Response.json(href.endsWith('/emails') ? [{ email: identity.email, primary: true, verified: true }]
      : { id: githubId(identity), login: identity.sub, name: identity.name, email: null, avatar_url: null });
  }
  throw new Error('Unexpected external request in desktop fixture');
};

const db = openDb(database.toString());
const strictUsers = new Set<string>();
async function readStrictUsers() {
  const rows = await db.selectFrom('user').select('id').where('email', '=', identities.lena.email).execute();
  for (const row of rows) strictUsers.add(row.id);
}
await readStrictUsers();
const syncDatabase = new URL(database.toString());
syncDatabase.username = 'brain_ripple_sync';
syncDatabase.password = 'brain_ripple_sync';
const authzSyncDb = openDb(syncDatabase.toString(), undefined, { max: 2, name: 'authz sync pool' });
// dev:demo passes OPENFGA_API_URL (real OpenFGA). Without it (the CI e2e job) the fixture runs the same model
// in memory, rebuilt from Postgres at startup. Alice is the demo's tenant admin; everyone else is a member.
const { app, resolveSession, trustedOrigins, agentAccess, authzSync, orchestrator, kb } = createAuthenticated(db, {
  baseURL, webOrigin, secret: randomUUID() + randomUUID(),
  allowedEmails, google: { clientId, clientSecret: 'fixture-only' },
  github: { clientId: 'fixture-github', clientSecret: 'fixture-only' },
  initialTier: (email) => email === identities.alice.email ? 'core' : email === identities.carol.email
    ? 'outer' : email === identities.dave.email ? 'guest' : 'inner',
}, audit, {
  authz: withTimeout(openFgaFromEnv(process.env, (message) => { console.warn(message); }) ?? previewingMemoryAuthz(), 2500),
  orchestration: { cloudStepMs: 300 },
  driveClient: fixtureDriveClient(driveFiles),
  sourceEmailHmacKey: fakeSourceEmailKey,
  authzSyncDb,
  notice: { preaccepted: allowedEmails },
  rateLimits: fixtureRateLimits((key) => strictUsers.has(userOfKey(key))),
});
authzSync.start(['tnt_belltech'], 2000);
orchestrator.startBridgeSweep();
kb.start();
const tierChanges = new TierChanges(db, audit, authzSync, orchestrator);
let tierChangeSweep: Promise<void> | undefined;
setInterval(() => {
  tierChangeSweep ??= tierChanges.sweep().catch(() => { console.warn('[members] tier change sweep failed'); })
    .finally(() => { tierChangeSweep = undefined; });
}, 5000).unref();

const fixturePath = '/api/__e2e/google';
const githubFixturePath = '/api/__e2e/github';
async function signedInIdentity(request: Request) {
  const session = await resolveSession(request);
  const user = session ? await db.selectFrom('user').select('email').where('id', '=', session.userId).executeTakeFirst() : undefined;
  const email = user?.email.toLowerCase() ?? '';
  const known = Object.entries(identities).find(([, identity]) => identity.email === email)?.[0];
  const local = email.replace(/@example\.test$/, '');
  return known ?? (invitee.test(local) ? local : 'default');
}
const server = serve({
  hostname: '127.0.0.1',
  port,
  async fetch(request) {
    const path = new URL(request.url);
    if (path.pathname === fixturePath) {
      const state = path.searchParams.get('state');
      const nonce = path.searchParams.get('nonce');
      if (!state) return new Response(null, { status: 400 });
      const identity = identityFor(path.searchParams.get('as'));
      const iat = Math.floor(Date.now() / 1000);
      const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({
        sub: identity.sub, email: identity.email, email_verified: true, iss: 'https://accounts.google.com',
        aud: clientId, name: identity.name, iat, exp: iat + 300, nonce,
      });
      const code = randomUUID();
      codes.set(code, {
        idToken: data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url'),
        email: identity.email, drive: (path.searchParams.get('scope') ?? '').split(' ').includes(driveScope),
      });
      const query = new URLSearchParams({ code, state });
      return Response.redirect(webOrigin + '/api/auth/callback/google?' + query.toString());
    }
    if (path.pathname === githubFixturePath) {
      const state = path.searchParams.get('state');
      if (!state) return new Response(null, { status: 400 });
      const code = randomUUID();
      githubCodes.set(code, identityFor(path.searchParams.get('as')));
      return Response.redirect(webOrigin + '/api/auth/callback/github?' + new URLSearchParams({ code, state }).toString());
    }
    const response = await app.fetch(request);
    // Confirming a pairing starts its sign-in inside the API: send it to the fake provider too, as the person signed in.
    const provider = path.pathname === pairPaths.start && response.status === 302
      ? new URL(response.headers.get('location') ?? '/', 'http://invalid.test') : undefined;
    if (provider && ['https://accounts.google.com', 'https://github.com'].includes(provider.origin)) {
      provider.searchParams.set('as', await signedInIdentity(request));
      const headers = new Headers(response.headers);
      headers.set('location', webOrigin + (provider.origin === 'https://github.com' ? githubFixturePath : fixturePath) + provider.search);
      return new Response(null, { status: 302, headers });
    }
    // A failed read leaves Lena on the wide limits: only her spec, which expects the real 429, fails on it.
    if (path.pathname === '/api/auth/callback/google' || path.pathname === '/api/auth/callback/github') {
      await readStrictUsers().catch(() => { console.warn('[fixture] could not read Lena\'s user id'); });
    }
    if (!['/api/auth/sign-in/social', '/api/drive/link'].includes(path.pathname) || request.method !== 'POST' || !response.ok) {
      return response;
    }
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || !('url' in data) || typeof data.url !== 'string') {
      return new Response(null, { status: 500 });
    }
    const google = new URL(data.url);
    // Linking Drive must come back as the signed-in person (better-auth refuses another email), whatever the page URL.
    google.searchParams.set('as', path.pathname === '/api/drive/link' ? await signedInIdentity(request) : requestedIdentity(request));
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    const fake = google.origin === 'https://github.com' ? githubFixturePath : fixturePath;
    return Response.json({ url: webOrigin + fake + google.search }, { headers });
  },
});
const bus = createPgRealtimeBus(database.toString());
const gateway = attachRealtime(server as Server, { db, bus, resolveSession, trustedOrigins, agents: agentAccess });
function stop() {
  void gateway.close().then(() => {
    server.close(() => { void authzSync.stop().then(() => bus.close()).then(() => db.destroy()).then(() => authzSyncDb.destroy()); });
  });
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
