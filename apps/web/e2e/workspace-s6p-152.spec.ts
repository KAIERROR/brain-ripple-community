import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext } from '@playwright/test';
import { agentList } from '@brain-ripple/contracts/agents';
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
  await page.goto('/?as=carol#/channel/' + channelRecord.parse(await created.json()).id);
  const input = page.getByRole('textbox', { name: '訊息', exact: true });
  await input.fill('@幕僚');
  const option = page.getByRole('option', { name: /^我的幕僚\s*可交辦$/ });
  await expect(option).toHaveCount(1, { timeout: 20_000 });
  await page.screenshot({ path: test.info().outputPath('s6p-152-channel-mention-staff.png') });
  await option.click();
  await expect(input.locator('.mention')).toHaveAttribute('data-id', mine.id);
  await expect(input.locator('.mention')).toHaveText('@幕僚');
});
