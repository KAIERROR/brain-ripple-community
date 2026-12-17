// The normal homepage, with a fake takeover response. No actual account sign-in or payment is performed.
import { expect, test } from '@playwright/test';
import { paymentDetail, paymentRequestEvent } from '@brain-ripple/contracts/takeover-payment';

import { sidebar } from './nav.ts';

test('首頁打開接手卡並讓本人完成或重新開始', async ({ page }, info) => {
  const now = Date.now();
  const card = {
    id: 'tko_fake_waiting', task_id: 'tsk_fake_waiting', agent_name: '採購助理',
    reason: 'sign_in', site_origin: 'https://shop.example.test', note: '請在測試頁上完成登入。',
    state: 'waiting', created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 15 * 60_000).toISOString(), resolved_at: null, reopened_at: null,
  };
  const expired = {
    ...card, id: 'tko_fake_expired', task_id: 'tsk_fake_expired', reason: 'passkey', state: 'expired',
    expires_at: new Date(now - 1000).toISOString(),
  };
  await page.route('**/api/takeovers', route => route.fulfill({ json: { items: [card, expired] } }));
  await page.route('**/api/takeovers/tko_fake_waiting', async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ result: 'done' });
    await route.fulfill({ json: { ...card, state: 'done', resolved_at: new Date(now).toISOString() } });
  });
  await page.route('**/api/takeovers/tko_fake_expired/reopen', async route => {
    expect(route.request().method()).toBe('POST');
    await route.fulfill({ json: { ...expired, reopened_at: new Date(now).toISOString() } });
  });
  await page.goto(String(info.config.metadata['webUrl']));
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  const needsMe = page.getByRole('region', { name: /^要你處理/ });
  const waiting = needsMe.getByRole('article', { name: '請你接手：這個網站要登入' });
  const paused = needsMe.getByRole('article', { name: /請你接手：.*通行金鑰/ });
  await expect(waiting.getByText('https://shop.example.test')).toBeVisible();
  await expect(paused).toContainText('接手已逾時，工作暫停');
  await needsMe.screenshot({ path: info.outputPath('wo-71a-takeover.png') });
  await waiting.getByRole('button', { name: '完成了，繼續' }).click();
  await expect(waiting).toContainText('Agent 繼續');
  await paused.getByRole('button', { name: '重新開始' }).click();
  await expect(paused).toContainText('已重新排入工作');
  await expect(paused.getByRole('button', { name: '重新開始' })).toHaveCount(0);
});

test('付款核准卡與接手卡在寬和窄螢幕都排得下', async ({ page }, info) => {
  const now = Date.now();
  const takeover = {
    id: 'tko_fake_layout', task_id: 'tsk_fake_layout', agent_name: '採購助理', reason: 'verification_code',
    site_origin: 'https://shop.example.test', note: '請在測試頁上輸入簡訊驗證碼。', state: 'waiting',
    created_at: new Date(now).toISOString(), expires_at: new Date(now + 15 * 60_000).toISOString(), resolved_at: null,
    reopened_at: null,
  };
  const detail = paymentDetail(paymentRequestEvent.parse({
    type: 'payment_request', merchant_origin: 'https://shop.example.test', payment_origins: ['https://pay.example.test'],
    items: [{ name: '假資料：測試咖啡豆 1kg', quantity: 2 }, { name: '假資料：濾紙 100 張', quantity: 1 }], currency: 'TWD',
    subtotal: 120_000, shipping: 6000, tax: 0, total: 126_000, agent_note: '照你說的買兩包。',
  }));
  await page.route('**/api/takeovers', route => route.fulfill({ json: { items: [takeover] } }));
  await page.route('**/api/approvals?status=pending', async route => {
    const me = (await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } };
    await route.fulfill({ json: { items: [{
      id: 'apr_fake_layout', tenant_id: 'tnt_belltech', task_id: 'tsk_fake_pay', agent_id: 'agt_fake_layout',
      origin_user_id: me.user.id, action: 'payment.checkout', detail, status: 'pending', decided_by: null, decided_at: null,
      created_at: new Date(now).toISOString(), expires_at: new Date(now + 10 * 60_000).toISOString(),
    }] } });
  });
  await page.goto(String(info.config.metadata['webUrl']));
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  const needsMe = page.getByRole('region', { name: /^要你處理/ });
  const payment = needsMe.getByRole('article', { name: '付款核准卡：payment.checkout' });
  const waiting = needsMe.getByRole('article', { name: /^請你接手：/ });
  for (const [name, width] of [['wide', 1280], ['narrow', 700]] as const) {
    await page.setViewportSize({ width, height: 1000 });
    await expect(payment.getByText('總額', { exact: true })).toBeVisible();
    // A browser cannot confirm that a person pressed it, so paying is approved in the desktop app only.
    await expect(payment.getByText('到桌面 App 核准')).toBeVisible();
    await expect(payment.getByRole('button', { name: '核准', exact: true })).toHaveCount(0);
    await expect(payment.getByRole('button', { name: '拒絕', exact: true })).toBeVisible();
    await expect(waiting.getByRole('button', { name: '完成了，繼續' })).toBeVisible();
    // Nothing of either card runs past the page's edge.
    for (const card of [payment, waiting]) {
      const box = await card.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
    }
    await payment.screenshot({ path: info.outputPath('wo-71a-payment-' + name + '.png') });
    await waiting.screenshot({ path: info.outputPath('wo-71a-takeover-' + name + '.png') });
  }
});
