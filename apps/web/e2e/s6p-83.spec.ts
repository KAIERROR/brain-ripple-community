import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { category, inTopics, pickTopic, signInHere } from './nav.ts';

const long = (prefix: string) => (prefix + '-' + String(Date.now()) + '-').padEnd(60, 'w');
const fits = (box: Locator) => box.evaluate(element => element.scrollWidth - element.clientWidth);
const column = (page: Page) => page.locator('.second-column');

/** The row whose tooltip is `title`: its label is cut off, and the column around it does not scroll sideways. */
async function expectCut(box: Locator, title: string) {
  const row = box.getByTitle(title, { exact: true });
  await expect(row).toBeVisible();
  expect(await fits(row.locator('.label')), title + ' is cut off').toBeGreaterThan(0);
  expect(await fits(box), title + ' widens the column').toBeLessThanOrEqual(0);
}

test('很長、沒有空白的名稱：第二欄和主題選單不會被橫向推開', async ({ page, browser }) => {
  // A member exists only after signing in once.
  const bobContext = await browser.newContext();
  const bobPage = await bobContext.newPage();
  await bobPage.goto('/?as=bob');
  await signInHere(bobPage);
  await bobContext.close();
  // Not alice: new channels and DMs are limited per person (10 a minute), and other specs create as alice.
  await page.goto('/?as=heidi');
  await signInHere(page);
  const headers = { origin: new URL(page.url()).origin };
  const created = async (path: string, data: object) => {
    const response = await page.request.post(path, { headers, data });
    expect(response.ok(), path + ' ' + String(response.status())).toBe(true);
    return await response.json() as { id: string };
  };

  const channelName = long('channel');
  const topicName = long('topic');
  const agentName = long('agent');
  const memberName = long('member');
  const channel = await created('/api/channels', { name: channelName, visibility: 'public', member_ids: [] });
  await created(`/api/channels/${channel.id}/messages`, { topic: topicName, body: '假資料' });
  await created('/api/agents', {
    kind: 'personal', name: agentName, system_prompt: '假資料', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '假資料', skills: [], examples: [] },
  });
  const members = await (await page.request.get('/api/members')).json() as { items: { id: string; name: string }[] };
  const bob = members.items.find(member => member.name === 'Bob');
  expect(bob).toBeTruthy();
  await created('/api/dms', { user_id: bob?.id });
  // A member's name comes from their Google account and cannot be set here, so the answer is renamed on the way.
  await page.route('**/api/members', async route => {
    const response = await route.fetch();
    const json = await response.json() as typeof members;
    await route.fulfill({ response, json: { ...json,
      items: json.items.map(member => member.id === bob?.id ? { ...member, name: memberName } : member) } });
  });
  await page.reload();

  await category(page, '訊息');
  await expectCut(column(page), '# ' + channelName);
  await expectCut(column(page), memberName);

  await column(page).getByTitle('# ' + channelName, { exact: true }).click();
  await inTopics(page, list => expectCut(list, topicName));

  await category(page, 'Agent');
  await expectCut(column(page), agentName);

  // Narrow window: the open topic is cut in the title's menu button, and the button and its open list stay inside the screen.
  await category(page, '訊息');
  await column(page).getByTitle('# ' + channelName, { exact: true }).click();
  await page.setViewportSize({ width: 390, height: 780 });
  await pickTopic(page, topicName);
  const topic = page.getByRole('button', { name: /^主題：/ });
  await expect(topic).toHaveAttribute('title', topicName);
  expect(await fits(topic.locator('.label')), 'the topic is cut off').toBeGreaterThan(0);
  const right = async (box: Locator) => { const bounds = await box.boundingBox(); return Math.round(bounds ? bounds.x + bounds.width : Infinity); };
  expect(await right(topic)).toBeLessThanOrEqual(390);
  await inTopics(page, async list => {
    await expectCut(list, topicName);
    expect(await right(list)).toBeLessThanOrEqual(390);
  });
  expect(await fits(page.locator('.main')), 'the title widens the page').toBeLessThanOrEqual(0);
  expect(await fits(page.locator('.messages')), 'the topic mark widens the messages').toBeLessThanOrEqual(0);
  // The second column opens over the page in a narrow window.
  await category(page, '訊息');
  await expectCut(column(page), '# ' + channelName);
  await page.unrouteAll({ behavior: 'wait' });
});
