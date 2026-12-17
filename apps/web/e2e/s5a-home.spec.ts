import { expect, test } from '@playwright/test';
import { category, fromMore, named, sidebar } from './nav.ts';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { approvalList, approvalRecord, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { scheduleApiPaths, scheduleList } from '@brain-ripple/contracts/schedules';
import { skillImportWarning, skillRefusalMessages } from '@brain-ripple/contracts/skills';

// playwright.config.ts metadata: the main page (the only origin the sign-in fixture trusts) and the mock page.
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const fixture = (name: string) => decodeURIComponent(new URL('./fixtures/s5a-skills/' + name, import.meta.url).pathname);
const slow = { timeout: 15_000 };
const needsMe = (page: Page) => page.getByRole('region', { name: /^要你處理/ });

async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  await page.goto(configUrl('mockUrl'));
  await expect(sidebar(page)).toBeVisible();
}

test.describe('mock page', () => {
  test('要你處理：決定卡選了選項還不算，要按送出按鈕；建議、理由、風險、截止與逾時停在原地都寫出來', async ({ page }) => {
    await openMock(page);
    const card = needsMe(page).getByRole('article', { name: '決定卡：報告要用哪個版本？' });
    await expect(card).toBeVisible(slow);
    await expect(card).toContainText('Agent 建議「一頁摘要」');
    await expect(card).toContainText('你上次選一頁版');
    await expect(card).toContainText('截止');
    await expect(card).toContainText('停在原地');
    await expect(card.getByRole('button', { name: '先選一個選項' })).toBeDisabled();
    await card.getByRole('radio', { name: /完整報告/ }).focus();
    await page.keyboard.press('Space');
    await expect(card.getByRole('radio', { name: /完整報告/ })).toBeChecked();
    // Picking is not answering: the card is still waiting.
    await expect(card).toContainText('等你決定');
    await card.getByRole('button', { name: '選「完整報告」並送出' }).focus();
    await page.keyboard.press('Enter');
    await expect(needsMe(page).getByRole('status', { name: '決定卡：報告要用哪個版本？' })).toContainText('已選「完整報告」');
  });

  test('核准卡保留草稿：工作暫停，草稿可以再送核准，用鍵盤核准後完成', async ({ page }) => {
    await openMock(page);
    const name = '對外寄出郵件（假資料）';
    const card = needsMe(page).getByRole('article', { name: '核准卡：' + name });
    await expect(card).toBeVisible(slow);
    await expect(card).toContainText('打「好」不算核准');
    await card.getByRole('button', { name: '保留草稿' }).focus();
    await page.keyboard.press('Enter');
    const kept = needsMe(page).getByRole('article', { name: '保留的草稿：' + name });
    await expect(kept).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(kept).toContainText('Agent 不會自己繼續');
    await expect(kept.getByRole('button', { name: '核准', exact: true })).toHaveCount(0);
    // Its card is the one place it is listed: not a second time under 等待中.
    await expect(page.getByRole('region', { name: /^(進行中|等待中)/ }).locator('[data-status="on_hold"]')).toHaveCount(0);
    await kept.getByRole('button', { name: '再送核准' }).click();
    await expect(kept).toHaveCount(0);
    const again = needsMe(page).getByRole('article', { name: '核准卡：' + name });
    await expect(again).toBeVisible();
    await again.getByRole('button', { name: '核准', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(again).toHaveCount(0);
  });

  test('進行中：工作卡一行進度，打開後按鈕展開步驟；設定裡我的 Agent 只列自己的', async ({ page }) => {
    await openMock(page);
    const task = page.getByRole('region', { name: /^進行中/ }).getByRole('article', { name: '工作：[慢] 整理本月會議紀錄' });
    await expect(task).toContainText(/目前進度：慢工作 \d+\/30/, slow);
    await task.locator('.work-row > summary').click();
    const toggle = task.getByRole('button', { name: '展開步驟' });
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(task.getByRole('button', { name: '收起步驟' })).toHaveAttribute('aria-expanded', 'true');
    await expect(task.getByRole('list', { name: '步驟' })).toContainText('讀取你的問題');
    await expect(task.getByRole('list', { name: '步驟' })).toContainText('慢工作 1/30');

    await page.getByRole('button', { name: '設定', exact: true }).click();
    const agents = page.getByRole('region', { name: '我的 Agent', exact: true }).getByRole('list', { name: '我的 Agent' });
    await expect(agents).toContainText('我的幕僚');
    await expect(agents).toContainText('研究助理');
    await expect(agents).not.toContainText('產品經理');
    await expect(agents).not.toContainText('程式審查員');
  });

  test('撤銷唯一的 Bridge 後，首頁的進行中說沒有 Bridge，並帶到設定配對', async ({ page }) => {
    await openMock(page);
    const doing = page.getByRole('region', { name: /^進行中/ });
    await expect(doing.getByRole('article').first()).toBeVisible(slow);
    await expect(doing).not.toContainText('Brain Bridge，Agent 工作會先等著');
    await page.getByRole('button', { name: '設定', exact: true }).click();
    const row = page.getByRole('listitem').filter({ hasText: '我的 MacBook（假資料）' });
    await row.getByRole('button', { name: '撤銷' }).click();
    await row.getByRole('button', { name: '確定撤銷' }).click();
    await expect(row).toContainText('已撤銷', slow);
    await sidebar(page).getByRole('button', { name: named('首頁') }).click();
    await expect(doing).toContainText('還沒有連上的 Brain Bridge', slow);
    await doing.getByRole('link', { name: '到設定配對' }).click();
    await expect(page.getByRole('heading', { name: '已配對的 Bridge' })).toBeVisible(slow);
  });

  test('技能頁：貼上或匯入 SKILL.md、被拒的原因、只能裝到自己的 Agent、編輯成新版本、還原舊版', async ({ page }) => {
    await openMock(page);
    await category(page, 'Agent');
    await sidebar(page).getByRole('button', { name: '我的技能' }).click();
    await expect(page.getByRole('heading', { name: '我的技能' })).toBeVisible();
    const weekly = page.getByRole('article', { name: '技能：週報' });
    await expect(weekly).toContainText('第 2 版');
    await page.screenshot({ path: test.info().outputPath('s6p-38a-skills.png') });
    // The picker offers my 幕僚 and personal agents only, never a company agent (even one I may approve on).
    const picker = weekly.getByRole('group', { name: /裝到哪些 Agent/ });
    await expect(picker.getByRole('checkbox', { name: /我的幕僚/ })).toBeVisible();
    await expect(picker.getByRole('checkbox', { name: /研究助理/ })).toBeVisible();
    await expect(picker.getByRole('checkbox', { name: /產品經理|程式審查員/ })).toHaveCount(0);

    await page.getByRole('button', { name: '新增技能' }).click();
    const form = page.getByRole('form', { name: '新增技能' });
    await expect(form).toContainText(skillImportWarning);
    const text = form.getByRole('textbox', { name: 'SKILL.md 內容' });
    await text.fill('只有正文，沒有開頭');
    await expect(form.getByRole('status')).toHaveText(skillRefusalMessages.no_frontmatter);
    await expect(form.getByRole('button', { name: '建立技能' })).toBeDisabled();
    await text.fill('---\nname: 部署\ndescription: 跑部署\n---\nscripts/deploy.sh');
    await form.getByRole('button', { name: '建立技能' }).click();
    await expect(form.getByRole('alert')).toHaveText(skillRefusalMessages.has_files);
    await form.getByLabel('從檔案匯入（.md）').setInputFiles(fixture('SKILL.md'));
    await expect(text).toHaveValue(/name: 會議摘要/);
    await form.getByRole('button', { name: '建立技能' }).click();
    const created = page.getByRole('article', { name: '技能：會議摘要' });
    await expect(created).toContainText('還沒裝到任何 Agent');
    await created.getByRole('checkbox', { name: /研究助理/ }).check();
    await created.getByRole('button', { name: '儲存安裝' }).click();
    await expect(created).toContainText('裝在：研究助理');

    await weekly.getByRole('button', { name: '編輯' }).click();
    const edit = weekly.getByRole('form', { name: '編輯技能：週報' });
    await expect(edit.getByRole('textbox', { name: 'SKILL.md 內容' })).toHaveValue(/name: 週報/);
    await edit.getByRole('textbox', { name: 'SKILL.md 內容' }).fill('---\nname: 週報\ndescription: 每週五整理\n---\n只列完成和卡住。');
    await edit.getByRole('button', { name: '儲存成新版本' }).click();
    await expect(weekly).toContainText('第 3 版');
    await weekly.getByRole('button', { name: '版本紀錄' }).click();
    await weekly.getByRole('button', { name: '還原成第 1 版' }).click();
    await expect(weekly).toContainText('第 4 版');
    await expect(weekly.locator('pre')).toHaveText('列出完成事項。');
  });

  test('排程頁：下次執行、上次結果、開關、立即試跑；Webhook 權杖只在產生後顯示一次', async ({ page }) => {
    await openMock(page);
    await fromMore(page, '排程');
    const weekly = page.getByRole('article', { name: '排程：每週一整理週報（假資料）' });
    await expect(weekly).toContainText('每週一 09:00');
    await page.screenshot({ path: test.info().outputPath('s6p-38a-schedules.png') });
    await expect(weekly).toContainText('下次執行');
    await expect(weekly).toContainText('成功');
    await weekly.getByRole('button', { name: '關閉排程：每週一整理週報（假資料）' }).focus();
    await page.keyboard.press('Enter');
    await expect(weekly.getByRole('button', { name: '開啟排程：每週一整理週報（假資料）' })).toHaveAttribute('aria-pressed', 'false');
    await expect(weekly).toContainText('已關閉');
    await weekly.getByRole('button', { name: '開啟排程：每週一整理週報（假資料）' }).click();
    await expect(weekly).toContainText('開啟中');
    await weekly.getByRole('button', { name: '立即試跑' }).click();
    await expect(weekly).toContainText('試跑：排隊中');
    await expect(weekly.getByRole('status')).toContainText('已送出試跑');

    const hook = page.getByRole('article', { name: '排程：收到 CI 結果時摘要（假資料）' });
    await expect(hook).toContainText('不會再顯示');
    await hook.getByRole('button', { name: '重新產生權杖' }).click();
    await hook.getByRole('button', { name: '確定重新產生' }).click();
    const box = page.getByRole('region', { name: 'Webhook 權杖（只顯示這一次）' });
    const token = await box.getByLabel('權杖').innerText();
    expect(token).toMatch(/^fake-[0-9a-f]{48}$/);
    await box.getByRole('button', { name: '我已經存好了，關掉' }).click();
    await expect(box).toHaveCount(0);
    await expect(page.getByText(token)).toHaveCount(0);
    const company = page.getByRole('article', { name: '排程：每天早上整理客服單（假資料，別人設定的）' });
    await expect(page.getByRole('heading', { name: /你可以停用，其他只有設定的人能改/ })).toBeVisible();
    await expect(company.getByRole('button', { name: '立即試跑' })).toHaveCount(0);
    await company.getByRole('button', { name: '停用排程：每天早上整理客服單（假資料，別人設定的）' }).click();
    await expect(company).toContainText('已關閉');
    await expect(company.getByRole('status')).toContainText('只有設定的人可以再打開');
    await expect(company.getByRole('button', { name: '刪除' })).toHaveCount(0);
    await expect(company).toHaveCount(1);
    // Leaving and coming back never shows it again: no list or call returns it.
    await sidebar(page).getByRole('button', { name: named('首頁') }).click();
    await fromMore(page, '排程');
    await expect(page.getByRole('article', { name: '排程：收到 CI 結果時摘要（假資料）' })).toContainText('不會再顯示');
    await expect(page.getByText(token)).toHaveCount(0);

    await page.getByRole('button', { name: '新增排程' }).click();
    const form = page.getByRole('form', { name: '新增排程' });
    await form.getByLabel('名稱').fill('收到表單時整理');
    await form.getByLabel('要做的事').fill('把表單內容整理成三點。');
    await form.getByRole('radio', { name: /收到 Webhook 時/ }).check();
    await form.getByRole('button', { name: '建立排程' }).click();
    await expect(box).toContainText('「收到表單時整理」的 Webhook 權杖');
    await expect(page.getByRole('article', { name: '排程：收到表單時整理' })).toContainText('不會再顯示');
    await box.getByRole('button', { name: '我已經存好了，關掉' }).click();
    await expect(box).toHaveCount(0);
  });

  test('排程頁：按停止時暫停的排程寫明要誰按恢復，只有本人有恢復按鈕；暫停時試跑說先按恢復，恢復前先問，確定後才開啟、能試跑', async ({ page }) => {
    await openMock(page);
    await fromMore(page, '排程');
    const mine = page.getByRole('article', { name: '排程：每月一號對帳（假資料，按停止時暫停）' });
    const theirs = page.getByRole('article', { name: '排程：每週五寄出週報（假資料，別人設定的、按停止時暫停）' });
    await expect(mine).toContainText('按停止時暫停，需要你按恢復');
    await expect(theirs).toContainText('按停止時暫停，要設定的人按恢復');
    await expect(theirs.getByRole('button', { name: /^恢復排程/ })).toHaveCount(0);
    await expect(theirs.getByRole('button', { name: /^開啟排程/ })).toHaveCount(0);
    // Each card on its own picture (the page picture ends above them), wide and at phone width.
    const desktop = page.viewportSize();
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    const pictures = async (name: string, ...cards: Locator[]) => {
      await page.setViewportSize({ width: 1280, height: 1200 });
      for (const [index, card] of cards.entries()) await card.screenshot({ path: test.info().outputPath(`${name}-${String(index + 1)}.png`) });
      await page.setViewportSize({ width: 390, height: 1400 });
      if (await close.isVisible()) await close.click();
      for (const [index, card] of cards.entries()) {
        await card.click({ trial: true });
        await card.screenshot({ path: test.info().outputPath(`${name}-${String(index + 1)}-phone.png`) });
      }
      if (desktop) await page.setViewportSize(desktop);
    };
    await page.screenshot({ path: test.info().outputPath('schedules-paused-by-stop.png') });
    await pictures('schedules-paused-by-stop', mine, theirs);
    await mine.getByRole('button', { name: '立即試跑' }).click();
    await expect(mine.getByRole('alert')).toHaveText('這個排程在按「停止」時暫停了，請先按「恢復」再試跑。');
    await expect(mine).not.toContainText('重新整理');
    await pictures('schedule-paused-test-run', mine);
    await expect(mine.getByRole('alert')).toHaveText('這個排程在按「停止」時暫停了，請先按「恢復」再試跑。');
    // Turning it back on asks first, from 恢復 and from the switch alike; 取消 leaves it paused.
    const ask = mine.getByRole('group', { name: '確認恢復排程' });
    await mine.getByRole('button', { name: '恢復排程：每月一號對帳（假資料，按停止時暫停）' }).click();
    await expect(ask).toContainText('恢復後，這個排程照原本的設定繼續執行。');
    await pictures('schedule-resume-ask', mine);
    await expect(ask).toContainText('恢復後，這個排程照原本的設定繼續執行。');
    await ask.getByRole('button', { name: '取消' }).click();
    await expect(ask).toHaveCount(0);
    await expect(mine).toContainText('按停止時暫停，需要你按恢復');
    await mine.getByRole('button', { name: '開啟排程：每月一號對帳（假資料，按停止時暫停）' }).click();
    await expect(ask).toContainText('恢復後，這個排程照原本的設定繼續執行。');
    await expect(mine).toContainText('按停止時暫停，需要你按恢復');
    await ask.getByRole('button', { name: '確定恢復' }).click();
    await expect(mine).toContainText('開啟中');
    await expect(mine.getByRole('button', { name: /^恢復排程/ })).toHaveCount(0);
    await mine.getByRole('button', { name: '立即試跑' }).click();
    await expect(mine.getByRole('status')).toContainText('已送出試跑');
    await expect(mine.getByRole('alert')).toHaveCount(0);
  });

  test('排程頁：按停止時暫停的事件、條件排程，恢復前寫明只看新的，暫停期間的不會補跑', async ({ page }) => {
    await openMock(page);
    await fromMore(page, '排程');
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    const desktop = page.viewportSize();
    const cases = [
      { title: '工作完成時通知（假資料，按停止時暫停）', picture: 'schedule-resume-ask-event',
        words: '恢復後只看新的事件：暫停期間發生的不會補跑，之後發生的會跑。想現在跑一次，恢復後按「立即試跑」。' },
      { title: '工作項完成時收尾（假資料，按停止時暫停）', picture: 'schedule-resume-ask-condition',
        words: '恢復後只看新的變化：現在已經成立的條件不會跑，之後才成立的會跑。想現在跑一次，恢復後按「立即試跑」。' },
    ];
    for (const { title, picture, words } of cases) {
      const card = page.getByRole('article', { name: '排程：' + title });
      const ask = card.getByRole('group', { name: '確認恢復排程' });
      await expect(card).toContainText('按停止時暫停，需要你按恢復');
      // Wide, then at phone width: the question says only what is new runs, and never that the pause is made up.
      for (const [size, suffix] of [[{ width: 1280, height: 1200 }, ''], [{ width: 390, height: 1400 }, '-phone']] as const) {
        await page.setViewportSize(size);
        if (await close.isVisible()) await close.click();
        await card.getByRole('button', { name: '恢復排程：' + title }).click();
        await expect(ask).toContainText(words);
        await expect(ask).not.toContainText('接著處理');
        await expect(ask).not.toContainText('會跑一次');
        await card.click({ trial: true });
        await card.screenshot({ path: test.info().outputPath(picture + suffix + '.png') });
        await ask.getByRole('button', { name: '取消' }).click();
        await expect(ask).toHaveCount(0);
      }
      if (desktop) await page.setViewportSize(desktop);
      await expect(card).toContainText('按停止時暫停，需要你按恢復');
    }
  });

  test('新增排程：動作上限選 A1 或 A2，當下寫出每次執行都用它、不會再問；選回 A0 就收掉', async ({ page }) => {
    await openMock(page);
    await fromMore(page, '排程');
    await page.getByRole('button', { name: '新增排程' }).click();
    const form = page.getByRole('form', { name: '新增排程' });
    const limit = form.getByRole('combobox', { name: '動作上限' });
    const note = form.getByRole('status');
    await expect(limit).toHaveValue('A0');
    await expect(note).toHaveCount(0);

    await limit.selectOption('A1');
    await expect(note).toHaveText('只會讀和寫草稿，不會改動或對外。之後每次執行都用這個上限，不會再問。');
    await limit.selectOption('A2');
    await expect(note).toHaveText('可能改動公司內部資料，不會對外。之後每次執行都用這個上限，不會再問。');
    await expect(form.getByRole('button', { name: '建立排程' })).toBeVisible();
    // Tall enough for the whole form. At phone width the column lies over the form until it is closed; the trial clicks
    // check that nothing covers the sentence.
    const desktop = page.viewportSize();
    await page.setViewportSize({ width: 1280, height: 1200 });
    await note.click({ trial: true });
    await form.screenshot({ path: test.info().outputPath('schedule-limit.png') });
    await page.setViewportSize({ width: 390, height: 1400 });
    await sidebar(page).getByRole('button', { name: '收起', exact: true }).click();
    await note.click({ trial: true });
    await form.screenshot({ path: test.info().outputPath('schedule-limit-phone.png') });
    if (desktop) await page.setViewportSize(desktop);

    await limit.selectOption('A0');
    await expect(note).toHaveCount(0);
  });

  test('決策紀錄：預設只列現行版本，可切換歷史；詳情寫出取代了哪一筆、被哪一筆取代，看不到的不寫名稱', async ({ page }) => {
    await openMock(page);
    await fromMore(page, '決策紀錄');
    const current = page.getByRole('list', { name: '現行決策' });
    await expect(current.getByRole('listitem')).toHaveCount(2);
    await expect(current).not.toContainText('個人 AI 帳號只到內部');
    await page.getByLabel('也顯示已被取代和撤回的（歷史）').check();
    const all = page.getByRole('list', { name: '全部決策（含歷史）' });
    await expect(all).toContainText('個人 AI 帳號只到內部');
    await expect(all).toContainText('已被取代');
    await page.screenshot({ path: test.info().outputPath('s6p-38a-decisions-history.png') });
    await page.getByLabel('也顯示已被取代和撤回的（歷史）').uncheck();
    await current.getByRole('button', { name: '個人 AI 帳號到機密為止' }).click();
    await expect(page.getByRole('heading', { name: '個人 AI 帳號到機密為止' })).toBeVisible();
    const replaced = page.getByRole('list', { name: '取代了哪一筆' });
    await expect(replaced.getByRole('listitem')).toHaveText([/一筆你沒有權限查看的決策/, /個人 AI 帳號只到內部/]);
    await expect(page.getByRole('region', { name: '被哪一筆取代' })).toContainText('沒有，這是現行版本。');
    await expect(page.getByText('別人空間的決策')).toHaveCount(0);
    await replaced.getByRole('button', { name: '個人 AI 帳號只到內部' }).click();
    await expect(page.getByRole('note')).toContainText('這不是現行版本');
    await expect(page.getByRole('list', { name: '被哪一筆取代' })).toContainText('個人 AI 帳號到機密為止');
  });
});

test.describe('real API', () => {
  const contexts: BrowserContext[] = [];
  test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });
  async function signIn(browser: Browser, who: string) {
    const context = await browser.newContext();
    contexts.push(context);
    const page = await context.newPage();
    await page.goto(`/?as=${who}`);
    await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
    await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
    return page;
  }

  test('首頁三欄和設定裡的我的 Agent 只顯示本人的；技能、排程、決策紀錄頁接上真的伺服器', async ({ browser }) => {
    const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
    const name = '首頁研究-' + crypto.randomUUID().slice(0, 8);
    const response = await alice.request.post('/api/agents', { data: agentCreate.parse({
      name, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
      system_prompt: '只整理資料。', capability: { summary: '整理資料' }, scope: {},
    }) });
    expect(response.status()).toBe(201);
    const aliceId = agentDetail.parse(await response.json()).owner_id;
    await Promise.all([alice.reload(), bob.reload()]);

    for (const page of [alice, bob]) {
      await expect(needsMe(page)).toBeVisible();
      for (const column of [/^進行中/, /^等待中/]) await expect(page.getByRole('region', { name: column })).not.toContainText('正在讀取');
      await page.getByRole('button', { name: '設定', exact: true }).click();
    }
    const mine = (page: Page) => page.getByRole('region', { name: '我的 Agent', exact: true }).getByRole('list', { name: '我的 Agent' });
    await expect(mine(alice)).toContainText(name);
    await expect(mine(bob)).toContainText('我的幕僚');
    await expect(mine(bob)).not.toContainText(name);
    await expect(bob.getByText(name)).toHaveCount(0);

    await category(alice, 'Agent');
    await sidebar(alice).getByRole('button', { name: '我的技能' }).click();
    await expect(alice.getByRole('heading', { name: '我的技能', level: 1 })).toBeVisible();
    await expect(alice.getByText('技能頁還沒開放')).toHaveCount(0);
    await expect(alice.getByRole('button', { name: '新增技能' })).toBeVisible();
    await fromMore(alice, '排程');
    await expect(alice.getByRole('heading', { name: '排程', level: 1 })).toBeVisible();
    await expect(alice.getByText('排程頁還沒開放')).toHaveCount(0);
    await expect(alice.getByRole('button', { name: '新增排程' })).toBeVisible();
    const title = '首頁決策-' + crypto.randomUUID().slice(0, 8);
    const decision = await alice.request.post('/api/decisions', {
      data: { title, context: '首頁測試的背景', decision: '首頁測試的內容', decided_by: aliceId },
    });
    expect(decision.status()).toBe(201);
    await fromMore(alice, '決策紀錄');
    await expect(alice.getByRole('heading', { name: '決策紀錄', level: 1 })).toBeVisible();
    await expect(alice.getByRole('list', { name: '現行決策' })).toContainText(title, slow);
    await expect(alice.getByText('決策紀錄還沒開放')).toHaveCount(0);
  });

  test('新增排程：存進伺服器的動作上限就是畫面上選的那個；沒有選就是 A0', async ({ browser }) => {
    const alice = await signIn(browser, 'alice');
    const name = '排程上限-' + crypto.randomUUID().slice(0, 8);
    const agent = await alice.request.post('/api/agents', { data: agentCreate.parse({
      name, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
      system_prompt: '只整理資料。', capability: { summary: '整理資料' }, scope: {},
    }) });
    expect(agent.status()).toBe(201);
    await alice.reload();
    await fromMore(alice, '排程');

    const create = async (title: string, pick?: 'A1' | 'A2') => {
      await alice.getByRole('button', { name: '新增排程' }).click();
      const form = alice.getByRole('form', { name: '新增排程' });
      await form.getByLabel('名稱').fill(title);
      await form.getByLabel('交給哪個 Agent').selectOption({ label: name });
      await form.getByLabel('要做的事').fill('整理本週的資料。');
      if (pick) await form.getByRole('combobox', { name: '動作上限' }).selectOption(pick);
      await form.getByRole('button', { name: '建立排程' }).click();
      await expect(form).toHaveCount(0);
      await expect(alice.getByRole('article', { name: '排程：' + title })).toBeVisible();
    };
    await create(name + ' 沒有選');
    await create(name + ' 選 A1', 'A1');
    await create(name + ' 選 A2', 'A2');

    // Read back from the server: the limit every later run will use, not what the page says about it.
    const saved = scheduleList.parse(await (await alice.request.get(scheduleApiPaths.list)).json()).items
      .filter(item => item.title.startsWith(name));
    expect(Object.fromEntries(saved.map(item => [item.title.slice(name.length + 1), item.action_level])))
      .toEqual({ 沒有選: 'A0', '選 A1': 'A1', '選 A2': 'A2' });
    for (const item of saved) expect((await alice.request.delete(scheduleApiPaths.schedule(item.id))).status()).toBe(204);
  });

  test('保留草稿：工作在別處取消後，舊畫面按取消工作會拿掉卡片並說工作已經結束；重新整理也不再出現', async ({ browser }) => {
    const alice = await signIn(browser, 'alice');
    const name = '保留草稿-' + crypto.randomUUID().slice(0, 8);
    const created = await alice.request.post('/api/agents', { data: agentCreate.parse({
      name, kind: 'personal', runtime: 'cloud', model: { engine: 'claude', model: '' },
      system_prompt: '只整理資料。', capability: { summary: '整理資料' }, scope: {},
    }) });
    expect(created.status()).toBe(201);
    const agent = agentDetail.parse(await created.json());
    const asked = staffRequestResult.parse(await (await alice.request.post('/api/staff/requests', {
      data: { body: '@[' + agent.name + '](' + agent.id + ') 寄出報價 [A3]', action_level: 'A3' },
    })).json());
    const taskId = asked.task?.id;
    expect(taskId).toBeTruthy();
    const pending = async () => approvalList.parse(await (await alice.request.get('/api/approvals?status=pending')).json()).items
      .find(item => item.task_id === taskId);
    await expect.poll(async () => (await pending())?.id, slow).toBeTruthy();
    const card = await pending();
    const kept = approvalRecord.parse(await (await alice.request.post('/api/approvals/' + String(card?.id), {
      data: { decision: 'keep_draft', via: 'button' },
    })).json());
    expect(kept.status).toBe('kept');

    // The old page: realtime cut off from here on, then the card is on screen.
    await alice.routeWebSocket(/\/api\/realtime/, () => undefined);
    await alice.reload();
    // Other tests leave drafts for alice too: only this test's Agent.
    const draft = needsMe(alice).getByRole('article', { name: '保留的草稿：' + kept.action }).filter({ hasText: name });
    await expect(draft).toBeVisible(slow);
    expect((await alice.request.post('/api/tasks/' + String(taskId) + '/cancel', { data: {} })).status()).toBe(200);
    await needsMe(alice).screenshot({ path: test.info().outputPath('s6p-54-stale-draft.png') });
    await draft.getByRole('button', { name: '取消工作' }).click();
    await expect(draft).toHaveCount(0);
    await expect(needsMe(alice).getByRole('status')).toHaveText('這件工作已經結束了。');
    await expect(needsMe(alice).getByRole('alert')).toHaveCount(0);
    await needsMe(alice).screenshot({ path: test.info().outputPath('s6p-54-task-ended.png') });
    await alice.reload();
    await expect(needsMe(alice)).toBeVisible();
    await expect(needsMe(alice).getByRole('article', { name: '保留的草稿：' + kept.action }).filter({ hasText: name })).toHaveCount(0);
  });
});
