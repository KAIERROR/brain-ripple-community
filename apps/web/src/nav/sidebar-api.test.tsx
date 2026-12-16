import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { SidebarPrefs } from '@brain-ripple/contracts/sidebar';

import { ApiFailure } from '../api.ts';
import { cleanPins, defaultPins, localPins } from './nav-model.ts';
import { MoreList } from './rail.tsx';
import { createMockSidebar, httpSidebarApi, PinsController, pinSaver, syncPins, unsavedChange } from './sidebar-api.ts';
import type { SidebarApi } from './sidebar-api.ts';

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
    const store = memoryStore(['chat', 'files']);
    const api = fakeApi(saved(['files']), neverSave);
    expect(await syncPins(api, store)).toEqual({ pins: ['files'], source: 'server', hadSaved: true });
    expect(api.savePins).not.toHaveBeenCalled();
    expect(localPins(store)).toBeUndefined();
  });

  test('nothing saved yet: uploaded once with only_if_unsaved, then this browser\'s copy goes', async () => {
    const store = memoryStore(['chat', 'files']);
    const api = fakeApi(unsaved, (pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    expect(await syncPins(api, store)).toEqual({ pins: ['chat', 'files'], source: 'server', hadSaved: false });
    expect(api.savePins).toHaveBeenCalledExactlyOnceWith(['chat', 'files'], true);
    expect(store.data.has('br-nav-pins')).toBe(false);
  });

  test('409 (another computer moved first): its list is taken, not replaced; this browser\'s copy goes', async () => {
    const store = memoryStore(['chat']);
    const api = fakeApi(unsaved, () => Promise.reject(new ApiFailure(409)));
    api.prefs.mockResolvedValueOnce(unsaved).mockResolvedValueOnce(saved(['work', 'home']));
    expect(await syncPins(api, store)).toEqual({ pins: ['work', 'home'], source: 'server', hadSaved: true });
    expect(api.savePins).toHaveBeenCalledOnce();
    expect(localPins(store)).toBeUndefined();
  });

  test('the upload fails: this browser keeps and uses its pins, no error; the next sync moves them', async () => {
    const store = memoryStore(['chat', 'files']);
    const failing = fakeApi(unsaved, () => Promise.reject(new ApiFailure(503)));
    expect(await syncPins(failing, store)).toEqual({ pins: ['chat', 'files'], source: 'local' });
    expect(localPins(store)).toEqual(['chat', 'files']);
    // A network error, then the server not answering at all: the same.
    const offline = fakeApi(unsaved, () => Promise.reject(new TypeError('Failed to fetch')));
    expect(await syncPins(offline, store)).toEqual({ pins: ['chat', 'files'], source: 'local' });
    expect(await syncPins(fakeApi(new TypeError('Failed to fetch'), neverSave), store)).toEqual({ pins: ['chat', 'files'], source: 'local' });
    expect(localPins(store)).toEqual(['chat', 'files']);

    const back = fakeApi(unsaved, (pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    expect(await syncPins(back, store)).toEqual({ pins: ['chat', 'files'], source: 'server', hadSaved: false });
    expect(localPins(store)).toBeUndefined();
  });

  test('a 409 whose second read fails keeps this browser\'s pins for the next try', async () => {
    const store = memoryStore(['chat']);
    const api = fakeApi(unsaved, () => Promise.reject(new ApiFailure(409)));
    api.prefs.mockResolvedValueOnce(unsaved).mockRejectedValueOnce(new ApiFailure(503));
    expect(await syncPins(api, store)).toEqual({ pins: ['chat'], source: 'local' });
    expect(localPins(store)).toEqual(['chat']);
  });

  test('nothing here and nothing saved: the defaults, nothing uploaded', async () => {
    const api = fakeApi(unsaved, neverSave);
    expect(await syncPins(api, memoryStore())).toEqual({ pins: defaultPins, source: 'server', hadSaved: false });
    expect(api.savePins).not.toHaveBeenCalled();
    // An empty saved list stays empty (everything under 「更多」); unknown names are dropped.
    expect(await syncPins(fakeApi(saved([]), neverSave), memoryStore())).toEqual({ pins: [], source: 'server', hadSaved: true });
    expect(cleanPins(['usage', 'files', 'nope', 'files', 3])).toEqual(['files']);
  });

  test('two computers signing in for the first time at once: the later one takes the first one\'s list', async () => {
    const server = memoryStore();
    const first = memoryStore(['files', 'chat']);
    const second = memoryStore(['work']);
    const [a, b] = await Promise.all([syncPins(createMockSidebar('usr_a', server), first), syncPins(createMockSidebar('usr_a', server), second)]);
    expect(a).toEqual({ pins: ['files', 'chat'], source: 'server', hadSaved: false });
    expect(b).toEqual({ pins: ['files', 'chat'], source: 'server', hadSaved: true });
    expect(await createMockSidebar('usr_a', server).prefs()).toMatchObject({ pinned: ['files', 'chat'] });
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
  expect((await save(['home'])).pinned).toEqual(['home']);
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
    await pins.change(defaultPins.filter((key) => key !== 'home'));
    answerFirst();
    await reading;
    expect(api.savePins).not.toHaveBeenCalled();
    expect(server.prefs.pinned).toEqual(['files', 'work']);
    expect(pins.current).toEqual({ pins: ['files', 'work'], problem: unsavedChange });
    expect(localPins(store)).toBeUndefined();
    await pins.change(['work']);
    expect(server.prefs.pinned).toEqual(['work']);
    expect(pins.current).toEqual({ pins: ['work'], problem: undefined });
  });

  test('review M-3: after a failed first read, a change on the defaults does not replace the saved list either', async () => {
    const api = fakeApi(new TypeError('Failed to fetch'), neverSave);
    const store = memoryStore();
    const pins = new PinsController(api, () => undefined, store);
    await pins.sync();
    await pins.change(defaultPins.filter((key) => key !== 'home'));
    api.prefs.mockResolvedValue(saved(['files', 'work']));
    await pins.sync();
    expect(api.savePins).not.toHaveBeenCalled();
    expect(pins.current).toEqual({ pins: ['files', 'work'], problem: unsavedChange });
    expect(localPins(store)).toBeUndefined();
  });

  test('review M-1: a change on this browser\'s own pins before they move up is sent with them, not dropped', async () => {
    const { api, server, answerFirst } = holdingServer(unsaved);
    const store = memoryStore(['files']);
    const pins = new PinsController(api, () => undefined, store);
    const reading = pins.sync();
    await pins.change(['files', 'chat']);
    answerFirst();
    await reading;
    expect(server.prefs.pinned).toEqual(['files', 'chat']);
    expect(pins.current).toEqual({ pins: ['files', 'chat'], problem: undefined });
    expect(localPins(store)).toBeUndefined();
  });

  test('review M-1: a change on the confirmed list while a later read fails is sent when the server answers again', async () => {
    const api = fakeApi(saved(['files', 'work']), (pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    const store = memoryStore();
    const pins = new PinsController(api, () => undefined, store);
    await pins.sync();
    api.prefs.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await pins.sync();
    expect(pins.current.pins).toEqual(['files', 'work']);
    await pins.change(['work']);
    expect(api.savePins).not.toHaveBeenCalled();
    await pins.sync();
    expect(api.savePins).toHaveBeenCalledExactlyOnceWith(['work']);
    expect(pins.current).toEqual({ pins: ['work'], problem: undefined });
    expect(localPins(store)).toBeUndefined();
  });

  test('a change while a later read is on its way is saved once, not again when the read comes back', async () => {
    const api = fakeApi(saved(['files']), (pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    const pins = new PinsController(api, () => undefined, memoryStore());
    await pins.sync();
    const reread = later<SidebarPrefs>();
    api.prefs.mockImplementationOnce(() => reread.promise);
    const reading = pins.sync();
    await pins.change(['chat']);
    reread.settle(saved(['files']));
    await reading;
    expect(api.savePins).toHaveBeenCalledOnce();
    expect(pins.current.pins).toEqual(['chat']);
  });

  test('review M-2: two refused saves in a row bring back what the server last confirmed, not the first change', async () => {
    const api = fakeApi(saved(['home']), () => Promise.reject(busy()));
    const pins = new PinsController(api, () => undefined, memoryStore());
    await pins.sync();
    await Promise.all([pins.change(['home', 'chat']), pins.change(['home', 'chat', 'work'])]);
    expect(pins.current).toEqual({ pins: ['home'], problem: '釘選沒有存到：系統忙碌，請稍後再試。' });

    // One saved, the next refused: back to the one the server took.
    api.savePins.mockImplementationOnce((pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    await Promise.all([pins.change(['files']), pins.change(['files', 'chat'])]);
    expect(pins.current).toEqual({ pins: ['files'], problem: '釘選沒有存到：系統忙碌，請稍後再試。' });
    // The next change clears the message.
    api.savePins.mockImplementation((pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    await pins.change(['chat']);
    expect(pins.current).toEqual({ pins: ['chat'], problem: undefined });
  });

  test('while the server cannot be reached, changes stay in this browser and move up later', async () => {
    const store = memoryStore(['files']);
    const api = fakeApi(new TypeError('Failed to fetch'), neverSave);
    const pins = new PinsController(api, () => undefined, store);
    await pins.sync();
    await pins.change(['files', 'chat']);
    expect(localPins(store)).toEqual(['files', 'chat']);
    expect(api.savePins).not.toHaveBeenCalled();
    api.prefs.mockResolvedValue(unsaved);
    api.savePins.mockImplementation((pinned) => Promise.resolve(saved([...pinned] as SidebarPrefs['pinned'])));
    await pins.sync();
    expect(api.savePins).toHaveBeenCalledWith(['files', 'chat'], true);
    expect(pins.current.pins).toEqual(['files', 'chat']);
    expect(localPins(store)).toBeUndefined();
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

describe('the six that used to be the default', () => {
  const six: SidebarPrefs['pinned'] = ['home', 'agents', 'chat', 'work', 'schedules', 'files'];
  const before: SidebarPrefs = { pinned: six, updated_at: '2026-12-09T15:59:59Z' };
  const after: SidebarPrefs = { pinned: six, updated_at: '2026-12-09T16:00:00Z' };

  test('saved on the server before the change: today\'s four, and nothing is written back', async () => {
    const api = fakeApi(before, neverSave);
    expect(await syncPins(api, memoryStore())).toEqual({ pins: defaultPins, source: 'server', hadSaved: false });
    expect(api.savePins).not.toHaveBeenCalled();
  });

  test('saved after the change, or another list saved before it: kept as it is', async () => {
    expect(await syncPins(fakeApi(after, neverSave), memoryStore())).toEqual({ pins: six, source: 'server', hadSaved: true });
    expect(await syncPins(fakeApi(saved(['files', 'chat']), neverSave), memoryStore()))
      .toEqual({ pins: ['files', 'chat'], source: 'server', hadSaved: true });
  });

  test('nothing saved (the API still answers six), or this browser\'s old copy of the six: four, nothing uploaded', async () => {
    const api = fakeApi({ pinned: six, updated_at: null }, neverSave);
    expect(await syncPins(api, memoryStore(six))).toEqual({ pins: defaultPins, source: 'server', hadSaved: false });
    expect(api.savePins).not.toHaveBeenCalled();
  });

  test('another computer moved the old six first (409): four', async () => {
    const api = fakeApi(unsaved, () => Promise.reject(new ApiFailure(409)));
    api.prefs.mockResolvedValueOnce(unsaved).mockResolvedValueOnce(before);
    expect(await syncPins(api, memoryStore(['chat']))).toEqual({ pins: defaultPins, source: 'server', hadSaved: false });
  });
});

test('「更多」 says the pins travel, and why a change was not saved', () => {
  const props = { pins: defaultPins, section: 'home' as const, onOpen: vi.fn(), onPins: vi.fn() };
  expect(renderToStaticMarkup(<MoreList {...props} />)).toContain('換瀏覽器或電腦也會帶過去');
  expect(renderToStaticMarkup(<MoreList {...props} />)).not.toContain('role="alert"');
  expect(renderToStaticMarkup(<MoreList {...props} problem="釘選沒有存到：系統忙碌，請稍後再試。" />))
    .toContain('<p class="error" role="alert">釘選沒有存到：系統忙碌，請稍後再試。</p>');
});
