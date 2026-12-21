import { expect, test } from '@playwright/test';
import { signIn, slow, received, arrived, missed, missedRename, reconnect, thread, tagged, hold, firstOnly, acted, go, shortPages, inNoBox, room, post, edit, remove, dmWith, postDm, deleteDm, badGateway, failing, failLate, nextRead, reloadLine, hashOf, pair, opened, topicHash, removeOnPage, missedNew, refused, notFoundLine, refusedLate, busyLine, meanwhile, later, closeContexts } from './s6p-95-shared.ts';

test.afterEach(closeContexts);


test('頻道：重連後的重讀失敗兩次，自己再試到讀到為止，不顯示錯誤，離線時被編輯的舊內容換成新的', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '重試-' + tag;
  const message = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText('hunter2-' + tag)).toBeVisible(slow);
  await opened(bob);

  link.away = true;
  await edit(alice, message.id, '新內容 ' + tag);
  await missed(link, 'message.edited', message.id);
  const reads = await failing(bob, '/api/channels/' + channel.id + '/messages', 2);
  await reconnect(link);

  await meanwhile(bob, expect(thread(bob).getByText('新內容 ' + tag)).toBeVisible({ timeout: 15_000 }));
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
  expect(reads.asked).toBe(3);
  await expect(bob.locator('.error')).toHaveCount(0);
  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false');
});

for (const kind of ['頻道', '私訊'] as const) {
  const how = { 頻道: '編輯', 私訊: '作者刪除' }[kind];
  test(`${kind}：重連後的重讀連試四次都失敗，錯誤那一行有「重新載入」，按下去讀到最新的內容，錯誤消失，離線時被${how}的原文不在畫面上`, async ({ browser }) => {
    test.slow(); // the three waits between the tries are 7 s
    const { alice, bob, link } = await pair(browser);
    const tag = tagged();
    const place = {
      頻道: async () => {
        const channel = await room(alice, bob);
        const topic = '重新載入-' + tag;
        return {
          path: '/api/channels/' + channel.id + '/messages', hash: topicHash(channel.id, topic),
          say: (body: string) => post(alice, channel.id, topic, body),
          change: (id: string) => edit(alice, id, '改過的內容 ' + tag), changed: 'message.edited',
        } as const;
      },
      私訊: async () => {
        const dmId = await dmWith(alice, bob);
        return {
          path: '/api/dms/' + dmId + '/messages', hash: '#/dm/' + dmId,
          say: (body: string) => postDm(alice, dmId, body),
          change: (id: string) => deleteDm(alice, id), changed: 'dm_message.deleted',
        } as const;
      },
    }[kind];
    const { path, hash, say, change, changed } = await place();
    await say('先有的 ' + tag);
    const secret = await say('密碼是 hunter2-' + tag);
    await go(bob, hash);
    await expect(thread(bob).getByText('hunter2-' + tag)).toBeVisible(slow);
    await opened(bob);

    link.away = true;
    await change(secret.id);
    await missed(link, changed, secret.id);
    const reads = await failing(bob, path, 4);
    await reconnect(link);

    await meanwhile(bob, expect(reloadLine(bob)).toBeVisible({ timeout: 20_000 }));
    expect(reads.asked).toBe(4);
    await expect(reloadLine(bob)).toContainText('畫面可能不是最新');
    await expect(thread(bob)).toHaveAttribute('aria-busy', 'false');
    // Until a read works the lines from before the reconnect stay: the line says so and offers the way out.
    await expect(thread(bob).getByText('hunter2-' + tag)).toBeVisible();
    await bob.screenshot({ path: test.info().outputPath(`s6p-95b-reload-${kind === '頻道' ? 'channel' : 'dm'}.png`) });

    await reloadLine(bob).getByRole('button', { name: '重新載入' }).click();
    await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0, slow);
    await expect(thread(bob).getByText('先有的 ' + tag)).toBeVisible();
    if (kind === '頻道') await expect(thread(bob).getByText('改過的內容 ' + tag)).toBeVisible();
    await expect(bob.locator('.error')).toHaveCount(0);
    expect(reads.asked).toBe(5);
  });
}

test('搜尋結果頁：重連後的重新搜尋連試四次都失敗，錯誤那一行有「重新載入」，按下去結果換成新的片段，錯誤消失', async ({ browser }) => {
  test.slow(); // the three waits between the tries are 7 s
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const word = '年終盤點' + tag;
  const changed = await post(alice, channel.id, '搜尋重試-' + tag, `${word} 舊片段 token-${tag}`);
  const results = bob.getByRole('list', { name: '搜尋結果' });
  await go(bob, '#/search/' + encodeURIComponent('q=' + encodeURIComponent(word)));
  await expect(results).toContainText('token-' + tag, slow);

  link.away = true;
  await edit(alice, changed.id, `${word} 新片段`);
  await missed(link, 'message.edited', changed.id);
  const reads = await failing(bob, '/api/search/messages', 4);
  await reconnect(link);

  await meanwhile(bob, expect(reloadLine(bob)).toBeVisible({ timeout: 20_000 }));
  expect(reads.asked).toBe(4);
  await expect(reloadLine(bob)).toContainText('畫面可能不是最新');
  await bob.screenshot({ path: test.info().outputPath('s6p-95b-reload-search.png') });

  await reloadLine(bob).getByRole('button', { name: '重新載入' }).click();
  await expect(results.getByText('新片段')).toBeVisible(slow);
  await expect(bob.getByText('token-' + tag)).toHaveCount(0);
  await expect(bob.locator('.error')).toHaveCount(0);
  expect(reads.asked).toBe(5);
});

test('頻道（主題）：開主題的那一則被管理員移除、畫面跟著改名後，按上一頁不會回到舊主題名的網址', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '誤貼金鑰 sk-' + tag;
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await post(alice, channel.id, topic, '後面的回覆 ' + tag);
  await go(bob, '#/');
  await expect(thread(bob)).toHaveCount(0);
  const before = await bob.evaluate(() => location.hash);
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible(slow);

  await remove(alice, secret.id);
  await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除', slow);
  await expect.poll(() => hashOf(bob), slow).not.toContain('sk-' + tag);
  await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible();

  await bob.goBack();
  await expect.poll(() => bob.evaluate(() => location.hash), slow).toBe(before);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  await inNoBox(bob, 'sk-' + tag);
});

test('頻道：主題自動改名，未送出的訊息跟著搬，標題的主題選單用新名稱', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const topic = '改名前 ' + tagged();
  const opener = await post(alice, channel.id, topic, '開主題的訊息 ' + topic);
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText(opener.body, { exact: true })).toBeVisible(slow);

  const message = bob.getByRole('textbox', { name: '訊息' });
  const subject = bob.getByRole('button', { name: /^主題：/ });
  await message.fill('還在寫的訊息');
  await expect(subject).toHaveAttribute('title', topic);

  await remove(alice, opener.id);
  const renamed = /^已由管理員移除 · [0-9a-f]{6}$/;
  await expect(subject).toHaveAttribute('title', renamed, slow);
  expect((await hashOf(bob)).split('/').at(-1)).toMatch(renamed);
  await expect(message).toHaveText('還在寫的訊息');
});

test('頻道：舊連結的主題已不在、跳回的全部主題已有訊息草稿，兩份草稿都保留', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const topic = '有草稿的舊主題 ' + tagged();
  const opener = await post(alice, channel.id, topic, '舊主題的第一則 ' + topic);
  const message = bob.getByRole('textbox', { name: '訊息' });

  await go(bob, '#/channel/' + channel.id);
  await expect(thread(bob).getByText(opener.body, { exact: true })).toBeVisible(slow);
  await message.fill('全部主題原有的草稿');
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText(opener.body, { exact: true })).toBeVisible(slow);
  await message.fill('舊主題正在寫的草稿');
  // Bob leaves before the removal, so no rename event moves his view; he comes back later through the old link.
  await go(bob, '#/');
  await remove(alice, opener.id);

  // The old address still shows its draft while the server confirms that the topic no longer exists.
  const read = await hold(bob, '/api/channels/' + channel.id + '/messages', url => url.searchParams.get('topic') === topic);
  try {
    await go(bob, topicHash(channel.id, topic));
    await read.inFlight;
    await expect(message).toHaveText('舊主題正在寫的草稿');
  } finally {
    read.release();
  }
  await expect.poll(() => hashOf(bob), slow).toBe('#/channel/' + channel.id);
  await expect(message).toHaveText('全部主題原有的草稿');

  // The old topic's draft was not dropped either: the old link shows it again until the view moves.
  const again = await hold(bob, '/api/channels/' + channel.id + '/messages', url => url.searchParams.get('topic') === topic);
  try {
    await go(bob, topicHash(channel.id, topic));
    await again.inFlight;
    await expect(message).toHaveText('舊主題正在寫的草稿');
  } finally {
    again.release();
  }
  await expect.poll(() => hashOf(bob), slow).toBe('#/channel/' + channel.id);
  await expect(message).toHaveText('全部主題原有的草稿');
});

test('頻道：舊連結的主題已不在、跳回的全部主題沒有訊息草稿，未送出的訊息跟著搬', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const topic = '舊連結搬移 ' + tagged();
  const opener = await post(alice, channel.id, topic, '第一則 ' + topic);
  const message = bob.getByRole('textbox', { name: '訊息' });
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText(opener.body, { exact: true })).toBeVisible(slow);
  await message.fill('舊連結的草稿');
  await go(bob, '#/');
  await remove(alice, opener.id);
  await go(bob, topicHash(channel.id, topic));
  await expect.poll(() => hashOf(bob), slow).toBe('#/channel/' + channel.id);
  await expect(message).toHaveText('舊連結的草稿');
});

test('頻道：斷線時主題被改名，重連後跳到新名字，未送出的訊息跟著搬', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const topic = '重連搬移 ' + tagged();
  const opener = await post(alice, channel.id, topic, '第一則 ' + topic);
  await post(alice, channel.id, topic, '回覆 ' + topic);
  const message = bob.getByRole('textbox', { name: '訊息' });
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText('回覆 ' + topic)).toBeVisible(slow);
  await opened(bob);
  await message.fill('重連前的草稿');
  link.away = true;
  await remove(alice, opener.id);
  await missed(link, 'message.deleted', opener.id);
  await missedRename(link, opener.id);
  await reconnect(link);
  await expect.poll(() => hashOf(bob), slow).toMatch(/已由管理員移除 · [0-9a-f]{6}$/);
  await expect(message).toHaveText('重連前的草稿');
});

test('頻道（全部主題）：沒被顯示的那次讀取（斷線前問的第一頁、較早一次重連的重讀）後來失敗，不顯示錯誤，也不再問一次', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const path = '/api/channels/' + channel.id + '/messages';
  await post(alice, channel.id, '丟掉的讀取-' + tag, '第一則 ' + tag);

  // The first page, asked before the reconnect.
  const first = await failLate(bob, path);
  await go(bob, '#/channel/' + channel.id);
  await first.inFlight;
  const again = nextRead(bob, path);
  await reconnect(link);
  await (await again).finished();
  await expect(thread(bob).getByText('第一則 ' + tag)).toBeVisible(slow);
  first.release();
  await acted(bob, first);
  await expect(bob.locator('.error')).toHaveCount(0);
  await expect(thread(bob).getByText('第一則 ' + tag)).toBeVisible();

  // The read of one reconnect, still on its way at the next one.
  const earlier = await failLate(bob, path);
  await reconnect(link);
  await earlier.inFlight;
  const second = nextRead(bob, path);
  await reconnect(link);
  await (await second).finished();
  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  earlier.release();
  await acted(bob, earlier);
  // Longer than the wait before another try (1 s, reread.ts): none is made for a read nobody waits for.
  await later(bob, 1500);
  expect(earlier.seen.asked).toBe(2);
  await expect(bob.locator('.error')).toHaveCount(0);
  await expect(thread(bob).getByText('第一則 ' + tag)).toBeVisible();
});

test('頻道（主題）：第一頁還在路上時斷線，期間開主題的那一則被管理員移除，重連後主題清單已經沒有這個名字：回到全部主題，網址、輸入框和上一頁都沒有舊主題名', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '誤貼金鑰 sk-' + tag;
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  const reply = await post(alice, channel.id, topic, '後面的回覆 ' + tag);
  // Both are with Bob before the view opens: one that came later would be a line of the view, and the reread after
  // the reconnect would follow that line to the topic's new name (seen on a busy machine) and not find no line at all.
  await arrived(bob, secret.id);
  await arrived(bob, reply.id);
  await go(bob, '#/');
  await expect(thread(bob)).toHaveCount(0);
  const before = await bob.evaluate(() => location.hash);

  const read = await hold(bob, '/api/channels/' + channel.id + '/messages', firstOnly());
  await go(bob, topicHash(channel.id, topic));
  await read.inFlight;
  link.away = true;
  await remove(alice, secret.id);
  await missed(link, 'message.deleted', secret.id);
  await missedRename(link, secret.id);
  await reconnect(link);

  await expect.poll(() => hashOf(bob), slow).toBe('#/channel/' + channel.id);
  await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除', slow);
  await expect(thread(bob).getByText('後面的回覆 ' + tag)).toBeVisible();
  read.release();
  await acted(bob, read);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
  await inNoBox(bob, 'sk-' + tag);
  await expect(bob.locator('.error')).toHaveCount(0);
  await bob.screenshot({ path: test.info().outputPath('s6p-95b-topic-name-gone.png') });

  await bob.goBack();
  await expect.poll(() => bob.evaluate(() => location.hash), slow).toBe(before);
});

for (const kind of ['頻道', '私訊'] as const) {
  test(`${kind}：從搜尋結果跳到較早的一則，第一頁還在路上時斷線重連，重讀時照原本的跳轉往回找到那一則並標出來`, async ({ browser }) => {
    const { alice, bob, link } = await pair(browser);
    const tag = tagged();
    const place = {
      頻道: async () => {
        const channel = await room(alice, bob);
        const topic = '跳轉-' + tag;
        return {
          path: '/api/channels/' + channel.id + '/messages', hash: topicHash(channel.id, topic) + '/',
          say: (body: string) => post(alice, channel.id, topic, body),
        };
      },
      私訊: async () => {
        const dmId = await dmWith(alice, bob);
        return { path: '/api/dms/' + dmId + '/messages', hash: '#/dm/' + dmId + '/', say: (body: string) => postDm(alice, dmId, body) };
      },
    }[kind];
    const { path, hash, say } = await place();
    const target = await say('第 0 則 ' + tag);
    for (let line = 1; line < 6; line += 1) await say('第 ' + String(line) + ' 則 ' + tag);

    // Pages of 2: the result is three pages back. The first page (held, then not shown) is a whole one.
    await shortPages(bob, path);
    const read = await hold(bob, path, firstOnly());
    await go(bob, hash + target.id);
    await read.inFlight;
    await reconnect(link);

    const line = thread(bob).locator(`li[data-id="${target.id}"]`);
    await expect(line).toHaveAttribute('aria-current', 'true', slow);
    await expect(line).toBeInViewport();
    await expect(thread(bob).getByText('第 5 則 ' + tag)).toHaveCount(1);
    await expect(bob.getByText('找不到這則訊息')).toHaveCount(0);
    read.release();
    await acted(bob, read);
    await expect(line).toHaveAttribute('aria-current', 'true');
    await expect(line).toBeInViewport();
    await expect(bob.getByText('找不到這則訊息')).toHaveCount(0);
    await expect(bob.locator('.error')).toHaveCount(0);
  });
}

test('頻道：從搜尋結果跳到的那一則不在這個主題裡，第一頁還在路上時斷線重連，重讀時往回找完還是沒有，顯示「找不到這則訊息」', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '跳轉落空-' + tag;
  const path = '/api/channels/' + channel.id + '/messages';
  const elsewhere = await post(alice, channel.id, '別的主題-' + tag, '別處的一則 ' + tag);
  for (let line = 0; line < 4; line += 1) await post(alice, channel.id, topic, '第 ' + String(line) + ' 則 ' + tag);

  await shortPages(bob, path);
  const read = await hold(bob, path, firstOnly());
  await go(bob, topicHash(channel.id, topic) + '/' + elsewhere.id);
  await read.inFlight;
  await reconnect(link);

  const hint = bob.getByRole('status').filter({ hasText: '找不到這則訊息' });
  await expect(hint).toBeVisible(slow);
  // It looked as far back as the topic goes.
  await expect(thread(bob).getByText('第 0 則 ' + tag)).toHaveCount(1);
  read.release();
  await acted(bob, read);
  await expect(hint).toBeVisible();
  await expect(bob.getByText('別處的一則 ' + tag)).toHaveCount(0);
});

// The page of that reload has a line the view does not know yet (posted while the page was cut off). The line is
// edited while the page is on its way and the event comes first: the edit counts when the page lands.
test('頻道：移除時別處已經移除（409），重讀的那一頁還在路上時，頁裡一則畫面還沒有的訊息被編輯，那一頁到了以後顯示墓碑和新內容，舊內容不出現', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser, 'alice');
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '移除失敗-' + tag;
  await post(alice, channel.id, topic, '開頭 ' + tag);
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await go(alice, topicHash(channel.id, topic));
  const line = thread(alice).locator(`li[data-id="${secret.id}"]`);
  await expect(line).toContainText('hunter2-' + tag, slow);
  await opened(alice);

  link.away = true;
  await remove(alice, secret.id);
  await missed(link, 'message.deleted', secret.id);
  const other = await post(alice, channel.id, topic, '舊內容 ' + tag);
  await missedNew(link, other.id);
  await expect(line).toContainText('hunter2-' + tag);
  link.away = false; // the same connection: nothing is read again because of it
  const read = await hold(alice, '/api/channels/' + channel.id + '/messages', firstOnly());
  await removeOnPage(alice, secret.id);
  await read.inFlight;
  await edit(alice, other.id, '新內容 ' + tag);
  await received(alice, 'message.edited', other.id);
  read.release();
  await acted(alice, read);

  await expect(line).toContainText('已由管理員移除', slow);
  await expect(thread(alice).getByText('新內容 ' + tag)).toBeVisible();
  await expect(alice.getByText('舊內容 ' + tag)).toHaveCount(0);
  await expect(alice.getByText('hunter2-' + tag)).toHaveCount(0);
});

// The page of that reload comes back after a reconnect. The view then has the newest page only (2 lines here), and a
// line that is no longer on it was edited meanwhile: the late page would bring its old text back.
test('頻道：移除時別處已經移除（409），重讀的那一頁跨過一次重連才到，不顯示：期間被編輯、已經不在最新一頁的那一則，舊內容不回到畫面上', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser, 'alice');
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '移除失敗-' + tag;
  const path = '/api/channels/' + channel.id + '/messages';
  const first = await post(alice, channel.id, topic, '舊內容 ' + tag);
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await shortPages(alice, path);
  await go(alice, topicHash(channel.id, topic));
  const line = thread(alice).locator(`li[data-id="${secret.id}"]`);
  await expect(line).toContainText('hunter2-' + tag, slow);
  await opened(alice);
  await expect(thread(alice).getByText('舊內容 ' + tag)).toBeVisible();

  link.away = true;
  await remove(alice, secret.id);
  await missed(link, 'message.deleted', secret.id);
  const read = await hold(alice, path, firstOnly());
  await removeOnPage(alice, secret.id);
  await read.inFlight;
  await edit(alice, first.id, '新內容 ' + tag);
  await missed(link, 'message.edited', first.id);
  const newest = await post(alice, channel.id, topic, '後來的一則 ' + tag);
  await missedNew(link, newest.id);
  const again = nextRead(alice, path);
  await reconnect(link);
  await (await again).finished();
  await expect(thread(alice).getByText('後來的一則 ' + tag)).toBeVisible(slow);
  await expect(line).toContainText('已由管理員移除');
  await expect(alice.getByText('舊內容 ' + tag)).toHaveCount(0);
  read.release();
  await acted(alice, read);

  await expect(alice.getByText('舊內容 ' + tag)).toHaveCount(0);
  await expect(alice.getByText('hunter2-' + tag)).toHaveCount(0);
  await expect(line).toContainText('已由管理員移除');
  await expect(thread(alice).getByText('後來的一則 ' + tag)).toBeVisible();
});


test('頻道：重連後的重讀被伺服器拒絕（404）：畫面換成「找不到這個對話，或你沒有權限。」，原本的內容不留，沒有「重新載入」，也不再問一次', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '被拒-' + tag;
  await post(alice, channel.id, topic, '原本的內容 ' + tag);
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText('原本的內容 ' + tag)).toBeVisible(slow);

  const seen = { asked: 0 };
  await bob.route(url => url.pathname === '/api/channels/' + channel.id + '/messages', async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    seen.asked += 1;
    await route.fulfill(refused);
  });
  await reconnect(link);
  await expect(notFoundLine(bob)).toBeVisible(slow);
  await expect(bob.getByText('原本的內容 ' + tag)).toHaveCount(0);
  await expect(bob.getByRole('button', { name: '重新載入' })).toHaveCount(0);
  // Longer than the wait before another try (1 s, reread.ts): a refusal is not asked again.
  await later(bob, 1500);
  expect(seen.asked).toBe(1);
});

test('頻道：較早一次重連的重讀晚到、被伺服器拒絕（404），較新的那次重讀連試四次都失敗：畫面是「找不到」，不是原本的內容加「重新載入」', async ({ browser }) => {
  test.slow(); // the three waits between the tries are 7 s
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '晚到被拒-' + tag;
  await post(alice, channel.id, topic, '原本的內容 ' + tag);
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText('原本的內容 ' + tag)).toBeVisible(slow);

  // The read of the first reconnect is on its way; the reader is taken out; the second reconnect's read fails.
  const earlier = await refusedLate(bob, '/api/channels/' + channel.id + '/messages', { later: 'fail' });
  await reconnect(link);
  await earlier.inFlight;
  await reconnect(link);
  await expect.poll(() => earlier.seen.asked, slow).toBeGreaterThan(1);
  earlier.release();
  await acted(bob, earlier);
  await expect(notFoundLine(bob)).toBeVisible();
  await expect(bob.getByText('原本的內容 ' + tag)).toHaveCount(0);

  // The newer read gives up after its fourth try: still 「找不到」, and nothing offers the old content again.
  await meanwhile(bob, earlier.failed);
  await acted(bob, { delivered: earlier.failed });
  expect(earlier.seen.asked).toBe(5);
  await expect(notFoundLine(bob)).toBeVisible();
  await expect(bob.getByRole('button', { name: '重新載入' })).toHaveCount(0);
  await expect(bob.getByText('原本的內容 ' + tag)).toHaveCount(0);
});

test('頻道：斷線前問的第一頁晚到、被伺服器拒絕（404）：重連後讀到的內容不留，畫面換成「找不到」', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const path = '/api/channels/' + channel.id + '/messages';
  await post(alice, channel.id, '第一頁被拒-' + tag, '原本的內容 ' + tag);

  const first = await refusedLate(bob, path);
  await go(bob, '#/channel/' + channel.id);
  await first.inFlight;
  const again = nextRead(bob, path);
  await reconnect(link);
  await (await again).finished();
  await expect(thread(bob).getByText('原本的內容 ' + tag)).toBeVisible(slow);
  first.release();
  await acted(bob, first);
  await expect(notFoundLine(bob)).toBeVisible();
  await expect(bob.getByText('原本的內容 ' + tag)).toHaveCount(0);
});

test('頻道（主題）：「載入更早的訊息」那一頁跨過一次重連才到、被伺服器拒絕（404）：畫面換成「找不到」', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '更早被拒-' + tag;
  const path = '/api/channels/' + channel.id + '/messages';
  await post(alice, channel.id, topic, '開頭 ' + tag);
  await post(alice, channel.id, topic, '中間 ' + tag);
  await post(alice, channel.id, topic, '最後 ' + tag);
  await shortPages(bob, path);
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText('最後 ' + tag)).toBeVisible(slow);

  const older = await refusedLate(bob, path, { when: url => url.searchParams.has('before') });
  await thread(bob).getByRole('button', { name: '載入更早的訊息' }).click();
  await older.inFlight;
  const again = nextRead(bob, path);
  await reconnect(link);
  await (await again).finished();
  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  older.release();
  await acted(bob, older);
  await expect(notFoundLine(bob)).toBeVisible();
  await expect(bob.getByText('最後 ' + tag)).toHaveCount(0);
});

test('頻道：移除時別處已經移除（409），重讀的那一頁跨過一次重連才到、被伺服器拒絕（404）：畫面換成「找不到」', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser, 'alice');
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '移除後被拒-' + tag;
  const path = '/api/channels/' + channel.id + '/messages';
  await post(alice, channel.id, topic, '開頭 ' + tag);
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await go(alice, topicHash(channel.id, topic));
  const line = thread(alice).locator(`li[data-id="${secret.id}"]`);
  await expect(line).toContainText('hunter2-' + tag, slow);
  await opened(alice);

  link.away = true;
  await remove(alice, secret.id);
  await missed(link, 'message.deleted', secret.id);
  const read = await refusedLate(alice, path);
  await removeOnPage(alice, secret.id);
  await read.inFlight;
  const again = nextRead(alice, path);
  await reconnect(link);
  await (await again).finished();
  await expect(line).toContainText('已由管理員移除', slow);
  read.release();
  await acted(alice, read);
  await expect(notFoundLine(alice)).toBeVisible();
  await expect(alice.getByText('開頭 ' + tag)).toHaveCount(0);
});

test('頻道（主題）：「載入更早的訊息」那一頁跨過一次重連才到、失敗（502）：不顯示錯誤，重連後讀到的內容照常在', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '更早失敗-' + tag;
  const path = '/api/channels/' + channel.id + '/messages';
  await post(alice, channel.id, topic, '開頭 ' + tag);
  await post(alice, channel.id, topic, '中間 ' + tag);
  await post(alice, channel.id, topic, '最後 ' + tag);
  await shortPages(bob, path);
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText('最後 ' + tag)).toBeVisible(slow);

  const older = await refusedLate(bob, path, { when: url => url.searchParams.has('before'), answer: badGateway });
  await thread(bob).getByRole('button', { name: '載入更早的訊息' }).click();
  await older.inFlight;
  const again = nextRead(bob, path);
  await reconnect(link);
  await (await again).finished();
  await expect(thread(bob)).toHaveAttribute('aria-busy', 'false', slow);
  older.release();
  await acted(bob, older);
  await expect(busyLine(bob)).toHaveCount(0);
  await expect(bob.locator('.error')).toHaveCount(0);
  await expect(thread(bob).getByText('最後 ' + tag)).toBeVisible();
});

test('頻道：移除時別處已經移除（409），重讀的那一頁跨過一次重連才到、失敗（502）：不顯示那次讀取的錯誤，墓碑照常在', async ({ browser }) => {
  const { alice, bob, link } = await pair(browser, 'alice');
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '移除後失敗-' + tag;
  const path = '/api/channels/' + channel.id + '/messages';
  await post(alice, channel.id, topic, '開頭 ' + tag);
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await go(alice, topicHash(channel.id, topic));
  const line = thread(alice).locator(`li[data-id="${secret.id}"]`);
  await expect(line).toContainText('hunter2-' + tag, slow);
  await opened(alice);

  link.away = true;
  await remove(alice, secret.id);
  await missed(link, 'message.deleted', secret.id);
  const read = await refusedLate(alice, path, { answer: badGateway });
  await removeOnPage(alice, secret.id);
  await read.inFlight;
  const again = nextRead(alice, path);
  await reconnect(link);
  await (await again).finished();
  await expect(line).toContainText('已由管理員移除', slow);
  read.release();
  await acted(alice, read);
  await expect(busyLine(alice)).toHaveCount(0);
  await expect(line).toContainText('已由管理員移除');
  await expect(thread(alice).getByText('開頭 ' + tag)).toBeVisible();
});
