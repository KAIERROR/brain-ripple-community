import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext } from '@playwright/test';
import { agentCreate, agentList } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';

const contexts: BrowserContext[] = [];
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });

async function signIn(browser: Browser, who: 'alice' | 'carol') {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  const staff = agentList.parse(await (await page.request.get('/api/agents')).json()).items.filter(agent => agent.kind === 'staff');
  return { page, staff };
}

test(' Carol 登入後，頻道 @ 選單只有她自己的幕僚，沒有 Alice 的', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { page, staff } = await signIn(browser, 'carol');
  // The API gives each person one 幕僚: their own.
  expect(alice.staff).toHaveLength(1);
  expect(staff).toHaveLength(1);
  const [mine, other] = [staff[0], alice.staff[0]];
  if (!mine || !other) return;
  expect(mine.id).not.toBe(other.id);

  // Alice (核心圈) makes the channel with Carol in it: Carol may not make one at this level herself.
  const carol = meView.parse(await (await page.request.get('/api/me')).json());
  const created = await alice.page.request.post('/api/channels', { data: channelCreate.parse({
    name: '幕僚選單 ' + crypto.randomUUID().slice(0, 8), visibility: 'private', data_level: 'internal', member_ids: [carol.user_id],
  }) });
  expect(created.status(), await created.text()).toBe(201);
  const channel = channelRecord.parse(await created.json());
  const helper = await alice.page.request.post('/api/agents', { data: agentCreate.parse({
    name: '本機助理 ' + crypto.randomUUID().slice(0, 8), kind: 'team', runtime: 'bridge', model: { engine: 'claude', model: '' },
    home_channel_id: channel.id, position: 'outer', system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(helper.status(), await helper.text()).toBe(201);
  await page.goto('/?as=carol#/channel/' + channel.id);
  // Only the part after # changes, so the page keeps the Agents it read at sign-in, before the one above existed.
  await page.reload();
  const input = page.getByRole('textbox', { name: '訊息', exact: true });
  await input.fill('@幕僚');
  const option = page.getByRole('option', { name: /^我的幕僚\s*可交辦$/ });
  await expect(option).toHaveCount(1, { timeout: 20_000 });
  await page.screenshot({ path: test.info().outputPath('s6p-152-channel-mention-staff.png') });
  await option.click();
  await expect(input.locator('.mention')).toHaveAttribute('data-id', mine.id);
  await expect(input.locator('.mention')).toHaveText('@幕僚');
  const notice = page.locator('.composer .channel-thread');
  await expect(notice).toHaveText('交給在 Brain Bridge 上執行的 Agent 時，將送到你的個人 AI 帳號：這個主題最近的訊息（含這一則，最多 20 則）會交給你電腦上的 Brain Bridge，用你自己登入的 AI 帳號處理。');
  await page.screenshot({ path: test.info().outputPath('s6p-196-staff-mention-notice.png') });
  // On a phone the whole sentence wraps inside the window and can be read above the bar at the bottom.
  await page.setViewportSize({ width: 390, height: 844 });
  await notice.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
  await expect(notice).toBeInViewport({ ratio: 1 });
  expect(await notice.evaluate(element => element.scrollWidth - element.clientWidth), 'the sentence is cut off').toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'the page is wider than the window').toBeLessThanOrEqual(0);
  const [sentence, bar] = [await notice.boundingBox(), await page.locator('.rail').boundingBox()];
  if (!sentence || !bar) throw new Error('the sentence and the bar are on the page');
  expect(sentence.y + sentence.height, 'the bar covers the sentence').toBeLessThanOrEqual(bar.y);
  await page.screenshot({ path: test.info().outputPath('staff-mention-notice-phone.png') });
  await input.fill('沒有提到幕僚');
  await expect(notice).toHaveCount(0);
});
