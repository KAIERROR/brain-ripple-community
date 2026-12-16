import {
  orgUnitCreate, orgUnitDetail, orgUnitDetailResponse, orgUnitList, orgUnitMemberAdd, orgUnitPatch, orgUnitRoutes,
} from '@brain-ripple/contracts/org-units';
import type { OrgUnitDetail, OrgUnitKind, OrgUnitMember, OrgUnitNameOnly, OrgUnitRecord } from '@brain-ripple/contracts/org-units';
import type { z } from 'zod';

import { ApiFailure, request } from './api.ts';

export type { OrgUnitDetail, OrgUnitKind, OrgUnitMember, OrgUnitNameOnly, OrgUnitRecord };
export type OrgUnitListItem = OrgUnitRecord | OrgUnitNameOnly;
export type OrgUnitView = OrgUnitDetail | OrgUnitNameOnly;
export type OrgUnitCreateInput = z.input<typeof orgUnitCreate>;
export type OrgUnitPatchInput = z.input<typeof orgUnitPatch>;
export type OrgUnitMemberInput = z.input<typeof orgUnitMemberAdd>;

/** 「找不到這個專案」(spec §4): the same words for a unit that does not exist and one the reader may not see. */
export const unitNotFound = '找不到這個專案';

const messages = {
  400: '請檢查填寫的資料：名稱 1 到 60 個字，只有專案有截止日。',
  403: '你沒有執行這項操作的權限。',
  404: unitNotFound,
  409: '目前狀態無法這樣變更，請重新整理後再試。',
  422: '只有公司 Agent 可以加入部門或專案。',
};
const codeMessages: Readonly<Record<string, string>> = {
  NAME_TAKEN: '已有同名的部門。',
  UNIT_ARCHIVED: '這個部門或專案已封存，不能再加成員。',
  LAST_LEAD: '這是最後一位負責人，請先指定新的負責人。',
  NOT_COMPANY_AGENT: '只有公司 Agent 可以加入部門或專案。',
  CONFLICT: '你已經有同名的頻道。',
};
async function send(path: string, body?: object, method?: string) {
  try {
    return await request(path, body, method, messages);
  } catch (problem) {
    const text = problem instanceof ApiFailure && problem.code ? codeMessages[problem.code] : undefined;
    if (problem instanceof ApiFailure && text) throw new ApiFailure(problem.status, { [problem.status]: text }, problem.code);
    throw problem;
  }
}
const id = (value: string) => encodeURIComponent(value);

export interface OrgUnitsApi {
  list(): Promise<OrgUnitListItem[]>;
  get(unitId: string): Promise<OrgUnitView>;
  create(input: OrgUnitCreateInput): Promise<OrgUnitDetail>;
  update(unitId: string, patch: OrgUnitPatchInput): Promise<OrgUnitDetail>;
  addMember(unitId: string, input: OrgUnitMemberInput): Promise<OrgUnitDetail>;
  removeMember(unitId: string, kind: 'user' | 'agent', memberId: string): Promise<void>;
}

export const httpOrgUnitsApi: OrgUnitsApi = {
  async list() { return orgUnitList.parse(await send(orgUnitRoutes.list)).items; },
  async get(unitId) { return orgUnitDetailResponse.parse(await send(orgUnitRoutes.unit(id(unitId)))); },
  async create(input) { return orgUnitDetail.parse(await send(orgUnitRoutes.list, orgUnitCreate.parse(input))); },
  async update(unitId, patch) {
    return orgUnitDetail.parse(await send(orgUnitRoutes.unit(id(unitId)), orgUnitPatch.parse(patch), 'PATCH'));
  },
  async addMember(unitId, input) {
    return orgUnitDetail.parse(await send(orgUnitRoutes.members(id(unitId)), orgUnitMemberAdd.parse(input)));
  },
  async removeMember(unitId, kind, memberId) {
    await send(orgUnitRoutes.member(id(unitId), kind, id(memberId)), undefined, 'DELETE');
  },
};

export const isNameOnly = (unit: OrgUnitListItem): unit is OrgUnitNameOnly => 'name_only' in unit;

/**
 * Order inside a sidebar group or the list page: open units first, archived last (spec §4「排在組尾」), then by name.
 */
export function sortUnits<T extends Pick<OrgUnitListItem, 'archived' | 'name'>>(units: readonly T[]): T[] {
  return [...units].sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name, 'zh-Hant'));
}

/** What the reader may do on a unit's page. Hidden controls are a convenience; the server refuses anyway. */
export interface UnitRights {
  /** Name, description, due date: core, a lead, or a project's 督導 (its creator). */
  edit: boolean;
  /** Ordinary people (not guests): core, a lead or the 督導. */
  addPeople: boolean;
  addAgents: boolean;
  assignLead: boolean;
  /** 結案／封存: core or a project's 督導. A lead's page has no archive button (spec §4). */
  archive: boolean;
}

export function unitRights(unit: OrgUnitDetail, me: string, core: boolean): UnitRights {
  const supervisor = unit.kind === 'project' && unit.created_by === me;
  const lead = unit.my_role === 'lead';
  const manager = core || lead || supervisor;
  return {
    edit: manager && !unit.archived,
    addPeople: manager && !unit.archived,
    addAgents: core && !unit.archived,
    assignLead: (core || supervisor) && !unit.archived,
    archive: core || supervisor,
  };
}
