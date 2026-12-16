import { describe, expect, test } from 'vitest';

import {
  clearClicks, countClick, defaultPins, foldedKey, forgetNav, localPins, movePin, readClicks, readPins, savePins, sectionsOf, togglePin,
} from './nav-model.ts';

function memoryStore() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

describe('categories', () => {
  test('default order: 首頁、Agent、對話、工作; 排程、檔案 are under 更多', () => {
    expect(defaultPins).toEqual(['home', 'agents', 'chat', 'work']);
    expect(readPins(memoryStore())).toEqual(defaultPins);
  });

  test('schedules are their own category, skills sit under Agent, 我的幕僚 is in Agent and 對話', () => {
    expect(sectionsOf({ view: 'schedules' })).toEqual(['schedules']);
    expect(sectionsOf({ view: 'skills' })).toEqual(['agents']);
    expect(sectionsOf({ view: 'staff' })).toEqual(['agents', 'chat']);
    expect(sectionsOf({ view: 'decision', id: 'dec_1' })).toEqual(['work']);
    expect(sectionsOf({ view: 'work-items', list: 'claimable' })).toEqual(['work']);
    expect(sectionsOf({ view: 'kb-doc', id: 'doc_1' })).toEqual(['files']);
    expect(sectionsOf({ view: 'tables' })).toEqual(['tables']);
    expect(sectionsOf({ view: 'members' })).toEqual(['settings']);
    expect(sectionsOf({ view: 'search', query: '' })).toEqual(['chat']);
  });
});

describe('pins', () => {
  test('pinning adds to the end, unpinning removes, any category including 首頁 can be unpinned', () => {
    let pins = togglePin(defaultPins, 'home');
    expect(pins).not.toContain('home');
    pins = togglePin(pins, 'home');
    expect(pins.at(-1)).toBe('home');
  });

  test('moving one place up or down; never past either end', () => {
    expect(movePin(defaultPins, 'chat', -1).slice(0, 3)).toEqual(['home', 'chat', 'agents']);
    expect(movePin(defaultPins, 'home', -1)).toEqual(defaultPins);
    expect(movePin(defaultPins, 'work', 1)).toEqual(defaultPins);
  });

  test('six kept from before the change count as no choice; other old lists and six pinned afterwards stay', () => {
    const six = ['home', 'agents', 'chat', 'work', 'schedules', 'files'] as const;
    const store = memoryStore();
    store.setItem('br-nav-pins', JSON.stringify(six));
    expect(localPins(store)).toBeUndefined();
    expect(readPins(store)).toEqual(defaultPins);
    // The same six in another order, or any other list, was the person's own.
    store.setItem('br-nav-pins', JSON.stringify([...six].reverse()));
    expect(readPins(store)).toEqual([...six].reverse());
    store.setItem('br-nav-pins', JSON.stringify(six.slice(0, 5)));
    expect(readPins(store)).toEqual(six.slice(0, 5));
    // Pinned again today: kept.
    savePins(six, store);
    expect(readPins(store)).toEqual(six);
    forgetNav(store);
    expect([...store.data.keys()]).toEqual([]);
  });

  test('saved pins are read back; unknown or duplicate entries are dropped', () => {
    const store = memoryStore();
    savePins(['files', 'home'], store);
    expect(readPins(store)).toEqual(['files', 'home']);
    store.setItem('br-nav-pins-4', JSON.stringify(['files', 'files', 'usage', 'nope', 3]));
    expect(readPins(store)).toEqual(['files']);
    store.setItem('br-nav-pins-4', '{broken');
    expect(readPins(store)).toEqual(defaultPins);
    // Everything unpinned is allowed (「更多」 is always there).
    savePins([], store);
    expect(readPins(store)).toEqual([]);
  });
});

describe('click counts', () => {
  test('only counts per category are kept, and clearing removes them', () => {
    const store = memoryStore();
    countClick('agents', store);
    countClick('agents', store);
    countClick('schedules', store);
    expect(readClicks(store)).toEqual({ agents: 2, schedules: 1 });
    expect([...store.data.keys()]).toEqual(['br-nav-clicks']);
    expect(store.data.get('br-nav-clicks')).toBe('{"agents":2,"schedules":1}');
    clearClicks(store);
    expect(readClicks(store)).toEqual({});
  });

  test('forgetNav removes the pins, the counts and the folded Agent groups, nothing else', () => {
    const store = memoryStore();
    savePins(['files'], store);
    countClick('agents', store);
    store.setItem(foldedKey, '["ungrouped"]');
    store.setItem('other', 'kept');
    forgetNav(store);
    expect([...store.data.keys()]).toEqual(['other']);
    expect(readPins(store)).toEqual(defaultPins);
  });

  test('a tampered value is ignored', () => {
    const store = memoryStore();
    store.setItem('br-nav-clicks', JSON.stringify({ agents: -3, chat: 2.5, files: 4, evil: 9 }));
    expect(readClicks(store)).toEqual({ files: 4 });
  });
});
