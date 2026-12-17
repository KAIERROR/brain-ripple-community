// The home page reminder 「你的 Agent 連續 3 天碰到上限」 belongs to the signed-in person.
// Signed out, nobody reads the limits or sees it; signing out takes it off the page; the next person gets their own
// answer. Three days at a limit cannot be made here, so Alice's answer is changed on its way (the counting itself:
// apps/api/test/agent-limits.integration.ts).
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import { agentApiPaths, agentLimitsMe } from '@brain-ripple/contracts/a2a';

import { rail, signInHere } from './nav.ts';

const signInButton = (page: Page) => page.getByRole('button', { name: '用 Google 帳號登入' });
const reminder = (page: Page) => page.getByRole('region', { name: 'Agent 提醒' });

test(' 上限提醒：沒登入不讀也看不到；登出馬上消失；換人登入看不到前一個人的提醒', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const reads: string[] = [];
  page.on('request', (request: Request) => {
    const path = new URL(request.url()).pathname;
    if (path === agentApiPaths.agentLimitsMe) reads.push(path);
  });
  let atLimit = true;
  await page.route('**' + agentApiPaths.agentLimitsMe, async route => {
    const response = await route.fetch();
    if (!atLimit || !response.ok()) { await route.fulfill({ response }); return; }
    const mine = agentLimitsMe.parse(await response.json());
    await route.fulfill({ response, json: { ...mine, streak_days: 3, reminder: true } });
  });

  await page.goto('/?as=alice');
  await expect(signInButton(page)).toBeVisible();
  await expect(reminder(page)).toHaveCount(0);
  expect(reads).toEqual([]);
  await signInHere(page);
  await expect(reminder(page)).toContainText('你的 Agent 連續 3 天碰到上限，請檢查設定');

  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton(page)).toBeVisible();
  await expect(reminder(page)).toHaveCount(0);

  atLimit = false;
  await page.goto('/?as=bob');
  const before = reads.length;
  await signInHere(page);
  await expect.poll(() => reads.length).toBeGreaterThan(before);
  await expect(page.getByRole('heading', { name: /^要我處理/ })).toBeVisible();
  await expect(reminder(page)).toHaveCount(0);
  await context.close();
});
