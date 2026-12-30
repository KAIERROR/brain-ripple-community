import { expect, test } from '@playwright/test';
import { signIn, slow, missed, missedRename, reconnect, thread, opened, tagged, hold, acted, go, room, post, edit, remove, badGateway, failing, ownReads, reloadLine, pair, topicHash, missedNew, searchHash, busySentence, failWhile, meanwhile, closeContexts } from './s6p-95-shared.ts';
import { inTopics } from './nav.ts';

test.afterEach(closeContexts);

for (const times of [1, 4] as const) {
  const title = times === 1
    ? '頻道（全部主題）：重連後主題清單讀取失敗一次：自己再試，被移除那一則開的主題舊名不留在主題清單，不顯示錯誤（S6p-95b）'
    : '頻道（全部主題）：重連後主題清單連試四次都失敗：錯誤那一行有「重新載入」，按下去主題舊名從清單消失，錯誤消失（S6p-95b）';
  test(title, async ({ browser }) => {
    if (times === 4) test.slow(); // the three waits between the tries are 7 s
    const { alice, bob, link } = await pair(browser);
    const channel = await room(alice, bob);
    const tag = tagged();
    const topic = '誤貼金鑰 sk-' + tag;
    const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
    await post(alice, channel.id, topic, '後面的回覆 ' + tag);
    const list = '/api/channels/' + channel.id + '/topics';
    const own = ownReads(bob, list);
    await go(bob, '#/channel/' + channel.id);
    await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible(slow));
    await expect(thread(bob).getByText('hunter2-' + tag)).toBeVisible(slow);
    await opened(bob);

    link.away = true;
    await own.park();
    await remove(alice, secret.id);
    await missed(link, 'message.deleted', secret.id);
    await missedRename(link, secret.id);
    await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible());
    const lists = await failing(bob, list, times);
    own.open();
    await reconnect(link);
    // The page itself was read: the tombstone is there whatever the list does.
    await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除', slow);

    if (times === 4) {
      await meanwhile(bob, expect(reloadLine(bob)).toBeVisible({ timeout: 20_000 }));
      expect(lists.asked).toBe(4);
      await expect(reloadLine(bob)).toContainText('畫面可能不是最新');
      await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible());
      await reloadLine(bob).getByRole('button', { name: '重新載入' }).click();
    }
    await meanwhile(bob, inTopics(bob, list => expect(list.getByText('sk-' + tag)).toHaveCount(0, slow)));
    expect(lists.asked).toBe(times + 1);
    await expect(reloadLine(bob)).toHaveCount(0);
    await expect(bob.locator('.error')).toHaveCount(0);
    await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  });
}

for (const reread of ['fails', 'works'] as const) {
  const title = reread === 'fails'
    ? '頻道（全部主題）：重連後的主題清單讀取還在路上時畫面自己又讀一次、全部失敗：還是試到「重新載入」，按下去舊主題名和錯誤都消失（S6p-95b）'
    : '頻道（全部主題）：重連後的主題清單讀取晚回來、後來問的那幾次先失敗：晚回來的清單照樣顯示，舊主題名不留（S6p-95b）';
  test(title, async ({ browser }) => {
    test.slow(); // the three waits between the tries are 7 s
    const { alice, bob, link } = await pair(browser);
    const channel = await room(alice, bob);
    const tag = tagged();
    const topic = '誤貼金鑰 sk-' + tag;
    const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
    await post(alice, channel.id, topic, '後面的回覆 ' + tag);
    const list = '/api/channels/' + channel.id + '/topics';
    const own = ownReads(bob, list);
    await go(bob, '#/channel/' + channel.id);
    await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible(slow));
    await expect(thread(bob).getByText('hunter2-' + tag)).toBeVisible(slow);
    await opened(bob);

    link.away = true;
    await own.park();
    await remove(alice, secret.id);
    await missed(link, 'message.deleted', secret.id);
    await missedRename(link, secret.id);
    await missedNew(link, (await post(alice, channel.id, '別的主題 ' + tag, '離線時的新訊息 ' + tag)).id);
    await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible());
    const state = { down: true, asked: 0 };
    await bob.route(url => url.pathname === list, async route => {
      if (route.request().method() !== 'GET' || !state.down) { await route.fallback(); return; }
      state.asked += 1;
      // The first one is the reread's, and it is the slow one.
      const first = state.asked === 1;
      if (first) await new Promise(done => setTimeout(done, 800));
      if (first && reread === 'works') await route.fallback();
      else await route.fulfill(badGateway);
    });
    own.open();
    await reconnect(link);

    if (reread === 'fails') {
      await meanwhile(bob, expect(reloadLine(bob)).toBeVisible({ timeout: 25_000 }));
      await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible());
      state.down = false;
      await reloadLine(bob).getByRole('button', { name: '重新載入' }).click();
      await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toHaveCount(0, slow));
      await expect(bob.locator('.error')).toHaveCount(0);
    } else {
      await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toHaveCount(0, slow));
      await expect(reloadLine(bob)).toHaveCount(0);
    }
    // The view did read on its own while the reread's read was on its way: without that this checks nothing.
    expect(state.asked).toBeGreaterThan(1);
    await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  });
}




test('頻道：重連後的重讀連試四次，每次等的時間是 1、2、4 秒上下 25% 以內，不是固定的', async ({ browser }) => {
  test.slow(); // the three waits between the tries are 7 s
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '間隔-' + tag;
  const message = await post(alice, channel.id, topic, '舊內容 ' + tag);
  const path = '/api/channels/' + channel.id + '/messages';
  const own = ownReads(bob, path);
  await go(bob, topicHash(channel.id, topic));
  await expect(thread(bob).getByText('舊內容 ' + tag)).toBeVisible(slow);
  await opened(bob);

  link.away = true;
  // A read of the page's own (one sent again after a 429, say) is over or kept: none brings the edit before the
  // reconnect, and the new content can only come from the reread counted below.
  await own.park();
  await edit(alice, message.id, '新內容 ' + tag);
  await missed(link, 'message.edited', message.id);
  const reads = await failWhile(bob, path, () => reads.asked < 4);
  // Each wait is drawn: with the draw at 0.2 the page waits 850, 1700 and 3400 ms, not the 1, 2 and 4 s planned.
  await bob.evaluate(() => {
    Math.random = () => 0.2;
    const set = window.setTimeout.bind(window);
    const waits: number[] = [];
    (window as unknown as { __waits: number[] }).__waits = waits;
    window.setTimeout = ((run: () => void, ms?: number) => { waits.push(ms ?? 0); return set(run, ms); }) as typeof window.setTimeout;
  });
  await expect(thread(bob).getByText('舊內容 ' + tag)).toBeVisible();
  own.open();
  await reconnect(link);
  await expect(thread(bob).getByText('新內容 ' + tag)).toBeVisible({ timeout: 25_000 });
  expect(reads.asked).toBe(4);
  const waits = await bob.evaluate(() => (window as unknown as { __waits: number[] }).__waits);
  expect(waits).toEqual(expect.arrayContaining([850, 1_700, 3_400]));

  const gaps = reads.at.slice(1, 4).map((time, index) => time - (reads.at[index] ?? 0));
  [1_000, 2_000, 4_000].forEach((planned, index) => {
    const gap = gaps[index] ?? 0;
    expect(gap, 'wait ' + String(index + 1)).toBeGreaterThanOrEqual(planned * 0.75 - 50);
    expect(gap, 'wait ' + String(index + 1)).toBeLessThanOrEqual(planned * 1.25 + 3_000);
  });
});

test('頻道（全部主題）：斷線前問的主題清單在重連後才回來：不畫上去，重連後那次讀不到時舊清單照舊，按「重新載入」才換成新的', async ({ browser }) => {
  test.slow(); // the three waits between the tries are 7 s
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '誤貼金鑰 sk-' + tag;
  const fresh = '新主題-' + tag;
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await post(alice, channel.id, topic, '後面的回覆 ' + tag);
  const list = '/api/channels/' + channel.id + '/topics';
  await go(bob, '#/channel/' + channel.id);
  await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible(slow));
  await expect(thread(bob).getByText('hunter2-' + tag)).toBeVisible(slow);
  await opened(bob);

  const old = await hold(bob, list);
  await post(alice, channel.id, fresh, '新主題的第一則 ' + tag);
  await old.inFlight;
  await inTopics(bob, list => expect(list.getByText(fresh)).toHaveCount(0));

  link.away = true;
  await remove(alice, secret.id);
  await missed(link, 'message.deleted', secret.id);
  await missedRename(link, secret.id);
  const state = { down: true };
  await failWhile(bob, list, () => state.down);
  await reconnect(link);
  await expect(thread(bob).locator(`li[data-id="${secret.id}"]`)).toContainText('已由管理員移除', slow);
  old.release();
  await acted(bob, old);
  await meanwhile(bob, expect(reloadLine(bob)).toBeVisible({ timeout: 25_000 }));
  // The answer that came late was left out: it is older than the reconnect, and it may have the old name.
  await inTopics(bob, list => expect(list.getByText(fresh)).toHaveCount(0));
  await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible());

  state.down = false;
  await reloadLine(bob).getByRole('button', { name: '重新載入' }).click();
  await inTopics(bob, list => expect(list.getByText(fresh)).toBeVisible(slow));
  await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toHaveCount(0));
  await expect(bob.locator('.error')).toHaveCount(0);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
});

test('頻道（全部主題）：主題改名後清單連試四次都讀不到：錯誤只有一行，有「重新載入」和「畫面可能不是最新」，清單讀得到之後這一行也跟著消失', async ({ browser }) => {
  test.slow(); // the three waits between the tries are 7 s
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '誤貼金鑰 sk-' + tag;
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await post(alice, channel.id, topic, '後面的回覆 ' + tag);
  const list = '/api/channels/' + channel.id + '/topics';
  await go(bob, '#/channel/' + channel.id);
  await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible(slow));
  await expect(thread(bob).getByText('hunter2-' + tag)).toBeVisible(slow);
  const state = { down: true };
  const lists = await failWhile(bob, list, () => state.down);

  // The removal renames the topic and sends the event that makes the view read the list again; that read fails.
  await remove(alice, secret.id);
  await meanwhile(bob, expect(reloadLine(bob)).toBeVisible({ timeout: 25_000 }));
  expect(lists.asked).toBeGreaterThanOrEqual(4);
  await expect(reloadLine(bob)).toContainText('畫面可能不是最新');
  await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible());
  // The view's own list reads failed with the same sentence: one line says it.
  await expect(bob.getByRole('alert').filter({ hasText: busySentence })).toHaveCount(1);
  await bob.screenshot({ path: test.info().outputPath('s6p-95d-topics-reload.png') });

  // The list can be read again: the next live read brings it, and nothing is left of the failure.
  state.down = false;
  await post(alice, channel.id, '別的主題 ' + tag, '之後的訊息 ' + tag);
  await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toHaveCount(0, slow));
  await inTopics(bob, list => expect(list.getByText('別的主題 ' + tag)).toBeVisible());
  await expect(reloadLine(bob)).toHaveCount(0);
  await expect(bob.locator('.error')).toHaveCount(0);
  await expect(bob.getByRole('alert')).toHaveCount(0);
});

test('頻道（全部主題）：主題改名後清單第一次讀不到，自己再試就讀到：不顯示錯誤，舊主題名從清單消失', async ({ browser }) => {
  const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '誤貼金鑰 sk-' + tag;
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  await post(alice, channel.id, topic, '後面的回覆 ' + tag);
  const list = '/api/channels/' + channel.id + '/topics';
  await go(bob, '#/channel/' + channel.id);
  await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toBeVisible(slow));
  await expect(thread(bob).getByText('hunter2-' + tag)).toBeVisible(slow);
  const until = { time: Number.POSITIVE_INFINITY };
  const lists = await failWhile(bob, list, () => Date.now() < until.time);
  until.time = Date.now() + 1_600;
  await remove(alice, secret.id);

  await inTopics(bob, list => expect(list.getByText('sk-' + tag)).toHaveCount(0, { timeout: 15_000 }));
  expect(lists.asked).toBeGreaterThanOrEqual(2);
  await expect(reloadLine(bob)).toHaveCount(0);
  await expect(bob.locator('.error')).toHaveCount(0);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
});

test('搜尋結果頁：主題改名後的重新搜尋連試四次都失敗：錯誤那一行有「重新載入」，按下去結果換成新的，錯誤消失', async ({ browser }) => {
  test.slow(); // the three waits between the tries are 7 s
  // `pair`: a rename in a channel of another test would start the four tries again.
  const { alice, bob } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const word = '年度回顧' + tag;
  const topic = '誤貼金鑰 sk-' + tag;
  const removed = await post(alice, channel.id, topic, `${word} 密碼是 hunter2-${tag}`);
  await post(alice, channel.id, topic, `${word} 同主題的回覆`);
  const results = bob.getByRole('list', { name: '搜尋結果' });
  await go(bob, searchHash(word));
  await expect(results.getByRole('listitem')).toHaveCount(2, slow);
  await expect(results).toContainText('sk-' + tag);
  const state = { down: true };
  const searches = await failWhile(bob, '/api/search/messages', () => state.down);

  await remove(alice, removed.id);
  await meanwhile(bob, expect(reloadLine(bob)).toBeVisible({ timeout: 25_000 }));
  expect(searches.asked).toBe(4);
  // The results were cleared when the topic was renamed: nothing old is on screen, so the line does not say it may be.
  await expect(reloadLine(bob)).not.toContainText('畫面可能不是最新');
  await expect(results).toHaveCount(0);
  await bob.screenshot({ path: test.info().outputPath('s6p-95d-search-rename-reload.png') });

  state.down = false;
  await reloadLine(bob).getByRole('button', { name: '重新載入' }).click();
  await expect(results.getByRole('listitem')).toHaveCount(1, slow);
  await expect(results).toContainText('同主題的回覆');
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
  await expect(bob.locator('.error')).toHaveCount(0);
  await expect(reloadLine(bob)).toHaveCount(0);
});

test('搜尋結果頁：重連後的重新搜尋還在重試時收到主題改名，那次重新搜尋也會重試，讀到之後沒有錯誤', async ({ browser }) => {
  test.slow(); // the waits between the tries add up
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const word = '季度回顧' + tag;
  const topic = '誤貼金鑰 sk-' + tag;
  const removed = await post(alice, channel.id, topic, `${word} 密碼是 hunter2-${tag}`);
  const kept = await post(alice, channel.id, topic, `${word} 舊片段 token-${tag}`);
  const results = bob.getByRole('list', { name: '搜尋結果' });
  await go(bob, searchHash(word));
  await expect(results.getByRole('listitem')).toHaveCount(2, slow);

  link.away = true;
  await edit(alice, kept.id, `${word} 新片段`);
  await missed(link, 'message.edited', kept.id);
  const searches = await failing(bob, '/api/search/messages', 3);
  await reconnect(link);
  await expect.poll(() => searches.asked, slow).toBeGreaterThanOrEqual(1);
  await remove(alice, removed.id);

  await meanwhile(bob, expect(results.getByRole('listitem')).toHaveCount(1, { timeout: 25_000 }));
  await expect(results).toContainText('新片段');
  expect(searches.asked).toBeGreaterThanOrEqual(4);
  await expect(bob.getByText('token-' + tag)).toHaveCount(0);
  await expect(bob.getByText('sk-' + tag)).toHaveCount(0);
  await expect(bob.getByText('hunter2-' + tag)).toHaveCount(0);
  await expect(bob.locator('.error')).toHaveCount(0);
  await expect(reloadLine(bob)).toHaveCount(0);
});

test('頻道（全部主題）：改名後清單的錯誤行還在時重連、訊息頁重讀也連試四次失敗，之後清單讀得到，錯誤行和「重新載入」留著', async ({ browser }) => {
  test.slow();
  const { alice, bob, link } = await pair(browser);
  const channel = await room(alice, bob);
  const tag = tagged();
  const topic = '誤貼金鑰 sk-' + tag;
  const secret = await post(alice, channel.id, topic, '密碼是 hunter2-' + tag);
  const other = await post(alice, channel.id, '別的 ' + tag, '舊內文 old-' + tag);
  await post(alice, channel.id, topic, '後面的回覆 ' + tag);
  await go(bob, '#/channel/' + channel.id);
  await expect(thread(bob).getByText('舊內文 old-' + tag)).toBeVisible(slow);
  await opened(bob);
  const listState = { down: true };
  await failWhile(bob, '/api/channels/' + channel.id + '/topics', () => listState.down);
  await remove(alice, secret.id);
  await meanwhile(bob, expect(reloadLine(bob)).toBeVisible({ timeout: 25_000 }));

  // Offline: another message is removed. Back online: the page cannot be read.
  link.away = true;
  await remove(alice, other.id);
  await missed(link, 'message.deleted', other.id);
  const pageState = { down: true };
  const pages = await failWhile(bob, '/api/channels/' + channel.id + '/messages', () => pageState.down);
  await reconnect(link);
  // The fourth failure has reached the page and the page has acted on it.
  await meanwhile(bob, expect.poll(() => pages.failed, { timeout: 25_000 }).toBeGreaterThanOrEqual(4));
  await acted(bob, { delivered: Promise.resolve() });
  await expect(reloadLine(bob)).toBeVisible();

  listState.down = false;
  await post(alice, channel.id, '之後 ' + tag, '之後的訊息 ' + tag);
  await inTopics(bob, list => expect(list.getByText('之後 ' + tag)).toBeVisible(slow));
  // The page is still the one from before the reconnect, with the removed text.
  await expect(thread(bob).getByText('舊內文 old-' + tag)).toBeVisible();
  await expect(reloadLine(bob)).toBeVisible({ timeout: 3_000 });
  // 「重新載入」 with the page readable again: the removed text goes, and the line with it.
  pageState.down = false;
  await reloadLine(bob).getByRole('button', { name: '重新載入' }).click();
  await expect(thread(bob).getByText('舊內文 old-' + tag)).toHaveCount(0, slow);
  await expect(reloadLine(bob)).toHaveCount(0);
});
