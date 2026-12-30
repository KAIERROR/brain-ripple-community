import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { Bridge } from './agents-api.ts';
import { liveBridges } from './agents-views.tsx';
import { BridgeHint } from './home-board.tsx';

// As in the App; what a browser shows is in no-computer.test.tsx.
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));

const time = '2026-12-04T01:00:00.000Z';
const bridge = (id: string, extra: Partial<Bridge> = {}): Bridge => ({
  id, owner_id: 'usr_alice', device_name: `電腦 ${id}`, online: false, accounts: [], last_seen_at: null, created_at: time, revoked_at: null, ...extra,
});
const render = (bridges: readonly Bridge[] | undefined) => renderToStaticMarkup(<BridgeHint bridges={bridges} />);
const emptyText = '還沒有連線的電腦';
const noAiText = '沒有可用的 AI';
const accounts: Bridge['accounts'] = [{ engine: 'claude', account: 'personal', models: ['m'] }];

test('no Bridge, or only revoked ones: work waits, and the way to pairing is there', () => {
  for (const list of [[], [bridge('old', { revoked_at: time }), bridge('older', { revoked_at: time, online: true, accounts })]]) {
    const html = render(list);
    expect(html).toContain(emptyText);
    expect(html).toContain('href="#/settings"');
    expect(html).toContain('到設定連接這台電腦');
  }
});

test('online without any AI says so; one AI anywhere online, or a Bridge that is only off, says nothing', () => {
  expect(render([bridge('a', { online: true })])).toContain(noAiText);
  expect(render([bridge('a', { online: true }), bridge('b', { online: true, accounts })])).toBe('');
  // Off: the waiting work's own card says that the computer is offline.
  expect(render([bridge('a')])).toBe('');
  // The revoked one's account does not count.
  expect(render([bridge('a', { online: true }), bridge('old', { revoked_at: time, online: true, accounts })])).toContain(noAiText);
});

test('not read yet, or not readable: no hint', () => {
  expect(render(undefined)).toBe('');
});

test('liveBridges keeps the API order and does not change its input', () => {
  const list = [bridge('a', { revoked_at: time }), bridge('b'), bridge('c')];
  expect(liveBridges(list).map(item => item.id)).toEqual(['b', 'c']);
  expect(list.map(item => item.id)).toEqual(['a', 'b', 'c']);
});
