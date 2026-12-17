import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category, rail, sidebar, signInHere } from './nav.ts';
import { agentList } from '@brain-ripple/contracts/agents';

/** Creates a personal Agent and gives its id; waits out the per-person limit on Agent writes (30 a minute). */
async function createAgent(page: Page, name: string, templateId?: string) {
  const headers = { origin: new URL(page.url()).origin };
  const data = {
    kind: 'personal', name, system_prompt: '假資料', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '假資料', skills: [], examples: [] },
    ...(templateId ? { template_id: templateId } : {}),
  };
  for (let waited = 0; ; waited += 2000) {
    const response = await page.request.post('/api/agents', { headers, data });
    if (response.status() !== 429 || waited > 70_000) {
      expect(response.ok(), 'POST /api/agents ' + String(response.status())).toBe(true);
      return (await response.json() as { id: string }).id;
    }
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await page.waitForTimeout(2000);
  }
}

test('Agent 欄：幕僚釘在最上面；搜尋、篩選、依名稱排序；收合重新整理後還在；點一列打開私訊，設定打開 Agent 頁', async ({ page }) => {
  // Not alice: other specs create Agents as alice and the list is per person.
  await page.goto('/?as=dave');
  await signInHere(page);
  const tag = crypto.randomUUID().slice(0, 6);
  const amyName = 'Amy ' + tag;
  const beaName = 'Bea ' + tag;
  // A person's first read of the folders sorts the Agents they have by then, so do that read before adding any.
  expect((await page.request.get('/api/agent-folders')).ok()).toBe(true);
  // Bea first, so 依名稱 has something to change.
  await createAgent(page, beaName);
  const amy = await createAgent(page, amyName, 'agency-product-sprint-prioritizer');
  await page.reload();
  await category(page, 'Agent');

  const column = sidebar(page);
  const mine = column.locator('section[data-section="ungrouped"]');
  const row = (name: string) => mine.getByTitle(name, { exact: true });
  const staff = column.getByRole('button', { name: /^我的幕僚/ });
  await expect(column.locator('section[data-section]').first()).toHaveAttribute('data-section', 'pinned');
  await expect(staff).toContainText('替你分派、追進度');
  // Its job, from the 產品經理 template, which also brings that role's picture when none was picked.
  await expect(row(amyName).locator('.agent-chip')).toHaveText('產品經理');
  await expect(row(amyName).locator('.agent-avatar')).toHaveAttribute('data-avatar', 'av05');
  await page.screenshot({ path: test.info().outputPath('s6p-132-agent-column.png') });

  // Search: any case, the rest of the list goes away.
  const search = column.getByRole('searchbox', { name: '搜尋 Agent' });
  const found = column.locator('section[data-section="found-agents"]');
  await search.fill(tag.toUpperCase());
  await expect(found.locator('.agent-line')).toHaveCount(2);
  await expect(mine).toHaveCount(0);

  // 篩選: by name, then only busy ones (none, though a search still finds both); Escape closes the menu and goes back to 篩選.
  const filter = column.locator('details.agent-filter');
  await filter.locator('summary').click();
  await column.getByRole('radio', { name: '依名稱' }).check();
  await expect(found.locator('.agent-line .agent-name')).toHaveText([amyName, beaName]);
  await expect(column.getByLabel('已選 1 項')).toBeVisible();
  await column.getByRole('radio', { name: '只看執行中' }).check();
  await expect(found.locator('.agent-line')).toHaveCount(2);
  await search.fill('');
  await expect(found).toHaveCount(0);
  await expect(column.getByLabel('已選 2 項')).toBeVisible();
  await expect(row(amyName)).toHaveCount(0);
  await expect(row(beaName)).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('s6p-132-filter.png') });
  await column.getByRole('radio', { name: '全部', exact: true }).check();
  await page.keyboard.press('Escape');
  await expect.poll(() => filter.evaluate(element => (element as HTMLDetailsElement).open)).toBe(false);
  await expect(filter.locator('summary')).toBeFocused();
  await expect(row(amyName)).toBeVisible();
  await expect(row(beaName)).toBeVisible();
  await filter.locator('summary').click();
  await expect.poll(() => filter.evaluate(element => (element as HTMLDetailsElement).open)).toBe(true);
  await column.getByRole('heading', { name: 'Agent', level: 2 }).first().click();
  await expect.poll(() => filter.evaluate(element => (element as HTMLDetailsElement).open)).toBe(false);

  // 未讀 is in the same menu and counts as one more choice there.
  await filter.locator('summary').click();
  const tabs = filter.getByRole('group', { name: '顯示哪些 Agent' });
  await tabs.getByRole('button', { name: /^未讀/ }).click();
  await expect(tabs.getByRole('button', { name: /^未讀/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(column.getByLabel('已選 2 項')).toBeVisible();
  await expect(column.getByText('還沒讀到各個 Agent 的未讀數')).toHaveCount(0);
  await expect(row(amyName)).toHaveCount(0);
  await tabs.getByRole('button', { name: '全部', exact: true }).click();
  await page.keyboard.press('Escape');

  // Folding 未分組 is kept in this browser, also after a reload; a search still looks inside.
  const toggle = column.getByRole('button', { name: /^未分組/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(row(amyName)).toBeHidden();
  await page.reload();
  await category(page, 'Agent');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(row(amyName)).toBeHidden();
  await search.fill(tag);
  await expect(found.getByTitle(amyName, { exact: true })).toBeVisible();
  await expect(toggle).toHaveCount(0);
  await search.fill('');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  // A row opens the conversation on the right and stays marked; 設定 there opens the Agent's page.
  await row(amyName).click();
  await expect(page).toHaveURL(new RegExp('#/agent-dm/' + amy + '$'));
  await expect(page.getByRole('heading', { name: '私訊：' + amyName })).toBeVisible();
  await expect(row(amyName)).toHaveAttribute('aria-current', 'page');
  await page.screenshot({ path: test.info().outputPath('s6p-132-dm.png') });
  await page.getByRole('button', { name: 'Agent 設定', exact: true }).click();
  await expect(page).toHaveURL(new RegExp('#/agent/' + amy + '$'));
  await expect(page.getByRole('heading', { level: 1, name: amyName })).toBeVisible();
  await expect(row(amyName)).toHaveAttribute('aria-current', 'page');

  await staff.click();
  await expect(page).toHaveURL(/#\/staff$/);
  await expect(staff).toHaveAttribute('aria-current', 'page');
  await mine.locator('li', { has: page.getByTitle(amyName, { exact: true }) }).getByRole('button', { name: '其他動作' }).click();
  await column.getByRole('button', { name: 'Agent 設定' }).click();
  await expect(page).toHaveURL(new RegExp('#/agent/' + amy + '$'));

  // Evidence for the middle and narrow widths (feature-map rule 4); the column opens over the page when narrow.
  await page.setViewportSize({ width: 1000, height: 780 });
  await page.screenshot({ path: test.info().outputPath('s6p-132-width-1000.png') });
  await page.setViewportSize({ width: 390, height: 780 });
  await category(page, 'Agent');
  await expect(row(amyName)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('s6p-132-width-390.png') });
});

test('直接打開別人的、不存在的或幕僚的 #/agent-dm/<id>，只看到「找不到這個 Agent，或你沒有權限。」', async ({ browser }) => {
  const notFound = '找不到這個 Agent，或你沒有權限。';
  const dave = await (await browser.newContext()).newPage();
  await dave.goto('/?as=dave');
  await signInHere(dave);
  const danaName = 'Dana ' + crypto.randomUUID().slice(0, 6);
  const davesAgent = await createAgent(dave, danaName);
  // The app reads the Agent list once; reload so Dana is in it.
  await dave.reload();
  await expect(rail(dave)).toBeVisible();
  const staffId = agentList.parse(await (await dave.request.get('/api/agents')).json()).items
    .find(item => item.kind === 'staff')?.id;
  expect(staffId, 'control: dave has a 幕僚').toBeDefined();
  const open = async (page: Page, id: string) => {
    await page.evaluate(hash => { location.hash = hash; }, '#/agent-dm/' + encodeURIComponent(id));
  };
  // Control: Dave opens his own Agent's conversation.
  await open(dave, davesAgent);
  await expect(dave.getByRole('heading', { name: '私訊：' + danaName })).toBeVisible();
  await expect(dave.getByText(notFound)).toHaveCount(0);
  // 幕僚 has its own page, never this conversation route.
  await open(dave, staffId ?? '');
  await expect(dave.getByText(notFound)).toBeVisible();

  const bob = await (await browser.newContext()).newPage();
  await bob.goto('/?as=bob');
  await signInHere(bob);
  for (const id of [davesAgent, 'agt_' + crypto.randomUUID()]) {
    await open(bob, id);
    await expect(bob.getByText(notFound)).toBeVisible();
  }
  await bob.screenshot({ path: test.info().outputPath('s6p-132-dm-not-found.png') });
  await dave.context().close();
  await bob.context().close();
});
