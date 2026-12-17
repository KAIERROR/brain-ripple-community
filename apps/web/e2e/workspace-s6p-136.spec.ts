import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, WebSocketRoute } from '@playwright/test';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { serverEvent } from '@brain-ripple/contracts/realtime';

const slow = { timeout: 20_000 };
const card = (page: Page) => page.getByRole('region', { name: '幕僚今天替我做了' });
/** The list is closed until its line at the foot of 「等待中」 is pressed. */
async function openDay(page: Page) {
  await page.getByRole('button', { name: /^幕僚今天替我做了/ }).click();
  await expect(card(page)).toBeVisible(slow);
}

test.describe('real API', () => {
  const contexts: BrowserContext[] = [];
  test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });
  async function signIn(browser: Browser, who: string, before?: (page: Page) => Promise<void>) {
    const context = await browser.newContext();
    contexts.push(context);
    const page = await context.newPage();
    await before?.(page);
    await page.goto(`/?as=${who}`);
    await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
    await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
    return page;
  }

  test('幕僚今天派的工作上首頁：標題、交給誰、狀態；不放內文、不能在卡上核准；別人看不到', async ({ browser }) => {
    const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
    const created = await alice.request.post('/api/agents', { data: agentCreate.parse({
      name: '今日-' + crypto.randomUUID().slice(0, 6), kind: 'personal', runtime: 'cloud', model: { engine: 'claude', model: '' },
      system_prompt: '只整理資料。', capability: { summary: '整理資料' }, scope: {},
    }) });
    expect(created.status()).toBe(201);
    const agent = agentDetail.parse(await created.json());
    // The home page was open before the Agent existed: read the list again so the rows can name it.
    await alice.reload();
    const mention = '@[' + agent.name + '](' + agent.id + ')';
    const done = 'D' + crypto.randomUUID().slice(0, 7);
    const waits = 'W' + crypto.randomUUID().slice(0, 7);
    const hidden = '內文尾巴' + crypto.randomUUID().slice(0, 8);
    await openDay(alice);

    // Asked while the home page is open: the rows come in live, no reload.
    for (const body of [`${done} 整理週報 ${mention}`, `${waits} 寄出報價 ${mention} [A3] 這一段很長所以標題會被截斷，後面是${hidden}`]) {
      const asked = staffRequestResult.parse(await (await alice.request.post('/api/staff/requests', {
        data: { body, action_level: body.includes('[A3]') ? 'A3' : 'A0' },
      })).json());
      expect(asked.tasks).toHaveLength(1);
    }
    const rows = card(alice).getByRole('list', { name: '今天派出的工作' });
    const finished = rows.getByRole('listitem').filter({ hasText: done });
    const waiting = rows.getByRole('listitem').filter({ hasText: waits });
    await expect(finished).toContainText('交給 ' + agent.name + ' · 完成', slow);
    await expect(waiting).toContainText('交給 ' + agent.name + ' · 等你決定', slow);
    await expect(card(alice)).toContainText(/今天派了 \d+ 件、完成 \d+ 件、\d+ 件等你決定/);
    await expect(card(alice)).not.toContainText(hidden);
    await expect(card(alice).getByRole('button', { name: /核准|拒絕/ })).toHaveCount(0);
    await card(alice).screenshot({ path: test.info().outputPath('s6p-136-staff-today.png') });

    // The same after a reload (read from GET /api/tasks, every state).
    await alice.reload();
    await openDay(alice);
    await expect(finished).toContainText('完成', slow);
    await expect(waiting).toContainText('等你決定');

    // 等你決定 opens nothing by itself: it points at the approval card in 要你處理.
    await waiting.getByRole('button').click();
    await expect(alice.getByRole('region', { name: /^要你處理/ })).toBeInViewport();
    // Another row opens the 幕僚 conversation (an in-app route).
    await finished.getByRole('button').click();
    await expect(alice.getByRole('heading', { name: '我的幕僚' })).toBeVisible();

    await bob.reload();
    await openDay(bob);
    await expect(card(bob)).not.toContainText(done);
    await expect(card(bob)).not.toContainText(waits);
  });
  test('斷線期間完成或取消的工作，重連後卡片跟著變（不用重新整理）', async ({ browser }) => {
    const link: { away: boolean; missed: string[]; socket: WebSocketRoute | undefined } = { away: false, missed: [], socket: undefined };
    const alice = await signIn(browser, 'alice', async page => {
      await page.routeWebSocket('**/api/realtime', socket => {
        link.socket = socket;
        socket.connectToServer().onMessage(message => {
          let payload: unknown;
          try { payload = JSON.parse(String(message)); } catch { payload = undefined; }
          const event = serverEvent.safeParse(payload);
          if (!link.away || !event.success || event.data.type === 'ping') { socket.send(message); return; }
          if (event.data.type === 'task.updated') link.missed.push(event.data.task.id + ':' + event.data.task.status);
        });
      });
    });
    const created = await alice.request.post('/api/agents', { data: agentCreate.parse({
      name: '重連-' + crypto.randomUUID().slice(0, 6), kind: 'personal', runtime: 'cloud', model: { engine: 'claude', model: '' },
      system_prompt: '只整理資料。', capability: { summary: '整理資料' }, scope: {},
    }) });
    expect(created.status()).toBe(201);
    const agent = agentDetail.parse(await created.json());
    await alice.reload();
    await openDay(alice);
    const mention = '@[' + agent.name + '](' + agent.id + ')';
    const ask = async (body: string) => {
      const asked = staffRequestResult.parse(await (await alice.request.post('/api/staff/requests', {
        data: { body, action_level: body.includes('[A3]') ? 'A3' : 'A0' },
      })).json());
      const first = asked.tasks[0];
      if (!first) throw new Error('the 幕僚 handed nothing on');
      return first.id;
    };
    const kept = 'K' + crypto.randomUUID().slice(0, 7);
    const quiet = 'Q' + crypto.randomUUID().slice(0, 7);
    const rows = card(alice).getByRole('list', { name: '今天派出的工作' });
    const keptRow = rows.getByRole('listitem').filter({ hasText: kept });
    const keptId = await ask(`${kept} 寄出報價 ${mention} [A3]`);
    await expect(keptRow).toContainText('等你決定', slow);

    link.away = true;
    const quietId = await ask(`${quiet} 整理週報 ${mention}`);
    expect((await alice.request.post('/api/tasks/' + keptId + '/cancel', { data: {} })).status()).toBe(200);
    await expect.poll(() => link.missed.includes(quietId + ':succeeded') && link.missed.includes(keptId + ':cancelled'), slow)
      .toBe(true);
    await expect(rows.getByRole('listitem').filter({ hasText: quiet })).toHaveCount(0);

    if (!link.socket) throw new Error('the page has no realtime connection');
    link.away = false;
    await link.socket.close();
    await expect(rows.getByRole('listitem').filter({ hasText: quiet })).toContainText('交給 ' + agent.name + ' · 完成', slow);
    await expect(keptRow).toContainText('已取消', slow);
    await expect(keptRow).not.toContainText('等你決定');
  });
});
