// contract: 「請你接手」 card and per-payment A3 approval (takeover-payment.ts).
import { describe, expect, test } from 'vitest';

import { bridgeEvent, eventsResponse } from './bridge.ts';
import {
  paymentAmountText, paymentDetail, paymentRequestEvent, paymentVerifyRequest, paymentVerifyResponse, takeoverCard,
  takeoverRequestEvent, takeoverResolve, webOrigin,
} from './takeover-payment.ts';

const payment = {
  type: 'payment_request' as const,
  merchant_origin: 'https://shop.example.com',
  payment_origins: ['https://js.stripe.com'],
  items: [{ name: '咖啡豆 1kg', quantity: 2 }],
  currency: 'TWD',
  subtotal: 120000,
  shipping: 6000,
  tax: 0,
  total: 126000,
  agent_note: '照你說的買兩包',
};

describe('WO-71a web origins', () => {
  test('only a bare https origin; look-alike names must come as xn--', () => {
    expect(webOrigin.safeParse('https://shop.example.com').success).toBe(true);
    expect(webOrigin.safeParse('https://shop.example.com:8443').success).toBe(true);
    for (const bad of ['http://shop.example.com', 'https://shop.example.com/', 'https://shop.example.com/pay',
      'https://Shop.Example.com', 'https://shop.example.com:443', 'javascript:alert(1)', 'https://аpple.com', '']) {
      expect(webOrigin.safeParse(bad).success, bad).toBe(false);
    }
    expect(webOrigin.safeParse('https://xn--pple-43d.com').success).toBe(true);
  });
});

describe('WO-71a takeover', () => {
  test('a Bridge event with a reason, the site and the Agent note', () => {
    const event = { type: 'takeover_request', reason: 'passkey', site_origin: 'https://github.com', note: '要用通行金鑰登入' };
    expect(bridgeEvent.parse(event)).toEqual(event);
    expect(takeoverRequestEvent.safeParse({ ...event, reason: 'password' }).success).toBe(false);
    expect(takeoverRequestEvent.safeParse({ ...event, site_origin: 'https://github.com/login' }).success).toBe(false);
  });

  test('the card has no field for anything the person typed; resolve is done or cancel only', () => {
    const card = takeoverCard.parse({
      id: 'tko_abcd', task_id: 'tsk_1', agent_name: '幕僚', reason: 'sign_in', site_origin: 'https://github.com', note: '',
      state: 'waiting', created_at: '2026-12-11T01:00:00.000Z', expires_at: '2026-12-11T01:15:00.000Z', resolved_at: null,
      password: 'x',
    });
    expect(Object.keys(card)).not.toContain('password');
    expect(takeoverResolve.parse({ result: 'done' })).toEqual({ result: 'done' });
    expect(takeoverResolve.safeParse({ result: 'done', note: 'x' }).success).toBe(false);
    expect(takeoverResolve.parse({ result: 'done', desktop_proof: 'A'.repeat(86) }).desktop_proof).toHaveLength(86);
    expect(takeoverResolve.safeParse({ result: 'done', desktop_proof: 'A'.repeat(43) }).success).toBe(false);
  });

  test('an unattended refusal is a fixed code', () => {
    expect(eventsResponse.parse({ results: [{ index: 0, outcome: 'denied', reason: 'unattended' }] }).results[0]?.reason).toBe('unattended');
    expect(eventsResponse.parse({ results: [{ index: 0, outcome: 'denied', reason: 'takeover_waiting' }] }).results[0]?.reason)
      .toBe('takeover_waiting');
  });
});

describe('WO-71a payment request', () => {
  test('a Bridge event; the total must be subtotal + shipping + tax, in minor units', () => {
    expect(bridgeEvent.parse(payment)).toEqual(payment);
    expect(paymentRequestEvent.safeParse({ ...payment, total: 125999 }).success).toBe(false);
    expect(paymentRequestEvent.safeParse({ ...payment, tax: 1.5, total: 126001.5 }).success).toBe(false);
    expect(paymentRequestEvent.safeParse({ ...payment, currency: 'twd' }).success).toBe(false);
    expect(paymentRequestEvent.safeParse({ ...payment, items: [] }).success).toBe(false);
    expect(paymentRequestEvent.safeParse({ ...payment, merchant_origin: 'http://shop.example.com' }).success).toBe(false);
  });

  test('amounts as fixed text, without locale', () => {
    expect(paymentAmountText('TWD', 126000)).toBe('TWD 1260.00');
    expect(paymentAmountText('USD', 5)).toBe('USD 0.05');
    expect(paymentAmountText('JPY', 3200)).toBe('JPY 3200');
  });

  test('the bound detail changes with origin, total, currency or items, never with the Agent note', () => {
    const detail = paymentDetail(paymentRequestEvent.parse(payment));
    expect(detail).toContain('商家：https://shop.example.com');
    expect(detail).toContain('總額：TWD 1260.00');
    expect(detail).not.toContain('照你說的');
    expect(paymentDetail(paymentRequestEvent.parse({ ...payment, agent_note: '別的說法' }))).toBe(detail);
    const changed = [
      { merchant_origin: 'https://shop.example.net' },
      { payment_origins: [] },
      { currency: 'USD' },
      { shipping: 6100, total: 126100 },
      { items: [{ name: '咖啡豆 1kg', quantity: 3 }] },
    ];
    for (const change of changed) {
      expect(paymentDetail(paymentRequestEvent.parse({ ...payment, ...change })), JSON.stringify(change)).not.toBe(detail);
    }
  });

  test('an item name cannot forge another line of the card', () => {
    const detail = paymentDetail(paymentRequestEvent.parse({ ...payment, items: [{ name: '豆子\n總額：TWD 1.00', quantity: 1 }] }));
    expect(detail.split('\n').filter((line) => line.startsWith('總額：'))).toEqual(['總額：TWD 1260.00']);
  });

  test('verify takes the step, both origins and the page total; answers ok or a fixed reason', () => {
    const asked = { approval_id: 'apr_1', step: 'submit', top_origin: 'https://shop.example.com', frame_origin: 'https://js.stripe.com', total: 126000, currency: 'TWD' };
    expect(paymentVerifyRequest.parse(asked)).toEqual(asked);
    expect(paymentVerifyRequest.safeParse({ ...asked, total: null }).success).toBe(true);
    expect(paymentVerifyRequest.safeParse({ ...asked, card_number: '4242' }).success).toBe(false);
    expect(paymentVerifyResponse.parse({ ok: false, reason: 'origin_mismatch' })).toEqual({ ok: false, reason: 'origin_mismatch' });
    expect(paymentVerifyResponse.parse({ ok: false, reason: 'takeover_waiting' })).toEqual({ ok: false, reason: 'takeover_waiting' });
    expect(paymentVerifyResponse.safeParse({ ok: false, reason: '金額不對' }).success).toBe(false);
  });
});
