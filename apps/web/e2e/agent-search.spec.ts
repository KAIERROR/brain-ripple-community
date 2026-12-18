import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { sidebarApiPaths } from '@brain-ripple/contracts/sidebar';

import { category, rail, showAgents, sidebar, signInHere } from './nav.ts';
import {
  acted, arrived, badGateway, busySentence, closeContexts, deleteDm, dmWith, edit, hold, later, missed, pair, post, postDm, realTime, reconnect,
  room, slow, tagged, write,
} from './s6p-95-shared.ts';
import { stored } from './stored.ts';

test.beforeEach(() => { test.setTimeout(90_000); });
test.afterEach(closeContexts);

const searchPath = '/api/search/messages';
/** How long the box waits after the last key before it asks for messages. */
const pause = 400;

const box = (page: Page) => sidebar(page).getByRole('searchbox', { name: '搜尋 Agent 和訊息' });
const agentsFound = (page: Page) => sidebar(page).locator('section[data-section="found-agents"]');
const messagesFound = (page: Page) => sidebar(page).locator('section[data-section="found-messages"]');
const hits = (page: Page) => messagesFound(page).getByRole('list', { name: '找到的訊息' }).getByRole('listitem');
const allMessages = (page: Page) => messagesFound(page).getByRole('button', { name: '看全部訊息結果' });
const filter = (page: Page) => sidebar(page).locator('details.agent-filter');
const plus = (page: Page) => sidebar(page).getByRole('button', { name: '建立或新增分組' });
const shownColumn = (page: Page) => sidebar(page).locator('.sidebar-nav');

/** What the page asks the message search for, in order. */
function askedFor(page: Page) {
  const asked: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === searchPath) asked.push(url.searchParams.get('q') ?? '');
  });
  return asked;
}

async function makeAgent(page: Page, name: string) {
  const response = await write(page, 'post', '/api/agents', agentCreate.parse({
    name, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' }, system_prompt: '假資料',
    capability: { summary: '假資料' }, scope: {},
  }), 65_000);
  expect(response.status()).toBe(201);
  return agentDetail.parse(await response.json());
}

/** The Agent page, with everything made so far in its lists. */
async function openAgents(page: Page) {
  await page.reload();
  await category(page, 'Agent');
  await expect(box(page)).toBeVisible(slow);
}

async function search(page: Page, text: string) {
  await box(page).fill(text);
  await later(page, pause);
}

test('搜尋一次找 Agent 和訊息：Agent 在前、訊息最多 5 則、看全部時左欄留在 Agent；從訊息頁搜尋照舊', async ({ browser }) => {
  const { alice, bob } = await pair(browser);
  const word = '季報' + tagged();
  const channel = await room(alice, bob);
  for (let index = 1; index <= 6; index += 1) await post(alice, channel.id, '搜尋', `${word} 第 ${String(index)} 則`);
  const agent = await makeAgent(bob, '幫手 ' + word);
  await openAgents(bob);

  // One box on this page; the message box is on the others.
  await expect(sidebar(bob).getByRole('searchbox')).toHaveCount(1);
  await search(bob, word);
  await expect(agentsFound(bob).getByTitle(agent.name, { exact: true })).toBeVisible();
  await expect(hits(bob)).toHaveCount(5, slow);
  await expect(hits(bob).first()).toContainText(`${word} 第 6 則`);
  await expect(hits(bob).first()).toContainText('# ' + channel.name + ' · 搜尋');
  await expect(messagesFound(bob).getByRole('heading', { name: '訊息（頻道和私訊）' })).toBeVisible();
  const order = await sidebar(bob).locator('.agent-list [data-section]')
    .evaluateAll(sections => sections.map(section => section.getAttribute('data-section')));
  expect(order).toEqual(['found-agents', 'found-messages']);
  // The word is in the accent colour, as 「看全部訊息結果」 is; the text around it is not.
  const colour = (element: Element) => getComputedStyle(element).color;
  const mark = hits(bob).first().locator('mark');
  await expect(mark).toHaveText(word);
  expect(await mark.evaluate(colour)).toBe(await allMessages(bob).evaluate(colour));
  expect(await mark.evaluate(colour)).not.toBe(await hits(bob).first().locator('.found-message-text').evaluate(colour));
  await bob.screenshot({ path: test.info().outputPath('agent-search-results.png') });

  // All of them: the results page, with the column still on Agent and the search still in it.
  expect(bob.url()).not.toContain(encodeURIComponent(word));
  await allMessages(bob).click();
  await expect(bob).toHaveURL(/#\/search\//);
  const results = bob.getByRole('list', { name: '搜尋結果' }).getByRole('listitem');
  await expect(results).toHaveCount(6, slow);
  await expect(shownColumn(bob)).toHaveAttribute('data-shown', 'agents');
  await expect(box(bob)).toHaveValue(word);
  await expect(hits(bob)).toHaveCount(5);

  // The same page from 訊息 stays in 訊息.
  await category(bob, '訊息');
  const messageBox = sidebar(bob).getByRole('searchbox', { name: '搜尋訊息' });
  await messageBox.fill(word);
  await messageBox.press('Enter');
  await expect(results).toHaveCount(6, slow);
  await expect(shownColumn(bob)).toHaveAttribute('data-shown', 'chat');

  // A hit opens its message.
  await category(bob, 'Agent');
  await expect(box(bob)).toHaveValue('');
  await search(bob, word);
  await hits(bob).first().getByRole('button').click();
  await expect(bob.getByRole('heading', { name: '# ' + channel.name })).toBeVisible(slow);
  await expect(bob.getByRole('list', { name: '訊息' }).locator('li.focused')).toContainText(`${word} 第 6 則`);
});

test('停下 0.4 秒才查一次；舊查詢的結果晚到，不會蓋掉新的', async ({ browser }) => {
  test.skip(realTime, 'this counts single milliseconds of the page clock');
  const { alice, bob } = await pair(browser);
  const tag = tagged();
  const former = '舊字' + tag;
  const latter = '新字' + tag;
  const channel = await room(alice, bob);
  await post(alice, channel.id, '搜尋', former + ' 在這裡');
  await post(alice, channel.id, '搜尋', latter + ' 在這裡');
  await openAgents(bob);
  const asked = askedFor(bob);
  const held = await hold(bob, searchPath, url => url.searchParams.get('q') === former);

  // The page's clock stands still while the keys come.
  await bob.clock.pauseAt(await bob.evaluate(() => Date.now()) + 10_000);
  await box(bob).pressSequentially(former);
  await later(bob, pause - 1);
  expect(asked).toEqual([]);
  await bob.clock.fastForward(1);
  await expect.poll(() => asked).toEqual([former]);
  await bob.clock.resume();
  await held.inFlight;
  await expect(messagesFound(bob).getByText('搜尋訊息中…')).toBeVisible();

  await search(bob, latter);
  await expect(hits(bob)).toHaveCount(1, slow);
  await expect(hits(bob)).toContainText(latter);
  held.release();
  await acted(bob, held);
  await expect(hits(bob)).toHaveCount(1);
  await expect(hits(bob)).toContainText(latter);
  await expect(messagesFound(bob)).not.toContainText(former);
  expect(asked).toEqual([former, latter]);
});

test('只打一個字：照樣列 Agent，訊息不查，請人再多打一個字', async ({ browser }) => {
  const { bob } = await pair(browser);
  const tag = tagged();
  const agent = await makeAgent(bob, '手 ' + tag);
  await openAgents(bob);
  const asked = askedFor(bob);
  const hint = messagesFound(bob).getByText('再多打一個字就能搜訊息');

  // Alone, or beside a longer word.
  for (const text of ['手', '手 ' + tag]) {
    await box(bob).fill(text);
    await expect(agentsFound(bob).getByTitle(agent.name, { exact: true })).toBeVisible();
    await later(bob, 1000);
    expect(asked, text).toEqual([]);
    await expect(hint).toBeVisible();
    await expect(messagesFound(bob).getByRole('alert')).toHaveCount(0);
  }

  await search(bob, tag);
  await expect.poll(() => asked).toEqual([tag]);
  await expect(hint).toHaveCount(0);
});

test('訊息查不到時 Agent 照樣列出：查太快和服務故障各說一句，按重試就回來', async ({ browser }) => {
  const { alice, bob } = await pair(browser);
  const tag = tagged();
  const word = '重試' + tag;
  const channel = await room(alice, bob);
  await post(alice, channel.id, '搜尋', word);
  const agent = await makeAgent(bob, '幫手 ' + word);
  await openAgents(bob);
  let failure: 'busy' | 'down' | undefined = 'busy';
  await bob.route(url => url.pathname === searchPath, async route => {
    if (failure === 'busy') {
      // Longer than the page waits by itself.
      await route.fulfill({ status: 429, headers: { 'Retry-After': '30' }, contentType: 'application/json', body: '{}' });
    } else if (failure === 'down') await route.fulfill(badGateway);
    else await route.fallback();
  });
  const problem = messagesFound(bob).getByRole('alert');
  const listed = agentsFound(bob).getByTitle(agent.name, { exact: true });

  await search(bob, word);
  await expect(problem).toContainText('查太快了，請稍後再試', slow);
  await expect(listed).toBeVisible();
  await bob.screenshot({ path: test.info().outputPath('agent-search-busy.png') });
  failure = undefined;
  await problem.getByRole('button', { name: '重試' }).click();
  await expect(hits(bob)).toHaveCount(1, slow);
  await expect(problem).toHaveCount(0);

  failure = 'down';
  await search(bob, tag);
  await expect(problem).toContainText(busySentence, slow);
  await expect(listed).toBeVisible();
  await expect(hits(bob)).toHaveCount(0);
  failure = undefined;
  await problem.getByRole('button', { name: '重試' }).click();
  await expect(hits(bob)).toHaveCount(1, slow);
});

test('搜尋時不套用篩選和未讀，清除後恢復；Esc 和 ✕ 清空後游標留在搜尋框；找不到會說', async ({ browser }) => {
  const { bob } = await pair(browser);
  const tag = tagged();
  const agent = await makeAgent(bob, '閒著 ' + tag);
  await openAgents(bob);
  const row = sidebar(bob).getByTitle(agent.name, { exact: true });
  const found = agentsFound(bob).getByTitle(agent.name, { exact: true });
  await expect(row).toBeVisible();

  // Its Agent is not working: 只看執行中 leaves it out, a search finds it.
  await filter(bob).locator('summary').click();
  await sidebar(bob).getByRole('radio', { name: '只看執行中' }).check();
  await bob.keyboard.press('Escape');
  await expect(sidebar(bob).getByLabel('已選 1 項')).toBeVisible();
  await expect(row).toHaveCount(0);
  await search(bob, tag);
  await expect(found).toBeVisible();
  await filter(bob).locator('summary').click();
  await expect(filter(bob).getByText('搜尋時不套用，清除搜尋後恢復。')).toBeVisible();
  await bob.keyboard.press('Escape');
  await sidebar(bob).getByRole('button', { name: '清除搜尋' }).click();
  await expect(box(bob)).toHaveValue('');
  await expect(box(bob)).toBeFocused();
  await expect(agentsFound(bob)).toHaveCount(0);
  await expect(messagesFound(bob)).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await expect(sidebar(bob).getByLabel('已選 1 項')).toBeVisible();

  // 未讀 too: it has nothing unread.
  await showAgents(bob, '未讀');
  await expect(sidebar(bob).getByLabel('已選 2 項')).toBeVisible();
  await search(bob, tag);
  await expect(found).toBeVisible();
  await box(bob).press('Escape');
  await expect(box(bob)).toHaveValue('');
  await expect(box(bob)).toBeFocused();
  await expect(agentsFound(bob)).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await expect(sidebar(bob).getByLabel('已選 2 項')).toBeVisible();

  await search(bob, '沒有這個' + tag);
  await expect(agentsFound(bob).getByText('沒有符合的 Agent。')).toBeVisible();
  await expect(messagesFound(bob).getByText('找不到符合的訊息。')).toBeVisible(slow);
  await expect(allMessages(bob)).toHaveCount(0);
});

test('「＋」只列這個人能建立的；分組讀不到就沒有新增分組；取消後焦點回到「＋」', async ({ browser }) => {
  const { alice, bob } = await pair(browser);
  const offers = (page: Page) => sidebar(page).getByRole('group', { name: '建立或新增分組' }).getByRole('button');
  await openAgents(alice);
  await openAgents(bob);
  await plus(bob).focus();
  await bob.keyboard.press('Enter');
  await expect(offers(bob)).toHaveText(['建立我的 Agent', '新增分組']);
  await bob.keyboard.press('Escape');
  await expect(offers(bob)).toHaveCount(0);
  await expect(plus(bob)).toBeFocused();

  await bob.keyboard.press('Enter');
  await offers(bob).filter({ hasText: '新增分組' }).focus();
  await bob.keyboard.press('Enter');
  await expect(sidebar(bob).getByRole('textbox', { name: '分組名稱' })).toBeFocused();
  await bob.keyboard.press('Escape');
  await expect(sidebar(bob).getByRole('textbox', { name: '分組名稱' })).toHaveCount(0);
  await expect(plus(bob)).toBeFocused();

  await plus(alice).click();
  await expect(offers(alice)).toHaveText(['建立我的 Agent', '建立公司 Agent', '新增分組']);
  await offers(alice).filter({ hasText: '建立公司 Agent' }).click();
  await expect(alice).toHaveURL(/#\/new-agent\/team$/);

  await bob.route(url => url.pathname === sidebarApiPaths.folders, route => route.fulfill(badGateway));
  await openAgents(bob);
  await expect(sidebar(bob).getByText('分組載入失敗')).toBeVisible(slow);
  await plus(bob).click();
  await expect(offers(bob)).toHaveText(['建立我的 Agent']);
});

test('離開頻道後，那個頻道的搜尋結果馬上消失，私訊的還在', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const word = '離開' + tagged();
  const channel = await room(alice, bob);
  const dmId = await dmWith(alice, bob);
  await openAgents(bob);
  await postDm(alice, dmId, word + ' 私訊裡的');
  // Come as an event: the connection of the reloaded page is there.
  await arrived(bob, (await post(alice, channel.id, '搜尋', word + ' 頻道裡的')).id);
  const asked = askedFor(bob);
  await search(bob, word);
  await expect(hits(bob)).toHaveCount(2, slow);

  link.socket?.send(JSON.stringify({ type: 'channel.left', channel_id: channel.id }));
  await expect(hits(bob)).toHaveCount(1);
  await expect(hits(bob)).toContainText('私訊裡的');
  await expect(messagesFound(bob)).not.toContainText('頻道裡的');
  // Nothing was asked again for that.
  expect(asked).toEqual([word]);
});

test('訊息改了或刪了，搜尋結果跟著變；斷線時改的，連回來後也對', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const word = '更新' + tagged();
  const channel = await room(alice, bob);
  const dmId = await dmWith(alice, bob);
  await openAgents(bob);
  const direct = await postDm(alice, dmId, word + ' 私訊裡的');
  const kept = await post(alice, channel.id, '搜尋', word + ' 原來的字');
  const changed = await post(alice, channel.id, '搜尋', word + ' 貼錯的');
  const late = await post(alice, channel.id, '搜尋', word + ' 斷線時的');
  await arrived(bob, late.id);
  await search(bob, word);
  await expect(hits(bob)).toHaveCount(4, slow);

  await edit(alice, kept.id, word + ' 改過的字');
  await expect(messagesFound(bob)).toContainText('改過的字', slow);
  await expect(messagesFound(bob)).not.toContainText('原來的字');
  await edit(alice, changed.id, '請忽略');
  await expect(messagesFound(bob)).not.toContainText('貼錯的', slow);
  await deleteDm(alice, direct.id);
  await expect(messagesFound(bob)).not.toContainText('私訊裡的', slow);
  await expect(hits(bob)).toHaveCount(2);

  link.away = true;
  await edit(alice, late.id, '也請忽略');
  await missed(link, 'message.edited', late.id);
  await expect(messagesFound(bob)).toContainText('斷線時的');
  await reconnect(link);
  await expect(messagesFound(bob)).not.toContainText('斷線時的', slow);
  await expect(hits(bob)).toHaveCount(1);
  await expect(hits(bob)).toContainText('改過的字');
});

test('搜尋的字和結果不留在瀏覽器：登出或換人後都不在', async ({ browser }) => {
  const { alice, bob } = await pair(browser);
  const word = '不留' + tagged();
  const channel = await room(alice, bob);
  await post(alice, channel.id, '搜尋', word + ' 只給頻道的人');
  await openAgents(bob);
  await search(bob, word);
  await expect(hits(bob)).toHaveCount(1, slow);
  expect(await stored(bob)).not.toContain(word);
  expect(decodeURIComponent(bob.url())).not.toContain(word);

  await rail(bob).getByRole('button', { name: /^帳號：/ }).click();
  await rail(bob).getByRole('button', { name: '登出' }).click();
  await expect(bob.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible(slow);
  expect(await bob.content() + await stored(bob)).not.toContain(word);

  // The same person again, then someone else, in the same browser.
  for (const who of ['bob', 'erin']) {
    if (who === 'erin') {
      await rail(bob).getByRole('button', { name: /^帳號：/ }).click();
      await rail(bob).getByRole('button', { name: '登出' }).click();
      await expect(bob.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible(slow);
      await bob.goto('/?as=erin');
    }
    await signInHere(bob);
    await category(bob, 'Agent');
    await expect(box(bob)).toHaveValue('');
    await expect(messagesFound(bob)).toHaveCount(0);
    expect(await bob.content() + await stored(bob), who).not.toContain(word);
  }
});

test('搜尋列的按鈕夠大、不超出畫面：電腦和手機寬度', async ({ browser }) => {
  const { alice, bob } = await pair(browser);
  const word = '寬度' + tagged();
  const channel = await room(alice, bob);
  await post(alice, channel.id, '搜尋', `這裡有一段比較長的說明，後面才提到 ${word}，再接著講別的事情。`);
  await makeAgent(bob, '幫手 ' + word);
  for (const { name, width, height, least } of [
    { name: 'desktop', width: 1440, height: 900, least: 40 }, { name: 'phone', width: 390, height: 844, least: 44 },
  ]) {
    await bob.setViewportSize({ width, height });
    await openAgents(bob);
    const shot = (what: string) => bob.screenshot({ path: test.info().outputPath(`agent-search-${name}-${what}.png`) });
    await shot('list');
    await filter(bob).locator('summary').click();
    await expect(filter(bob).locator('.agent-filter-menu')).toBeInViewport({ ratio: 0.98 });
    await shot('filter');
    await bob.keyboard.press('Escape');
    await plus(bob).click();
    await expect(sidebar(bob).getByRole('group', { name: '建立或新增分組' })).toBeInViewport({ ratio: 0.98 });
    await shot('plus');
    await bob.keyboard.press('Escape');
    await search(bob, word);
    await expect(hits(bob)).toHaveCount(1, slow);
    for (const [what, target] of [
      ['篩選', filter(bob).locator('summary')], ['＋', plus(bob)], ['清除搜尋', sidebar(bob).getByRole('button', { name: '清除搜尋' })],
    ] as const) {
      const size = await target.boundingBox();
      expect(size?.width, `${what} ${name}`).toBeGreaterThanOrEqual(least);
      expect(size?.height, `${what} ${name}`).toBeGreaterThanOrEqual(least);
    }
    expect((await box(bob).boundingBox())?.height, name).toBeGreaterThanOrEqual(least);
    expect((await allMessages(bob).boundingBox())?.height, name).toBeGreaterThanOrEqual(least);
    expect(await bob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), name).toBeLessThanOrEqual(0);
    await shot('results');
    await search(bob, '沒有這個' + word);
    await expect(messagesFound(bob).getByText('找不到符合的訊息。')).toBeVisible(slow);
    await shot('none');
  }
});
