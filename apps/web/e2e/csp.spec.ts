import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { channelRecord, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import type { Message } from '@brain-ripple/contracts/chat';
import { cspProbePath, readReports, unexpected } from './csp-guard.ts';
import { changeLiveMessages } from './live-messages.ts';
import { category, fromMore, messageAdd, openWork, sidebar, signInHere } from './nav.ts';
import { picture } from './picture.ts';

const mode = process.env['WEB_CSP'] ?? 'enforce';
const policy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; "
  + "connect-src 'self'; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; "
  + "form-action 'self'; frame-ancestors 'none'; report-uri /__csp-report";

test('打包後的網頁帶 CSP：內嵌程式被擋下並回報，同網域的程式照常執行', async ({ page }) => {
  expect(mode, 'e2e 一定在強制的 CSP 下跑（WEB_CSP 不設或設成 enforce）').toBe('enforce');
  // cspProbePath: the one page whose violation csp-guard.ts expects (any path serves the app).
  const response = await page.goto(cspProbePath + '?as=alice');
  expect(response?.headers()['content-security-policy']).toBe(policy);
  expect(response?.headers()['content-security-policy-report-only']).toBeUndefined();
  // The app itself (same-origin scripts) runs: the sign-in page renders.
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();

  // Text that reached the page as an inline script: the browser reports it, and when enforced does not run it.
  const result = await page.evaluate(() => new Promise<{ directive: string; ran: boolean }>(resolve => {
    document.addEventListener('securitypolicyviolation', event => {
      resolve({ directive: event.effectiveDirective, ran: (window as { injected?: boolean }).injected === true });
    }, { once: true });
    const script = document.createElement('script');
    script.textContent = 'window.injected = true;';
    document.body.append(script);
  }));
  expect(result.directive).toBe('script-src-elem');
  expect(result.ran).toBe(false);

  await expect.poll(() => readReports(process.env['CSP_REPORT_FILE'] ?? '')
    .some(report => report.page?.includes(cspProbePath))).toBe(true);
  expect(unexpected([{ page: 'http://localhost/' + cspProbePath.slice(1) + '?as=alice' }])).toHaveLength(0);
  expect(unexpected([{ page: 'http://localhost/?as=alice' }, { page: 'not a url' }, { unreadable: true }])).toHaveLength(3);
});

// What the policy would break first: a style or script the pages need, a picture from a blob, an upload, the live
// connection. Any report on the way turns the run red (csp-guard.ts).
test('the main pages, a message and a picture work under the policy', async ({ page }) => {
  await page.goto('/?as=alice');
  await signInHere(page);
  await category(page, '首頁');
  await expect(page.getByRole('region', { name: /^要你處理/ })).toBeVisible();
  await category(page, 'Agent');
  await expect(sidebar(page).getByRole('heading', { name: 'Agent', exact: true, level: 2 })).toBeVisible();
  await openWork(page);
  await expect(page.getByRole('heading', { name: '我負責的工作項', exact: true, level: 1 })).toBeVisible();
  await fromMore(page, '知識庫');
  await expect(page.getByRole('heading', { name: '知識庫', exact: true, level: 1 })).toBeVisible();

  await category(page, '訊息');
  const channel = 'CSP ' + Math.random().toString(36).slice(2, 8);
  await (await messageAdd(page)).getByRole('button', { name: '建立頻道' }).click();
  await page.getByLabel('名稱').fill(channel);
  await page.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(page.getByRole('heading', { name: '# ' + channel })).toBeVisible();
  // FAKE file: a 1×1 PNG.
  await page.getByLabel('附加檔案').setInputFiles(decodeURIComponent(new URL('./fixtures/s5t-files/截圖.png', import.meta.url).pathname));
  await expect(page.getByRole('list', { name: '要送出的附檔' }).locator('li.ready')).toBeVisible();
  await page.getByRole('textbox', { name: '訊息' }).fill('Hello from the policy check');
  await page.getByRole('button', { name: '送出' }).click();
  const sent = page.getByRole('list', { name: '訊息' }).locator('li.message').filter({ hasText: 'Hello from the policy check' });
  const image = sent.getByRole('img', { name: '截圖.png' });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1);

  await category(page, '設定');
  await expect(page.getByRole('region', { name: '附檔保存期限' })).toBeVisible();
});

// The fixture stores Alice's message on the real server. Only its sender metadata is substituted for the two views.
async function checkChannelReply(page: Page, kind: 'agent_message' | 'agent_summary') {
  await page.setViewportSize({ width: 1280, height: 844 });
  const tag = Math.random().toString(36).slice(2, 8);
  const outside = 'picture.example';
  const body = ['## FAKE 排版 ' + tag, '- 第一項\n- 第二項', '| 項目 | 一月 | 二月 | 三月 | 四月 | 五月 |\n| --- | --- | --- | --- | --- | --- |\n| 數量 | 1 | 2 | 3 | 4 | 5 |',
    '```js\nconst fake = "' + 'x'.repeat(200) + '";\n```', `![假圖](https://${outside}/a.png)`,
    '[說明](https://github.com/example/a) · [外部參考](https://example.com/help)',
    `<img src="https://${outside}/b.png">`].join('\n\n');
  const asAgent = (message: Message): Message => {
    if (message.body !== body) return message;
    if (kind === 'agent_summary') return { ...message, kind };
    return { ...message, kind, agent_id: 'agt_fake_helper', agent_owner_id: message.author_id, agent_name: '小助', agent_kind: 'personal', depth: 1 };
  };
  const asked: string[] = [];
  page.on('request', request => { if (new URL(request.url()).hostname === outside) asked.push(request.url()); });
  await changeLiveMessages(page, asAgent);
  await page.goto('/?as=alice');
  await signInHere(page);
  const created = await page.request.post('/api/channels', { data: { name: '排版 ' + tag, visibility: 'private', member_ids: [] } });
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json()).id;
  const posted = await page.request.post('/api/channels/' + channel + '/messages', { data: { topic: 'general', body } });
  expect(posted.status()).toBe(201);
  const { id } = messageRecord.parse(await posted.json());
  await page.route('**/api/channels/' + channel + '/messages**', async route => {
    const response = await route.fetch();
    if (route.request().method() !== 'GET' || !response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const answer = messagePage.parse(await response.json());
    await route.fulfill({ response, json: { ...answer, items: answer.items.map(asAgent) } });
  });
  await page.goto('/#/channel/' + channel + '/general');
  const row = page.locator(`li[data-id="${id}"]`);
  if (kind === 'agent_summary') await expect(row).toHaveClass(/agent-summary/);
  const reply = row.locator('.agent-reply');
  const heading = reply.getByRole('heading', { name: 'FAKE 排版 ' + tag });
  await expect(heading).toBeVisible({ timeout: 10_000 });
  await expect(reply.getByRole('listitem')).toHaveText(['第一項', '第二項']);
  await expect(reply.getByRole('table')).toContainText('五月');
  const code = reply.getByRole('region', { name: '程式碼，可左右捲動' });
  await expect(code).toContainText('const fake');
  const imageNote = reply.locator('.reply-picture');
  await expect(imageNote).toContainText('外部圖片沒有載入');
  await expect(imageNote).toContainText(`https://${outside}/a.png`);
  await expect(reply.getByRole('link', { name: '說明' })).toHaveAttribute('href', 'https://github.com/example/a');
  await expect(reply.getByText('（https://example.com/help）', { exact: true })).toBeVisible();
  await expect(reply.getByRole('link', { name: '外部參考' })).toHaveCount(0);
  await expect(reply).toContainText(`<img src="https://${outside}/b.png">`);
  await expect(reply.locator('img')).toHaveCount(0);
  const name = kind === 'agent_summary' ? 'channel-summary' : 'agent-reply';
  await reply.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
  await picture(page, `${name}-wide`, [reply]);
  // On a phone the code scrolls in its own box, and the page does not.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(reply.getByRole('button', { name: '複製表格' })).toBeVisible();
  const beyond = () => document.documentElement.scrollWidth - document.documentElement.clientWidth;
  await expect.poll(() => page.evaluate(beyond)).toBe(0);
  expect(await code.evaluate(box => box.scrollWidth - box.clientWidth)).toBeGreaterThan(0);
  expect(asked).toEqual([]);
  // The whole reply is taller than the messages of a real phone, so only the picture is taken on a taller one.
  await page.setViewportSize({ width: 390, height: 1300 });
  await reply.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
  await picture(page, `${name}-narrow`, [reply]);
  await page.setViewportSize({ width: 390, height: 844 });
}

test('a laid-out Agent reply works under the policy and fetches nothing from outside', async ({ page }) => {
  await checkChannelReply(page, 'agent_message');
});

test('a laid-out channel summary shows the list, table, code and link text', async ({ page }) => {
  await checkChannelReply(page, 'agent_summary');
});

// Only for csp-firefox.yml: breaks the policy on an ordinary page, which must turn the run red although this test passes.
test('counter-example: a violation on an ordinary page', async ({ page }) => {
  test.skip(process.env['CSP_COUNTER_EXAMPLE'] !== '1', 'Makes the whole run red on purpose.');
  await page.goto('/?as=alice');
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.injected = true;';
    document.body.append(script);
  });
  await expect.poll(() => unexpected(readReports(process.env['CSP_REPORT_FILE'] ?? ''))).toHaveLength(1);
});
