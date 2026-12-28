import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { defaultTierLabels, invitationRecord } from '@brain-ripple/contracts/members';
import type { TierSettings } from '@brain-ripple/contracts/members';

import { mayChangeMember, tierChoices } from './members-api.ts';
import type { MemberDetail, MembersApi } from './members-api.ts';
import { departmentsOf, firstPeople, lateText, memberLine, PeopleAccessPage, PeopleGroup, peopleGroups, TierDialog, tierEffect, tierMeans } from './people-access.tsx';
import { openPage } from './test-page.ts';

const nothing = () => { /* Rendering only. */ };
const person = (name: string, tier: MemberDetail['tier'], extra: Partial<MemberDetail> = {}): MemberDetail => ({ id: 'usr_' + name.toLowerCase(),
  name, image: null, tier, joined_at: '2026-12-01T04:00:00Z', is_admin: false, email: name.toLowerCase() + '@mail.test', departments: [], ...extra });
const design = { id: 'ou_design', name: '設計部' };
const sales = { id: 'ou_sales', name: '業務部' };
const all = { query: '', tier: undefined, department: undefined };
const waiting = (email: string, tier: 'outer' | 'guest') => invitationRecord.parse({ id: 'inv_' + tier, tenant_id: 'tnt_belltech', email,
  tier, channel_ids: [], status: 'pending', inviter_id: 'usr_alice', expires_at: '2026-12-22T00:00:00Z', created_at: '2026-12-15T00:00:00Z' });

const dora = person('Dora', 'outer');
const bob = person('Bob', 'inner');
const erin = person('Erin', 'core');
const alice = person('Alice', 'core', { is_admin: true });
const gus = person('Gus', 'guest');
const everyone = [dora, bob, erin, gus, alice];
const invited = [waiting('kim@example.test', 'outer'), waiting('lee@example.test', 'guest')];
const names = (people: readonly MemberDetail[]) => people.map(member => member.name);

test('three groups: the admin first, then core members, the others as the server sent them; outside people apart', () => {
  const groups = peopleGroups(everyone, invited, all);
  expect(names(groups.company)).toEqual(['Alice', 'Erin', 'Dora', 'Bob']);
  expect(names(groups.outside)).toEqual(['Gus']);
  expect(groups.waiting).toEqual(invited);
});

test('the search reads names and emails in any case, invited ones too; the tier filter narrows every group', () => {
  const searched = peopleGroups(everyone, invited, { ...all, query: ' KIM ' });
  expect([names(searched.company), names(searched.outside), searched.waiting.map(item => item.email)]).toEqual([[], [], ['kim@example.test']]);
  expect(names(peopleGroups(everyone, invited, { ...all, query: 'bO' }).company)).toEqual(['Bob']);
  expect(names(peopleGroups(everyone, invited, { ...all, query: 'DORA@mail' }).company)).toEqual(['Dora']);
  const guests = peopleGroups(everyone, invited, { ...all, tier: 'guest' });
  expect([names(guests.company), names(guests.outside), guests.waiting.map(item => item.email)]).toEqual([[], ['Gus'], ['lee@example.test']]);
  expect(names(peopleGroups(everyone, invited, { ...all, query: 'bob', tier: 'guest' }).company)).toEqual([]);
});

test('the department filter keeps the people in that department and no invitation; departments are listed once, by name', () => {
  const people = [person('Ann', 'outer', { departments: [sales, design] }), person('Ben', 'inner', { departments: [design] }), dora,
    person('Guy', 'guest', { departments: [sales] })];
  const inSales = peopleGroups(people, invited, { ...all, department: sales.id });
  expect([names(inSales.company), names(inSales.outside), inSales.waiting]).toEqual([['Ann'], ['Guy'], []]);
  expect(names(peopleGroups(people, invited, { ...all, query: 'b', department: design.id }).company)).toEqual(['Ben']);
  expect(departmentsOf(people).map(unit => unit.id).sort()).toEqual([design.id, sales.id]);
  expect(departmentsOf(everyone)).toEqual([]);
});

test('the line under a name: departments, channels only for a guest and never as if they were all, the email only in a search', () => {
  const room = { id: 'chn_out', name: '對外' };
  expect(memberLine(person('Ann', 'outer', { departments: [sales, design], channels: [room] }), false)).toMatch(/^業務部、設計部 · [^·]* 加入$/);
  const guest = person('Guy', 'guest', { channels: [room, { id: 'chn_two', name: '合作' }] });
  expect(memberLine(guest, false)).toMatch(/^可以進：# 對外、# 合作 · [^·]* 加入$/);
  expect(memberLine(guest, true)).toContain(' · guy@mail.test · ');
  expect(memberLine(person('Guy', 'guest', { channels: [] }), false)).toContain('沒有加入你看得到的頻道');
  expect(memberLine(gus, false)).not.toContain('頻道');
});

test('nobody changes themselves or the admin, and only the admin changes a core member or makes one', () => {
  expect(everyone.filter(member => mayChangeMember(member, alice.id, true)).map(member => member.name)).toEqual(['Dora', 'Bob', 'Erin', 'Gus']);
  expect(everyone.filter(member => mayChangeMember(member, erin.id, false)).map(member => member.name)).toEqual(['Dora', 'Bob', 'Gus']);
  expect(tierChoices(bob, true, undefined)).toEqual(['core', 'inner', 'outer', 'guest']);
  expect(tierChoices(bob, false, undefined)).toEqual(['inner', 'outer', 'guest']);
});

test('what a change does: down leaves channels and lowers the data, up joins nothing; core changes are told to every core member', () => {
  const down = tierEffect(bob, 'guest', undefined);
  expect(down).toContain('Bob 會退出等級較高的頻道');
  expect(down).toContain('最高只看得到「公開」資料');
  expect(down).not.toContain('會通知');
  const up = tierEffect(dora, 'inner', undefined);
  expect(up).toBe(`改成${defaultTierLabels.inner}後，Dora 最高看得到「機密」資料，不會自動加入頻道。`);
  expect(tierEffect(dora, 'core', undefined)).toContain(`立即生效，會通知當事人和全體${defaultTierLabels.core}。`);
  expect(tierEffect(erin, 'inner', undefined)).toContain(`立即生效，會通知當事人和全體${defaultTierLabels.core}。`);
});

const dialog = (member: MemberDetail, isAdmin: boolean, error = '') => renderToStaticMarkup(<TierDialog member={member} isAdmin={isAdmin}
  adminName="Alice" settings={undefined} busy={false} error={error} onSave={nothing} onRemove={nothing} onClose={nothing} />);

test('the dialog says what each tier sees and starts with nothing to confirm', () => {
  const html = dialog(bob, true);
  for (const tier of ['core', 'inner', 'outer', 'guest'] as const) expect(html).toContain(tierMeans(tier, undefined));
  expect(html).toContain('bob@mail.test');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>還沒有變更</);
  expect(html).not.toContain('只有主要管理員');
  expect(dialog(bob, true, '系統忙碌')).toMatch(/role="alert">系統忙碌</);
});

test('someone who is not the admin sees the core tier but cannot pick it, and reads who can', () => {
  const html = dialog(bob, false);
  expect(html).toMatch(/<input[^>]*disabled=""[^>]*value="core"|<input[^>]*value="core"[^>]*disabled=""/);
  expect(html).toContain(`只有主要管理員（Alice）能調整${defaultTierLabels.core}`);
  expect(html).not.toMatch(/<input[^>]*disabled=""[^>]*value="guest"|<input[^>]*value="guest"[^>]*disabled=""/);
});

const group = (people: readonly MemberDetail[], filtered = false) => renderToStaticMarkup(<PeopleGroup id="company" title="公司的人" note=""
  people={people} me={erin.id} isAdmin={false} settings={undefined} filtered={filtered} searching={false} onEdit={nothing} />);

test('a group: no button for yourself or the admin, nothing at all when it is empty', () => {
  const html = group([alice, erin, bob]);
  expect(html).toContain('公司的人 3');
  expect(html).toContain('（你）');
  expect(html).not.toContain('@mail.test');
  expect(html.match(/aria-haspopup="dialog"/g)?.length).toBe(1);
  expect(html).toContain(`aria-label="Bob 的身分：${defaultTierLabels.inner}"`);
  expect(group([])).toBe('');
});

test('a long group starts short and says how many are left; a search shows everyone it found', () => {
  const many = Array.from({ length: firstPeople + 3 }, (_, index) => person('P' + String(index), 'outer'));
  expect(group(many).match(/data-member=/g)?.length).toBe(firstPeople);
  expect(group(many)).toContain('還有 3 人');
  expect(group(many, true).match(/data-member=/g)?.length).toBe(firstPeople + 3);
  expect(group(many, true)).not.toContain('全部顯示');
});

test('late permission changes: how many, since when and what to do; nothing is said when none is late', () => {
  expect(lateText({ count: 0, since: null })).toBeUndefined();
  const text = lateText({ count: 3, since: new Date(2026, 11, 21, 14, 5).toISOString() });
  expect(text).toContain('有 3 筆權限變更還沒生效');
  expect(text).toMatch(/最早的一筆從 12\/21\s.*2:05 等到現在/);
  expect(text).toContain('系統會一直重試');
  expect(text).toContain('請找負責主機的人');
});

test('without the permission to manage tiers the page shows no one and asks the server for nothing', () => {
  const members = vi.fn();
  const api = { members, details: members, invitations: members, tierChanges: members } as unknown as MembersApi;
  const page = (manage: boolean) => renderToStaticMarkup(<PeopleAccessPage api={api} me="usr_bob" settings={undefined} channels={[]}
    onInvite={nothing} onTab={nothing} onSettings={nothing} onOrgUnits={nothing} onAudit={nothing} onStale={nothing}
    permissions={{ create_channel: true, manage_team_agents: false, manage_tiers: manage, approve_high_risk: true, invite: ['outer', 'guest'] }} />);
  expect(page(false)).toContain('找不到這個頁面，或你沒有權限。');
  expect(page(false)).not.toContain('搜尋');
  expect(page(true)).toContain('搜尋姓名或 Email');
  expect(members).not.toHaveBeenCalled();
});

/** The page while the server has not said what this person may do; `admin` is the workspace admin. */
async function openWithoutPermissions(me: string, admin: string | null) {
  // React looks for a page when it loads, so it is loaded after openPage.
  vi.resetModules();
  const page = openPage('#/people');
  const { createRoot } = await import('react-dom/client');
  const { PeopleAccessPage: Page } = await import('./people-access.tsx');
  const lateChanges = vi.fn(() => Promise.resolve({ count: 3, since: '2026-12-21T06:05:00Z' }));
  const lists = vi.fn(() => new Promise<never>(nothing));
  const api = { lateChanges, members: lists, details: lists, invitations: lists, tierChanges: lists } as unknown as MembersApi;
  const root = createRoot(page.root);
  const show = (settings: TierSettings | undefined) => {
    root.render(<Page api={api} me={me} settings={settings} permissions={undefined} channels={[]} onInvite={nothing} onTab={nothing}
      onSettings={nothing} onOrgUnits={nothing} onAudit={nothing} onStale={nothing} />);
  };
  return { page, lateChanges, lists, close: () => { root.unmount(); },
    showWithoutSettings: () => { show(undefined); },
    showWithSettings: () => { show({ tier_labels: defaultTierLabels, hidden_tiers: [], admin_user_id: admin }); } };
}

test('while the permission service does not answer, the admin is told on the loading page what waits for it', async () => {
  const { page, lateChanges, lists, showWithoutSettings, showWithSettings, close } = await openWithoutPermissions('usr_alice', 'usr_alice');
  try {
    // Who the admin is comes with the settings; before that nothing is asked.
    showWithoutSettings();
    await vi.waitFor(() => { expect(page.shown()).toContain('載入中…'); });
    expect(lateChanges).not.toHaveBeenCalled();
    showWithSettings();
    await vi.waitFor(() => { expect(page.shown()).toContain('有 3 筆權限變更還沒生效'); });
    expect(page.shown()).toContain('載入中…');
    // No list is asked for before the permissions are known.
    expect(lists).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

test('while the permission service does not answer, someone who is not the admin only sees that the page loads', async () => {
  for (const admin of ['usr_alice', null]) {
    const { page, lateChanges, showWithSettings, close } = await openWithoutPermissions('usr_erin', admin);
    try {
      showWithSettings();
      await vi.waitFor(() => { expect(page.shown()).toContain('載入中…'); });
      // What the page would ask for when it opens, and again when the person comes back to it.
      page.comeBack();
      await new Promise(resolve => { setTimeout(resolve, 20); });
      expect(lateChanges).not.toHaveBeenCalled();
      expect(page.shown()).not.toContain('還沒生效');
    } finally {
      close();
    }
  }
});
