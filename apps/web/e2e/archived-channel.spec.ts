import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page, Request } from '@playwright/test';
import { agentApiPaths, taskList } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { channelArchivedMessage, channelArchivedStep, messageCreate, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import { orgUnitDetail, orgUnitRoutes } from '@brain-ripple/contracts/org-units';
import { category, sidebar, signInHere } from './nav.ts';

type Size = 'wide' | 'narrow';
const sizes = { wide: { width: 1280, height: 800 }, narrow: { width: 390, height: 844 } } as const;
const slow = { timeout: 15_000 };
const topic = '週報';

const contexts: BrowserContext[] = [];
/** Work that is still waiting when a test stops early, so that no other test finds it. */
const waiting: { page: Page; taskId: string }[] = [];
test.afterEach(async () => {
  await Promise.all(waiting.splice(0).map(({ page, taskId }) => page.request.post(agentApiPaths.cancelTask(taskId), write(page))));
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

const write = (page: Page, data?: object) => ({ headers: { origin: new URL(page.url()).origin }, ...(data && { data }) });
const messagesOf = (channelId: string) => '/api/channels/' + channelId + '/messages';

async function signIn(browser: Browser, who: string, size: Size) {
  const context = await browser.newContext({ viewport: sizes[size] });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
}

/** A project of Alice's with Heidi in it, and a company Agent in its channel. Heidi has no Brain Bridge, so her work waits. */
async function project(browser: Browser, size: Size) {
  const [alice, heidi] = await Promise.all([signIn(browser, 'alice', size), signIn(browser, 'heidi', size)]);
  const tag = crypto.randomUUID().slice(0, 8);
  const heidiId = meView.parse(await (await heidi.request.get(agentApiPaths.me)).json()).user_id;
  const made = await alice.request.post(orgUnitRoutes.list, write(alice, { kind: 'project', name: '封存 ' + tag, member_ids: [heidiId] }));
  expect(made.status()).toBe(201);
  const unit = orgUnitDetail.parse(await made.json());
  const channelId = unit.channel_id;
  if (!channelId) throw new Error('the project has no channel');
  const added = await alice.request.post('/api/agents', write(alice, agentCreate.parse({
    name: '整理助理 ' + tag, kind: 'team', runtime: 'bridge', model: { engine: 'claude', model: '' }, home_channel_id: channelId,
    position: 'outer', system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  })));
  expect(added.status()).toBe(201);
  const agent = agentDetail.parse(await added.json());

  const post = async (page: Page, body: string) => {
    const posted = await page.request.post(messagesOf(channelId), write(page, messageCreate.parse({ topic, body })));
    expect(posted.status()).toBe(201);
    return messageRecord.parse(await posted.json()).id;
  };
  /** The line in the channel about Heidi's work, once it ends with `ending`. */
  const lineSays = (ending: string) => expect.poll(async () => {
    const page = messagePage.parse(await (await alice.request.get(messagesOf(channelId))).json());
    return page.items.filter(item => item.kind === 'agent_summary').map(item => item.body.endsWith(ending));
  }, slow).toEqual([true]);
  return {
    alice, heidi, tag, channelId, post,
    /** Heidi asks the Agent in the channel; resolves once the channel says that her work waits. */
    ask: async () => {
      const asked = await post(heidi, `@[${agent.name}](${agent.id}) 整理名單 ${tag}`);
      const open = taskList.parse(await (await heidi.request.get(agentApiPaths.tasks + '?state=open')).json());
      const task = open.items.find(item => item.handoff.entry?.kind === 'channel' && item.handoff.entry.message_id === asked);
      if (!task) throw new Error('the mention made no work');
      waiting.push({ page: heidi, taskId: task.id });
      await lineSays('交辦的工作等待中。');
      return task.id;
    },
    cancel: async (taskId: string) => {
      expect((await heidi.request.post(agentApiPaths.cancelTask(taskId), write(heidi))).status()).toBe(200);
      waiting.splice(0);
    },
    lineSays,
    archive: async () => {
      expect((await alice.request.patch(orgUnitRoutes.unit(unit.id), write(alice, { archived: true }))).status()).toBe(200);
    },
  };
}

/** At phone width an open second column lies over the page. */
async function closeColumn(page: Page) {
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
}

/** The sentence is on the screen, whole, and the page is no wider than the window. */
async function fits(page: Page, shown: Locator) {
  await shown.scrollIntoViewIfNeeded();
  await expect(shown).toBeInViewport({ ratio: 1 });
  expect(await shown.evaluate(element => {
    const box = element.getBoundingClientRect();
    return box.left >= 0 && box.right <= window.innerWidth && document.documentElement.scrollWidth <= window.innerWidth;
  })).toBe(true);
}

/** Follows the channel list reads of the page that the next reload opens. Nothing the page before it asked counts, however late the answer. */
function listReadsAfterReload(page: Page, channelId: string) {
  const list = 'GET /api/channels';
  const mark = 'POST /api/channels/' + encodeURIComponent(channelId) + '/read';
  const what = (request: Request) => request.method() + ' ' + new URL(request.url()).pathname;
  const open = new Set<Request>();
  let [leaving, opened, connected, marked] = [false, false, false, false];
  let reads = 0;
  // The address may also change within a page, so the new page starts at the navigation that follows a request for one.
  page.on('framenavigated', frame => { opened ||= leaving && frame === page.mainFrame(); });
  page.on('request', request => {
    leaving ||= request.isNavigationRequest() && request.frame() === page.mainFrame();
    if (opened && [list, mark].includes(what(request))) open.add(request);
  });
  page.on('response', response => {
    if (!open.has(response.request()) || response.status() !== 200) return;
    if (what(response.request()) === list) reads += 1;
    else marked = true;
  });
  page.on('requestfinished', request => { open.delete(request); });
  page.on('requestfailed', request => { open.delete(request); });
  page.on('websocket', socket => {
    if (opened) socket.on('framereceived', frame => { connected ||= String(frame.payload).includes('"type":"hello"'); });
  });
  const awaited = () => [...(connected ? [] : ['the greeting']), ...(marked ? [] : ['a read mark answered with 200']),
    ...[...open].map(request => 'the end of ' + what(request))];
  /** What is missing before the list has been read twice and no other read may follow. A wait that runs out shows it. */
  return async () => {
    const before = awaited();
    // The page asks again as soon as it has the answer or the greeting, so after a turn of its own that request is in `open`.
    await page.evaluate(() => new Promise<void>(done => { setTimeout(done, 0); }));
    return [...new Set([...before, ...awaited(), ...(reads < 2 ? ['two list reads, not ' + String(reads)] : [])])];
  };
}

const picture = (page: Page, name: string, size: Size) => page.screenshot({ path: test.info().outputPath(`${name}-${size}.png`) });

async function takesNothing(browser: Browser, size: Size) {
  const { alice, tag, channelId, post, ask, cancel, lineSays, archive } = await project(browser, size);
  await cancel(await ask());
  await lineSays('交辦的工作已取消。');
  const before = '封存前寫的 ' + tag;
  const changed = '封存後改的 ' + tag;
  const own = await post(alice, before);

  const list = alice.getByRole('list', { name: '訊息', exact: true });
  const mine = list.locator('[data-id="' + own + '"]');
  const work = list.locator('.agent-summary').filter({ hasText: '交辦的工作已取消。' });
  const edit = list.getByRole('button', { name: '編輯', exact: true });
  const takeOver = list.getByRole('button', { name: '改由我接手', exact: true });
  await alice.goto('/#/channel/' + encodeURIComponent(channelId) + '/' + encodeURIComponent(topic));
  const missing = listReadsAfterReload(alice, channelId);
  await alice.reload();
  await expect(mine).toContainText(before, slow);
  await closeColumn(alice);
  await expect(work).toHaveCount(1);
  await expect(takeOver).toHaveCount(1);
  await expect(edit).toHaveCount(1);
  // The page reads the channel list when it opens, again once it is connected, and once more when marking the conversation
  // read overlaps one of those. None of them may be the one that finds the channel archived.
  await expect.poll(missing, slow).toEqual([]);

  // The edit form and the message box are open when the channel is archived.
  await edit.click();
  const form = alice.getByRole('form', { name: '編輯訊息' });
  await form.getByRole('textbox', { name: '訊息內容' }).fill(changed);
  const composer = alice.getByRole('form', { name: '發送訊息' });
  await composer.getByRole('textbox', { name: '訊息', exact: true }).fill('封存後發的 ' + tag);
  await archive();

  const alert = alice.getByRole('alert').filter({ hasText: channelArchivedMessage });
  const refused = (method: string, path: string) => alice.waitForResponse(response =>
    response.request().method() === method && new URL(response.url()).pathname === path && response.status() === 409);

  const notSaved = refused('PATCH', '/api/messages/' + encodeURIComponent(own));
  await form.getByRole('button', { name: '儲存', exact: true }).click();
  await notSaved;
  await expect(alert).toHaveText('頻道已封存，只能讀，不能再發言、上傳檔案或編輯訊息。');
  await fits(alice, alert);
  await picture(alice, 'archived-channel-edit-refused', size);

  const notSent = refused('POST', messagesOf(encodeURIComponent(channelId)));
  await composer.getByRole('button', { name: '送出', exact: true }).click();
  await notSent;
  await expect(alert).toHaveText(channelArchivedMessage);
  await fits(alice, alert);
  await picture(alice, 'archived-channel-post-refused', size);

  await composer.getByLabel('附加檔案').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('made-up notes') });
  const file = composer.getByRole('list', { name: '要送出的附檔' }).locator('li.rejected small');
  await expect(file).toHaveText(channelArchivedMessage);
  await fits(alice, file);
  await picture(alice, 'archived-channel-upload-refused', size);

  // Opened again, the channel reads as before and offers neither button.
  await alice.reload();
  const notice = alice.getByRole('note').filter({ hasText: '這個專案已封存，不能再發訊息。' });
  await expect(notice).toBeVisible(slow);
  await closeColumn(alice);
  await expect(mine).toContainText(before);
  await expect(mine).not.toContainText('已編輯');
  await expect(list).not.toContainText('封存後');
  await expect(work).toHaveCount(1);
  await expect(edit).toHaveCount(0);
  await expect(takeOver).toHaveCount(0);
  await fits(alice, notice);
  await picture(alice, 'archived-channel-opened-again', size);
}

async function workSaysWhere(browser: Browser, size: Size) {
  const { heidi, ask, cancel, lineSays, archive } = await project(browser, size);
  const taskId = await ask();
  await archive();
  await cancel(taskId);
  // The line in the channel stays as it was.
  await lineSays('交辦的工作等待中。');

  await heidi.reload();
  await category(heidi, 'Agent');
  await sidebar(heidi).getByRole('button', { name: /^我的幕僚/ }).click();
  await expect(heidi.getByRole('heading', { level: 1, name: '我的幕僚', exact: true })).toBeVisible();
  await closeColumn(heidi);
  const card = heidi.locator('article[data-task="' + taskId + '"]');
  await card.locator('.work-row > summary').click(slow);
  await card.getByRole('button', { name: '展開步驟' }).click();
  const step = card.getByRole('list', { name: '步驟' }).getByRole('listitem').filter({ hasText: channelArchivedStep });
  await expect(step).toHaveCount(1);
  await expect(step).toContainText('頻道封存期間，這項工作的狀態和結果不會貼到頻道，請在這裡看。');
  await fits(heidi, step);
  await picture(heidi, 'archived-channel-work-step', size);
}

test('an archived channel refuses an open edit, a post and a file, then offers no edit or take-over button (wide)', async ({ browser }) => {
  await takesNothing(browser, 'wide');
});

test('an archived channel refuses an open edit, a post and a file, then offers no edit or take-over button (narrow)', async ({ browser }) => {
  await takesNothing(browser, 'narrow');
});

test('work asked for in a channel that was then archived says on its own page where to look (wide)', async ({ browser }) => {
  await workSaysWhere(browser, 'wide');
});

test('work asked for in a channel that was then archived says on its own page where to look (narrow)', async ({ browser }) => {
  await workSaysWhere(browser, 'narrow');
});
