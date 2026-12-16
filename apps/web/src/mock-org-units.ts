import { orgUnitRecord } from '@brain-ripple/contracts/org-units';
import type { OrgUnitDetail, OrgUnitMember, OrgUnitNameOnly } from '@brain-ripple/contracts/org-units';
import type { Tier } from '@brain-ripple/contracts/members';

import { ApiFailure } from './api.ts';
import type { OrgUnitListItem, OrgUnitsApi } from './org-units-api.ts';
import { unitNotFound } from './org-units-api.ts';

const tenant = 'tnt_demo';
const stamp = '2026-12-04T01:00:00.000Z';

/** The unit channels the fake chat (mock-chat.ts) lists, so the sidebar groups them. Same ids as the units below. */
export const mockUnitChannels = [
  { id: 'chn_mock_unit_sales', name: '業務部', unit: { id: 'ou_mock_sales', kind: 'department' as const }, archived: false },
  { id: 'chn_mock_unit_site', name: '官網改版', unit: { id: 'ou_mock_site', kind: 'project' as const }, archived: false },
  { id: 'chn_mock_unit_launch', name: '年底發表會', unit: { id: 'ou_mock_launch', kind: 'project' as const }, archived: true },
];

function attempt<T>(work: () => T): Promise<T> {
  try { return Promise.resolve(work()); } catch (problem) { return Promise.reject(problem instanceof Error ? problem : new Error(String(problem))); }
}
const fail = (status: number, text: string, code?: string) => new ApiFailure(status, { [status]: text }, code);

export interface MockOrgUnitsOptions {
  /** The preview user's tier; core by default (like the fake agents' /api/me). */
  tier?: Tier;
  /** Names for agents added in the preview (the fake agents live elsewhere). */
  agentName?: (agentId: string) => string | undefined;
}

export function createMockOrgUnits(me: { id: string; name: string }, options: MockOrgUnitsOptions = {}): OrgUnitsApi {
  const tier = options.tier ?? 'core';
  const core = tier === 'core';
  const person = (id: string, name: string, role: OrgUnitMember['role'] = 'member'): OrgUnitMember =>
    ({ member_kind: 'user', member_id: id, name, role });
  const unit = (extra: Partial<OrgUnitDetail> & Pick<OrgUnitDetail, 'id' | 'kind' | 'name' | 'members'>): OrgUnitDetail => ({
    tenant_id: tenant, description: '', archived: false, due_on: null, data_level: 'internal', created_by: 'usr_mock_alice',
    channel_id: null, space_id: null, member_count: extra.members.length, has_lead: extra.members.some(item => item.role === 'lead'),
    my_role: extra.members.find(item => item.member_kind === 'user' && item.member_id === me.id)?.role ?? null,
    created_at: stamp, updated_at: stamp, ...extra,
  });
  let serial = 0;
  const units: OrgUnitDetail[] = [
    unit({ id: 'ou_mock_sales', kind: 'department', name: '業務部', description: '客戶、報價與合約（假資料）', channel_id: 'chn_mock_unit_sales',
      members: [person('usr_mock_alice', 'Alice', 'lead'), person(me.id, me.name), person('usr_mock_bob', 'Bob')] }),
    unit({ id: 'ou_mock_site', kind: 'project', name: '官網改版', description: '新版官網上線（假資料）', due_on: '2026-12-31',
      created_by: me.id, channel_id: 'chn_mock_unit_site', space_id: 'kbs_mock_site',
      members: [person(me.id, me.name, 'lead'), person('usr_mock_carol', 'Carol'),
        { member_kind: 'agent', member_id: 'agt_mock_writer', name: '文案小幫手（假資料）', role: 'member' }] }),
    unit({ id: 'ou_mock_launch', kind: 'project', name: '年底發表會', description: '已結案（假資料）', archived: true,
      due_on: '2026-11-30', channel_id: 'chn_mock_unit_launch', members: [person('usr_mock_alice', 'Alice', 'lead'), person(me.id, me.name)] }),
    unit({ id: 'ou_mock_finance', kind: 'department', name: '財務部', channel_id: 'chn_mock_unit_finance',
      members: [person('usr_mock_bob', 'Bob', 'lead')] }),
  ];
  const refresh = (found: OrgUnitDetail): OrgUnitDetail => ({
    ...found, member_count: found.members.length, has_lead: found.members.some(item => item.role === 'lead'),
    my_role: found.members.find(item => item.member_kind === 'user' && item.member_id === me.id)?.role ?? null, updated_at: stamp,
  });
  const nameOnly = (found: OrgUnitDetail): OrgUnitNameOnly =>
    ({ id: found.id, tenant_id: found.tenant_id, kind: 'department', name: found.name, archived: found.archived, name_only: true });
  /** Like the server: core reads every unit; others their own; the inner tier also every department's name. */
  function visible(found: OrgUnitDetail): OrgUnitDetail | OrgUnitNameOnly | undefined {
    if (core || found.my_role !== null) return found;
    if (tier === 'inner' && found.kind === 'department') return nameOnly(found);
    return undefined;
  }
  function own(unitId: string) {
    const index = units.findIndex(item => item.id === unitId);
    const found = units[index];
    const shown = found && visible(found);
    if (!found || !shown) throw fail(404, unitNotFound);
    if ('name_only' in shown) throw fail(403, '你沒有執行這項操作的權限。');
    return [index, found] as const;
  }
  const manages = (found: OrgUnitDetail) => core || found.my_role === 'lead' || (found.kind === 'project' && found.created_by === me.id);
  const save = (index: number, next: OrgUnitDetail) => { const done = refresh(next); units[index] = done; return done; };
  // A list row carries no member names (the contract's orgUnitRecord).
  const summary = (found: OrgUnitDetail) => orgUnitRecord.parse(found);

  return {
    list: () => attempt(() => units.flatMap((found): OrgUnitListItem[] => {
      const shown = visible(found);
      if (!shown) return [];
      return ['name_only' in shown ? shown : summary(shown)];
    })),
    get: unitId => attempt(() => {
      const found = units.find(item => item.id === unitId);
      const shown = found && visible(found);
      if (!shown) throw fail(404, unitNotFound);
      return shown;
    }),
    create: input => attempt(() => {
      if (input.kind === 'department' ? !core : tier !== 'core' && tier !== 'inner') throw fail(403, '你沒有執行這項操作的權限。');
      const name = input.name.trim();
      if (!name || name.length > 60) throw fail(400, '請檢查填寫的資料：名稱 1 到 60 個字，只有專案有截止日。');
      if (input.kind === 'department' && units.some(item => item.kind === 'department' && item.name === name)) {
        throw fail(409, '已有同名的部門。', 'NAME_TAKEN');
      }
      if ((input.agent_ids ?? []).length > 0 && !core) throw fail(403, '你沒有執行這項操作的權限。');
      serial += 1;
      const lead = input.lead_user_id ?? me.id;
      const people = [...new Set([lead, me.id, ...(input.member_ids ?? [])])];
      const created = unit({
        id: `ou_mock_new${String(serial)}`, kind: input.kind, name, description: input.description ?? '',
        due_on: input.kind === 'project' ? input.due_on ?? null : null, created_by: me.id,
        channel_id: `chn_mock_unit_new${String(serial)}`,
        members: [
          ...people.map(id => person(id, id === me.id ? me.name : id.replace(/^usr_mock_/, ''), id === lead ? 'lead' : 'member')),
          ...(input.agent_ids ?? []).map(id => ({ member_kind: 'agent' as const, member_id: id, name: options.agentName?.(id) ?? '公司 Agent', role: 'member' as const })),
        ],
      });
      units.push(created);
      return created;
    }),
    update: (unitId, patch) => attempt(() => {
      const [index, found] = own(unitId);
      if (!manages(found)) throw fail(403, '你沒有執行這項操作的權限。');
      if (patch.archived !== undefined && !(core || (found.kind === 'project' && found.created_by === me.id))) {
        throw fail(403, '你沒有執行這項操作的權限。');
      }
      return save(index, {
        ...found, name: patch.name?.trim() ?? found.name, description: patch.description ?? found.description,
        due_on: patch.due_on === undefined ? found.due_on : patch.due_on, archived: patch.archived ?? found.archived,
      });
    }),
    addMember: (unitId, input) => attempt(() => {
      const [index, found] = own(unitId);
      if (!manages(found)) throw fail(403, '你沒有執行這項操作的權限。');
      if (input.member_kind === 'agent' && !core) throw fail(403, '你沒有執行這項操作的權限。');
      if (input.role === 'lead' && !(core || (found.kind === 'project' && found.created_by === me.id))) {
        throw fail(403, '你沒有執行這項操作的權限。');
      }
      if (found.archived) throw fail(409, '這個部門或專案已封存，不能再加成員。', 'UNIT_ARCHIVED');
      if (found.members.some(item => item.member_kind === input.member_kind && item.member_id === input.member_id)) {
        throw fail(409, '目前狀態無法這樣變更，請重新整理後再試。');
      }
      const name = input.member_kind === 'agent' ? options.agentName?.(input.member_id) ?? '公司 Agent'
        : input.member_id === me.id ? me.name : input.member_id.replace(/^usr_mock_/, '');
      return save(index, { ...found, members: [...found.members, { member_kind: input.member_kind, member_id: input.member_id, name, role: input.role ?? 'member' }] });
    }),
    removeMember: (unitId, kind, memberId) => attempt(() => {
      const [index, found] = own(unitId);
      const target = found.members.find(item => item.member_kind === kind && item.member_id === memberId);
      if (!target) throw fail(404, unitNotFound);
      const self = kind === 'user' && memberId === me.id;
      if (!self && !manages(found)) throw fail(403, '你沒有執行這項操作的權限。');
      if ((kind === 'agent' || target.role === 'lead') && !self && !(core || (found.kind === 'project' && found.created_by === me.id))) {
        throw fail(403, '你沒有執行這項操作的權限。');
      }
      if (target.role === 'lead' && found.members.filter(item => item.role === 'lead').length <= 1) {
        throw fail(409, '這是最後一位負責人，請先指定新的負責人。', 'LAST_LEAD');
      }
      save(index, { ...found, members: found.members.filter(item => item !== target) });
    }),
  };
}
