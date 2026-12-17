import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import type { Channel } from '@brain-ripple/contracts/chat';
import type { OrgUnitDetail } from '@brain-ripple/contracts/org-units';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { ApiFailure } from './api.ts';
import { createMockOrgUnits } from './mock-org-units.ts';
import { OrgUnitCreate } from './org-unit-create.tsx';
import { httpOrgUnitsApi, sortUnits, unitNotFound, unitRights } from './org-units-api.ts';
import { OrgUnitList, UnitMissing, UnitView } from './org-units.tsx';
import type { UnitsState } from './org-units.tsx';
import { parseRoute, routeHash } from './route.ts';
import type { Route } from './route.ts';
import { Sidebar } from './sidebar.tsx';
import type { SidebarProps } from './sidebar.tsx';

afterEach(() => { vi.unstubAllGlobals(); });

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

test('routes: the list, a unit page and the create form round-trip through the hash', () => {
  const routes: Route[] = [{ view: 'org-units' }, { view: 'org-unit', id: 'ou_site' }, { view: 'new-org-unit', kind: 'department' },
    { view: 'new-org-unit', kind: 'project' }];
  for (const route of routes) expect(parseRoute(routeHash(route))).toEqual(route);
  expect(parseRoute('#/new-org-unit/anything')).toEqual({ view: 'new-org-unit', kind: 'project' });
  expect(parseRoute('#/org-unit')).toEqual({ view: 'home' });
});

test('sidebar: 專案, 部門, 一般頻道, then DMs; unit channels only in their group; archived last, grey, 已封存', () => {
  const html = sidebar({ channels: [closed, general, department, project], units: ready([{}]) });
  const [projects, departments, channels, dms] = order(html, '>專案<', '>部門<', '>一般頻道<', '>私訊<');
  expect(projects).toBeGreaterThan(-1);
  expect(projects).toBeLessThan(departments ?? 0);
  expect(departments).toBeLessThan(channels ?? 0);
  expect(channels).toBeLessThan(dms ?? 0);
  // The open project before the archived one, which is greyed and labelled.
  const [site, launch] = order(html, '官網改版', '年底發表會');
  expect(site).toBeLessThan(launch ?? 0);
  expect(html).toMatch(/<div class="archived"><button[^>]*title="年底發表會"[\s\S]*?已封存/);
  // Unit channels are named without '#', and not repeated among ordinary channels.
  expect(html).not.toContain('# 官網改版');
  expect(html).not.toContain('# 業務部');
  expect(html).toContain('# 產品');
  expect(html).toContain('全部部門與專案');
  // Each group folds on its own.
  expect(html.match(/class="group-toggle" aria-expanded="true"/g)?.length).toBe(3);
});

test('sidebar empty: no units → only 一般頻道; core sees 建部門／建專案, inner only 建專案, outer neither', () => {
  const core = sidebar({ channels: [general], units: ready(), canCreateDepartment: true, canCreateProject: true });
  expect(core).not.toContain('>專案<');
  expect(core).not.toContain('>部門<');
  expect(core).toContain('一般頻道');
  expect(core).toContain('＋建立專案');
  expect(core).toContain('＋建立部門');
  expect(core).not.toContain('全部部門與專案');
  const inner = sidebar({ channels: [general], units: ready(), canCreateProject: true });
  expect(inner).toContain('＋建立專案');
  expect(inner).not.toContain('＋建立部門');
  const outer = sidebar({ channels: [general], units: ready() });
  expect(outer).not.toContain('＋建立專案');
  expect(outer).not.toContain('＋建立部門');
  expect(outer).not.toContain('>專案<');
});

test('sidebar loading: one skeleton row per group', () => {
  const html = sidebar({ units: { status: 'loading', items: [], retry: nothing } });
  expect(html.match(/class="nav-skeleton"/g)?.length).toBe(3);
  expect(html).toContain('>專案<');
  expect(html).toContain('>部門<');
});

test('sidebar error: 載入失敗，重試, and the channels already loaded stay', () => {
  const html = sidebar({ channels: [general, project], units: { status: 'error', items: [], retry: nothing } });
  expect(html).toMatch(/role="alert">部門與專案載入失敗，[\s\S]*>重試</);
  expect(html).toContain('官網改版');
  expect(html).toContain('# 產品');
  expect(html).not.toContain('nav-skeleton');
});

const member = (id: string, name: string, role: 'lead' | 'member' = 'member') => ({ member_kind: 'user' as const, member_id: id, name, role });
const unit = (extra: Partial<OrgUnitDetail> = {}): OrgUnitDetail => ({
  id: 'ou_sales', tenant_id: 'tnt_bell', kind: 'department', name: '業務部', description: '客戶與報價', archived: false, due_on: null,
  data_level: 'internal', created_by: 'usr_core', channel_id: 'chn_sales', space_id: null, member_count: 2, has_lead: true,
  my_role: null, created_at: time, updated_at: time,
  members: [member('usr_lead', 'Lena', 'lead'), member('usr_bob', 'Bob')], ...extra,
});
const people = [{ id: 'usr_carol', name: 'Carol' }, { id: 'usr_bob', name: 'Bob' }];
const agents = [{ id: 'agt_writer', name: '文案' }];
const view = (shown: Parameters<typeof UnitView>[0]['unit'], me: string, core: boolean) => renderToStaticMarkup(
  <UnitView unit={shown} me={me} core={core} people={people} companyAgents={agents} onNavigate={nothing} onSave={nothing}
    onAdd={nothing} onRemove={nothing} />);

test('unit page, core: adds people and agents, assigns a lead, archives, removes anyone', () => {
  const html = view(unit(), 'usr_core', true);
  expect(html).toContain('加入成員');
  expect(html).toContain('文案（Agent）');
  expect(html).toContain('負責人（只能指定人）');
  expect(html).toContain('封存部門');
  expect(html).toContain('把 Lena 移出部門');
  expect(html).toContain('把 Bob 移出部門');
  expect(html).toContain('進入頻道');
  expect(html).not.toContain('知識空間');
});

test('unit page, a lead: adds ordinary people only; no agent, no lead role, no archive button, cannot remove a lead', () => {
  const html = view(unit({ my_role: 'lead', members: [member('usr_me', 'Me', 'lead'), member('usr_bob', 'Bob')] }), 'usr_me', false);
  expect(html).toContain('加入成員');
  expect(html).toContain('>Carol<');
  expect(html).not.toContain('（Agent）</option>');
  expect(html).not.toContain('負責人（只能指定人）');
  expect(html).not.toContain('封存');
  expect(html).not.toContain('把 Me 移出');
  expect(html).toContain('把 Bob 移出部門');
  expect(html).toContain('編輯名稱與說明');
});

test('unit page, a plain member: no add, remove, edit or archive controls', () => {
  const html = view(unit({ my_role: 'member', members: [member('usr_lead', 'Lena', 'lead'), member('usr_me', 'Me')] }), 'usr_me', false);
  expect(html).not.toContain('加入成員');
  expect(html).not.toContain('移出');
  expect(html).not.toContain('編輯名稱與說明');
  expect(html).not.toContain('封存');
  expect(html).toContain('Lena');
});

test('unit page, a project: 督導 archives (結案), the knowledge space link shows; archived: grey, 已封存, no adding', () => {
  const site = unit({ id: 'ou_site', kind: 'project', name: '官網改版', created_by: 'usr_me', my_role: 'member', space_id: 'kbs_site',
    due_on: '2026-12-31', members: [member('usr_lead', 'Lena', 'lead'), member('usr_me', 'Me')] });
  const open = view(site, 'usr_me', false);
  expect(open).toContain('專案知識空間');
  expect(open).toContain('2026-12-31');
  expect(open).toContain('結案並封存');
  expect(open).toContain('負責人（只能指定人）');
  expect(view({ ...site, space_id: null }, 'usr_me', false)).toContain('專案知識空間還沒建立');
  const archived = view({ ...site, archived: true }, 'usr_me', false);
  expect(archived).toContain('class="content org-unit-page archived"');
  expect(archived).toContain('已封存');
  expect(archived).toContain('解除封存');
  expect(archived).not.toContain('加入成員');
  expect(archived).not.toContain('移出');
});

test('unit page: a department I am not in shows its name only; a unit I may not see says 找不到這個專案', () => {
  const html = view({ id: 'ou_hr', tenant_id: 'tnt_bell', kind: 'department', name: '人資部', archived: false, name_only: true }, 'usr_me', false);
  expect(html).toContain('人資部');
  expect(html).toContain('只看得到名稱');
  expect(html).not.toContain('成員');
  expect(html).not.toContain('進入頻道');
  expect(renderToStaticMarkup(<UnitMissing onNavigate={nothing} />)).toContain('<h1>找不到這個專案</h1>');
});

test('unit rights: the lead role and archiving stay with core and the 督導', () => {
  const lead = unitRights(unit({ my_role: 'lead' }), 'usr_lead', false);
  expect(lead).toEqual({ edit: true, addPeople: true, addAgents: false, assignLead: false, archive: false });
  expect(unitRights(unit(), 'usr_core', true)).toEqual({ edit: true, addPeople: true, addAgents: true, assignLead: true, archive: true });
  expect(unitRights(unit({ my_role: 'member' }), 'usr_bob', false)).toEqual({ edit: false, addPeople: false, addAgents: false, assignLead: false, archive: false });
});

test('list page: projects and departments, archived last, name-only rows, create buttons by tier', () => {
  const units: UnitsState = { status: 'ready', retry: nothing, items: [
    { ...unit({ id: 'ou_old', kind: 'project', name: 'A 舊專案', archived: true }), members: undefined } as never,
    unit({ id: 'ou_site', kind: 'project', name: 'B 官網改版', my_role: 'lead' }),
    { id: 'ou_hr', tenant_id: 'tnt_bell', kind: 'department', name: '人資部', archived: false, name_only: true },
  ] };
  const html = renderToStaticMarkup(<OrgUnitList units={units} canCreateDepartment={false} canCreateProject onNavigate={nothing} />);
  const [site, old] = order(html, 'B 官網改版', 'A 舊專案');
  expect(site).toBeLessThan(old ?? 0);
  expect(html).toContain('我是負責人');
  expect(html).toContain('只看得到名稱');
  expect(html).toContain('＋建立專案');
  expect(html).not.toContain('＋建立部門');
  expect(sortUnits([{ name: 'b', archived: true }, { name: 'a', archived: false }]).map(item => item.name)).toEqual(['a', 'b']);
  const failed = renderToStaticMarkup(<OrgUnitList units={{ ...units, status: 'error' }} canCreateDepartment canCreateProject onNavigate={nothing} />);
  expect(failed).toContain('載入失敗，');
  expect(failed).toContain('B 官網改版');
});

test('create form: departments are core only; inner creates a project with no lead choice and no agents', () => {
  const api = createMockOrgUnits({ id: 'usr_me', name: 'Me' });
  const form = (kind: 'department' | 'project', core: boolean, canCreateProject: boolean) => renderToStaticMarkup(
    <OrgUnitCreate api={api} kind={kind} me="usr_me" core={core} canCreateProject={canCreateProject} people={people}
      companyAgents={agents} onNavigate={nothing} />);
  expect(form('department', false, true)).toContain(`只有${defaultTierLabels.core}可以建立部門。`);
  expect(form('project', false, false)).toContain('你沒有建立專案的權限。');
  const inner = form('project', false, true);
  expect(inner).toContain('建立專案');
  expect(inner).toContain('截止日');
  expect(inner).not.toContain('負責人');
  expect(inner).not.toContain('公司 Agent');
  const core = form('department', true, true);
  expect(core).toContain('負責人');
  expect(core).toContain(`公司 Agent（只有${defaultTierLabels.core}能加）`);
  expect(core).not.toContain('截止日');
  expect(core).toContain('部門沒有知識空間');
});

test('fake API follows the visibility rules: inner sees department names, outer only its own, hidden is 404', async () => {
  const inner = await createMockOrgUnits({ id: 'usr_me', name: 'Me' }, { tier: 'inner' }).list();
  expect(inner.find(item => item.id === 'ou_mock_finance')).toMatchObject({ name_only: true });
  expect(inner.every(item => !('members' in item))).toBe(true);
  const outerApi = createMockOrgUnits({ id: 'usr_me', name: 'Me' }, { tier: 'outer' });
  expect((await outerApi.list()).map(item => item.id)).not.toContain('ou_mock_finance');
  await expect(outerApi.get('ou_mock_finance')).rejects.toThrow(unitNotFound);
  await expect(outerApi.create({ kind: 'department', name: '新部門' })).rejects.toMatchObject({ status: 403 });
  // A lead does not archive; the last lead cannot leave.
  const lead = createMockOrgUnits({ id: 'usr_mock_alice', name: 'Alice' }, { tier: 'inner' });
  await expect(lead.update('ou_mock_sales', { archived: true })).rejects.toMatchObject({ status: 403 });
  await expect(lead.removeMember('ou_mock_sales', 'user', 'usr_mock_alice')).rejects.toThrow('最後一位負責人');
  const core = createMockOrgUnits({ id: 'usr_me', name: 'Me' });
  await expect(core.create({ kind: 'department', name: '業務部' })).rejects.toThrow('已有同名的部門。');
});

test('HTTP client: the server error codes become plain sentences; a 404 never names the unit', async () => {
  const answer = (status: number, code?: string) => vi.fn(() => Promise.resolve(new Response(
    JSON.stringify({ error: { code: code ?? 'X', message: 'server text' } }), { status, headers: { 'Content-Type': 'application/json' } })));
  vi.stubGlobal('fetch', answer(409, 'NAME_TAKEN'));
  await expect(httpOrgUnitsApi.create({ kind: 'department', name: '業務部' })).rejects.toThrow('已有同名的部門。');
  vi.stubGlobal('fetch', answer(409, 'LAST_LEAD'));
  await expect(httpOrgUnitsApi.removeMember('ou_x', 'user', 'usr_a')).rejects.toThrow('最後一位負責人');
  vi.stubGlobal('fetch', answer(404, 'NOT_FOUND'));
  const missing = await httpOrgUnitsApi.get('ou_hidden').catch((problem: unknown) => problem);
  expect(missing).toBeInstanceOf(ApiFailure);
  expect((missing as ApiFailure).message).toBe(unitNotFound);
  vi.stubGlobal('fetch', answer(422, 'NOT_COMPANY_AGENT'));
  await expect(httpOrgUnitsApi.addMember('ou_x', { member_kind: 'agent', member_id: 'agt_mine' })).rejects.toThrow('只有公司 Agent');
});
