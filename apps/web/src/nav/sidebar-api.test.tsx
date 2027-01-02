import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { SidebarPrefs } from '@brain-ripple/contracts/sidebar';

import { ApiFailure } from '../api.ts';
import type { GraphApi } from '../graph-api.ts';
import type { Category } from './nav-model.ts';
import { defaultPins, localPins } from './nav-model.ts';
import { MoreList, Rail } from './rail.tsx';
import { createMockSidebar, httpSidebarApi, PinsController, pinSaver, syncPins, unsavedChange } from './sidebar-api.ts';
import type { SidebarApi } from './sidebar-api.ts';
import { readWorkCount } from './use-work-count.ts';

afterEach(() => { vi.unstubAllGlobals(); });

function memoryStore(pins?: string[]) {
  const data = new Map<string, string>(pins ? [['br-nav-pins', JSON.stringify(pins)]] : []);
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

const saved = (pinned: SidebarPrefs['pinned']): SidebarPrefs => ({ pinned, updated_at: '2026-12-08T01:00:00Z' });
const unsaved: SidebarPrefs = { pinned: [...defaultPins], updated_at: null };

/** The rail: the fixed three, then `extra`. */
const railWith = (...extra: Category[]): Category[] => ['home', 'agents', 'chat', ...extra];

/** A server answering prefs() with `server` and savePins() with `save`. */
function fakeApi(server: SidebarPrefs | Error, save: (pinned: readonly string[], only?: boolean) => Promise<SidebarPrefs>) {
  return {
    prefs: vi.fn(() => server instanceof Error ? Promise.reject(server) : Promise.resolve(server)),
    savePins: vi.fn(save),
  } satisfies SidebarApi;
}
const neverSave = () => Promise.reject(new Error('must not save'));

describe('the one-time move of this browser\'s pins', () => {
  test('the server already has a list: it wins, this browser\'s pins are dropped and never uploaded', async () => {
    const store = memoryStore(['chat', 'work']);
    const api = fakeApi(saved(['files']), neverSave);
    expect(await syncPins(api, store)).toEqual({ pins: railWith('files'), source: 'server', hadSaved: true });
    expect(api.savePins).not.toHaveBeenCalled();
    expect(localPins(store)).toBeUndefined();
  });

  test('nothing saved yet: what was pinned is uploaded once with only_if_unsaved, then this browser\'s copy goes', async () => {
    const store = memoryStore(['files', 'chat', 'work']);
    const api = fakeApi(unsaved, (pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    expect(await syncPins(api, store)).toEqual({ pins: railWith('files', 'work'), source: 'server', hadSaved: false });
    expect(api.savePins).toHaveBeenCalledExactlyOnceWith(['files', 'work'], true);
    expect(store.data.has('br-nav-pins')).toBe(false);
  });

  test('409 (another computer moved first): its list is taken, not replaced; this browser\'s copy goes', async () => {
    const store = memoryStore(['schedules']);
    const api = fakeApi(unsaved, () => Promise.reject(new ApiFailure(409)));
    api.prefs.mockResolvedValueOnce(unsaved).mockResolvedValueOnce(saved(['work', 'home']));
    expect(await syncPins(api, store)).toEqual({ pins: railWith('work'), source: 'server', hadSaved: true });
    expect(api.savePins).toHaveBeenCalledOnce();
    expect(localPins(store)).toBeUndefined();
  });

  test('the upload fails: this browser keeps and uses its pins, no error; the next sync moves them', async () => {
    const store = memoryStore(['chat', 'files']);
    const failing = fakeApi(unsaved, () => Promise.reject(new ApiFailure(503)));
    expect(await syncPins(failing, store)).toEqual({ pins: railWith('files'), source: 'local' });
    expect(localPins(store)).toEqual(railWith('files'));
    // A network error, then the server not answering at all: the same.
    const offline = fakeApi(unsaved, () => Promise.reject(new TypeError('Failed to fetch')));
    expect(await syncPins(offline, store)).toEqual({ pins: railWith('files'), source: 'local' });
    expect(await syncPins(fakeApi(new TypeError('Failed to fetch'), neverSave), store)).toEqual({ pins: railWith('files'), source: 'local' });
    expect(localPins(store)).toEqual(railWith('files'));

    const back = fakeApi(unsaved, (pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    expect(await syncPins(back, store)).toEqual({ pins: railWith('files'), source: 'server', hadSaved: false });
    expect(localPins(store)).toBeUndefined();
  });

  test('a 409 whose second read fails keeps this browser\'s pins for the next try', async () => {
    const store = memoryStore(['files']);
    const api = fakeApi(unsaved, () => Promise.reject(new ApiFailure(409)));
    api.prefs.mockResolvedValueOnce(unsaved).mockRejectedValueOnce(new ApiFailure(503));
    expect(await syncPins(api, store)).toEqual({ pins: railWith('files'), source: 'local' });
    expect(localPins(store)).toEqual(railWith('files'));
  });

  test('nothing here and nothing saved: the defaults, nothing uploaded; an empty saved list is the person\'s own', async () => {
    const api = fakeApi(unsaved, neverSave);
    expect(await syncPins(api, memoryStore())).toEqual({ pins: defaultPins, source: 'server', hadSaved: false });
    expect(api.savePins).not.toHaveBeenCalled();
    expect(await syncPins(fakeApi(saved([]), neverSave), memoryStore())).toEqual({ pins: defaultPins, source: 'server', hadSaved: true });
  });

  test('two computers signing in for the first time at once: the later one takes the first one\'s list', async () => {
    const server = memoryStore();
    const first = memoryStore(['files', 'chat']);
    const second = memoryStore(['work']);
    const [a, b] = await Promise.all([syncPins(createMockSidebar('usr_a', server), first), syncPins(createMockSidebar('usr_a', server), second)]);
    expect(a).toEqual({ pins: railWith('files'), source: 'server', hadSaved: false });
    expect(b).toEqual({ pins: railWith('files'), source: 'server', hadSaved: true });
    expect(await createMockSidebar('usr_a', server).prefs()).toMatchObject({ pinned: ['files'] });
    expect([localPins(first), localPins(second)]).toEqual([undefined, undefined]);
  });
});

test('two quick changes reach the server in order, even when the first answer is slow; a failure does not stop the next', async () => {
  const stored: string[][] = [];
  let releaseFirst = () => { /* set below */ };
  const firstAnswered = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const api = fakeApi(unsaved, async (pinned) => {
    if (stored.length === 0 && pinned.length === 2) await firstAnswered;
    stored.push([...pinned]);
    if (pinned.includes('work')) throw new ApiFailure(503);
    return saved([...pinned] as SidebarPrefs['pinned']);
  });
  const save = pinSaver(api);
  const first = save(['files', 'schedules']);
  const second = save(['schedules', 'files']);
  await Promise.resolve();
  expect(api.savePins).toHaveBeenCalledOnce();
  releaseFirst();
  await Promise.all([first, second]);
  expect(stored).toEqual([['files', 'schedules'], ['schedules', 'files']]);
  await expect(save(['work'])).rejects.toMatchObject({ status: 503 });
  expect((await save(['schedules'])).pinned).toEqual(['schedules']);
  // The fixed ones are never part of what is saved.
  expect((await save(railWith('files'))).pinned).toEqual(['files']);
});

describe('the screen\'s pins (PinsController)', () => {
  const busy = () => new ApiFailure(503, { 503: '系統忙碌，請稍後再試。' });
  /** A promise and the function that settles it. */
  function later<T>() {
    let settle: (value: T) => void = () => undefined;
    const promise = new Promise<T>((resolve) => { settle = resolve; });
    return { promise, settle };
  }

  /** A server that keeps what is saved, with a first read the test answers by hand. */
  function holdingServer(stored: SidebarPrefs) {
    const server = { prefs: stored };
    const first = later<SidebarPrefs>();
    const api = fakeApi(stored, (pinned) => {
      server.prefs = saved([...pinned] as SidebarPrefs['pinned']);
      return Promise.resolve(server.prefs);
    });
    api.prefs.mockImplementationOnce(() => first.promise).mockImplementation(() => Promise.resolve(server.prefs));
    return { api, server, answerFirst: () => { first.settle(server.prefs); } };
  }

  test('review M-3: a change on the defaults before the first answer does not replace the saved list; the person is told', async () => {
    const { api, server, answerFirst } = holdingServer(saved(['files', 'work']));
    const store = memoryStore();
    const pins = new PinsController(api, () => undefined, store);
    expect(pins.current.pins).toEqual(defaultPins);
    const reading = pins.sync();
    await pins.change(railWith('schedules'));
    answerFirst();
    await reading;
    expect(api.savePins).not.toHaveBeenCalled();
    expect(server.prefs.pinned).toEqual(['files', 'work']);
    expect(pins.current).toEqual({ pins: railWith('files', 'work'), problem: unsavedChange });
    expect(localPins(store)).toBeUndefined();
    await pins.change(railWith('work'));
    expect(server.prefs.pinned).toEqual(['work']);
    expect(pins.current).toEqual({ pins: railWith('work'), problem: undefined });
  });

  test('review M-3: after a failed first read, a change on the defaults does not replace the saved list either', async () => {
    const api = fakeApi(new TypeError('Failed to fetch'), neverSave);
    const store = memoryStore();
    const pins = new PinsController(api, () => undefined, store);
    await pins.sync();
    await pins.change(railWith('schedules'));
    api.prefs.mockResolvedValue(saved(['files', 'work']));
    await pins.sync();
    expect(api.savePins).not.toHaveBeenCalled();
    expect(pins.current).toEqual({ pins: railWith('files', 'work'), problem: unsavedChange });
    expect(localPins(store)).toBeUndefined();
  });

  test('review M-1: a change on this browser\'s own pins before they move up is sent with them, not dropped', async () => {
    const { api, server, answerFirst } = holdingServer(unsaved);
    const store = memoryStore(['files']);
    const pins = new PinsController(api, () => undefined, store);
    const reading = pins.sync();
    await pins.change(railWith('files', 'work'));
    answerFirst();
    await reading;
    expect(server.prefs.pinned).toEqual(['files', 'work']);
    expect(pins.current).toEqual({ pins: railWith('files', 'work'), problem: undefined });
    expect(localPins(store)).toBeUndefined();
  });

  test('review M-1: a change on the confirmed list while a later read fails is sent when the server answers again', async () => {
    const api = fakeApi(saved(['files', 'work']), (pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    const store = memoryStore();
    const pins = new PinsController(api, () => undefined, store);
    await pins.sync();
    api.prefs.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await pins.sync();
    expect(pins.current.pins).toEqual(railWith('files', 'work'));
    await pins.change(railWith('work'));
    expect(api.savePins).not.toHaveBeenCalled();
    await pins.sync();
    expect(api.savePins).toHaveBeenCalledExactlyOnceWith(['work']);
    expect(pins.current).toEqual({ pins: railWith('work'), problem: undefined });
    expect(localPins(store)).toBeUndefined();
  });

  test('a change while a later read is on its way is saved once, not again when the read comes back', async () => {
    const api = fakeApi(saved(['files']), (pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    const pins = new PinsController(api, () => undefined, memoryStore());
    await pins.sync();
    const reread = later<SidebarPrefs>();
    api.prefs.mockImplementationOnce(() => reread.promise);
    const reading = pins.sync();
    await pins.change(railWith('work'));
    reread.settle(saved(['files']));
    await reading;
    expect(api.savePins).toHaveBeenCalledOnce();
    expect(pins.current.pins).toEqual(railWith('work'));
  });

  test('review M-2: two refused saves in a row bring back what the server last confirmed, not the first change', async () => {
    const api = fakeApi(saved(['schedules']), () => Promise.reject(busy()));
    const pins = new PinsController(api, () => undefined, memoryStore());
    await pins.sync();
    await Promise.all([pins.change(railWith('schedules', 'files')), pins.change(railWith('schedules', 'files', 'work'))]);
    expect(pins.current).toEqual({ pins: railWith('schedules'), problem: '釘選沒有存到：系統忙碌，請稍後再試。' });

    // One saved, the next refused: back to the one the server took.
    api.savePins.mockImplementationOnce((pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    await Promise.all([pins.change(railWith('files')), pins.change(railWith('files', 'work'))]);
    expect(pins.current).toEqual({ pins: railWith('files'), problem: '釘選沒有存到：系統忙碌，請稍後再試。' });
    // The next change clears the message.
    api.savePins.mockImplementation((pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    await pins.change(railWith('work'));
    expect(pins.current).toEqual({ pins: railWith('work'), problem: undefined });
  });

  test('while the server cannot be reached, changes stay in this browser and move up later', async () => {
    const store = memoryStore(['files']);
    const api = fakeApi(new TypeError('Failed to fetch'), neverSave);
    const pins = new PinsController(api, () => undefined, store);
    await pins.sync();
    await pins.change(railWith('files', 'work'));
    expect(localPins(store)).toEqual(railWith('files', 'work'));
    expect(api.savePins).not.toHaveBeenCalled();
    api.prefs.mockResolvedValue(unsaved);
    api.savePins.mockImplementation((pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    await pins.sync();
    expect(api.savePins).toHaveBeenCalledWith(['files', 'work'], true);
    expect(pins.current.pins).toEqual(railWith('files', 'work'));
    expect(localPins(store)).toBeUndefined();
  });

  test('工作 pinned on the defaults is saved as the one pinned category and is still there after the next read', async () => {
    const server = memoryStore();
    const pins = new PinsController(createMockSidebar('usr_a', server), () => undefined, memoryStore());
    await pins.sync();
    expect(pins.current.pins).toEqual(defaultPins);
    await pins.change(railWith('work'));
    expect((await createMockSidebar('usr_a', server).prefs()).pinned).toEqual(['work']);
    await pins.sync();
    expect(pins.current).toEqual({ pins: railWith('work'), problem: undefined });
    // Unpinned again: nothing pinned is saved as an empty list, and stays that way.
    await pins.change(railWith());
    expect((await createMockSidebar('usr_a', server).prefs()).pinned).toEqual([]);
    expect(await syncPins(createMockSidebar('usr_a', server), memoryStore(['files'])))
      .toEqual({ pins: defaultPins, source: 'server', hadSaved: true });
  });
});

test('httpSidebarApi uses the path; only the move sends only_if_unsaved; 503 says 系統忙碌', async () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const answer = saved(['files']);
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : init.body });
    return Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
  }));
  expect(await httpSidebarApi.prefs()).toEqual(answer);
  await httpSidebarApi.savePins(['files']);
  await httpSidebarApi.savePins(['files', 'chat'], true);
  expect(calls.map(call => [call.method, call.url, call.body])).toEqual([
    ['GET', '/api/me/sidebar', undefined],
    ['PUT', '/api/me/sidebar', { pinned: ['files'] }],
    ['PUT', '/api/me/sidebar', { pinned: ['files', 'chat'], only_if_unsaved: true }],
  ]);
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 503 }))));
  await expect(httpSidebarApi.savePins(['files'])).rejects.toThrow('系統忙碌，請稍後再試。');
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 409 }))));
  await expect(httpSidebarApi.savePins(['files'], true)).rejects.toMatchObject({ status: 409 });
});

describe('lists that used to be the default', () => {
  const four: SidebarPrefs['pinned'] = ['home', 'agents', 'chat', 'work'];
  const six: SidebarPrefs['pinned'] = [...four, 'schedules', 'files'];
  const before = (pinned: SidebarPrefs['pinned']): SidebarPrefs => ({ pinned, updated_at: '2026-12-09T15:59:59Z' });
  const after = (pinned: SidebarPrefs['pinned']): SidebarPrefs => ({ pinned, updated_at: '2026-12-09T16:00:00Z' });
  const untouched = { pins: defaultPins, source: 'server', hadSaved: false };

  test('the four on the server, whenever they were saved, and the six saved before the change: today\'s default, nothing written back', async () => {
    for (const prefs of [before(four), after(four), before(six)]) {
      const api = fakeApi(prefs, neverSave);
      expect(await syncPins(api, memoryStore())).toEqual(untouched);
      expect(api.savePins).not.toHaveBeenCalled();
    }
  });

  test('the six saved after the change, or any other list: what was pinned stays, in its order', async () => {
    const own = async (prefs: SidebarPrefs) => syncPins(fakeApi(prefs, neverSave), memoryStore());
    expect(await own(after(six))).toEqual({ pins: railWith('work', 'schedules', 'files'), source: 'server', hadSaved: true });
    expect(await own(before(['files', 'chat', 'schedules']))).toEqual({ pins: railWith('files', 'schedules'), source: 'server', hadSaved: true });
    expect(await own(before(['work', 'home']))).toEqual({ pins: railWith('work'), source: 'server', hadSaved: true });
  });

  test('updated_at null: the default, whatever list the API answers; this browser\'s old defaults are not uploaded', async () => {
    for (const pinned of [six, four]) {
      const api = fakeApi({ pinned, updated_at: null }, neverSave);
      expect(await syncPins(api, memoryStore(pinned))).toEqual(untouched);
      expect(api.savePins).not.toHaveBeenCalled();
    }
  });

  test('another computer moved an old default first (409): the default', async () => {
    for (const first of [before(six), after(four)]) {
      const api = fakeApi(unsaved, () => Promise.reject(new ApiFailure(409)));
      api.prefs.mockResolvedValueOnce(unsaved).mockResolvedValueOnce(first);
      expect(await syncPins(api, memoryStore(['files']))).toEqual(untouched);
    }
  });
});

describe('「更多」', () => {
  const list = (props: Partial<Parameters<typeof MoreList>[0]> = {}) => renderToStaticMarkup(<MoreList pins={defaultPins} section="home"
    view="home" counts={{}} onOpen={vi.fn()} onPage={vi.fn()} onPins={vi.fn()} onJump={vi.fn()} {...props} />);
  const names = (html: string) => [...html.matchAll(/<span class="label">([^<]+)<\/span>/g)].map(match => match[1]);

  test('says the pins travel, and why a change was not saved', () => {
    expect(list()).toContain('換瀏覽器或電腦也會帶過去');
    expect(list()).not.toContain('role="alert"');
    expect(list({ problem: '釘選沒有存到：系統忙碌，請稍後再試。' }))
      .toContain('<p class="error" role="alert">釘選沒有存到：系統忙碌，請稍後再試。</p>');
  });

  test('lists what is not fixed, the pinned ones first; 技能庫 and 決策紀錄 have no pin', () => {
    expect(names(list())).toEqual(['排程', '知識庫', '資料表', '技能庫', '決策紀錄']);
    const html = list({ pins: railWith('files', 'schedules') });
    expect(names(html)).toEqual(['知識庫', '排程', '資料表', '技能庫', '決策紀錄']);
    expect([...html.matchAll(/aria-label="((?:已釘選|釘選到左側)：[^"]+)"/g)].map(match => match[1]))
      .toEqual(['已釘選：知識庫，再按一次拿掉', '已釘選：排程，再按一次拿掉', '釘選到左側：資料表']);
  });

  test('工作 is on the home page: it has a row only for who pinned it, so that it can be unpinned', () => {
    expect(list()).not.toContain('工作');
    const html = list({ pins: railWith('files', 'work') });
    expect(names(html)).toEqual(['知識庫', '工作', '排程', '資料表', '技能庫', '決策紀錄']);
    expect(html).toContain('aria-label="已釘選：工作，再按一次拿掉"');
  });

  test('the pin buttons say in words whether a row is pinned', () => {
    const html = list({ pins: railWith('files') });
    const buttons = [...html.matchAll(/<button type="button" class="pin" aria-pressed="(true|false)" aria-label="([^"]+)">(.*?)<\/button>/g)]
      .map(([, pressed, name, content]) => [pressed, name, content?.replace(/<svg.*<\/svg>/, '')]);
    expect(buttons).toEqual([
      ['true', '已釘選：知識庫，再按一次拿掉', '已釘選'],
      ['false', '釘選到左側：排程', '釘選'],
      ['false', '釘選到左側：資料表', '釘選'],
    ]);
  });

  test('each row is described by the note under its name, pinned or not', () => {
    for (const pins of [defaultPins, railWith('files', 'schedules'), railWith('work')]) {
      const work = pins.includes('work');
      const rows = [...list({ pins }).matchAll(/aria-describedby="([^"]+)".*?<span class="label">([^<]+)<\/span>.*?id="([^"]+)" aria-hidden="true">([^<]+)</g)];
      expect(rows.every(([, described, , id]) => described === id)).toBe(true);
      expect(new Set(rows.map(row => row[3])).size).toBe(work ? 6 : 5);
      const notes = new Map<string | undefined, string | undefined>([
        ['排程', '時間到自動做的事'], ['知識庫', '公司的文件和知識'], ['資料表', '一起填、一起查的表格'],
        ['技能庫', 'Agent 會的做法'], ['決策紀錄', '做過的決定和原因'],
      ]);
      if (work) notes.set('工作', '我負責、可領、等待中');
      expect(new Map(rows.map(row => [row[2], row[4]]))).toEqual(notes);
    }
  });

  test('explains the pin button under the list', () => {
    expect(list()).toContain('<p class="muted nav-note">按「釘選」就固定在左欄，再按一次拿掉。手機上，釘選的排在這頁最上面。'
      + '只有你看得到這個安排，換瀏覽器或電腦也會帶過去。</p>');
  });

  test('marks the page on screen once, also when it belongs to a category in the list', () => {
    const current = (html: string) => [...html.matchAll(/aria-current="page".*?<span class="label">([^<]+)</g)].map(match => match[1]);
    expect(current(list({ pins: railWith('work'), section: 'work', view: 'work-items' }))).toEqual(['工作']);
    expect(current(list({ section: 'work', view: 'decision' }))).toEqual(['決策紀錄']);
    expect(current(list({ section: 'agents', view: 'skills' }))).toEqual(['技能庫']);
  });
});

describe('the rail\'s counts', () => {
  const rail = (pins: Category[], counts: Partial<Record<Category, number>> = { chat: 2, work: 5 }) => renderToStaticMarkup(
    <Rail pins={pins} section="home" moreOpen={false} counts={counts} running={0} quotaOut={false} userName="Alice" signingOut={false}
      stop={null} onCategory={vi.fn()} onHome={vi.fn()} onMore={vi.fn()} onSettings={vi.fn()} onRunStatus={vi.fn()} onShortcuts={vi.fn()}
      onSignOut={vi.fn()} />);
  const more = (html: string) => html.slice(html.indexOf('更多'), html.indexOf('rail-bottom'));

  test('工作 not pinned: 「更多」 has no row for it, so it has no count of it either', () => {
    const html = rail(railWith());
    expect(html).not.toContain('（5 件）');
    expect(html).toContain('（2 件）');
  });

  test('not pinned: the count of 排程 is on 「更多」, once', () => {
    const html = rail(railWith(), { schedules: 4, work: 5 });
    expect(more(html).match(/（4 件）/g)).toHaveLength(1);
    expect(html.match(/（4 件）/g)).toHaveLength(1);
  });

  test('工作 pinned: its count is on 工作; 「更多」 shows it only on a phone, where the pinned ones are not on the bar', () => {
    const html = rail(railWith('work'));
    expect(html.slice(0, html.indexOf('更多'))).toContain('（5 件）');
    expect(more(html).match(/only-phone/g)).toHaveLength(1);
    expect(more(html)).not.toContain('only-wide');
  });
});

describe('the count on 工作', () => {
  test('asks for my unfinished work items only and takes the total; a failed read gives no number', async () => {
    const graph = vi.fn<GraphApi>(() => Promise.resolve({ items: [], total: 7, next_after: null }));
    expect(await readWorkCount(graph)).toBe(7);
    expect(graph).toHaveBeenCalledExactlyOnceWith({ type: 'work_item', status: 'unfinished', mine: true, limit: 1 });
    expect(await readWorkCount(() => Promise.reject(new ApiFailure(503)))).toBeUndefined();
  });
});
