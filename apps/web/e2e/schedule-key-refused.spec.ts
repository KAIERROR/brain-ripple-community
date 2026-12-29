// The words of a schedule go to an Agent each time it runs. The server refuses them when they hold what looks like a key,
// and the form says what did not happen and keeps what was written, on a wide and on a phone-sized page. Made-up key.
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { keyRefusalMessages } from '@brain-ripple/contracts/chat';
import { scheduleApiPaths, scheduleList } from '@brain-ripple/contracts/schedules';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fromMore, sidebar, signInHere } from './nav.ts';

// In two pieces, so that no scanner takes it for a real one.
const key = 'AKIA' + 'FAKE'.repeat(4);
const ordinary = '整理這週的進度，寫成三點。';

const mine = async (page: Page, title: string) => {
  const answer = await page.request.get(scheduleApiPaths.list);
  expect(answer.status(), await answer.text()).toBe(200);
  return scheduleList.parse(await answer.json()).items.filter(schedule => schedule.title === title);
};

test('a schedule with a key in its words is not saved: the form says so and keeps the words, and saves them once the key is gone', async ({ page }) => {
  const info = test.info();
  await page.goto('/?as=ivan');
  await signInHere(page);
  const tag = crypto.randomUUID().slice(0, 6);
  const made = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: '整理 ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(made.status(), await made.text()).toBe(201);
  const agent = agentDetail.parse(await made.json());
  // The page read its list of Agents before this one was there.
  await page.reload();
  await fromMore(page, '排程');
  await page.getByRole('button', { name: '新增排程', exact: true }).click();
  const form = page.getByRole('form', { name: '新增排程' });
  const title = '假資料：每週整理 ' + tag;
  const words = form.getByLabel('要做的事');
  await form.getByLabel('名稱').fill(title);
  await form.getByLabel('交給哪個 Agent').selectOption(agent.id);
  await words.fill(ordinary + '登入用 ' + key);
  const save = form.getByRole('button', { name: '建立排程' });
  const said = form.getByRole('alert');

  for (const [name, width] of [['wide', 1280], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 844 });
    // At phone width an open second column lies over the page.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    const refused = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === scheduleApiPaths.list);
    await save.click();
    expect((await refused).status()).toBe(400);
    await expect(said).toHaveText(keyRefusalMessages.schedule);
    await expect(form.getByLabel('名稱')).toHaveValue(title);
    await expect(words).toHaveValue(ordinary + '登入用 ' + key);
    await said.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    // Visible is not enough: the menu or the bottom bar may lie over the sentence.
    await expect.poll(() => said.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    await expect.poll(() => form.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath('schedule-key-refused-' + name + '.png') });
  }
  expect(await mine(page, title)).toEqual([]);

  await words.fill(ordinary);
  await save.click();
  await expect(page.getByRole('article', { name: '排程：' + title, exact: true })).toBeVisible();
  const [saved, ...more] = await mine(page, title);
  expect(more).toEqual([]);
  expect(saved?.instructions).toBe(ordinary);
  if (saved) expect((await page.request.delete(scheduleApiPaths.schedule(saved.id))).status()).toBe(204);
});
