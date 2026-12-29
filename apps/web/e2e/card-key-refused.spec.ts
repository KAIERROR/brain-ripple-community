// Two cards on the home page whose own words hold what looks like a key: work sent back to be changed, which the server
// refuses, and a held reply, which the page does not send at all. Both say what did not happen and keep what was written,
// on a wide and on a phone-sized page. The cards are fake and so is the server's answer; the key is made up.
import { decisionCardRecord } from '@brain-ripple/contracts/a2a';
import { keyRefusalMessages } from '@brain-ripple/contracts/chat';
import { dispatchCardDetail, dispatchCardRecord, dispatchReview } from '@brain-ripple/contracts/dispatch';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { sidebar, signInHere } from './nav.ts';
import { picture } from './picture.ts';

// In two pieces, so that no scanner takes it for a real one.
const key = 'AKIA' + 'FAKE'.repeat(4);
const sizes = [['wide', { width: 1280, height: 1000 }], ['narrow', { width: 390, height: 1300 }]] as const;
const now = Date.now();
const at = (hours: number) => new Date(now + hours * 3600_000).toISOString();

const myId = async (page: Page) =>
  ((await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } }).user.id;

async function openHome(page: Page) {
  await page.goto('/?as=bob');
  await signInHere(page);
  return page.getByRole('region', { name: /^要你處理/ });
}

async function resize(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  // At phone width an open second column lies over the page.
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
}

/** The whole card in the window with the sentence on it, and nothing running out of it sideways. */
async function pictureOf(page: Page, name: string, card: Locator, shown: readonly [Locator, ...Locator[]]) {
  // The rest of the page may still be loading and push the card away, so scroll again until it stays on screen.
  await expect(async () => {
    await card.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect(card).toBeInViewport({ ratio: 1, timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect.poll(() => card.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(1);
  expect(await card.evaluate(item => item.getBoundingClientRect().right - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await picture(page, name, shown);
}

test('work sent back with a key in the words stays handed in: the card says so and keeps the words, and sends them once the key is gone', async ({ page }) => {
  const title = '假資料：訪談整理';
  const ordinary = '請補上原話出處。';
  const sent: string[] = [];
  let version = 3;
  const record = async () => {
    const me = await myId(page);
    const person = { kind: 'user', id: me } as const;
    return dispatchCardRecord.parse({
      id: 'dsp_fake_key', work_item_id: 'wi_fake_key', title, dispatcher: person, assignee: { kind: 'agent', id: 'agt_fake_key' },
      origin_user_id: me, data_level: 'internal', reason: '假資料：你最清楚這批訪談。',
      expected_output: '假資料：一頁重點，檔名 ' + 'interview-notes-'.repeat(4), status: version === 3 ? 'submitted' : 'in_progress',
      transfer_count: 0, auto: false, due_at: null, submitted_at: at(-1), auto_accept_at: at(71), reviewer: person, redo_count: 0,
      accepted_by_kind: null, accepted_at: null, overdue: false, pending_transfer: null, reclaimable: false, version,
      created_at: at(-5), updated_at: at(-1),
    });
  };
  const card = async () => dispatchCardDetail.parse({ ...await record(), parent: { hidden: true }, handlers: [], events: [], transfers: [] });
  await page.route(url => url.pathname === '/api/dispatch-cards', async route => { await route.fulfill({ json: { items: [await record()] } }); });
  await page.route(url => url.pathname === '/api/dispatch-cards/dsp_fake_key', async route => { await route.fulfill({ json: await card() }); });
  await page.route(url => url.pathname === '/api/dispatch-cards/dsp_fake_key/review', async route => {
    const { note = '' } = dispatchReview.parse(route.request().postDataJSON());
    sent.push(note);
    if (sent.length === 3) {
      await route.fulfill({ status: 500, json: { error: { code: 'INTERNAL', message: 'fake', retryable: false } } });
      return;
    }
    if (note.includes(key)) {
      await route.fulfill({ status: 400, json: { error: { code: 'KEY_IN_TEXT', message: keyRefusalMessages.sent, retryable: false } } });
      return;
    }
    version += 1;
    await route.fulfill({ json: await record() });
  });

  const home = await openHome(page);
  const shown = home.getByRole('article', { name: title, exact: true });
  await shown.getByRole('button', { name: '退回修改', exact: true }).click();
  const form = shown.getByRole('form', { name: '退回修改' });
  const words = form.getByLabel('要修改的地方');
  const send = form.getByRole('button', { name: '確認退回修改' });
  const said = shown.getByRole('alert');
  await words.fill(ordinary + '登入用 ' + key);
  for (const [name, viewport] of sizes) {
    await resize(page, viewport);
    const refused = page.waitForResponse(response => response.url().endsWith('/dsp_fake_key/review'));
    await send.click();
    expect((await refused).status()).toBe(400);
    await expect(said).toHaveText(keyRefusalMessages.sent);
    // The same words would only be refused again.
    await expect(shown.getByRole('button', { name: '再試一次', exact: true })).toHaveCount(0);
    await expect(words).toHaveValue(ordinary + '登入用 ' + key);
    await expect(send).toBeEnabled();
    await pictureOf(page, 'dispatch-key-refused-' + name, shown, [said, words, send]);
  }

  // Any other failure offers the same words again, and on a phone that button has its own place too.
  await words.fill(ordinary);
  await send.click();
  await expect(said).toContainText('操作沒有成功。你填的內容還在。');
  const again = said.getByRole('button', { name: '再試一次', exact: true });
  await pictureOf(page, 'dispatch-try-again-narrow', shown, [said, again, words, send]);
  await again.click();
  await expect(shown).toHaveCount(0);
  expect(sent).toEqual([ordinary + '登入用 ' + key, ordinary + '登入用 ' + key, ordinary, ordinary]);
});

test('a held reply with a key in the words is not sent: the card says so and keeps the words, and sends them once the key is gone', async ({ page }) => {
  const question = '這則 Agent 回覆涉及承諾，頻道裡先顯示固定句。你要核准（可以改字）還是放棄？';
  const ordinary = '假資料：週五下班前可以把第二版交給你。';
  const sent: unknown[] = [];
  const card = async (answered: boolean) => decisionCardRecord.parse({
    id: 'dcc_fake_key', task_id: 'tsk_fake_key', agent_id: 'agt_fake_key', origin_user_id: await myId(page), held_message_id: 'msg_fake_key',
    question, speech_draft: ordinary, recommended: null, risk: '', on_timeout: 'stay', due_at: at(3), created_at: at(0),
    options: [{ id: 'approve', label: '核准（可改字）', detail: '' }, { id: 'discard', label: '放棄這則回覆', detail: '' }],
    status: answered ? 'answered' : 'pending', answer: answered ? { option_id: 'approve', note: '' } : null, answered_at: answered ? at(0) : null,
  });
  await page.route(url => url.pathname === '/api/decision-cards', async route => {
    await route.fulfill({ json: { items: sent.length > 0 ? [] : [await card(false)] } });
  });
  await page.route(url => url.pathname === '/api/decision-cards/dcc_fake_key/release', async route => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ json: { card: await card(true) } });
  });

  const home = await openHome(page);
  const shown = home.getByRole('article', { name: '決定卡：' + question });
  const words = shown.getByLabel('回覆內容（核准前可以改字）');
  const approve = shown.getByRole('button', { name: '核准（可改字）', exact: true });
  const said = shown.getByRole('alert');
  await words.fill(ordinary + '登入用 ' + key);
  for (const [name, viewport] of sizes) {
    await resize(page, viewport);
    await approve.click();
    await expect(said).toHaveText(keyRefusalMessages.sent);
    await expect(words).toHaveValue(ordinary + '登入用 ' + key);
    await expect(approve).toBeEnabled();
    await pictureOf(page, 'held-reply-key-refused-' + name, shown, [said, words, approve]);
  }
  expect(sent).toEqual([]);

  await words.fill(ordinary);
  await approve.click();
  await expect(shown).toHaveCount(0);
  expect(sent).toEqual([{ body: ordinary }]);
});
