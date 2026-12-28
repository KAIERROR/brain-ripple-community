import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import type { DbTransaction } from './db.ts';

export const desktopLoginPaths = {
  start: '/api/auth/desktop/start',
  finish: '/api/auth/desktop/finish',
  redeem: '/api/auth/desktop/redeem',
} as const;

export const desktopCallback = 'brainripple://auth/callback';
export const codeLifetimeMs = 60_000;
/** The browser part (Google and the confirmation) must end within this time. */
export const startLifetimeSeconds = 600;
const cookieName = 'br_desktop_login';
const codePrefix = 'br-desktop-login:';
// 32 random bytes in base64url: 43 characters (RFC 7636 allows 43 to 128 for the verifier).
const token = /^[A-Za-z0-9_-]{43,128}$/;
const challengeShape = /^[A-Za-z0-9_-]{43}$/;

/** Only the app's own navigation (WKWebView sends `none` for it; a link, a form or a page script sends something else). */
export const appNavigation = (headers: Headers) => headers.get('sec-fetch-site') === 'none';

/** Step 1 is opened by `/usr/bin/open`: `none`, or nothing from a browser too old to say; never another site's page. */
export const browserNavigation = (headers: Headers) => (headers.get('sec-fetch-site') ?? 'none') === 'none';

/** When step 1 was opened (the cookie keeps only its end). */
export const startedAt = (pending: Pending) => pending.expires - startLifetimeSeconds * 1000;

/** No query string, cache or referrer for these pages (they carry the state, the code or the verifier). */
export const quietHeaders = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
} as const;

export const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

export const mac = (secret: string, value: string) => createHmac('sha256', secret).update(value).digest('base64url');

export const same = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** What step 1 sends, checked; null when anything is missing or malformed. */
export function startParams(url: URL): { state: string; challenge: string } | null {
  const state = url.searchParams.get('state') ?? '';
  const challenge = url.searchParams.get('code_challenge') ?? '';
  if (url.searchParams.get('code_challenge_method') !== 'S256') return null;
  if (!token.test(state) || !challengeShape.test(challenge)) return null;
  return { state, challenge };
}

export interface Pending { state: string; challenge: string; expires: number }

/** The signed cookie that carries step 1 to step 3. */
export function pendingCookie(secret: string, pending: Pending, secure: boolean) {
  const value = [pending.state, pending.challenge, String(pending.expires)].join('.');
  return `${cookieName}=${value}.${mac(secret, value)}; Path=/api/auth/desktop; HttpOnly; SameSite=Lax; Max-Age=${String(startLifetimeSeconds)}${secure ? '; Secure' : ''}`;
}

export const clearPendingCookie = (secure: boolean) =>
  `${cookieName}=; Path=/api/auth/desktop; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;

export function readPending(secret: string, cookieHeader: string | null, now = Date.now()): Pending | null {
  const raw = (cookieHeader ?? '').split(/;\s*/).find((part) => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const parts = raw?.split('.') ?? [];
  if (parts.length !== 4) return null;
  const [state = '', challenge = '', expires = '', signature = ''] = parts;
  if (!same(signature, mac(secret, [state, challenge, expires].join('.')))) return null;
  const until = Number(expires);
  if (!Number.isSafeInteger(until) || until <= now) return null;
  if (!token.test(state) || !challengeShape.test(challenge)) return null;
  return { state, challenge, expires: until };
}

/** The confirmation link's token: only the confirmation page shows it, and it is bound to this start and person. */
export const confirmToken = (secret: string, pending: Pending, userId: string) =>
  mac(secret, ['confirm', pending.state, pending.challenge, String(pending.expires), userId].join('.'));

export const confirmed = (secret: string, pending: Pending, userId: string, given: string | null) =>
  given !== null && same(given, confirmToken(secret, pending, userId));

export const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);

export const page = (title: string, body: string) => `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
</head><body><h1>${escape(title)}</h1>${body}</body></html>`;

export function confirmPage(email: string, token: string) {
  const href = `${desktopLoginPaths.finish}?confirm=${encodeURIComponent(token)}`;
  return page('登入 Brain Ripple 桌面版', `<p>要用 <strong>${escape(email)}</strong> 登入這台電腦上的 Brain Ripple 桌面版嗎？</p>
<p>如果你沒有在桌面版按「用瀏覽器登入」，請關掉這一頁，不要按下面的按鈕。</p>
<p><a href="${escape(href)}">登入桌面版</a></p>`);
}

export const failurePages = {
  start: page('沒有開始登入', '<p>這個登入連結不完整或已失效。請回到 Brain Ripple 桌面版，再按一次「用瀏覽器登入」。</p>'),
  finish: page('桌面版登入沒有完成', '<p>登入已逾時，或不是從桌面版開始的。請回到 Brain Ripple 桌面版，再按一次「用瀏覽器登入」。</p>'),
  redeem: page('桌面版登入沒有完成', '<p>登入代碼已過期、已用過或不相符。請回到登入頁，再按一次「用 Google 帳號登入」。</p><p><a href="/">回到登入頁</a></p>'),
  otherUser: page('這個視窗已經登入另一個帳號', '<p>沒有換帳號。要用別的帳號，請先在 Brain Ripple 登出，再按「用 Google 帳號登入」。</p><p><a href="/">回到 Brain Ripple</a></p>'),
  busy: page('登入太頻繁', '<p>短時間內登入太多次，請等一下再回到 Brain Ripple 桌面版按「用瀏覽器登入」。</p>'),
  unavailable: page('此環境尚未設定 Google 登入', '<p>請聯絡主要管理員。</p>'),
} as const;

export const html = (body: string, status: number, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...quietHeaders, ...extra } });

/** Step 3: a new one-time code, kept only as its hash (Better Auth's verification table, as its own OAuth state). */
export async function issueCode(tx: DbTransaction, pending: Pending, userId: string, now = Date.now()) {
  // Codes nobody redeemed are cleared with every other expired row by Better Auth's own verification cleanup.
  const code = randomBytes(32).toString('base64url');
  await sql`insert into "verification" (id, identifier, value, "expiresAt")
    values (${randomBytes(16).toString('hex')}, ${codePrefix + challengeOf(code)},
      ${JSON.stringify({ user: userId, challenge: pending.challenge, state: pending.state })}, ${new Date(now + codeLifetimeMs)})`.execute(tx);
  return code;
}

/** Step 4, first half: the code is deleted whatever follows (one use). Null when there was no such code. */
export async function spendCode(tx: DbTransaction, code: string) {
  if (!token.test(code)) return null;
  const row = (await sql<{ value: string; expiresAt: Date }>`delete from "verification" where identifier = ${codePrefix + challengeOf(code)}
    returning value, "expiresAt"`.execute(tx)).rows.at(0);
  if (!row) return null;
  const value = JSON.parse(row.value) as { user: string; challenge: string };
  return { user: value.user, challenge: value.challenge, expires: row.expiresAt.getTime() };
}

/** Step 4, second half: still in time, and the verifier is the one whose hash started this (PKCE S256). */
export const redeemable = (spent: { challenge: string; expires: number } | null, verifier: string, now = Date.now()) =>
  spent !== null && spent.expires > now && token.test(verifier) && same(challengeOf(verifier), spent.challenge);
