import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { Bridge } from './agents-api.ts';
import { liveBridges } from './agents-views.tsx';
import { BridgeStatusList } from './home.tsx';

const time = '2026-12-04T01:00:00.000Z';
const bridge = (id: string, extra: Partial<Bridge> = {}): Bridge => ({
  id, owner_id: 'usr_alice', device_name: `電腦 ${id}`, online: false, accounts: [], last_seen_at: null, created_at: time, revoked_at: null, ...extra,
});
const render = (bridges: readonly Bridge[] | undefined) => renderToStaticMarkup(<BridgeStatusList bridges={bridges} onNavigate={vi.fn()} />);
const emptyText = '還沒有連上的 Brain Bridge';

test('only revoked Bridges: no row, no 離線, and the empty state with 到設定配對 shows', () => {
  const html = render([bridge('old', { revoked_at: time }), bridge('older', { revoked_at: time, online: true })]);
  expect(html).not.toContain('電腦 old');
  expect(html).not.toContain('電腦 older');
  expect(html).not.toContain('離線');
  expect(html).not.toContain('在線');
  expect(html).toContain(emptyText);
  expect(html).toContain('到設定配對');
});

test('revoked and live Bridges mixed: only the live ones are listed, and there is no empty state', () => {
  const html = render([bridge('a', { revoked_at: time }), bridge('b'), bridge('c', { online: true, accounts: [{ engine: 'claude', account: 'personal', models: ['m'] }] })]);
  expect(html).not.toContain('電腦 a');
  expect(html).toContain('電腦 b');
  expect(html).toContain('離線');
  expect(html).toContain('電腦 c');
  expect(html).toContain('在線 · 1 個 AI 帳號');
  expect(html).not.toContain(emptyText);
  expect(html).not.toContain('已撤銷');
});

test('no Bridge at all still shows the empty state; still loading shows the loading line only', () => {
  expect(render([])).toContain(emptyText);
  const loading = render(undefined);
  expect(loading).toContain('正在讀取 Brain Bridge…');
  expect(loading).not.toContain(emptyText);
});

test('liveBridges keeps the API order and does not change its input', () => {
  const list = [bridge('a', { revoked_at: time }), bridge('b'), bridge('c')];
  expect(liveBridges(list).map(item => item.id)).toEqual(['b', 'c']);
  expect(list.map(item => item.id)).toEqual(['a', 'b', 'c']);
});
