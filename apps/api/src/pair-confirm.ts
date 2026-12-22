import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { z } from 'zod';
import { BridgePairRequestId, bridgePairAsked } from '@brain-ripple/contracts/bridge';
import type { bridgePair, bridgePairAsk, bridgePairState } from '@brain-ripple/contracts/bridge';
import type { DbSession, DbTransaction } from './db.ts';
import { escape, mac, page, same } from './desktop-login.ts';
import { ApiError } from './http.ts';

// Before a Bridge is paired, its owner says who they are again, on the sign-in provider's account choice, and then
// presses a button on a page that names the device. A signed-in window alone (or whoever holds its cookie) pairs nothing.

export const pairPaths = { start: '/api/auth/pair/start', finish: '/api/auth/pair/finish' } as const;
/** From asking to the button in the browser. */
export const pairLifetimeSeconds = 600;
/** From the button to the pairing. */
const spendSeconds = 180;
const cookieName = 'br_pair';

const secretHash = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** A page's script can ask for these addresses too, but only the browser itself shows them as a page. */
export const isPage = (headers: Headers) => headers.get('sec-fetch-dest') === 'document';
/** The link in our own window, or an address opened by the App; never another site's page. */
export const fromUs = (headers: Headers) => ['none', 'same-origin', 'same-site'].includes(headers.get('sec-fetch-site') ?? '');
/** Another window of ours cannot read these pages through the one that opened them. */
export const alone = { 'cross-origin-opener-policy': 'same-origin' } as const;

export const providers = ['google', 'github'] as const;
export type Provider = typeof providers[number];

export function startParams(url: URL): { id: string; provider: Provider } | null {
  const id = BridgePairRequestId.safeParse(url.searchParams.get('request'));
  const provider = providers.find((name) => name === url.searchParams.get('provider'));
  return id.success && provider ? { id: id.data, provider } : null;
}

export interface PendingPair { id: string; expires: number }
const signed = (pending: PendingPair) => ['pair', pending.id, String(pending.expires)].join('.');

export const pairCookie = (secret: string, pending: PendingPair, secure: boolean) =>
  `${cookieName}=${pending.id}.${String(pending.expires)}.${mac(secret, signed(pending))}; Path=/api/auth/pair; HttpOnly; SameSite=Lax; Max-Age=${String(pairLifetimeSeconds)}${secure ? '; Secure' : ''}`;

export const clearPairCookie = (secure: boolean) =>
  `${cookieName}=; Path=/api/auth/pair; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;

export function readPair(secret: string, cookieHeader: string | null, now = Date.now()): PendingPair | null {
  const raw = (cookieHeader ?? '').split(/;\s*/).find((part) => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const parts = raw?.split('.') ?? [];
  if (parts.length !== 3) return null;
  const [id = '', expires = '', signature = ''] = parts;
  const pending = { id, expires: Number(expires) };
  if (!Number.isSafeInteger(pending.expires) || pending.expires <= now) return null;
  return BridgePairRequestId.safeParse(id).success && same(signature, mac(secret, signed(pending))) ? pending : null;
}

/** When the provider was asked (the cookie keeps only its end). */
export const pairStartedAt = (pending: PendingPair) => pending.expires - pairLifetimeSeconds * 1000;

const confirmToken = (secret: string, pending: PendingPair, userId: string) =>
  mac(secret, ['pair-confirm', pending.id, String(pending.expires), userId].join('.'));
export const pairConfirmed = (secret: string, pending: PendingPair, userId: string, given: string) =>
  same(given, confirmToken(secret, pending, userId));

export function pairPage(secret: string, pending: PendingPair, person: { userId: string; email: string }, device: string) {
  const href = `${pairPaths.finish}?confirm=${encodeURIComponent(confirmToken(secret, pending, person.userId))}`;
  return page('連接這台電腦', `<p>要讓 <strong>${escape(device)}</strong> 用 <strong>${escape(person.email)}</strong> 的身分執行你的 Agent 嗎？</p>
<p>如果你剛才沒有在 Brain Ripple 按「配對這台電腦的 Brain Bridge」，或不認得這個裝置名稱，請關掉這一頁，不要按下面的按鈕。</p>
<p><a href="${escape(href)}">連接這台電腦</a></p>`);
}

// The button the person pressed in Brain Ripple (settings page); 「連接這台電腦」 is only this page's own button.
const again = '請回到 Brain Ripple，再按一次「配對這台電腦的 Brain Bridge」。';
export const pairPages = {
  done: page('確認好了', '<p>請回到 Brain Ripple，連接會自動完成。這一頁可以關掉。</p>'),
  start: page('沒有開始確認', `<p>這個連結不完整或已失效。${again}</p>`),
  failed: page('沒有確認', `<p>確認已逾時、已經用過，或登入的不是要連接電腦的那個人。沒有連接任何電腦。${again}</p>`),
  busy: page('太頻繁了', `<p>短時間內試太多次。請等一下，${again}</p>`),
  unavailable: page('此環境尚未設定這個登入方式', '<p>請聯絡主要管理員。</p>'),
} as const;

// ---- The request, always read and written as its own person (row security) ----------------------------------------

/** The provider this person signs in with, of those set up here. The oldest one: a linked Drive account comes later. */
async function signInProvider(tx: DbTransaction, userId: string, setUp: readonly Provider[]): Promise<Provider> {
  const row = (await sql<{ provider: Provider }>`select "providerId" as provider from "account"
    where "userId" = ${userId} and "providerId" = any(${[...setUp]}::text[]) order by "createdAt" limit 1`.execute(tx)).rows.at(0);
  return row?.provider ?? setUp.at(0) ?? 'google';
}

export async function askPairing(tx: DbTransaction, session: DbSession, device: z.infer<typeof bridgePairAsk>, setUp: readonly Provider[]) {
  await sql`delete from bridge_pair_requests where tenant_id = ${session.tenantId} and user_id = ${session.userId}
    and expires_at <= now()`.execute(tx);
  const id = 'bpr_' + randomUUID();
  const secret = randomBytes(32).toString('base64url');
  const row = (await sql<{ expires_at: Date }>`insert into bridge_pair_requests
      (id, tenant_id, user_id, device_name, desktop_key, secret_hash, expires_at)
    values (${id}, ${session.tenantId}, ${session.userId}, ${device.device_name}, ${device.desktop_key ?? null}, ${secretHash(secret)},
      now() + make_interval(secs => ${pairLifetimeSeconds})) returning expires_at`.execute(tx)).rows.at(0);
  if (!row) throw new Error('Pair request insert returned nothing');
  const provider = await signInProvider(tx, session.userId, setUp);
  return bridgePairAsked.parse({ id, secret, expires_at: row.expires_at.toISOString(),
    start_path: pairPaths.start + '?' + new URLSearchParams({ request: id, provider }).toString() });
}

export async function pairingState(tx: DbTransaction, session: DbSession, id: string): Promise<z.infer<typeof bridgePairState>> {
  const row = (await sql<{ confirmed: boolean }>`select confirmed_at is not null as confirmed from bridge_pair_requests
    where tenant_id = ${session.tenantId} and user_id = ${session.userId} and id = ${id} and expires_at > now()`.execute(tx)).rows.at(0);
  return { state: row ? row.confirmed ? 'confirmed' : 'waiting' : 'gone' };
}

/** The provider just answered for this request. False when it is not a waiting request of the person who signed in. */
export async function pairSignedIn(tx: DbTransaction, session: DbSession, id: string) {
  return (await sql`update bridge_pair_requests set signed_in_at = now()
    where tenant_id = ${session.tenantId} and user_id = ${session.userId} and id = ${id}
      and confirmed_at is null and expires_at > now() returning id`.execute(tx)).rows.length === 1;
}

export async function pairDevice(tx: DbTransaction, session: DbSession, id: string) {
  return (await sql<{ device_name: string }>`select device_name from bridge_pair_requests
    where tenant_id = ${session.tenantId} and user_id = ${session.userId} and id = ${id}
      and signed_in_at is not null and confirmed_at is null and expires_at > now()`.execute(tx)).rows.at(0)?.device_name;
}

export async function confirmPairing(tx: DbTransaction, session: DbSession, id: string) {
  return (await sql`update bridge_pair_requests set confirmed_at = now(), expires_at = now() + make_interval(secs => ${spendSeconds})
    where tenant_id = ${session.tenantId} and user_id = ${session.userId} and id = ${id}
      and signed_in_at is not null and confirmed_at is null and expires_at > now() returning id`.execute(tx)).rows.length === 1;
}

/** One confirmation, one pairing: the row goes in the transaction that adds the Bridge. */
export async function spendPairing(tx: DbTransaction, session: DbSession, pair: z.infer<typeof bridgePair>) {
  const spent = (await sql`delete from bridge_pair_requests
    where tenant_id = ${session.tenantId} and user_id = ${session.userId} and id = ${pair.confirmation.id}
      and secret_hash = ${secretHash(pair.confirmation.secret)} and device_name = ${pair.device_name}
      and desktop_key is not distinct from ${pair.desktop_key ?? null}
      and confirmed_at is not null and expires_at > now() returning id`.execute(tx)).rows;
  if (spent.length !== 1) throw new ApiError('PAIRING_NOT_CONFIRMED');
}
