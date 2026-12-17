import { useCallback, useEffect, useState } from 'react';
import { defaultPinned, sidebarApiPaths, sidebarPrefs } from '@brain-ripple/contracts/sidebar';
import type { NavCategory, SidebarPrefs } from '@brain-ripple/contracts/sidebar';

import { ApiFailure, request } from '../api.ts';
import type { Category, NavStore } from './nav-model.ts';
import {
  defaultPins, dropLocalPins, formerDefaultUntil, localPins, pinsToSave, railPins, readPins, samePins, savePins,
} from './nav-model.ts';

export interface SidebarApi {
  prefs(): Promise<SidebarPrefs>;
  /** Replaces the whole list (pinsToSave). `onlyIfUnsaved`: the one-time move; 409 when a list is already saved. */
  savePins(pinned: readonly Category[], onlyIfUnsaved?: boolean): Promise<SidebarPrefs>;
}

const messages = { 503: '系統忙碌，請稍後再試。' };

export const httpSidebarApi: SidebarApi = {
  prefs: async () => sidebarPrefs.parse(await request(sidebarApiPaths.prefs, undefined, 'GET', messages)),
  savePins: async (pinned, onlyIfUnsaved) => sidebarPrefs.parse(await request(sidebarApiPaths.prefs,
    { pinned: [...pinned] satisfies NavCategory[], ...(onlyIfUnsaved && { only_if_unsaved: true }) }, 'PUT', messages)),
};

/** FAKE server for the mock preview (VITE_CHAT_MOCK=1): one list per person, kept in this browser under its own key
 *  so it survives a reload like the real one. */
export function createMockSidebar(userId: string, store: NavStore = localStorage): SidebarApi {
  const key = 'br-mock-sidebar:' + userId;
  const read = (): SidebarPrefs => {
    try { return sidebarPrefs.parse(JSON.parse(store.getItem(key) ?? 'null')); } catch { return { pinned: [...defaultPinned], updated_at: null }; }
  };
  return {
    prefs: () => Promise.resolve(read()),
    savePins: (pinned, onlyIfUnsaved) => {
      if (onlyIfUnsaved && read().updated_at !== null) return Promise.reject(new ApiFailure(409));
      const saved = { pinned: [...pinned], updated_at: new Date().toISOString() };
      try { store.setItem(key, JSON.stringify(saved)); } catch { /* private mode: lasts for this page */ }
      return Promise.resolve(saved);
    },
  };
}

export interface SyncedPins {
  pins: Category[];
  /** 'local': the server could not be read or the move failed; changes go to this browser until a later sync. */
  source: 'server' | 'local';
  /** With 'server': whether the server already held a list of the person's own before this read (saved on another
   *  computer, or by an earlier move); false when this read's move put this browser's pins there, or nothing is saved. */
  hadSaved?: boolean;
}

function serverPins(prefs: SidebarPrefs): { pins: Category[]; own: boolean } {
  const own = prefs.updated_at === null ? undefined : railPins(prefs.pinned, Date.parse(prefs.updated_at) < formerDefaultUntil);
  return { pins: own ?? [...defaultPins], own: own !== undefined };
}

/** Reads the server's pins, doing the one-time move of this browser's pins first when the server has none. */
export async function syncPins(api: SidebarApi, store?: NavStore): Promise<SyncedPins> {
  const local = localPins(store);
  let server: SidebarPrefs;
  try { server = await api.prefs(); } catch { return { pins: readPins(store), source: 'local' }; }
  if (server.updated_at !== null || !local) {
    if (local) dropLocalPins(store);
    const { pins, own } = serverPins(server);
    return { pins, source: 'server', hadSaved: own };
  }
  try {
    const moved = await api.savePins(pinsToSave(local), true);
    dropLocalPins(store);
    return { pins: serverPins(moved).pins, source: 'server', hadSaved: false };
  } catch (problem) {
    if (!(problem instanceof ApiFailure && problem.status === 409)) return { pins: local, source: 'local' };
  }
  // Another computer moved its pins first: take those.
  try {
    const first = await api.prefs();
    dropLocalPins(store);
    const { pins, own } = serverPins(first);
    return { pins, source: 'server', hadSaved: own };
  } catch { return { pins: local, source: 'local' }; }
}

/** Sends saves one at a time, in the order they were made: two quick changes (pin, then move up) must not reach the
 *  server out of order, or the older list would win (last write wins on the server). A failed save does not stop the
 *  next one. */
export function pinSaver(api: SidebarApi) {
  let last: Promise<unknown> = Promise.resolve();
  return (pinned: readonly Category[]): Promise<SidebarPrefs> => {
    const list = pinsToSave(pinned);
    const saved = last.then(() => api.savePins(list), () => api.savePins(list));
    last = saved.catch(() => undefined);
    return saved;
  };
}

export const unsavedChange = '剛才的釘選變更沒有存到：已改用你存在伺服器上的順序，請再調整一次。';

export interface PinsState {
  pins: Category[];
  /** Why the last change was not saved (the server's last confirmed list is back). */
  problem: string | undefined;
}

export class PinsController {
  private state: PinsState;
  private source: SyncedPins['source'] = 'local';
  /** What the server last said it holds (a read or a save); undefined until it answers. */
  private confirmed: Category[] | undefined;
  /** Changes so far: a change made while a read or a save is on its way wins over that answer. */
  private changes = 0;
  /** Changes made while only this browser kept the pins: 'on-confirmed' when every one was made on a list the server had
   *  confirmed, 'unconfirmed' when one was made on a list the server never confirmed (the defaults before the first
   *  answer). The next read that reaches the server decides what happens to them (sync). */
  private unsent: false | 'on-confirmed' | 'unconfirmed' = false;
  private readonly save: ReturnType<typeof pinSaver>;

  constructor(private readonly api: SidebarApi, private readonly onState: (state: PinsState) => void,
    private readonly store?: NavStore) {
    this.state = { pins: readPins(store), problem: undefined };
    this.save = pinSaver(api);
  }

  get current() { return this.state; }

  private set(state: Partial<PinsState>) {
    this.state = { ...this.state, ...state };
    this.onState(this.state);
  }

  /** Reads the server (doing the one-time move first when it has nothing). */
  async sync() {
    const at = this.changes;
    const result = await syncPins(this.api, this.store);
    this.source = result.source;
    if (result.source === 'local') {
      // A failed read keeps what the server last confirmed on screen (not the defaults: a moved person has no copy here).
      if (this.changes === at && this.confirmed === undefined) this.set({ pins: result.pins });
      return;
    }
    this.confirmed = result.pins;
    const unsent = this.unsent;
    this.unsent = false;
    if (!unsent) {
      if (this.changes === at) this.set({ pins: result.pins });
      return;
    }
    dropLocalPins(this.store);
    if (!result.hadSaved || unsent === 'on-confirmed') {
      if (samePins(this.state.pins, result.pins)) return;
      await this.send(this.state.pins, this.changes);
      return;
    }
    this.set({ pins: result.pins, problem: unsavedChange });
  }

  change(next: Category[]) {
    this.changes += 1;
    this.set({ pins: next, problem: undefined });
    if (this.source === 'local') {
      if (this.unsent !== 'unconfirmed') this.unsent = this.confirmed ? 'on-confirmed' : 'unconfirmed';
      savePins(next, this.store);
      return Promise.resolve();
    }
    return this.send(next, this.changes);
  }

  private async send(next: Category[], at: number) {
    try {
      const saved = serverPins(await this.save(next)).pins;
      this.confirmed = saved;
      if (this.changes === at) this.set({ pins: saved });
    } catch (failure) {
      if (this.changes !== at) return;
      this.set({ pins: this.confirmed ?? next,
        problem: '釘選沒有存到：' + (failure instanceof Error ? failure.message : '請稍後再試。') });
    }
  }
}

/** The rail's pins for the screen (PinsController); reads again when the tab comes back to the front. */
export function usePins(api: SidebarApi) {
  const [state, setState] = useState<PinsState>(() => ({ pins: readPins(), problem: undefined }));
  const [controller] = useState(() => new PinsController(api, setState));
  useEffect(() => {
    void controller.sync();
    // Coming back to the tab fires both visibilitychange and focus: one read for both (members-views.tsx).
    let last = Date.now();
    const reread = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 1000) return;
      last = Date.now();
      void controller.sync();
    };
    window.addEventListener('focus', reread);
    document.addEventListener('visibilitychange', reread);
    return () => { window.removeEventListener('focus', reread); document.removeEventListener('visibilitychange', reread); };
  }, [controller]);
  const change = useCallback((next: Category[]) => { void controller.change(next); }, [controller]);
  return { pins: state.pins, change, problem: state.problem };
}
