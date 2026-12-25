import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import type { Channel } from '@brain-ripple/contracts/chat';

import { Sidebar } from './sidebar.tsx';
import type { SidebarProps } from './sidebar.tsx';

const time = '2026-12-11T00:00:00.000Z';
const nothing = () => { /* Rendering only. */ };
const channel = (id: string, name: string, extra: Partial<Channel> = {}): Channel => ({
  id, tenant_id: 'tnt_bell', name, description: '', visibility: 'private', data_level: 'internal', unit: null, archived: false,
  created_by: 'usr_alice', created_at: time, updated_at: time, my_role: 'member', member_count: 3, ...extra,
});
const general = channel('chn_general', '產品', { visibility: 'public' });
const project = channel('chn_site', '官網改版', { unit: { id: 'ou_site', kind: 'project' } });
const closed = channel('chn_launch', '年底發表會', { unit: { id: 'ou_launch', kind: 'project' }, archived: true });
const department = channel('chn_sales', '業務部', { unit: { id: 'ou_sales', kind: 'department' } });
const ready = (items: readonly unknown[] = []): SidebarProps['units'] => ({ status: 'ready', items, retry: nothing });

function sidebar(overrides: Partial<SidebarProps> = {}) {
  return renderToStaticMarkup(<Sidebar route={{ view: 'home' }} section="chat" me="usr_alice" channels={[]} dms={[]}
    members={new Map()} unread={new Map()} companyAgents={[]} onNavigate={nothing} {...overrides} />);
}
const order = (html: string, ...labels: string[]) => labels.map(label => html.indexOf(label));

test('unit channels are in the one channel list; archived ones at the very end, folded, grey, 已封存', () => {
  const html = sidebar({ channels: [closed, general, department, project], units: ready([{}]) });
  const rows = order(html, 'title="# 產品"', 'title="# 業務部"', 'title="# 官網改版"', '>私訊<', 'title="# 年底發表會"');
  expect(rows[0]).toBeGreaterThan(-1);
  expect(rows).toEqual([...rows].sort((a, b) => a - b));
  expect(html).toMatch(/<details class="archived-channels" data-section="archived-channels"><summary>已封存的頻道（1）<\/summary><div class="archived"><button[^>]*title="# 年底發表會"[\s\S]*?已封存<\/small>/);
  // Open while one of them is the page shown.
  expect(sidebar({ channels: [closed, general], route: { view: 'channel', id: closed.id } }))
    .toContain('<details class="archived-channels" data-section="archived-channels" open="">');
  for (const gone of ['>專案<', '>部門<', '一般頻道', '全部部門與專案']) expect(html).not.toContain(gone);
  // Each group folds on its own.
  expect(html.match(/class="group-toggle" aria-expanded="true"/g)?.length).toBe(2);
  // An archived ordinary channel and one I am not in are not listed.
  const hidden = sidebar({ channels: [{ ...general, archived: true }, { ...project, my_role: null }] });
  expect(hidden).not.toContain('產品');
  expect(hidden).not.toContain('官網改版');
});

const settings = (overrides: Partial<SidebarProps> = {}) => sidebar({ section: 'settings', ...overrides });

test('設定 › 進階: 部門與專案; core sees 建立部門／建立專案, inner only 建立專案, outer with no unit nothing', () => {
  const core = settings({ channels: [project], units: ready([{}]), canCreateDepartment: true, canCreateProject: true });
  const [advanced, all, first, second] = order(core, '>進階<', '全部部門與專案', '＋建立專案', '＋建立部門');
  expect(advanced).toBeGreaterThan(-1);
  expect(advanced).toBeLessThan(all ?? 0);
  expect(all).toBeLessThan(first ?? 0);
  expect(first).toBeLessThan(second ?? 0);
  const inner = settings({ units: ready(), canCreateProject: true });
  expect(inner).toContain('＋建立專案');
  expect(inner).not.toContain('＋建立部門');
  expect(inner).not.toContain('全部部門與專案');
  expect(settings({ channels: [general], units: ready() })).not.toContain('進階');
  // Someone who may create nothing still reaches the units they are in.
  expect(settings({ channels: [department], units: ready() })).toContain('全部部門與專案');
});

test('設定 › 進階: 載入失敗，重試; 訊息 keeps listing the channels', () => {
  const units: SidebarProps['units'] = { status: 'error', items: [], retry: nothing };
  expect(settings({ units })).toMatch(/role="alert">部門與專案載入失敗，[\s\S]*>重試</);
  const html = sidebar({ channels: [general, project], units });
  expect(html).toContain('# 官網改版');
  expect(html).toContain('# 產品');
  expect(html).not.toContain('載入失敗');
});

test('「Agent」 has its own search box and no 搜尋訊息 box; every other column keeps 搜尋訊息', () => {
  const agents = sidebar({ section: 'agents' });
  expect(agents).not.toContain('搜尋訊息');
  expect(agents.match(/type="search"/g)).toHaveLength(1);
  for (const section of ['chat', 'work', 'schedules', 'files', 'settings'] as const) {
    const html = sidebar({ section });
    expect(html, section).toContain('<input type="search" aria-label="搜尋訊息"');
    expect(html.match(/type="search"/g), section).toHaveLength(1);
  }
});

test('the home page has no column: no 搜尋訊息 box, no company name, no list of its columns', () => {
  expect(sidebar({ section: 'home' })).toBe('');
});

test('the search page is shown beside 「Agent」 when the search started there, beside 訊息 otherwise', () => {
  const route = { view: 'search', query: 'q=%E9%A0%90%E7%AE%97' } as const;
  expect(sidebar({ route, section: 'agents' })).toContain('data-shown="agents"');
  expect(sidebar({ route, section: 'chat' })).toContain('data-shown="chat"');
});

test('可領取的工作項 is listed only for who the server lets claim work; the other work pages stay', () => {
  const others = ['我負責的工作項', '我在等的', '決策紀錄', '工作圖檢視'];
  const allowed = sidebar({ section: 'work', canClaimWork: true });
  expect(allowed).toContain('>可領取的工作項<');
  for (const [name, html] of [['refused', sidebar({ section: 'work', canClaimWork: false })], ['not yet known', sidebar({ section: 'work' })]] as const) {
    expect(html, name).not.toContain('可領取的工作項');
    for (const page of others) expect(html, name + ' ' + page).toContain('>' + page + '<');
  }
});
