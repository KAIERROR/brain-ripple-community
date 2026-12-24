// The home page reminder 「你的 Agent 連續 3 天碰到上限」 belongs to the signed-in person.
// Signed out, nobody reads the limits or sees it; signing out takes it off the page; the next person gets their own
// answer. Three days at a limit cannot be made here, so Alice's answer is changed on its way (the counting itself:
// apps/api/test/agent-limits.integration.ts).
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import { agentApiPaths, agentLimitsMe } from '@brain-ripple/contracts/a2a';
import { agentList } from '@brain-ripple/contracts/agents';

import { rail, sidebar, signInHere } from './nav.ts';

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
  await expect(page.getByRole('region', { name: /^要你處理/ })).toBeVisible();
  await expect(reminder(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: 'wait' });
  await context.close();
});

// ---- The Agent page and the home page, wide and narrow ------------------------------------------------------------

const sizes = [['wide', { width: 1280, height: 780 }], ['narrow', { width: 390, height: 844 }]] as const;
const section = (page: Page) => page.getByRole('region', { name: '和別人的 Agent 往來' });
/** At phone width the column lies over the page until it is closed. */
async function uncover(page: Page, size: string) {
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (size === 'narrow' && await close.isVisible()) await close.click();
}
const shoot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`agent-limits-${name}.png`) });

/** Judy: no other spec pauses her Agents, and a pause stops only channel posts and answers to other people's Agents. */
async function judy(page: Page) {
  await page.goto('/?as=judy');
  await signInHere(page);
  return { origin: new URL(page.url()).origin };
}

/** A new personal Agent of the signed-in person, with made-up text. */
async function personalAgent(page: Page, headers: { origin: string }) {
  const made = await page.request.post('/api/agents', { headers, data: {
    kind: 'personal', name: '往來設定-' + crypto.randomUUID().slice(0, 6), system_prompt: '假資料', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '假資料', skills: [], examples: [] },
  } });
  expect(made.ok(), 'POST /api/agents ' + String(made.status())).toBe(true);
  return (await made.json() as { id: string }).id;
}

test('my own personal Agent: the switch, today\'s use, 「暫停我所有 Agent」 still on after a reload, then 「全部恢復」 (wide and narrow)', async ({ page }) => {
  const headers = await judy(page);
  // A run cut short may have left every Agent of hers paused: lift that first (only this test pauses them).
  const left = agentLimitsMe.parse(await (await page.request.get(agentApiPaths.agentLimitsMe)).json());
  for (const pause of left.my_pauses ?? []) {
    if (pause.agent_id === null) expect((await page.request.delete(agentApiPaths.agentPause(pause.id), { headers })).ok()).toBe(true);
  }
  const id = await personalAgent(page, headers);

  for (const [size, viewport] of sizes) {
    await page.setViewportSize(viewport);
    await page.goto('/#/agent/' + id);
    const area = section(page);
    const toggle = area.getByRole('switch', { name: /接受別人 Agent 的提問/ });
    await expect(area.getByText('今天還沒有回別人的 Agent（上限 15 則）')).toBeVisible();
    await expect(area.getByText(/^今天 \d+／30 則/)).toBeVisible();
    await uncover(page, size);

    // The switch: saved, and still that way after a reload.
    await expect(toggle).toBeVisible();
    await expect(area.getByText('這個開關目前還用不到。', { exact: true })).toBeVisible();
    const was = await toggle.isChecked();
    await toggle.click();
    await expect(toggle).toBeChecked({ checked: !was });
    await expect(area.getByText(was ? '不接受' : '接受', { exact: true })).toBeVisible();
    await page.reload();
    await expect(toggle).toBeChecked({ checked: !was });
    await uncover(page, size);

    // Pausing every Agent of mine stays after a reload; 「全部恢復」 lifts it.
    await area.getByRole('button', { name: '暫停我所有 Agent' }).click();
    const paused = area.getByRole('status').filter({ hasText: '已暫停你所有 Agent' });
    await expect(paused).toBeVisible();
    await page.reload();
    await expect(paused).toBeVisible();
    await uncover(page, size);
    await paused.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect(paused).toBeInViewport({ ratio: 1 });
    await paused.click({ trial: true });
    await shoot(page, `agent-page-paused-${size}`);
    await area.getByRole('button', { name: '全部恢復' }).click();
    await expect(paused).toHaveCount(0);
    await expect(area.getByRole('button', { name: '暫停我所有 Agent' })).toBeVisible();
    await page.reload();
    await expect(area.getByRole('button', { name: '暫停我所有 Agent' })).toBeVisible();
    await expect(area.getByText('已暫停你所有 Agent')).toHaveCount(0);
  }
});

test('my 幕僚 page shows the use but no switch; someone else\'s Agent page has no such section at all (wide and narrow)', async ({ browser, page }) => {
  const own = await personalAgent(page, await judy(page));
  const me = (await (await page.request.get('/api/me')).json() as { user_id: string }).user_id;
  const list = agentList.parse(await (await page.request.get('/api/agents')).json());
  const staff = list.items.find(agent => agent.kind === 'staff' && agent.owner_id === me);
  if (!staff) throw new Error('judy has no 幕僚');

  const bob = await (await browser.newContext()).newPage();
  await bob.goto('/?as=bob');
  await signInHere(bob);
  for (const [size, viewport] of sizes) {
    await page.setViewportSize(viewport);
    await page.goto('/#/agent/' + staff.id);
    // The page shows one's own 幕僚 as 「我的幕僚」, whatever its stored name (agent-name.ts).
    await expect(page.locator('.agent-page h1')).toContainText('我的幕僚');
    await expect(section(page).getByText(/^今天 \d+／30 則/)).toBeVisible();
    await uncover(page, size);
    await section(page).click({ trial: true });
    await expect(section(page).getByRole('switch')).toHaveCount(0);
    await expect(page.getByText('接受別人 Agent 的提問')).toHaveCount(0);
    await shoot(page, `staff-page-${size}`);

    await bob.setViewportSize(viewport);
    await bob.goto('/#/agent/' + own);
    await expect(bob.getByText('找不到這個 Agent，或你沒有權限。')).toBeVisible();
    await expect(section(bob)).toHaveCount(0);
    await expect(bob.getByText('暫停我所有 Agent')).toHaveCount(0);
  }
  await bob.context().close();
});

test('the home reminder sits whole on the first screen (wide and narrow)', async ({ page }) => {
  await page.route('**' + agentApiPaths.agentLimitsMe, async route => {
    const response = await route.fetch();
    if (!response.ok()) { await route.fulfill({ response }); return; }
    const mine = agentLimitsMe.parse(await response.json());
    await route.fulfill({ response, json: { ...mine, streak_days: 3, reminder: true } });
  });
  await page.goto('/?as=alice');
  await signInHere(page);
  for (const [size, viewport] of sizes) {
    await page.setViewportSize(viewport);
    await page.goto('/#/home');
    await expect(reminder(page)).toContainText('你的 Agent 連續 3 天碰到上限，請檢查設定');
    await uncover(page, size);
    await expect(reminder(page)).toBeInViewport({ ratio: 1 });
    await reminder(page).click({ trial: true });
    await shoot(page, `home-reminder-${size}`);
  }
  await page.unrouteAll({ behavior: 'wait' });
});
