import { expect, test } from '@playwright/test';
import { category, messageAdd, newTopic, pickTopic, rail, sidebar, topicList } from './nav.ts';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelMemberList, channelRecord, markRead, unreadEntry, unreadSummary } from '@brain-ripple/contracts/chat';
import type { Browser, BrowserContext, Page, WebSocketRoute } from '@playwright/test';
import { closeContexts } from './close-contexts.ts';


// Contexts from browser.newContext() outlive the test; close them so repeated runs do not pile up sockets.
const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  return page;
}

const messages = (page: Page) => page.getByRole('list', { name: '訊息' });
const live = { timeout: 2000 };

test('三人即時聊天：頻道、主題、提及、未讀、私訊隔離、編輯', async ({ browser }) => {
  // Unique per run: reruns and parallel workers share the same people and their DM.
  const suffix = Math.random().toString(36).slice(2, 8);
  const channelName = '產品 ' + suffix;
  const [alice, bob, carol] = await Promise.all(['alice', 'bob', 'carol'].map(who => signIn(browser, who)));
  if (!alice || !bob || !carol) throw new Error('sign-in failed');
  for (const page of [alice, bob, carol]) await category(page, '訊息');

  // 1. Alice creates the public channel; Bob and Carol join it.
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(channelName);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + channelName })).toBeVisible();
  for (const page of [bob, carol]) {
    await (await messageAdd(page)).getByRole('button', { name: '瀏覽公開頻道' }).click();
    await page.getByRole('button', { name: '加入 ' + channelName }).click();
    await expect(page.getByRole('heading', { name: '# ' + channelName })).toBeVisible();
  }
  // Out of the channel but still in 對話, so its count shows in the second column.
  await (await messageAdd(carol)).getByRole('button', { name: '新私訊' }).click();

  await newTopic(alice, 'S2 驗收');
  const box = alice.getByRole('textbox', { name: '訊息' });
  await box.pressSequentially('@Bo');
  await expect(alice.getByRole('option', { name: 'Bob' })).toBeVisible();
  await expect(alice.getByRole('listbox', { name: '提及成員' }).locator('.agent-avatar')).toHaveCount(0);
  await alice.getByRole('option', { name: 'Bob' }).click();
  await box.pressSequentially('請看一下驗收清單' + suffix);
  await box.press('Enter');
  const mention = messages(bob).getByRole('listitem').filter({ hasText: '請看一下驗收清單' + suffix });
  await expect(mention).toBeVisible(live);
  await expect(mention).toHaveClass(/mentions-me/);
  // Said in words beside the name, not only by the color of the line.
  await expect(mention.locator('.meta .mention-tag')).toHaveText('提到你');
  await expect(mention.locator('.mention.me')).toHaveText('@Bob');
  const carolChannel = sidebar(carol).getByRole('button', { name: new RegExp('# ' + channelName) });
  await expect(carolChannel.getByLabel('1 則未讀')).toBeVisible(live);

  // 3. Bob replies; Alice sees it live.
  await bob.getByRole('textbox', { name: '訊息' }).fill('收到，我來看' + suffix);
  await bob.getByRole('textbox', { name: '訊息' }).press('Enter');
  await expect(messages(alice).getByText('收到，我來看' + suffix)).toBeVisible(live);
  await expect(carolChannel.getByLabel('2 則未讀')).toBeVisible(live);

  // 4. Alice and Bob message privately; Carol cannot see or open it.
  await (await messageAdd(alice)).getByRole('button', { name: '新私訊' }).click();
  await alice.getByRole('button', { name: '傳私訊給 Bob' }).click();
  await alice.getByRole('textbox', { name: '訊息' }).fill('私下問：預算表在哪？' + suffix);
  await alice.getByRole('textbox', { name: '訊息' }).press('Enter');
  await expect(messages(alice).getByText('私下問：預算表在哪？' + suffix)).toBeVisible();
  const dmHash = new URL(alice.url()).hash;
  expect(dmHash).toMatch(/^#\/dm\/dm_/);
  const bobDm = sidebar(bob).getByRole('button', { name: /^Alice/ });
  await expect(bobDm).toBeVisible(live);
  await bobDm.click();
  await expect(messages(bob).getByText('私下問：預算表在哪？' + suffix)).toBeVisible();
  await bob.getByRole('textbox', { name: '訊息' }).fill('在共用資料夾' + suffix);
  await bob.getByRole('textbox', { name: '訊息' }).press('Enter');
  await expect(messages(alice).getByText('在共用資料夾' + suffix)).toBeVisible(live);
  await expect(sidebar(carol).getByRole('button', { name: /^(Alice|Bob)/ })).toHaveCount(0);
  await carol.goto('/' + dmHash);
  await expect(carol.getByText('找不到這個對話，或你沒有權限。')).toBeVisible();
  await expect(carol.getByText('私下問：預算表在哪？' + suffix)).toHaveCount(0);

  // 5. Bob edits his channel message; Alice sees "已編輯".
  await sidebar(bob).getByRole('button', { name: new RegExp('# ' + channelName) }).click();
  const own = messages(bob).getByRole('listitem').filter({ hasText: '收到，我來看' + suffix });
  await own.hover();
  await own.getByRole('button', { name: '編輯' }).click();
  await bob.getByRole('form', { name: '編輯訊息' }).getByLabel('訊息內容').fill('收到，今天下班前看完' + suffix);
  await bob.getByRole('button', { name: '儲存' }).click();
  await expect(alice).toHaveURL(/#\/dm\//);
  await sidebar(alice).getByRole('button', { name: new RegExp('# ' + channelName) }).click();
  const edited = messages(alice).getByRole('listitem').filter({ hasText: '收到，今天下班前看完' + suffix });
  await expect(edited).toBeVisible(live);
  await expect(edited.getByText('已編輯')).toBeVisible();
});

test('不在允許清單的 Mallory 無法登入', async ({ page }) => {
  await page.goto('/?as=mallory');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByRole('alert')).toContainText('登入未完成。請確認帳號已獲准加入 Bell Tech。');
});

test('只看單一主題時，其他主題的未讀保留，左側欄數字與 @ 跟伺服器一致；看全部主題才全部歸零', async ({ browser }) => {
  const suffix = Math.random().toString(36).slice(2, 8);
  const channelName = '主題已讀 ' + suffix;
  const [grace, bob] = await Promise.all(['grace', 'bob'].map(who => signIn(browser, who)));
  if (!grace || !bob) throw new Error('sign-in failed');
  for (const page of [grace, bob]) await category(page, '訊息');
  await (await messageAdd(grace)).getByRole('button', { name: '建立頻道' }).click();
  await grace.getByLabel('名稱').fill(channelName);
  await grace.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(grace.getByRole('heading', { name: '# ' + channelName })).toBeVisible();
  const channelHash = new URL(grace.url()).hash;
  const channelId = channelHash.split('/')[2] ?? '';
  await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await bob.getByRole('button', { name: '加入 ' + channelName }).click();
  // The join handler opens the channel when its request returns. Leaving for 首頁 before that lets the late
  // navigation put Bob back in the channel, so Grace's posts are read on arrival ([0,0] instead of [3,1]).
  await expect(bob.getByRole('heading', { name: '# ' + channelName })).toBeVisible();
  await (await messageAdd(bob)).getByRole('button', { name: '新私訊' }).click();
  await expect(bob.getByRole('heading', { name: '# ' + channelName })).toHaveCount(0);

  const post = async (topic: string, body: string, mentionBob = false) => {
    await newTopic(grace, topic);
    const box = grace.getByRole('textbox', { name: '訊息' });
    if (mentionBob) {
      await box.pressSequentially('@Bo');
      await grace.getByRole('option', { name: 'Bob' }).click();
    }
    await box.pressSequentially(body);
    await box.press('Enter');
    await expect(messages(grace).getByText(body)).toBeVisible();
  };
  const channelButton = (page: Page) => sidebar(page).getByRole('button', { name: new RegExp('# ' + channelName) });
  const bobChannel = channelButton(bob);
  const bobRequest = bob.request;
  const bobOtherTab = await bob.context().newPage();
  let otherSocket: WebSocketRoute | undefined;
  let suppressOtherUnreadEvents = false;
  await bobOtherTab.routeWebSocket('**/api/realtime', socket => {
    otherSocket = socket;
    socket.connectToServer().onMessage(message => {
      if (!suppressOtherUnreadEvents || !String(message).includes('"type":"unread.changed"')) socket.send(message);
    });
  });
  await bobOtherTab.goto('/#/new-dm');
  const otherChannel = channelButton(bobOtherTab);
  // Sidebar must show exactly what GET /api/unread reports for Bob.
  async function matchesServer(unread: number, mentions: number) {
    await expect.poll(async () => {
      const response = await bobRequest.get('/api/unread');
      if (!response.ok()) return null;
      const body = await response.json() as { items: { conversation_id: string; unread_count: number; mention_count: number }[] };
      const item = body.items.find(entry => entry.conversation_id === channelId);
      return [item?.unread_count, item?.mention_count];
    }).toEqual([unread, mentions]);
    if (unread > 0) await expect(bobChannel.getByLabel(`${String(unread)} 則未讀`)).toBeVisible();
    else await expect(bobChannel.locator('.badge')).toHaveCount(0);
    await expect(bobChannel.locator('.mention-badge')).toHaveCount(unread > 0 && mentions > 0 ? 1 : 0);
  }

  await post('X', 'X 第一則 ' + suffix);
  await post('X', 'X 第二則 ' + suffix);
  await post('Y', ' Y 第一則 ' + suffix, true);
  await matchesServer(3, 1);
  await expect(otherChannel.getByLabel('3 則未讀')).toBeVisible();
  await expect(otherChannel.locator('.mention-badge')).toBeVisible();

  // Commit the read on the server but hold its HTTP answer until a newer socket snapshot arrives.
  let releaseRead: (() => void) | undefined;
  const delayedRead = new Promise<void>(resolve => { releaseRead = resolve; });
  const readPath = '**/api/channels/' + channelId + '/read';
  await bob.route(readPath, async route => {
    const response = await route.fetch();
    await delayedRead;
    await route.fulfill({ response });
  }, { times: 1 });

  // Open only topic Y (same page, so the realtime connection stays up): @ goes away, X keeps 2.
  await bob.evaluate(hash => { window.location.hash = hash; }, channelHash + '/Y');
  await expect(messages(bob).getByText('Y 第一則 ' + suffix)).toBeVisible();
  await matchesServer(2, 0);
  await expect(otherChannel.getByLabel('2 則未讀')).toBeVisible();
  await expect(otherChannel.locator('.mention-badge')).toHaveCount(0);
  await expect((await topicList(bob)).getByRole('button', { name: /^X/ }).getByLabel('2 則未讀')).toBeVisible();
  await expect((await topicList(bob)).getByRole('button', { name: /^Y/ }).locator('.badge')).toHaveCount(0);
  // The title says the same for the topics not shown.
  await expect(bob.getByRole('button', { name: /^主題：Y/ }).getByLabel('其他主題 2 則未讀')).toBeVisible();

  // A new message in another topic adds one before the old HTTP read answer gets back.
  await post('X', 'X 第三則 ' + suffix);
  await matchesServer(3, 0);
  await expect((await topicList(bob)).getByRole('button', { name: /^X/ }).getByLabel('3 則未讀')).toBeVisible();
  const topicsRefreshed = bob.waitForResponse('**/api/channels/' + channelId + '/topics');
  if (!releaseRead) throw new Error('read response gate was not initialized');
  releaseRead();
  await topicsRefreshed;
  await matchesServer(3, 0);

  // A new message in the topic Bob is looking at is read at once: the count stays at 3.
  await post('Y', 'Y 第二則 ' + suffix);
  await expect(messages(bob).getByText('Y 第二則 ' + suffix)).toBeVisible(live);
  await matchesServer(3, 0);

  async function holdReconnectSnapshot(count: number) {
    let releaseSnapshot: (() => void) | undefined;
    const delayedSnapshot = new Promise<void>(resolve => { releaseSnapshot = resolve; });
    let snapshotCount: number | undefined;
    await bobOtherTab.route('**/api/unread', async route => {
      const response = await route.fetch();
      const body = await response.json() as { items: { conversation_id: string; unread_count: number }[] };
      snapshotCount = body.items.find(entry => entry.conversation_id === channelId)?.unread_count;
      await delayedSnapshot;
      await route.fulfill({ response });
    }, { times: 1 });
    if (!otherSocket) throw new Error('second tab has no realtime connection');
    await otherSocket.close();
    await expect.poll(() => snapshotCount).toBe(count);

    return async () => {
      const snapshotDelivered = bobOtherTab.waitForResponse('**/api/unread');
      if (!releaseSnapshot) throw new Error('unread response gate was not initialized');
      releaseSnapshot();
      await (await snapshotDelivered).finished();
      // Let the fetch handler and React commit the refresh before asserting the badge.
      await bobOtherTab.evaluate(() => new Promise<void>(resolve => {
        requestAnimationFrame(() => { requestAnimationFrame(() => { resolve(); }); });
      }));
    };
  }

  // A later socket event makes the real unread snapshot taken on reconnect stale.
  const deliverBeforeMessage = await holdReconnectSnapshot(3);
  await post('X', 'X 第四則 ' + suffix);
  await matchesServer(4, 0);
  await expect(otherChannel.getByLabel('4 則未讀')).toBeVisible();
  await deliverBeforeMessage();
  await expect(otherChannel.getByLabel('4 則未讀')).toBeVisible();
  await expect(otherChannel.locator('.mention-badge')).toHaveCount(0);

  // Suppress unread events on the second tab to verify that its own POST /read also takes precedence.
  suppressOtherUnreadEvents = true;
  const deliverBeforeRead = await holdReconnectSnapshot(4);
  await otherChannel.click();
  await expect(otherChannel.locator('.badge')).toHaveCount(0);
  await deliverBeforeRead();
  await expect(otherChannel.locator('.badge')).toHaveCount(0);

  await pickTopic(bob, '全部主題');
  await expect(messages(bob).getByText('X 第一則 ' + suffix)).toBeVisible();
  await expect((await topicList(bob)).locator('.badge')).toHaveCount(0);
  await matchesServer(0, 0);
  await expect(otherChannel.locator('.badge')).toHaveCount(0);
  await bob.reload();
  await expect(sidebar(bob).getByRole('button', { name: new RegExp('# ' + channelName) }).locator('.badge')).toHaveCount(0);
});

for (const order of ['依序', '逆序'] as const) {
  test(`切換主題的兩筆已讀回應${order}抵達時，兩個分頁都和伺服器一致`, async ({ browser }) => {
    const channelName = '切換主題 ' + Math.random().toString(36).slice(2, 8);
    const [grace, bob] = await Promise.all([signIn(browser, 'grace'), signIn(browser, 'bob')]);
    for (const page of [grace, bob]) await category(page, '訊息');
    await (await messageAdd(grace)).getByRole('button', { name: '建立頻道' }).click();
    await grace.getByLabel('名稱').fill(channelName);
    await grace.getByRole('button', { name: '建立頻道', exact: true }).click();
    await expect(grace.getByRole('heading', { name: '# ' + channelName })).toBeVisible();
    const channelHash = new URL(grace.url()).hash;
    const channelId = channelHash.split('/')[2];
    if (!channelId) throw new Error('created channel has no ID in the route');
    const channelPath = '/api/channels/' + channelId;
    await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
    await bob.getByRole('button', { name: '加入 ' + channelName }).click();
    await expect(bob.getByRole('heading', { name: '# ' + channelName })).toBeVisible();
    await (await messageAdd(bob)).getByRole('button', { name: '新私訊' }).click();

    const channelButton = (page: Page) => sidebar(page).getByRole('button', { name: new RegExp('# ' + channelName) });
    const other = await bob.context().newPage();
    let suppressUnread = false;
    let connected = false;
    let suppressed = 0;
    await other.routeWebSocket('**/api/realtime', socket => {
      socket.connectToServer().onMessage(message => {
        const frame = String(message);
        if (frame.includes('"type":"hello"')) connected = true;
        if (suppressUnread && frame.includes('"type":"unread.changed"')) {
          suppressed += 1;
          return;
        }
        socket.send(message);
      });
    });
    await other.goto('/#/new-dm');
    await expect(channelButton(other)).toBeVisible();
    await expect.poll(() => connected).toBe(true);
    for (const [topic, count] of [['X', 1], ['Y', 2]] as const) {
      const posted = await grace.request.post(channelPath + '/messages', { data: { topic, body: topic + ' 未讀' } });
      expect(posted.ok()).toBe(true);
      await expect(channelButton(other).getByLabel(String(count) + ' 則未讀')).toBeVisible();
    }
    suppressUnread = true;

    const readPath = '**' + channelPath + '/read';
    const gates = new Map<string, { hold: Promise<void>; fetched: (count: number) => void }>();
    await other.route(readPath, async route => {
      const topic = markRead.parse(route.request().postDataJSON()).topic;
      const gate = topic ? gates.get(topic) : undefined;
      if (!gate) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      gate.fetched(unreadEntry.parse(await response.json()).unread_count);
      await gate.hold;
      await route.fulfill({ response });
    });
    function holdRead(topic: string, expected: number) {
      let release: (() => void) | undefined;
      const delayed = new Promise<void>(resolve => { release = resolve; });
      let responseCount: number | undefined;
      gates.set(topic, { hold: delayed, fetched: count => { responseCount = count; } });
      return {
        fetched: () => expect.poll(() => responseCount).toBe(expected),
        deliver: async () => {
          const delivered = other.waitForResponse(readPath);
          if (!release) throw new Error('read response gate was not initialized');
          release();
          await (await delivered).finished();
          await other.evaluate(() => new Promise<void>(resolve => {
            requestAnimationFrame(() => { requestAnimationFrame(() => { resolve(); }); });
          }));
        },
      };
    }

    const readX = holdRead('X', 1);
    await other.evaluate(hash => { location.hash = hash; }, channelHash + '/X');
    await expect(messages(other).getByText('X 未讀')).toBeVisible();
    await readX.fetched();

    const readY = holdRead('Y', 0);
    await pickTopic(other, /^Y/);
    await expect(messages(other).getByText('Y 未讀')).toBeVisible();
    await readY.fetched();
    await expect(channelButton(bob).getByLabel(/則未讀/)).toHaveCount(0);
    await expect.poll(() => suppressed).toBeGreaterThan(0);

    const responses = order === '依序' ? [readX, readY] : [readY, readX];
    for (const response of responses) await response.deliver();

    const snapshot = await bob.request.get('/api/unread');
    const entry = unreadSummary.parse(await snapshot.json()).items.find(item => item.conversation_id === channelId);
    expect([entry?.unread_count, entry?.mention_count]).toEqual([0, 0]);
    await expect(channelButton(other).locator('.badge')).toHaveCount(0);
  });
}

const slow = { timeout: 10_000 };
test('草稿依頻道＋主題分開保存，全部主題的草稿連同要送去的主題一起保留；送出只清掉那一份', async ({ browser }) => {
  const bob = await signIn(browser, 'bob');
  const suffix = Math.random().toString(36).slice(2, 8);
  const channelName = '草稿 ' + suffix;
  await category(bob, '訊息');
  await (await messageAdd(bob)).getByRole('button', { name: '建立頻道' }).click();
  await bob.getByLabel('名稱').fill(channelName);
  await bob.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(bob.getByRole('heading', { name: '# ' + channelName })).toBeVisible(slow);
  const box = bob.getByRole('textbox', { name: '訊息' });
  for (const topic of ['甲', '乙']) {
    await newTopic(bob, topic);
    // Read and still empty, the new topic stays open: no list has its name before its first message.
    await expect(messages(bob)).toContainText('這個主題還沒有訊息', slow);
    await expect(bob.getByRole('button', { name: /^主題：/ }).locator('.label')).toHaveText('主題：' + topic);
    await box.pressSequentially(topic + ' 開頭 ' + suffix);
    await box.press('Enter');
    await expect(messages(bob).getByText(topic + ' 開頭 ' + suffix)).toBeVisible(slow);
  }
  // From the title's menu (甲 must not match 甲#topic), then the title says which one is shown.
  const open = async (topic: string) => {
    await pickTopic(bob, topic);
    await expect(bob.getByRole('button', { name: /^主題：/ }).locator('.label')).toHaveText('主題：' + topic);
  };
  const destination = bob.locator('.composer .destination');

  await open('甲');
  await box.pressSequentially('草稿甲');
  await open('乙');
  await expect(box).toHaveText('');
  await box.pressSequentially('草稿乙');
  await open('甲');
  await expect(box).toHaveText('草稿甲');
  await open('乙');
  await expect(box).toHaveText('草稿乙');

  // Sending in 乙 clears only 乙's draft.
  await box.press('Enter');
  await expect(messages(bob).getByText('草稿乙')).toBeVisible(slow);
  await expect(box).toHaveText('');
  await open('甲');
  await expect(box).toHaveText('草稿甲');

  // In 全部主題 the newest line is in 乙: a draft started there keeps 乙 as where it goes, also after leaving and coming back.
  await open('全部主題');
  await expect(box).toHaveText('');
  await expect(destination).toHaveText('送到主題「乙」');
  await box.pressSequentially('草稿全部');
  await open('甲');
  await expect(box).toHaveText('草稿甲');
  await open('全部主題');
  await expect(box).toHaveText('草稿全部');
  await expect(destination).toHaveText('送到主題「乙」');
  await box.press('Enter');
  await expect(messages(bob).getByText('草稿全部')).toBeVisible(slow);
  await expect(box).toHaveText('');
  await open('乙');
  await expect(messages(bob).getByText('草稿全部')).toBeVisible();

  await newTopic(bob, '甲#topic');
  await box.pressSequentially('收尾 ' + suffix);
  await box.press('Enter');
  await expect(messages(bob).getByText('收尾 ' + suffix)).toBeVisible(slow);
  await open('乙');
  await open('甲#topic');
  await box.pressSequentially('稿X');
  await open('甲');
  await expect(box).toHaveText('草稿甲');
});

test('私人頻道的 @ 選單：打開時重新取得成員（30 秒快取），成員異動的即時事件也更新', async ({ browser }) => {
  const [alice, bob, carol] = await Promise.all(['alice', 'bob', 'carol'].map(who => signIn(browser, who)));
  if (!alice || !bob || !carol) throw new Error('sign-in failed');
  const idOf = async (page: Page) => meView.parse(await (await page.request.get(agentApiPaths.me)).json()).user_id;
  const [aliceId, carolId] = await Promise.all([idOf(alice), idOf(carol)]);
  const name = '私人 ' + Math.random().toString(36).slice(2, 8);
  const created = await bob.request.post('/api/channels', { data: channelCreate.parse({ name, visibility: 'private', member_ids: [aliceId, carolId] }) });
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json());

  let carolRemoved = false;
  await bob.route('**/api/channels/' + channel.id + '/members', async route => {
    if (route.request().method() !== 'GET' || !carolRemoved) { await route.continue(); return; }
    const response = await route.fetch();
    const list = channelMemberList.parse(await response.json());
    await route.fulfill({ response, json: { items: list.items.filter(item => item.user_id !== carolId) } });
  });
  let socket: WebSocketRoute | undefined;
  await bob.routeWebSocket('**/api/realtime', ws => {
    socket = ws;
    ws.connectToServer().onMessage(message => { ws.send(message); });
  });
  await bob.clock.install();
  await bob.reload();
  await category(bob, '訊息');
  await sidebar(bob).getByRole('button', { name: new RegExp('# ' + name) }).click();
  await expect(bob.getByRole('heading', { name: '# ' + name })).toBeVisible(slow);
  const box = bob.getByRole('textbox', { name: '訊息' });
  const menu = bob.getByRole('listbox', { name: '提及成員' });
  const mention = async () => {
    await box.press('Backspace');
    await box.pressSequentially('@');
    await expect(menu).toBeVisible();
  };
  await box.pressSequentially('@');
  await expect(menu.getByRole('option', { name: 'Carol' })).toBeVisible();

  // Removed: within 30 s the menu reuses its list; after that, opening the menu fetches it again.
  carolRemoved = true;
  await bob.clock.fastForward('00:31');
  await mention();
  await expect(menu.getByRole('option', { name: 'Carol' })).toHaveCount(0);
  await expect(menu.getByRole('option', { name: 'Alice' })).toBeVisible();

  // Added back and the server says so: the list is fetched at once, no 30 s wait.
  carolRemoved = false;
  expect(socket).toBeDefined();
  socket?.send(JSON.stringify({ type: 'channel.members_changed', channel_id: channel.id }));
  await mention();
  await expect(menu.getByRole('option', { name: 'Carol' })).toBeVisible(slow);
});

const limitWait = { timeout: 10_000 };
async function channelWithMessage(page: Page, text: string) {
  const name = '限流 ' + Math.random().toString(36).slice(2, 8);
  await category(page, '訊息');
  await (await messageAdd(page)).getByRole('button', { name: '建立頻道' }).click();
  await page.getByLabel('名稱').fill(name);
  await page.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(page.getByRole('heading', { name: '# ' + name })).toBeVisible(limitWait);
  const box = page.getByRole('textbox', { name: '訊息' });
  await box.pressSequentially(text);
  await box.press('Enter');
  await expect(messages(page).getByText(text)).toBeVisible(limitWait);
  return name;
}

test('限流：讀取訊息遇到 429 依 Retry-After 自動重讀，畫面照常、不跳錯', async ({ browser }) => {
  const grace = await signIn(browser, 'grace');
  const text = '舊訊息 ' + Math.random().toString(36).slice(2, 8);
  await channelWithMessage(grace, text);
  let reads = 0;
  await grace.route('**/api/channels/*/messages*', async route => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    reads += 1;
    if (reads === 1) await route.fulfill({ status: 429, headers: { 'Retry-After': '1' }, body: '' });
    else await route.continue();
  });
  // A fresh load of the same channel: the first read gets 429. Without a realtime connection, which reads again, the
  // only way to see the message is the retry.
  await grace.routeWebSocket('**/api/realtime', () => undefined);
  await grace.reload();
  await expect(messages(grace).getByText(text)).toBeVisible(limitWait);
  expect(reads).toBe(2);
  await expect(grace.getByRole('alert')).toHaveCount(0);
});

test('限流：送出遇到 429 不自動重送，文字留著，倒數完按重試只建立 1 則', async ({ browser }) => {
  const grace = await signIn(browser, 'grace');
  await channelWithMessage(grace, '開頭 ' + Math.random().toString(36).slice(2, 8));
  let posts = 0;
  await grace.route('**/api/channels/*/messages', async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    posts += 1;
    if (posts === 1) await route.fulfill({ status: 429, headers: { 'Retry-After': '2' }, body: '' });
    else await route.continue();
  });
  const text = '只送一次 ' + Math.random().toString(36).slice(2, 8);
  const box = grace.getByRole('textbox', { name: '訊息' });
  await box.pressSequentially(text);
  await box.press('Enter');
  const notice = grace.getByRole('form', { name: '發送訊息' }).getByRole('status');
  await expect(notice).toContainText(/操作太頻繁，[12] 秒後可以再送。/);
  await expect(box).toHaveText(text);
  const retry = notice.getByRole('button', { name: '重試' });
  await expect(retry).toBeDisabled();
  expect(posts).toBe(1);
  // Enter during the wait sends nothing.
  await box.press('Enter');
  await expect(retry).toBeEnabled(limitWait);
  expect(posts).toBe(1);
  await retry.click();
  await expect(messages(grace).getByText(text)).toHaveCount(1, limitWait);
  await expect(box).toHaveText('');
  await expect(notice).toHaveCount(0);
  expect(posts).toBe(2);
  await grace.reload();
  await expect(messages(grace).getByText(text)).toHaveCount(1, limitWait);
});

test('移除開主題那則後，開著的畫面換成新主題名稱：主題畫面、全部主題畫面，含開主題那則不在已載入頁的長主題', async ({ browser }) => {
  test.setTimeout(90_000);
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const name = '改名 ' + Math.random().toString(36).slice(2, 8);
  for (const page of [alice, bob]) await category(page, '訊息');
  await (await messageAdd(alice)).getByRole('button', { name: '建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  const id = new URL(alice.url()).hash.split('/')[2] ?? '';
  await (await messageAdd(bob)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await bob.getByRole('button', { name: '加入 ' + name }).click();
  await expect(bob.getByRole('heading', { name: '# ' + name })).toBeVisible();
  // Through the API, waiting out the posting limit (20 per 10 s per person) when the long topic reaches it.
  const post = async (page: Page, topic: string, body: string) => {
    for (;;) {
      const response = await page.request.post(`/api/channels/${id}/messages`, { data: { topic, body } });
      if (response.status() === 429) { await page.waitForTimeout(Number(response.headers()['retry-after'] ?? 2) * 1000); continue; }
      expect(response.status(), await response.text()).toBe(201);
      return (await response.json() as { id: string }).id;
    }
  };
  const remove = async (messageId: string) => {
    const response = await alice.request.post(`/api/messages/${messageId}/removal`, { data: { reason: 'credential' } });
    expect(response.status(), await response.text()).toBe(201);
  };
  const tag = () => 'FAKE-TOPIC-' + Math.random().toString(36).slice(2, 8);
  const renamed = /^已由管理員移除 · [0-9a-f]{6}/;
  const gone = async (old: string) => {
    // The view follows the new name, so the title's menu is drawn again: its button says the name, open or not.
    await expect(bob.getByRole('button', { name: /^主題：/ }).locator('.label')).toHaveText(new RegExp('^主題：' + renamed.source.slice(1)));
    await expect.poll(async () => (await bob.content()).includes(old) || decodeURIComponent(bob.url()).includes(old)).toBe(false);
  };

  // A long topic in its own view: the newest 50 lines are loaded, the opening message is not.
  const long = tag();
  const opening = await post(alice, long, 'FAKE opening line');
  for (let index = 1; index <= 51; index += 1) await post(index % 2 ? bob : alice, long, 'filler ' + String(index));
  await pickTopic(bob, long);
  await expect(messages(bob).getByText('filler 51')).toBeVisible();
  await expect(messages(bob).getByText('FAKE opening line')).toHaveCount(0);
  await remove(opening);
  await gone(long);
  expect(decodeURIComponent(bob.url())).toMatch(/已由管理員移除 · [0-9a-f]{6}$/);
  await expect(messages(bob).getByText('filler 51')).toBeVisible();

  // A short topic in the all-topics view: its lines are renamed in place.
  await pickTopic(bob, '全部主題');
  const short = tag();
  const first = await post(alice, short, 'FAKE short opening');
  await post(bob, short, 'FAKE short reply');
  await expect(messages(bob).getByText('FAKE short reply')).toBeVisible();
  await expect(messages(bob).getByText(short)).not.toHaveCount(0);
  await remove(first);
  await expect(messages(bob).getByText('FAKE short reply')).toBeVisible();
  await expect.poll(async () => (await bob.content()).includes(short)).toBe(false);
});

test('「訊息」打開對話：清單讀到前等著，第一次開清單最上面的頻道，之後開上次看的那個（重新整理後也是）；搜尋表單只在按搜尋後出現', async ({ browser }) => {
  const erin = await signIn(browser, 'erin');
  const tag = Math.random().toString(36).slice(2, 8);
  const room = '打開 ' + tag;
  expect((await erin.request.post('/api/channels', { data: channelCreate.parse({ name: room, visibility: 'private', member_ids: [] }) })).status()).toBe(201);
  const people = await (await erin.request.get('/api/members')).json() as { items: { id: string; name: string }[] };
  const dm = await (await erin.request.post('/api/dms', { data: { user_id: people.items.find(person => person.name === 'Bob')?.id } })).json() as { id: string };
  const searchForm = erin.getByRole('form', { name: '搜尋條件' });

  // The channel list is held back: 「訊息」 waits on its own page instead of taking "nothing yet" for "none".
  let release = () => { /* set below */ };
  const held = new Promise<void>(resolve => { release = resolve; });
  await erin.route('**/api/channels', async route => {
    if (route.request().method() === 'GET') await held;
    await route.continue();
  });
  await erin.reload();
  await category(erin, '訊息');
  await expect(erin).toHaveURL(/#\/search$/);
  await expect(erin.getByRole('heading', { level: 1, name: '訊息', exact: true })).toBeVisible();
  await expect(erin.getByRole('status').filter({ hasText: '讀取中…' })).toBeVisible();
  await expect(erin.getByText('你還沒有頻道或私訊', { exact: false })).toHaveCount(0);
  release();
  // Nothing kept in this browser yet: the top channel of the list opens, and no search form.
  await expect(sidebar(erin).locator('[data-section="channels"] .message-row').first()).toHaveAttribute('aria-current', 'page');
  await expect(erin).toHaveURL(/#\/channel\//);
  await expect(searchForm).toHaveCount(0);
  await erin.unrouteAll({ behavior: 'wait' });

  // The DM opened last is the one 「訊息」 opens, also after the page is loaded again.
  await sidebar(erin).locator('[data-section="dms"]').getByTitle('Bob', { exact: true }).click();
  await expect(erin).toHaveURL(new RegExp('#/dm/' + dm.id + '$'));
  await category(erin, '首頁');
  await erin.reload();
  await category(erin, '訊息');
  await expect(erin).toHaveURL(new RegExp('#/dm/' + dm.id + '$'));
  await sidebar(erin).getByTitle('# ' + room, { exact: true }).click();
  await erin.reload();
  await category(erin, '首頁');
  await category(erin, '訊息');
  await expect(erin.getByRole('heading', { level: 1, name: '# ' + room })).toBeVisible();

  // The search form shows only after a search from the box.
  await expect(searchForm).toHaveCount(0);
  const box = sidebar(erin).getByRole('searchbox', { name: '搜尋訊息' });
  await box.fill(tag);
  await box.press('Enter');
  await expect(erin.getByRole('heading', { level: 1, name: '搜尋訊息' })).toBeVisible();
  await expect(searchForm).toBeVisible();
  // Without words, 訊息's own page says where to look instead.
  await erin.goto('/#/search');
  await expect(erin.getByText('從側欄選一個頻道或私訊；要找舊訊息，在側欄的搜尋框輸入關鍵字。')).toBeVisible();
  await expect(searchForm).toHaveCount(0);
});

test('a new direct message picked just as the lists come in stays open: no channel opens over it', async ({ browser }) => {
  const erin = await signIn(browser, 'erin');
  const room = 'Just now ' + Math.random().toString(36).slice(2, 8);
  expect((await erin.request.post('/api/channels', { data: channelCreate.parse({ name: room, visibility: 'private', member_ids: [] }) })).status()).toBe(201);
  let release = () => { /* set below */ };
  const held = new Promise<void>(resolve => { release = resolve; });
  await erin.route('**/api/channels', async route => {
    if (route.request().method() === 'GET') await held;
    await route.continue();
  });
  await erin.reload();
  await category(erin, '訊息');
  await expect(erin).toHaveURL(/#\/search$/);
  const pick = (await messageAdd(erin)).getByRole('button', { name: '新私訊' });
  // The click comes with the change that draws the lists, before the page has chosen a conversation to open.
  await pick.evaluate(button => {
    const lists = new MutationObserver(() => {
      if (!document.querySelector('[data-section="channels"] .message-row')) return;
      lists.disconnect();
      (button as HTMLElement).click();
    });
    lists.observe(document.body, { childList: true, subtree: true });
  });
  release();
  await expect(sidebar(erin).getByTitle('# ' + room, { exact: true })).toBeVisible();
  await expect(erin.getByRole('button', { name: '傳私訊給 Grace' })).toBeVisible();
  await expect(erin).toHaveURL(/#\/new-dm$/);
  await expect(sidebar(erin).locator('.message-row[aria-current="page"]')).toHaveCount(0);
  await erin.screenshot({ path: test.info().outputPath('new-direct-message-stays-open.png') });
  await erin.unrouteAll({ behavior: 'wait' });
});
