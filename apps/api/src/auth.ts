import { ExtractorRegistry, kbExtractor, urlExtractor } from './extractors.ts';
import { KbAnswer } from './kb-answer.ts';
import { KbService } from './kb.ts';
import { DriveService, betterAuthDriveTokens, googleDriveClient, hasDriveScope, recordRevokeFailure } from './drive.ts';
import type { DriveClient } from './drive.ts';
import {
  driveApiPaths, driveDefaultReturn, driveLinkRequest, driveLinkStart, driveReturnPath, driveScope, driveStatus, driveUnlinked,
} from '@brain-ripple/contracts/drive';
import { randomUUID } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { APIError, addOAuthServerContext, createAuthEndpoint, createAuthMiddleware, getOAuthState } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { symmetricDecrypt } from 'better-auth/crypto';
import { defaultAc, defaultRoles } from 'better-auth/plugins/organization/access';
import type { OrganizationOptions } from 'better-auth/plugins/organization';
import { organization } from 'better-auth/plugins';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { z } from 'zod';
import { createApp } from './app.ts';
import { noticeGate } from './notice.ts';
import { Orchestrator } from './orchestration.ts';
import type { InvitationMaker } from './change-drafts.ts';
import type { AppOptions, Session } from './app.ts';
import { AgentAccess } from './agents.ts';
import { errorCode } from './attachment-retention.ts';
import { invitationAccepted, invitationCreate, invitationCreated, invitationList, invitationRecord, tier } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import { AuthzUnavailable, unavailableAuthz } from './authz.ts';
import { AuthzSync } from './authz-sync.ts';
import type { Audit, AuditInput } from './audit-port.ts';
import { sql } from 'kysely';
import { assertTierVisible, lockMembership, notifyCoreChange, requireWorkspaceAdmin, workspaceAdmin } from './members.ts';
import { auditHeld } from './kb-held.ts';
import { withSession, withSystemTenant } from './db.ts';
import { defaultRateLimits } from './chat.ts';
import { ApiError, closeAfterTooLarge, errorBody, errorBodyOf, errors, readBody } from './http.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import { tierNames } from './tier-names.ts';
import { ownPagesOnly } from './request-origin.ts';
import { limitBySource } from './source-limit.ts';
import type { DbTransaction, openDb } from './db.ts';
import {
  appNavigation, browserNavigation, clearPendingCookie, confirmPage, confirmToken, confirmed, desktopCallback, desktopLoginPaths,
  failurePages, html, issueCode, pendingCookie, quietHeaders, readPending, redeemable, spendCode, startLifetimeSeconds,
  startParams, startedAt,
} from './desktop-login.ts';
import {
  alone, clearPairCookie, confirmPairing, fromUs, isPage, pairConfirmed, pairCookie, pairDevice, pairLifetimeSeconds, pairPage,
  pairPages, pairPaths, pairSignedIn, pairStartedAt, providers, readPair, startParams as pairParams,
} from './pair-confirm.ts';

const bellTech = 'tnt_belltech';

async function recordAs(audit: Audit, tx: DbTransaction, userId: string, input: AuditInput) {
  await sql`select set_config('app.user_id', ${userId}, true)`.execute(tx);
  await audit.record(tx, input);
  await sql`select set_config('app.user_id', '', true)`.execute(tx);
}
type Db = ReturnType<typeof openDb>;

export interface AuthConfig {
  baseURL: string;
  webOrigin: string;
  secret: string;
  /** Test and demo only. Production verifies membership or an invitation in Postgres. */
  allowedEmails?: Set<string>;
  google?: { clientId: string; clientSecret: string };
  github?: { clientId: string; clientSecret: string };
  initialTier?: (email: string) => Tier;
  /** Tests only: Better Auth's rate limit (on by itself in production, off in tests). */
  rateLimit?: boolean;
}

type LockIdentity = (email: string) => Promise<void>;
type Hooks = NonNullable<OrganizationOptions['organizationHooks']>;

const signInProviders = new Set(['google', 'github']);

async function maySignIn(database: Db, email: string) {
  const result = await sql`select 1 from "member" m join "user" u on u.id = m."userId"
    where m."organizationId" = ${bellTech} and lower(u.email) = ${email}
    union all select 1 from "invitation" i where i."organizationId" = ${bellTech}
      and lower(i.email) = ${email} and i.status = 'pending' and i."expiresAt" > now()
    union all select 1 where br_departed_may_sign_in(${email}) limit 1`.execute(database);
  return result.rows.length > 0;
}

function desktopLogin(desktopUser: string | undefined, home: string) {
  return {
    id: 'br-desktop-login',
    endpoints: {
      desktopRedeem: createAuthEndpoint('/desktop/redeem', { method: 'GET' }, async (ctx) => {
        if (!desktopUser) throw new APIError('NOT_FOUND');
        const user = await ctx.context.internalAdapter.findUserById(desktopUser);
        if (!user) throw new APIError('UNAUTHORIZED');
        const session = await ctx.context.internalAdapter.createSession(desktopUser);
        await setSessionCookie(ctx, { session, user });
        throw ctx.redirect(home);
      }),
    },
  };
}

export function makeAuth(
  database: Db, config: AuthConfig, bindSession?: (userId: string) => Promise<boolean>, lockIdentity?: LockIdentity, organizationHooks?: Hooks,
  onDriveLinked?: (userId: string) => void, desktopUser?: string, pairId?: string, onPairRefused?: () => void,
) {
  const clearTokens = { accessToken: null, refreshToken: null, idToken: null };
  const keepOnlyDriveGrant = (account: { scope?: string | null }, refresh: boolean) =>
    Promise.resolve({ data: refresh || hasDriveScope(account.scope) ? account : { ...account, ...clearTokens } });
  const secure = new URL(config.baseURL).protocol === 'https:';
  return betterAuth({
    database: { db: database, type: 'postgres', transaction: false },
    baseURL: config.baseURL,
    basePath: '/api/auth',
    secret: config.secret,
    trustedOrigins: [...trustedOriginsFor(config)],
    logger: { disabled: true },
    advanced: {
      useSecureCookies: secure,
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', secure },
      database: { validateSchema: !database.isTransaction, generateId: ({ model }) => (model === 'user' ? 'usr_' : model === 'invitation' ? 'inv_' : '') + randomUUID() },
    },
    onAPIError: { errorURL: config.webOrigin },
    // The provider's answer is only for the pairing it was asked for: kept in the OAuth state, where the browser cannot write.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (pairId !== undefined && ctx.path === '/sign-in/social') await addOAuthServerContext({ pairId });
      }),
    },
    ...(config.rateLimit === undefined ? {} : { rateLimit: { enabled: config.rateLimit } }),
    emailAndPassword: { enabled: false },
    socialProviders: {
      ...(config.google && { google: lockIdentity ? {
        ...config.google,
        mapProfileToUser: async (profile) => {
          await lockIdentity(profile.email.toLowerCase());
          return {};
        },
      } : config.google }),
      ...(config.github && { github: lockIdentity ? {
        ...config.github,
        mapProfileToUser: async (profile) => {
          // No email at all: nothing to serialise, and validateUserInfo refuses it.
          if (profile.email) await lockIdentity(profile.email.toLowerCase());
          return {};
        },
      } : config.github }),
    },
    account: {
      accountLinking: { enabled: true, disableImplicitLinking: true, allowDifferentEmails: false },
      updateAccountOnSignIn: false, encryptOAuthTokens: true,
    },
    user: {
      async validateUserInfo({ user, source }) {
        if (!signInProviders.has(source.oauth?.providerId ?? '') || user.emailVerified !== true
            || !user.email || !(config.allowedEmails?.has(user.email.toLowerCase()) ||
              await maySignIn(database, user.email.toLowerCase()))) {
          // An account that may not sign in, answering for a pairing: that pairing's refusal page, like any other account.
          if ((await getOAuthState())?.serverContext?.pairId !== undefined) onPairRefused?.();
          return { error: 'login_not_allowed' };
        }
      },
    },
    databaseHooks: {
      account: {
        create: { before: (account) => Promise.resolve({ data: { ...account, ...clearTokens } }) },
        update: {
          before: (account) => keepOnlyDriveGrant(account, !('scope' in account)),
          after: (account) => {
            if (hasDriveScope(account.scope) && (account.accessToken || account.refreshToken)) onDriveLinked?.(account.userId);
            return Promise.resolve();
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            if (!bindSession) return false;
            const member = await bindSession(session.userId);
            return { data: { ...session, activeOrganizationId: member ? bellTech : null } };
          },
        },
      },
    },
    plugins: [desktopLogin(desktopUser, new URL('/', config.webOrigin).href), organization({
      allowUserToCreateOrganization: false,
      invitationExpiresIn: 7 * 24 * 60 * 60,
      requireEmailVerificationOnInvitation: true,
      // These routes are private to the scoped server adapter. OpenFGA is checked by the hooks and wrappers.
      roles: { ...defaultRoles, member: defaultAc.newRole({ invitation: ['create', 'cancel'] }) },
      schema: { invitation: { additionalFields: {
        tier: { type: 'string', required: false, defaultValue: 'outer' },
        channelIds: { type: 'string', required: false, defaultValue: '' },
      } } },
      organizationHooks,
    })],
  });
}

const publicSession = z.object({
  user: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    image: z.string().nullish().transform((image) => image ?? null),
  }),
  session: z.object({
    id: z.string(),
    activeOrganizationId: z.string().nullish().transform((organization) => organization ?? null),
    expiresAt: z.string(),
  }),
}).nullable();

const authRoutes = new Set([
  'POST /api/auth/sign-in/social',
  'GET /api/auth/callback/google',
  'GET /api/auth/callback/github',
  'GET /api/auth/get-session',
  'POST /api/auth/sign-out',
]);

const signInFields = new Set(['provider', 'callbackURL', 'errorCallbackURL', 'newUserCallbackURL']);

class AuthRollback extends Error {
  readonly response: Response;
  constructor(response: Response) {
    super('Authentication did not complete');
    this.response = response;
  }
}

export function trustedOriginsFor(config: Pick<AuthConfig, 'webOrigin'>) {
  return new Set([config.webOrigin, 'tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']);
}

export function createAuthenticatedApp(db: Db, config: AuthConfig, audit: Audit, options: AppOptions = {}) {
  return createAuthenticated(db, config, audit, options).app;
}

// The app plus the pieces the realtime gateway reuses: the same session resolver, Origin list and agent access.
export function createAuthenticated(db: Db, config: AuthConfig, audit: Audit, options: AppOptions = {}) {
  const auth = makeAuth(db, config);
  const sync = options.authzSync ?? options.agentAccess?.sync
    ?? new AuthzSync(db, options.authz ?? unavailableAuthz, undefined, { syncDb: options.authzSyncDb, ...options.authzPendingWait });
  const agentAccess = options.agentAccess ?? new AgentAccess(sync);
  const kb = options.kb ?? new KbService(db, sync);
  const driveClient: DriveClient | undefined = options.driveClient ?? (config.google ? googleDriveClient() : undefined);
  const drive = options.drive ?? new DriveService(db, driveClient, betterAuthDriveTokens(db, auth.api), {
    openToken: async (stored) => symmetricDecrypt({ key: (await auth.$context).secretConfig, data: stored }),
  });
  const extractors = new ExtractorRegistry(urlExtractor());
  extractors.register(kbExtractor(sync.authz));
  const orchestrator = options.orchestrator ?? new Orchestrator(db, audit, agentAccess,
    { serverSecrets: options.serverSecrets, ...options.orchestration, extractors, knowledge: new KbAnswer(sync.authz) });
  const app = new Hono();
  app.use('*', closeAfterTooLarge);
  app.onError((error, c) => {
    const dbCode = 'code' in error ? error.code : undefined;
    const status = 'statusCode' in error ? error.statusCode : undefined;
    const code = error instanceof ApiError ? error.code : error instanceof AuthzUnavailable ? 'UNAVAILABLE'
      : status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : status === 400 ? 'BAD_REQUEST'
      : dbCode === '23505' || dbCode === '23503' || dbCode === '23514' ? 'CONFLICT' : 'INTERNAL';
    return c.json(errorBodyOf(code, error), errors[code][0]);
  });
  const trustedOrigins = trustedOriginsFor(config);
  app.use('/api/*', cors({ origin: (origin) => trustedOrigins.has(origin) ? origin : undefined, credentials: true }));
  app.use('/api/*', ownPagesOnly(trustedOrigins));

  const resolveSession = async (request: Request): Promise<Session | null> => {
    const data = await auth.api.getSession({ headers: request.headers, query: { disableRefresh: true } });
    if (!data?.user.emailVerified) return null;
    const tenantId = data.session.activeOrganizationId;
    if (!tenantId) return null;
    const member = await db.selectFrom('member').select('id').where('userId', '=', data.user.id)
      .where('organizationId', '=', tenantId).executeTakeFirst();
    return member ? { tenantId, userId: data.user.id } : null;
  };
  const resolveUser = async (request: Request): Promise<string | null> => {
    const data = await auth.api.getSession({ headers: request.headers, query: { disableRefresh: true } });
    return data?.user.emailVerified ? data.user.id : null;
  };

  app.use('/api/invitations/*', limitBySource(options.rateLimits?.invitation ?? defaultRateLimits().invitation));

  if (options.notice?.gate !== false) app.use('/api/*', noticeGate(db, resolveSession, options.notice));

  // Better Auth inside one transaction with the membership binding and the audit (below, and the desktop routes).
  const authFlow = async (request: Request, { desktopUser, pairId }: { desktopUser?: string; pairId?: string } = {}): Promise<Response> => {
    const path = new URL(request.url).pathname;
    const callback = path === '/api/auth/callback/google' || path === '/api/auth/callback/github';
    const starting = path === '/api/auth/sign-in/social';
    const desktop = desktopUser !== undefined;
    try {
      const membership = { joined: false };
      const response = await withSystemTenant(db, bellTech, async (tx: DbTransaction) => {
        let loggedInUser: string | undefined;
        let driveLinked: string | undefined;
        let membershipBusy = false;
        let pairRefused = false;
        const scopedAuth = makeAuth(tx, config, async (userId) => {
          const { timeout } = (await sql<{ timeout: string }>`select current_setting('lock_timeout') as timeout`
            .execute(tx)).rows[0];
          await sql`set local lock_timeout = '2s'`.execute(tx);
          try {
            await lockMembership(tx, bellTech);
          } catch (error) {
            membershipBusy = errorCode(error) === '55P03';
            if (membershipBusy) throw new ApiError('UNAVAILABLE');
            throw error;
          }
          await sql`select set_config('lock_timeout', ${timeout}, true)`.execute(tx);
          const user = await tx.selectFrom('user').select('email').where('id', '=', userId).executeTakeFirstOrThrow();
          const email = user.email.toLowerCase();
          const existing = await tx.selectFrom('member').select('id').where('organizationId', '=', bellTech)
            .where('userId', '=', userId).executeTakeFirst();
          const fixture = config.allowedEmails?.has(email) ?? false;
          loggedInUser = userId;
          const pairing = (await getOAuthState())?.serverContext?.pairId as string | undefined;
          const refusePairing = () => {
            pairRefused = true;
            throw new ApiError('FORBIDDEN');
          };
          if (!existing && !fixture) {
            if (pairing !== undefined) return refusePairing();
            if (!await maySignIn(tx, email)) throw new ApiError('FORBIDDEN');
            // No workspace access: a verified invitee can accept, a departed member can export (/api/departed).
            return false;
          }
          await sql`select set_config('app.user_id', ${userId}, true)`.execute(tx);
          if (!existing) {
            await sql`select br_join_as_fixture(${config.initialTier?.(email) ?? 'inner'})`.execute(tx);
            membership.joined = true;
            await sync.markPending(tx, bellTech, [{ type: 'tenant', id: bellTech }]);
          }
          await sql`select br_create_staff(${bellTech}, ${userId})`.execute(tx);
          if (pairing !== undefined && !await pairSignedIn(tx, { tenantId: bellTech, userId }, pairing)) return refusePairing();
          await sql`select set_config('app.user_id', '', true)`.execute(tx);
          return true;
        }, async (email) => {
          await sql`select pg_advisory_xact_lock(hashtextextended(${'signin:' + email}, 0))`.execute(tx);
        }, undefined, (userId) => { driveLinked = userId; }, desktopUser, pairId, () => { pairRefused = true; });
        const existing = path === '/api/auth/sign-out'
          ? await scopedAuth.api.getSession({ headers: request.headers, query: { disableRefresh: true } })
          : null;
        const response = await scopedAuth.handler(request).finally(() => {
          // The auth handler can turn a failed callback into a redirect. A busy workspace is a retryable response.
          if (membershipBusy) throw new ApiError('UNAVAILABLE');
          // Someone else's account, or too late: nothing of this sign-in stays, not even the session.
          if (pairRefused) throw new AuthRollback(html(pairPages.failed, 403, alone));
        });
        if (response.status >= 400 || ((callback || desktop) && !loggedInUser && !driveLinked)) throw new AuthRollback(response);
        if (callback && driveLinked && !loggedInUser) {
          await recordAs(audit, tx, driveLinked, { tenantId: bellTech, actorId: driveLinked, action: 'drive.linked' });
        }

        if (loggedInUser) {
          await recordAs(audit, tx, loggedInUser, { tenantId: bellTech, actorId: loggedInUser, action: 'auth.login', ...(desktop ? { metadata: { client: 'desktop' } } : {}) });
        }
        if (existing?.session.activeOrganizationId === bellTech) {
          const session = await tx.selectFrom('session').select('id').where('id', '=', existing.session.id).executeTakeFirst();
          if (session) throw new Error('Sign-out did not delete the session');
          await recordAs(audit, tx, existing.user.id, { tenantId: bellTech, actorId: existing.user.id, action: 'auth.logout' });
        }
        return response;
      });
      // New member: confirm the tenant roles in OpenFGA (role-based use lists). Retried by the reconciler.
      if (membership.joined) await sync.flush(bellTech, [{ type: 'tenant', id: bellTech }]);
      return response;
    } catch (error) {
      if (!(error instanceof AuthRollback)) throw error;
      if (callback || starting) {
        await withSystemTenant(db, bellTech, (tx) => audit.record(tx, {
          tenantId: bellTech, actorId: null, action: 'auth.login_failed',
          metadata: { stage: callback ? 'callback' : 'sign_in' },
        }));
      }
      return error.response;
    }
  };

  const secure = new URL(config.baseURL).protocol === 'https:';
  const finishURL = new URL(desktopLoginPaths.finish, config.baseURL).href;

  app.get(desktopLoginPaths.start, async (c) => {
    if (!config.google) return html(failurePages.unavailable, 503);
    const params = startParams(new URL(c.req.url));
    if (!params || !browserNavigation(c.req.raw.headers)) return html(failurePages.start, 400);
    const headers = new Headers({ origin: config.webOrigin, 'content-type': 'application/json' });
    const from = c.req.header('x-forwarded-for');
    if (from !== undefined) headers.set('x-forwarded-for', from);
    const started = await authFlow(new Request(new URL('/api/auth/sign-in/social', config.baseURL), {
      method: 'POST', headers,
      body: JSON.stringify({ provider: 'google', callbackURL: finishURL, errorCallbackURL: finishURL }),
    }));
    if (started.status === 429) return html(failurePages.busy, 429);
    const google = z.object({ url: z.url() }).safeParse(started.ok ? await started.json() : null);
    if (!google.success) return html(failurePages.start, 502);
    const going = new Headers({ location: google.data.url, ...quietHeaders });
    for (const cookie of started.headers.getSetCookie()) going.append('set-cookie', cookie);
    going.append('set-cookie', pendingCookie(config.secret, { ...params, expires: Date.now() + startLifetimeSeconds * 1000 }, secure));
    return new Response(null, { status: 302, headers: going });
  });

  const browserUser = async (request: Request, since: number) => {
    const data = await auth.api.getSession({ headers: request.headers, query: { disableRefresh: true } });
    if (!data?.user.emailVerified || new Date(data.session.createdAt).getTime() < since) return null;
    return { userId: data.user.id, email: data.user.email };
  };

  app.get(desktopLoginPaths.finish, async (c) => {
    const pending = readPending(config.secret, c.req.header('cookie') ?? null);
    const session = pending ? await browserUser(c.req.raw, startedAt(pending)) : null;
    if (!pending || !session) return html(failurePages.finish, 400, { 'set-cookie': clearPendingCookie(secure) });
    const given = c.req.query('confirm');
    if (given === undefined) {
      return html(confirmPage(session.email, confirmToken(config.secret, pending, session.userId)), 200);
    }
    if (!confirmed(config.secret, pending, session.userId, given)) {
      return html(failurePages.finish, 400, { 'set-cookie': clearPendingCookie(secure) });
    }
    const code = await withSystemTenant(db, bellTech, (tx) => issueCode(tx, pending, session.userId));
    const location = desktopCallback + '?' + new URLSearchParams({ code, state: pending.state }).toString();
    return new Response(null, { status: 302, headers: { location, 'set-cookie': clearPendingCookie(secure), ...quietHeaders } });
  });

  app.get(desktopLoginPaths.redeem, async (c) => {
    // Spent in its own transaction first: a wrong verifier, or a failure below, still uses the code up.
    const spent = await withSystemTenant(db, bellTech, (tx) => spendCode(tx, c.req.query('code') ?? ''));
    if (!spent) return html(failurePages.redeem, 400);
    const failed = async (body: string = failurePages.redeem) => {
      await withSystemTenant(db, bellTech, (tx) => audit.record(tx, {
        tenantId: bellTech, actorId: null, action: 'auth.login_failed', metadata: { stage: 'desktop_redeem' },
      }));
      return html(body, 400);
    };
    if (!appNavigation(c.req.raw.headers)) return failed();
    const current = await auth.api.getSession({ headers: c.req.raw.headers, query: { disableRefresh: true } });
    if (current && current.user.id !== spent.user) return failed(failurePages.otherUser);
    if (!redeemable(spent, c.req.query('verifier') ?? '')) return failed();
    // Better Auth sees no query string: the code and the verifier stop here.
    const response = await authFlow(new Request(new URL(desktopLoginPaths.redeem, config.baseURL), { headers: c.req.raw.headers }), { desktopUser: spent.user });
    if (response.status !== 302) return failed();
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(quietHeaders)) headers.set(name, value);
    return new Response(null, { status: 303, headers });
  });

  // Confirming one pairing (pair-confirm.ts). start: the link in the window that asked, or the App's.
  app.get(pairPaths.start, async (c) => {
    const params = pairParams(new URL(c.req.url));
    if (!params || !isPage(c.req.raw.headers) || !fromUs(c.req.raw.headers)) return html(pairPages.start, 400, alone);
    if (!config[params.provider]) return html(pairPages.unavailable, 503, alone);
    const headers = new Headers({ origin: config.webOrigin, 'content-type': 'application/json' });
    const from = c.req.header('x-forwarded-for');
    if (from !== undefined) headers.set('x-forwarded-for', from);
    const back = new URL(pairPaths.finish, config.baseURL).href;
    const started = await authFlow(new Request(new URL('/api/auth/sign-in/social', config.baseURL), {
      method: 'POST', headers,
      // Without the prompt a provider the browser is signed in to answers at once, with nobody there.
      body: JSON.stringify({ provider: params.provider, callbackURL: back, errorCallbackURL: back,
        additionalParams: { prompt: 'select_account' } }),
    }), { pairId: params.id });
    if (started.status === 429) return html(pairPages.busy, 429, alone);
    const provider = z.object({ url: z.url() }).safeParse(started.ok ? await started.json() : null);
    if (!provider.success) return html(pairPages.start, 502, alone);
    const going = new Headers({ location: provider.data.url, ...quietHeaders });
    for (const cookie of started.headers.getSetCookie()) going.append('set-cookie', cookie);
    going.append('set-cookie', pairCookie(config.secret, { id: params.id, expires: Date.now() + pairLifetimeSeconds * 1000 }, secure));
    return new Response(null, { status: 302, headers: going });
  });

  app.get(pairPaths.finish, async (c) => {
    const failed = () => html(pairPages.failed, 400, { ...alone, 'set-cookie': clearPairCookie(secure) });
    // The page has the token of the button: a script of another window of ours must not read it.
    if (!isPage(c.req.raw.headers)) return html(pairPages.failed, 400, alone);
    const pending = readPair(config.secret, c.req.header('cookie') ?? null);
    const person = pending ? await browserUser(c.req.raw, pairStartedAt(pending)) : null;
    if (!pending || !person) return failed();
    const session = { tenantId: bellTech, userId: person.userId };
    const given = c.req.query('confirm');
    if (given === undefined) {
      const device = await withSession(db, session, (tx) => pairDevice(tx, session, pending.id));
      return device === undefined ? failed() : html(pairPage(config.secret, pending, person, device), 200, alone);
    }
    if (!pairConfirmed(config.secret, pending, person.userId, given)) return failed();
    const confirmed = await withSession(db, session, async (tx) => {
      if (!await confirmPairing(tx, session, pending.id)) return false;
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'bridge.pairing_confirmed', objectId: pending.id });
      return true;
    });
    return confirmed ? html(pairPages.done, 200, { ...alone, 'set-cookie': clearPairCookie(secure) }) : failed();
  });

  app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
    const request = c.req.raw;
    const path = new URL(request.url).pathname;
    if (!authRoutes.has(request.method + ' ' + path)) return c.json(errorBody('NOT_FOUND'), 404);
    if (path === '/api/auth/get-session') {
      const response = await auth.handler(request);
      if (!response.ok) return response;
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      return Response.json(publicSession.parse(await response.json()), { status: response.status, headers });
    }
    if (path === '/api/auth/sign-in/social') {
      const body: unknown = await request.clone().json().catch(() => null);
      if (typeof body !== 'object' || body === null || Array.isArray(body)
          || Object.keys(body).some((key) => !signInFields.has(key))) return c.json(errorBody('BAD_REQUEST'), 400);
      const provider = 'provider' in body ? body.provider : undefined;
      if (typeof provider !== 'string' || !signInProviders.has(provider)) return c.json(errorBody('BAD_REQUEST'), 400);
      if (provider === 'google' && !config.google) {
        return c.json({ error: { code: 'GOOGLE_LOGIN_UNAVAILABLE', message: '此環境尚未設定 Google 登入。', retryable: false } }, 503);
      }
      if (provider === 'github' && !config.github) {
        return c.json({ error: { code: 'LOGIN_PROVIDER_UNAVAILABLE', message: '此環境尚未設定 GitHub 登入。', retryable: false } }, 503);
      }
    }
    return authFlow(request);
  });
  interface InviteRow {
    id: string; tenant_id: string; email: string; tier: Tier; channel_ids: string; status: string;
    inviter_id: string; expires_at: Date; created_at: Date;
  }
  const inviteColumns = sql`id, "organizationId" as tenant_id, email, tier, "channelIds" as channel_ids,
    status, "inviterId" as inviter_id, "expiresAt" as expires_at, "createdAt" as created_at`;
  const inviteView = (row: InviteRow) => invitationRecord.parse({
    ...row, channel_ids: row.channel_ids ? row.channel_ids.split(',') : [],
    expires_at: row.expires_at.toISOString(), created_at: row.created_at.toISOString(),
  });
  const requireMember = async (request: Request) => {
    const session = await resolveSession(request);
    if (!session) throw new ApiError('UNAUTHORIZED');
    return session;
  };
  const findInvite = async (tx: DbTransaction, tenantId: string, id: string) =>
    (await sql<InviteRow>`select ${inviteColumns} from "invitation"
      where "organizationId" = ${tenantId} and id = ${id} for update`.execute(tx)).rows.at(0);

  app.use('/api/invitations/*', bodyLimit({ maxSize: 128 * 1024, onError: (c) =>
    c.json(errorBody('PAYLOAD_TOO_LARGE'), 413) }));

  app.get('/api/invitations', async (c) => {
    const session = await requireMember(c.req.raw);
    return c.json(await withSession(db, session, async (tx) => {
      const core = await sync.check(tx, session, 'manage_tiers');
      const inner = core || await sync.check(tx, session, 'invite_outer');
      if (!inner) return invitationList.parse({ items: [] });
      const result = await sql<InviteRow & { stands: boolean }>`select ${inviteColumns},
          (tier <> 'core' or "inviterId" is not distinct from br_workspace_admin())
            and br_may_invite((select t.tier from member_tiers t
              where t.tenant_id = "organizationId" and t.user_id = "inviterId"), tier) as stands
        from "invitation"
        where "organizationId" = ${session.tenantId} and status = 'pending' and "expiresAt" > now()
          ${core ? sql`` : sql`and "inviterId" = ${session.userId}`}
        order by "createdAt" desc, id`.execute(tx);
      return invitationList.parse({ items: result.rows.map(({ stands, ...row }) =>
        inviteView(stands ? row : { ...row, status: 'expired' })) });
    }));
  });

  /**
   * One invitation, made as the caller with every check here: also what a prepared invitation becomes when its person
   * presses the card (change-drafts.ts). The caller of this holds the membership lock.
   */
  const makeInvite: InvitationMaker = async (tx, session, headers, { email, tier, channelIds, expiresAt }) => {
    await refuseWhileComputerUse(tx, session);
    const scoped = makeAuth(tx, config, undefined, undefined, {
      beforeCreateInvitation: async ({ inviter, organization }) => {
        if (inviter.id !== session.userId || organization.id !== session.tenantId) throw new ApiError('FORBIDDEN');
        await sync.require(tx, session, `invite_${tier}`);
        if (tier === 'core') await requireWorkspaceAdmin(tx);
        await assertTierVisible(tx, session.tenantId, tier);
        if (tier === 'guest' && !channelIds.length) throw new ApiError('BAD_REQUEST');
        const aboveTier: string[] = [];
        for (const channelId of channelIds) {
          const member = (await sql`select 1 where br_channel_role(${session.tenantId}, ${channelId}) is not null`.execute(tx)).rows;
          if (!member.length) throw new ApiError('FORBIDDEN');
          const unit = (await sql`select 1 from channels where tenant_id = ${session.tenantId} and id = ${channelId}
            and unit_id is not null`.execute(tx)).rows;
          if (unit.length) throw new ApiError('UNIT_CHANNEL');
          const fits = (await sql<{ ok: boolean }>`select br_data_level_rank(c.data_level)
              <= coalesce(br_data_level_rank(br_tier_max_level(${tier})), -1) as ok
            from channels c where c.tenant_id = ${session.tenantId} and c.id = ${channelId}`.execute(tx)).rows.at(0)?.ok === true;
          if (!fits) aboveTier.push(channelId);
        }
        if (aboveTier.length) throw new ApiError('INVITATION_CHANNEL_LEVEL', undefined, aboveTier);
        if (expiresAt) return { data: { expiresAt } };
      },
    });
    const created = await scoped.api.createInvitation({
      headers, body: { email, role: 'member', organizationId: session.tenantId,
        tier, channelIds: channelIds.join(',') },
    }).catch((error: unknown) => {
      // The library's own refusals, as the codes app.onError gives them; the change drafts' routes have another one.
      const status = error instanceof APIError ? error.statusCode : undefined;
      if (status === 400 || status === 401 || status === 403) {
        throw new ApiError(status === 400 ? 'BAD_REQUEST' : status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN');
      }
      throw error;
    });
    const row = await findInvite(tx, session.tenantId, created.id);
    if (!row) throw new Error('Invitation unavailable after creation');
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'invitation.created', objectId: row.id,
      metadata: { tier, channel_count: channelIds.length } });
    return invitationCreated.parse({ ...inviteView(row), invite_url: new URL('/invite/' + row.id, config.webOrigin).href });
  };

  app.post('/api/invitations', async (c) => {
    const session = await requireMember(c.req.raw);
    const input = invitationCreate.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const { email, tier, expires_at } = input.data;
    const channelIds = [...new Set(input.data.channel_ids)];
    const expiresAt = expires_at ? new Date(expires_at) : undefined;
    if (expiresAt && (expiresAt.getTime() <= Date.now() || expiresAt.getTime() > Date.now() + 30 * 86_400_000)) {
      throw new ApiError('BAD_REQUEST');
    }
    const created = await withSession(db, session, async (tx) => {
      await lockMembership(tx, session.tenantId);
      return makeInvite(tx, session, c.req.raw.headers, { email, tier, channelIds, expiresAt });
    });
    return c.json(created, 201);
  });

  app.delete('/api/invitations/:id', async (c) => {
    const session = await requireMember(c.req.raw);
    const id = c.req.param('id');
    await withSession(db, session, async (tx) => {
      await lockMembership(tx, session.tenantId);
      const core = await sync.check(tx, session, 'manage_tiers');
      if (!core) await sync.require(tx, session, 'invite_outer');
      const invite = await findInvite(tx, session.tenantId, id);
      if (!invite) throw new ApiError('NOT_FOUND');
      if (!core && invite.inviter_id !== session.userId) throw new ApiError('FORBIDDEN');
      if (invite.status !== 'pending') throw new ApiError('CONFLICT');
      await makeAuth(tx, config).api.cancelInvitation({ headers: c.req.raw.headers, body: { invitationId: id } });
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'invitation.canceled', objectId: id });
    });
    return c.body(null, 204);
  });

  app.post('/api/invitations/:id/accept', async (c) => {
    const headers = c.req.raw.headers;
    const authSession = await auth.api.getSession({ headers, query: { disableRefresh: true } });
    if (!authSession?.user.emailVerified) throw new ApiError('UNAUTHORIZED');
    const { id: userId, email } = authSession.user;
    const session = { tenantId: bellTech, userId };
    const id = c.req.param('id');
    const result = await withSession(db, session, async (tx) => {
      await lockMembership(tx, bellTech);
      const invite = await findInvite(tx, bellTech, id);
      if (invite?.status !== 'pending' || invite.expires_at.getTime() <= Date.now()) throw new ApiError('NOT_FOUND');
      if (invite.email.toLowerCase() !== email.toLowerCase()) throw new ApiError('FORBIDDEN');
      const member = await tx.selectFrom('member').select('id').where('organizationId', '=', bellTech)
        .where('userId', '=', userId).executeTakeFirst();
      if (member) throw new ApiError('CONFLICT');
      await assertTierVisible(tx, bellTech, invite.tier);
      const firstCore = invite.tier === 'core' && (await sql<{ ok: boolean }>`select br_is_first_core_invitation(${id}) as ok`
        .execute(tx)).rows.at(0)?.ok === true;
      if (!firstCore && invite.tier === 'core' && invite.inviter_id !== await workspaceAdmin(tx)) throw new ApiError('FORBIDDEN');
      const mayInvite = (await sql<{ ok: boolean }>`select br_invitation_inviter_may_invite(${id}) as ok`.execute(tx))
        .rows.at(0)?.ok === true;
      if (!firstCore && !mayInvite) throw new ApiError('FORBIDDEN');
      const objects: { type: 'tenant' | 'channel'; id: string }[] = [{ type: 'tenant', id: bellTech }];
      const scoped = makeAuth(tx, config, undefined, undefined, {
        afterAcceptInvitation: async ({ invitation, member }) => {
          if (invitation.id !== id || member.userId !== userId) throw new ApiError('FORBIDDEN');
          if (firstCore) await sql`select br_apply_first_core_invitation(${id})`.execute(tx);
          const added = firstCore ? []
            : (await sql<{ channel_id: string }>`select channel_id from br_apply_invitation(${id})`.execute(tx)).rows;
          await sql`select br_create_staff(${bellTech}, ${userId})`.execute(tx);
          for (const row of added) objects.push({ type: 'channel', id: row.channel_id });
          await sync.markPending(tx, bellTech, objects);
          const skipped = (await sql<{ n: number }>`select count(*)::int as n
            from unnest(string_to_array(${invite.channel_ids}, ',')) as c(id)
            where not br_channel_member_level_ok(${bellTech}, c.id, ${userId}, false)`.execute(tx)).rows.at(0)?.n ?? 0;
          await audit.record(tx, { tenantId: bellTech, actorId: userId, action: 'invitation.accepted', objectId: id,
            metadata: { tier: invite.tier, channel_count: added.length, skipped_channel_count: skipped,
              ...firstCore && { first_core: true } } });
          await auditHeld(tx, audit, bellTech, userId);
          if (invite.tier === 'core') {
            const name = (await sql<{ name: string }>`select name from "user" where id = ${userId}`.execute(tx)).rows.at(0)?.name ?? '';
            const { core } = await tierNames(tx, bellTech);
            await notifyCoreChange(tx, orchestrator, session, [], firstCore
              ? `${name} 接受了 Bell Tech 的第一張邀請，成為${core}和主要管理員，立即生效。`
              : `${name} 接受了主要管理員的邀請，直接加入${core}，立即生效。`);
          }
        },
      });
      await scoped.api.acceptInvitation({ headers, body: { invitationId: id } });
      return { objects, tier: invite.tier };
    });
    await sync.flush(bellTech, result.objects);
    return c.json(invitationAccepted.parse({ tenant_id: bellTech, tier: tier.parse(result.tier) }));
  });

  app.get(driveApiPaths.status, async (c) => {
    const session = await requireMember(c.req.raw);
    return c.json(driveStatus.parse({ available: drive.available, linked: await drive.linked(session.userId) }));
  });

  // Starts Google's consent for drive.readonly on the signed-in person's own Google account. The scope is fixed
  // here, never taken from the request. The callback (/api/auth/callback/google) stores the grant and audits it.
  app.post(driveApiPaths.link, async (c) => {
    const session = await requireMember(c.req.raw);
    const input = driveLinkRequest.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    if (!config.google || !drive.available) {
      return c.json({ error: { code: 'GOOGLE_LOGIN_UNAVAILABLE', message: '此環境尚未設定 Google 登入。', retryable: false } }, 503);
    }
    if (!(await drive.signsInWithGoogle(session.userId))) {
      throw new ApiError('CONFLICT', '你是用 GitHub 登入的；Google Drive 只能連結到用 Google 登入的帳號。');
    }
    const target = new URL(driveReturnPath(input.data.return_to), config.webOrigin);
    const back = (target.origin === new URL(config.webOrigin).origin ? target : new URL(driveDefaultReturn, config.webOrigin)).href;
    const { headers, response } = await auth.api.linkSocialAccount({
      headers: c.req.raw.headers, returnHeaders: true,
      body: {
        provider: 'google', scopes: [driveScope], callbackURL: back, errorCallbackURL: back, disableRedirect: true,
        additionalParams: { access_type: 'offline', prompt: 'consent' },
      },
    });
    for (const value of headers.getSetCookie()) c.header('set-cookie', value, { append: true });
    return c.json(driveLinkStart.parse({ url: response.url }));
  });

  app.delete(driveApiPaths.link, async (c) => {
    const session = await requireMember(c.req.raw);
    const grant = await withSession(db, session, async (tx) => {
      const deleted = await drive.unlink(tx, session.userId);
      if (deleted) await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'drive.unlinked' });
      return deleted;
    });
    if (await drive.revoke(grant)) return c.body(null, 204);
    await recordRevokeFailure(db, audit, { tenantId: session.tenantId, actorId: session.userId, userId: session.userId });
    return c.json(driveUnlinked.parse({ google_confirmed: false }));
  });

  app.route('/', createApp(db, resolveSession, audit, {
    ...options, authzSync: sync, agentAccess, orchestrator, kb, drive, resolveUser, makeInvite,
    pairProviders: providers.filter((name) => config[name] !== undefined),
  }));
  return { app, resolveSession, trustedOrigins, agentAccess, authzSync: sync, orchestrator, kb, drive };
}
