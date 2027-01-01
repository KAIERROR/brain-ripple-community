// What a card that waits for a person's decision says, in the browser: every place shows its words exactly as written,
// a character that does not show stands as its code, and nothing runs past the card. The words themselves are checked
// per card in the component tests; here are the style and the pictures.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { category, openAgent, questionAtBothWidths, sidebar, signInHere } from './nav.ts';

const url = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const slow = { timeout: 15_000 };
/** A chat takes part of the height for itself: a whole card needs this much to be in one picture. */
const tall = { width: 1280, height: 1000 };
const cardName = '核准卡：mcp.mock.search';
// The made-up card (mock-s5a.ts, mockCallDetail) as it must show: only the character that turns the direction is replaced.
const shownDetail = ['服務：示範筆記（0a1b2c3d）', '目標：page_id＝page-1', '工具：search', '參數：3 個', '・page_id：page-1',
  '・query：先看 [[kb:kbd_a#一|週報]]，再看 [[drive:1AbC|預算]]，交給 @[小明](usr_bob)',
  '・note：網址 https://example.test/a  b，藏字U+202E在這裡（假資料）'].join('\n');
const longWord = 'https://example.test/' + 'a'.repeat(120);

const needsMe = (page: Page) => page.getByRole('region', { name: /^要你處理/ });

/** The page with made-up data, signed in. Its data is gone after a reload, so a test never reloads it. */
async function openMock(page: Page) {
  await page.goto(url('webUrl') + '/');
  await signInHere(page);
  await page.goto(url('mockUrl'));
}

async function askStaff(page: Page) {
  await category(page, 'Agent');
  await sidebar(page).getByRole('button', { name: /^我的幕僚/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的幕僚', exact: true })).toBeVisible();
  const close = sidebar(page).getByRole('button', { name: '收起' });
  if (await close.isVisible()) await close.click();
  const input = page.getByRole('textbox', { name: '給幕僚的訊息' });
  await input.click();
  await input.pressSequentially('@寫作助理');
  await page.getByRole('option', { name: /^寫作助理/ }).click();
  await input.pressSequentially(' [MCP細節] 查週報');
  await page.getByRole('button', { name: '送出', exact: true }).click();
}

async function askAgent(page: Page, words: string) {
  await openAgent(page, '研究助理');
  const input = page.getByRole('textbox', { name: '給 Agent 的訊息' });
  await input.fill(words);
  await input.press('Enter');
  await expect(input).toHaveText('');
}

/**
 * The same kind of card in the three places that show one: the 幕僚 chat, an Agent's chat and 首頁. Two calls, because
 * a card of one chat never shows in the other; the first is turned down before the second, so 首頁 has one at a time.
 */
async function everyPlace(page: Page, look: (card: Locator, place: string) => Promise<void>) {
  await openMock(page);
  await askStaff(page);
  const inStaffChat = page.getByRole('article', { name: cardName });
  await expect(inStaffChat).toBeVisible(slow);
  await look(inStaffChat, 'staff-chat');

  await category(page, '首頁');
  const atHome = needsMe(page).getByRole('article', { name: cardName });
  await expect(atHome).toBeVisible(slow);
  await look(atHome, 'home');
  await atHome.getByRole('button', { name: '拒絕', exact: true }).click();
  await expect(atHome).toHaveCount(0, slow);

  await askAgent(page, '[MCP細節] 查週報');
  const inAgentChat = page.getByRole('region', { name: cardName });
  await expect(inAgentChat).toBeVisible(slow);
  await look(inAgentChat, 'agent-chat');
  await category(page, '首頁');
  await expect(atHome).toBeVisible(slow);
  await look(atHome, 'home-again');
}

/** Nothing in the card runs past its right edge, on a wide and on a phone-sized page. */
async function staysInside(page: Page, card: Locator) {
  const desktop = page.viewportSize() ?? { width: 1280, height: 720 };
  for (const size of [desktop, { width: 390, height: 1300 }]) {
    await page.setViewportSize(size);
    await expect.poll(() => card.evaluate(node => {
      const edge = node.getBoundingClientRect().right;
      const lines = [...node.querySelectorAll('.plain-words')].flatMap(words => [...words.getClientRects()]);
      return node.scrollWidth <= node.clientWidth && lines.length > 0 && lines.every(line => line.right <= edge);
    })).toBe(true);
  }
  await page.setViewportSize(desktop);
}

test('一張核准卡在幕僚對話、首頁和 Agent 對話都照原字顯示：分行和連續空白都在，沒有連結，不超出卡片', async ({ page }) => {
  await page.setViewportSize(tall);
  await everyPlace(page, async (card, place) => {
    const words = card.locator('.detail .plain-words');
    await expect(words).toHaveCount(1);
    expect(await words.evaluate(node => node.textContent)).toBe(shownDetail);
    await expect(words).toHaveCSS('white-space', 'pre-wrap');
    await expect(card.getByRole('link')).toHaveCount(0);
    await staysInside(page, card);
    // 首頁 shows the same card both times: one picture is enough.
    if (place !== 'home-again') await questionAtBothWidths(page, card, test.info(), 'approval-detail-' + place);
  });
});

test('看不見的字換成的代號，在三個地方都有自己的底色和字色', async ({ page }) => {
  await everyPlace(page, async card => {
    const mark = card.locator('.plain-words .unseen');
    await expect(mark).toHaveText('U+202E');
    // A browser gives every <mark> a colour of its own, so compare with an element that has exactly these two.
    const colours = await mark.evaluate(node => {
      const sample = document.createElement('span');
      sample.style.background = 'var(--c-wait-soft)';
      sample.style.color = 'var(--c-wait-text)';
      document.body.append(sample);
      const of = (element: Element) => { const style = getComputedStyle(element); return [style.backgroundColor, style.color]; };
      const both = { shown: of(node), expected: of(sample) };
      sample.remove();
      return both;
    });
    expect(colours.shown).toEqual(colours.expected);
  });
});

test('要打的字只送來開頭時，核准卡寫明共幾個字、這裡只看得到開頭', async ({ page }) => {
  await page.setViewportSize(tall);
  await openMock(page);
  await askAgent(page, '[打字細節] 記進度');
  const card = page.getByRole('region', { name: '核准卡：computer_use.type' });
  await expect(card).toBeVisible(slow);
  await expect(card).toContainText('要打的字（共 120 字，這裡只看得到開頭）：');
  await expect(card.locator('.detail.typed')).toHaveText('本週進度（假資料）：' + '首頁改版完成，'.repeat(9) + '下週再驗收，…');
  await staysInside(page, card);
  await questionAtBothWidths(page, card, test.info(), 'approval-typed');
});

test('決定卡裡一長串沒有空白的字會折行，不超出卡片', async ({ page }) => {
  await page.setViewportSize(tall);
  const now = Date.now();
  await page.route('**/api/decision-cards?status=pending', async route => {
    const me = (await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } };
    await route.fulfill({ json: { items: [{
      id: 'dcc_fake_long', task_id: 'tsk_fake_long', agent_id: 'agt_fake_long', origin_user_id: me.user.id,
      question: '假資料：這個網址可以用嗎？ ' + longWord,
      options: [{ id: 'yes', label: '可以', detail: '照這個網址做：' + longWord }, { id: 'no', label: '先不要', detail: '' }],
      recommended: null, risk: '假資料：' + longWord, on_timeout: 'stay', status: 'pending', answer: null, answered_at: null,
      due_at: new Date(now + 3 * 3600_000).toISOString(), created_at: new Date(now).toISOString(),
    }] } });
  });
  await page.goto(url('webUrl') + '/');
  await signInHere(page);
  const card = needsMe(page).getByRole('article', { name: /^決定卡：假資料：這個網址可以用嗎？/ });
  await expect(card).toBeVisible(slow);
  await expect(card.locator('.question')).toContainText(longWord);
  await card.getByRole('radio', { name: /^可以/ }).check();
  await staysInside(page, card);
  await questionAtBothWidths(page, card, test.info(), 'decision-long-word');
});

test('請你接手的卡裡一長串沒有空白的字會折行，不超出卡片', async ({ page }) => {
  await page.setViewportSize(tall);
  const now = Date.now();
  await page.route('**/api/takeovers', route => route.fulfill({ json: { items: [{
    id: 'tko_fake_long', task_id: 'tsk_fake_long', agent_name: '採購助理（假資料）', reason: 'sign_in',
    site_origin: 'https://shop.example.test', note: '假資料：請在這一頁登入 ' + longWord, state: 'waiting',
    created_at: new Date(now).toISOString(), expires_at: new Date(now + 10 * 60_000).toISOString(), resolved_at: null, reopened_at: null,
  }] } }));
  await page.goto(url('webUrl') + '/');
  await signInHere(page);
  const card = needsMe(page).getByRole('article', { name: /^請你接手：/ });
  await expect(card).toBeVisible(slow);
  await expect(card.locator('.plain-words')).toContainText(longWord);
  await staysInside(page, card);
  await questionAtBothWidths(page, card, test.info(), 'takeover-long-word');
});
