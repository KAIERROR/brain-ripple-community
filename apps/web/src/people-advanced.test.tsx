import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { defaultTierLabels, tierChangeRecord } from '@brain-ripple/contracts/members';

import type { MembersApi, MemberWithTier, TierChange } from './members-api.ts';
import { TierTable } from './members-views.tsx';
import { PeopleAccessPage } from './people-access.tsx';
import { AdminHandover, PeopleAdvanced, waitingChanges } from './people-advanced.tsx';
import { movedAddress, parseRoute, routeHash } from './route.ts';

const nothing = () => { /* Rendering only. */ };
const person = (id: string, tier: MemberWithTier['tier'], extra: Partial<MemberWithTier> = {}): MemberWithTier =>
  ({ id, name: id.toUpperCase(), image: null, tier, joined_at: '2026-12-01T00:00:00Z', ...extra });
const change = (extra: Partial<TierChange> = {}): TierChange => tierChangeRecord.parse({
  id: 'tch_1', kind: 'promote', subject: 'agent', target_id: 'agt_pm', target_name: '產品經理', from_tier: 'outer',
  to_tier: 'inner', requested_by: 'usr_b', requested_by_name: 'B', status: 'pending_confirmation',
  created_at: '2026-12-05T00:00:00Z', expires_at: '2026-12-12T00:00:00Z', ...extra,
});
const handover = (me: string, members: MemberWithTier[]) => renderToStaticMarkup(<AdminHandover members={members} me={me}
  settings={undefined} busy={false} error="" onPeople={nothing} onHandOver={nothing} />);

test('交接主要管理員: the primary admin picks another core member; anyone else reads who may; alone, the way to 人員', () => {
  const team = [person('a', 'core', { is_admin: true }), person('b', 'core'), person('c', 'inner'), person('d', 'outer')];
  const mine = handover('a', team);
  expect(mine).toContain('交接主要管理員');
  expect(mine).toContain(`現在是你（A）。交接後你仍是${defaultTierLabels.core}，但不能再升降${defaultTierLabels.core}。`);
  expect(mine).toContain(`接手的人（只列${defaultTierLabels.core}）`);
  expect(mine).toContain(`<option value="" selected="">選擇${defaultTierLabels.core}</option><option value="b">B</option></select>`);
  expect(mine).toContain('交給他…');

  const other = handover('b', team);
  expect(other).toContain('主要管理員是A。只有A能交接。');
  expect(other).not.toContain('<select');
  expect(other).not.toContain('交給他');

  const alone = handover('a', [person('a', 'core', { is_admin: true }), person('c', 'inner')]);
  expect(alone).toContain(`目前沒有其他${defaultTierLabels.core}可以接手。先到`);
  expect(alone).toContain('「人員」</button>');
  expect(alone).not.toContain('<select');
});

test('the number on 「進階」 counts only the changes still waiting for a confirmation', () => {
  expect(waitingChanges(undefined)).toBe(0);
  expect(waitingChanges([change(), change({ id: 'tch_2', status: 'confirmed' }), change({ id: 'tch_3', status: 'withdrawn' })])).toBe(1);
});

test('the old #/members opens 人員與權限; #/people/advanced is the 進階 tab and back', () => {
  expect(parseRoute('#/members')).toEqual({ view: 'people' });
  expect(movedAddress('#/members')).toBe(true);
  expect(movedAddress('#/people')).toBe(false);
  expect(movedAddress('#/members-list')).toBe(false);
  expect(parseRoute('#/people/advanced')).toEqual({ view: 'people', tab: 'advanced' });
  expect(parseRoute('#/people/other')).toEqual({ view: 'people' });
  expect(routeHash({ view: 'people', tab: 'advanced' })).toBe('#/people/advanced');
  expect(routeHash({ view: 'people' })).toBe('#/people');
});

test('the tier table: every column on a wide screen; on a narrow one only the picked tier, 外圈 first', () => {
  const html = renderToStaticMarkup(<TierTable settings={undefined} />);
  expect(html).toContain(`<option value="outer" selected="">${defaultTierLabels.outer}</option>`);
  expect(html).toContain(`<th scope="col">${defaultTierLabels.outer}</th>`);
  expect(html).toContain(`<th class="tier-other" scope="col">${defaultTierLabels.inner}</th>`);
  expect(html.match(/<td>/g)?.length).toBe(10);
  // With 外圈 hidden, the outermost tier still shown is picked.
  const hidden = renderToStaticMarkup(<TierTable settings={{ tier_labels: { core: '核心圈', inner: '內圈', outer: '外圈', guest: '更外圈' },
    hidden_tiers: ['outer'], admin_user_id: 'a' }} />);
  expect(hidden).toContain('<th scope="col">更外圈</th>');
  expect(hidden).not.toContain('>外圈<');
});

test('進階 in the order of the design; the changes only when one waits', () => {
  const api = {} as unknown as MembersApi;
  const advanced = (changes: TierChange[]) => renderToStaticMarkup(<PeopleAdvanced api={api} me="a" settings={undefined}
    changes={changes} changesProblem="" onChanges={nothing} onSettings={nothing} onPeople={nothing} onOrgUnits={nothing} onAudit={nothing} onStale={nothing} />);
  const none = advanced([change({ status: 'confirmed' })]);
  expect(none).not.toContain('公司 Agent 變更確認');
  const one = advanced([change()]);
  const order = ['公司 Agent 變更確認', '每種身分能做什麼', '只能看，不能在這裡改', '身分名稱與隱藏', '部門與專案'].map(text => one.indexOf(text));
  expect(order.every(index => index >= 0)).toBe(true);
  expect([...order].sort((x, y) => x - y)).toEqual(order);
  expect(one).toContain('aria-label="打開部門與專案"');
});

test('the way to 稽核紀錄 is there for the primary admin only', () => {
  const advanced = (admin?: string) => renderToStaticMarkup(<PeopleAdvanced api={{} as unknown as MembersApi} me="a" changes={[]} changesProblem=""
    settings={admin === undefined ? undefined : { tier_labels: defaultTierLabels, hidden_tiers: [], admin_user_id: admin }}
    onChanges={nothing} onSettings={nothing} onPeople={nothing} onOrgUnits={nothing} onAudit={nothing} onStale={nothing} />);
  expect(advanced('a')).toContain('aria-label="打開稽核紀錄"');
  expect(advanced('b')).not.toContain('稽核紀錄');
  expect(advanced()).not.toContain('稽核紀錄');
});

test('the tabs: 人員 and 進階 on both; the search only on 人員; 進階 reads nothing before it is on screen', () => {
  const read = vi.fn();
  const api = { members: read, details: read, invitations: read, tierChanges: read } as unknown as MembersApi;
  const page = (tab: 'people' | 'advanced') => renderToStaticMarkup(<PeopleAccessPage api={api} me="a" settings={undefined} channels={[]}
    tab={tab} onTab={nothing} onInvite={nothing} onSettings={nothing} onOrgUnits={nothing} onAudit={nothing} onStale={nothing}
    permissions={{ create_channel: true, manage_team_agents: true, manage_tiers: true, approve_high_risk: true, invite: ['outer'] }} />);
  const people = page('people');
  expect(people).toContain('<button type="button" class="people-tab" aria-current="page">人員</button>');
  expect(people).toContain('搜尋姓名或 Email');
  expect(people).toContain('＋ 邀請同事');
  const advanced = page('advanced');
  expect(advanced).toContain('<button type="button" class="people-tab" aria-current="page">進階</button>');
  expect(advanced).toContain('每種身分能做什麼');
  expect(advanced).not.toContain('搜尋姓名或 Email');
  expect(advanced).not.toContain('＋ 邀請同事');
  expect(read).not.toHaveBeenCalled();
});
