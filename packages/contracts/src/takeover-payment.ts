import { z } from 'zod';

import { desktopProof } from './desktop.ts';
import { ApprovalId, TaskId } from './ids.ts';

const timestamp = z.iso.datetime({ offset: true });

const hostLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const originPattern = new RegExp(`^https://${hostLabel}(?:\\.${hostLabel})*(?::([1-9][0-9]{0,4}))?$`);
export const webOrigin = z.string().max(300).refine((value) => {
  const port = originPattern.exec(value)?.[1];
  if (!originPattern.test(value)) return false;
  return port === undefined || (Number(port) !== 443 && Number(port) <= 65535);
}, 'not_an_https_origin');

// ---- 「請你接手」 ---------------------------------------------------------------------------------------------------
export const takeoverReason = z.enum(['sign_in', 'verification_code', 'passkey', 'captcha', 'card_security_code', 'other']);
export type TakeoverReason = z.infer<typeof takeoverReason>;
export const takeoverReasonText: Readonly<Record<TakeoverReason, string>> = {
  sign_in: '這個網站要登入',
  verification_code: '網站要驗證碼',
  passkey: '網站要用通行金鑰登入',
  captcha: '網站要確認你是真人',
  card_security_code: '要輸入信用卡背面的安全碼',
  other: '這一步需要你親自操作',
};
/** A card not answered within this many minutes expires (set by the database); the task then waits for its owner,
 *  who may start it again. The Agent never goes on by itself. */
export const takeoverMinutes = 15;

/** Bridge event: the Agent hands the page to the original asker. */
export const takeoverRequestEvent = z.object({
  type: z.literal('takeover_request'),
  reason: takeoverReason,
  site_origin: webOrigin,
  /** Shown as 「Agent 的說法」, never as the system's words. */
  note: z.string().max(500),
});

export const takeoverState = z.enum(['waiting', 'done', 'cancelled', 'expired']);
export const TakeoverId = z.string().regex(/^tko_[A-Za-z0-9_-]{1,64}$/);
export const takeoverCard = z.object({
  id: TakeoverId,
  task_id: TaskId,
  agent_name: z.string().max(100),
  reason: takeoverReason,
  site_origin: webOrigin,
  note: z.string().max(500),
  state: takeoverState,
  created_at: timestamp,
  expires_at: timestamp,
  resolved_at: timestamp.nullable(),
  reopened_at: timestamp.nullable().optional(),
});
export type TakeoverCard = z.infer<typeof takeoverCard>;
export const takeoverResolve = z.strictObject({ result: z.enum(['done', 'cancel']), desktop_proof: desktopProof.optional() });
/** The same 400 as the screen says it on this card: which button, where, and that stopping still works here. */
export const takeoverDesktopOnlyText = '電腦操作（Computer Use）開著時，請在桌面 App 按「完成了，繼續」。要停下來的話，在這裡按「不做了」就可以。';
export const takeoverList = z.object({ items: takeoverCard.array() });
/** GET takeoverPaths.bridgeState — the claiming Bridge polls its card: go on only on `done`; on `cancelled` or
 *  `expired` give the page back and end the run (`expired`: complete with any status; the task stays on_hold). */
export const bridgeTakeoverState = z.object({ id: TakeoverId, state: takeoverState });

export const takeoverPaths = {
  list: '/api/takeovers', // GET (session) → takeoverList: my cards, newest first
  resolve: (id: string) => `/api/takeovers/${id}`, // POST (session) takeoverResolve → takeoverCard
  reopen: (id: string) => `/api/takeovers/${id}/reopen`, // POST (session) {} → takeoverCard: an expired card's task again
  bridgeState: (id: string) => `/api/bridge/takeovers/${id}`, // GET (Bridge token) → bridgeTakeoverState
  verifyPayment: '/api/bridge/payments/verify', // POST (Bridge token) paymentVerifyRequest → paymentVerifyResponse
} as const;

// ---- Payment (A3, per use) -----------------------------------------------------------------------------------------
export const paymentAction = 'payment.checkout';
/** An approved payment card is valid this long (security design point 2: short). */
export const paymentApprovalMinutes = 10;

/** Currencies without a minor unit (ISO 4217 exponent 0); all others are shown with two decimals. */
const noMinorUnit = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const minor = z.number().int().nonnegative().max(100_000_000_000);

/** Bridge event: the Agent reached the checkout page. Amounts in the currency's minor unit (cents). */
export const paymentRequestEvent = z.object({
  type: z.literal('payment_request'),
  merchant_origin: webOrigin,
  /** Payment service frames allowed to receive the card (e.g. a Stripe iframe), only under merchant_origin. */
  payment_origins: webOrigin.array().max(5),
  items: z.object({ name: z.string().min(1).max(200), quantity: z.number().int().min(1).max(999) }).array().min(1).max(50),
  currency: z.string().regex(/^[A-Z]{3}$/),
  subtotal: minor,
  shipping: minor,
  tax: minor,
  total: minor,
  /** Shown as 「Agent 的說法」. */
  agent_note: z.string().max(1000),
}).refine((p) => p.total === p.subtotal + p.shipping + p.tax, { message: 'total_mismatch', path: ['total'] });
export type PaymentRequest = z.infer<typeof paymentRequestEvent>;

/** An amount in minor units as fixed text, without locale (the approval match depends on it). */
export function paymentAmountText(currency: string, amount: number) {
  if (noMinorUnit.has(currency)) return `${currency} ${String(amount)}`;
  return `${currency} ${String(Math.floor(amount / 100))}.${String(amount % 100).padStart(2, '0')}`;
}

/**
 * The approval's `detail`: what the card says and what the approval is bound to. Same request → same text, so the
 * approval match (HMAC of action and detail) binds merchant origin, payment origins, items, total and currency.
 * The Agent's note is NOT part of it (it is shown apart, labelled 「Agent 的說法」).
 */
export function paymentDetail(p: PaymentRequest) {
  return [
    `商家：${p.merchant_origin}`,
    `付款服務：${p.payment_origins.length ? p.payment_origins.join('、') : '（無）'}`,
    ...p.items.map((item) => `品項：${item.name.replace(/\s+/g, ' ')} × ${String(item.quantity)}`),
    `小計：${paymentAmountText(p.currency, p.subtotal)}`,
    `運費：${paymentAmountText(p.currency, p.shipping)}`,
    `稅：${paymentAmountText(p.currency, p.tax)}`,
    `總額：${paymentAmountText(p.currency, p.total)}`,
  ].join('\n');
}

/**
 * POST /api/bridge/payments/verify — asked right before filling the card number (`fill_card`, does not use the
 * approval) and right before the final pay click (`submit`, uses it: consumed_at, once). `total` is null when the
 * page shows no readable total. A different top origin, a card frame outside merchant + payment origins, or a
 * different total or currency voids the approval: the asker has to confirm again.
 */
export const paymentVerifyRequest = z.strictObject({
  approval_id: ApprovalId,
  step: z.enum(['fill_card', 'submit']),
  top_origin: webOrigin,
  frame_origin: webOrigin,
  total: minor.nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export const paymentRefusal = z.enum(['not_approved', 'expired', 'used', 'origin_mismatch', 'total_mismatch', 'unattended',
  'takeover_waiting']);
export const paymentVerifyResponse = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: paymentRefusal }),
]);
export const paymentRefusalText: Readonly<Record<z.infer<typeof paymentRefusal>, string>> = {
  not_approved: '這筆付款還沒核准。',
  expired: '核准已過期，請重新確認。',
  used: '這次核准已經用過了。',
  origin_mismatch: '付款頁面不是你核准的網站，已作廢這次核准。',
  total_mismatch: '頁面上的金額和你核准的不一樣，已作廢這次核准。',
  unattended: '排程或自動觸發的工作不能付款。',
  takeover_waiting: '正在等你接手，這段時間不付款。',
};
