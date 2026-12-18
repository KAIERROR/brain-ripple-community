// FAKE DATA. In-memory stand-in for the owner memory routes (packages/contracts memory.ts), so an Agent's 記憶 can be previewed
// with VITE_CHAT_MOCK=1 and tested without a server. It follows the contract and its limits (500 characters, 64 notes,
// 8 KB pinned, the content check, updated_at), but it is not the server and enforces nothing for real.
//
// Markers in the Agent's name:
//   [空]  no notes yet (the empty state).
//   [慢]  every call waits 2 seconds (the loading state).
//   [錯]  every call fails with 500 (the error state).
//   [滿]  already 64 notes (adding one is refused with agent_full).
// Someone else's Agent and the 幕僚 Agent answer 404, as the server does (the no-permission state).
import {
  memoryAgentMax, memoryBodyMax, memoryCleanText, memoryContentRefusal, memoryCreate, memoryPinnedMaxBytes,
  memoryRefusalMessages, memoryUpdate,
} from '@brain-ripple/contracts/memory';
import type { MemoryList, MemoryRecord, MemoryRefusal } from '@brain-ripple/contracts/memory';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { dataLevelRank } from '@brain-ripple/contracts/policy';

import type { MemoryApi } from './agent-thread/memory-api.ts';
import { memoryMessages } from './agent-thread/memory-api.ts';
import { ApiFailure } from './api.ts';

export interface MockMemoryAgent { id: string; name: string; kind: string; owner_id: string }

export interface MockMemoryOptions {
  /** The owner's highest readable level (FAKE; the server works it out from permissions). */
  maxDataLevel?: DataLevel;
  /** Milliseconds a [慢] Agent waits; tests use 0. */
  slowMs?: number;
  /** The text of the first waiting note, for tests. */
  waitingBody?: string;
}

let serial = 0;
const nextId = () => { serial += 1; return `mem_mock${String(serial).padStart(5, '0')}`; };
let clock = Date.parse('2026-12-10T02:00:00Z');
const now = () => { clock += 1000; return new Date(clock).toISOString(); };
const bytes = (text: string) => new TextEncoder().encode(text).length;
const refused = (reason: MemoryRefusal) => new ApiFailure(400, { ...memoryMessages, 400: memoryRefusalMessages[reason] });
/** Throws why a cleaned text may not be kept, as the server does when a note is added, edited or confirmed. */
function check(body: string) {
  const unfit = memoryContentRefusal(body);
  if (unfit) throw refused(unfit);
}
/** A request the contract does not take: too long, or the general sentence. */
const badRequest = (body = '') =>
  memoryCleanText(body).trim().length > memoryBodyMax ? refused('body_too_long') : new ApiFailure(400, memoryMessages);

function seed(agentId: string, name: string, waitingBody = '下週三前回覆廠商報價（假資料）'): MemoryRecord[] {
  if (name.includes('[空]')) return [];
  const note = (body: string, extra: Partial<MemoryRecord> = {}): MemoryRecord => {
    const stamp = now();
    return {
      id: nextId(), agent_id: agentId, body, pinned: false, status: 'active', written_by: 'owner', data_level: 'internal',
      source: { task_id: null, task_title: null, channel_id: null, channel_name: null, work_item_id: null, external: [] },
      created_at: stamp, updated_at: stamp, ...extra,
    };
  };
  if (name.includes('[滿]')) {
    return Array.from({ length: memoryAgentMax }, (_, index) => note(`第 ${String(index + 1)} 則假記憶`));
  }
  return [
    note(waitingBody, {
      status: 'pending', written_by: 'agent',
      source: { task_id: 'tsk_mock_quote', task_title: '整理報價', channel_id: 'chn_mock_buy', channel_name: '採購', work_item_id: null, external: ['tool:WebFetch'] },
    }),
    note('客戶偏好週五下午開會（假資料）', {
      status: 'pending', written_by: 'agent',
      source: { task_id: 'tsk_mock_gone', task_title: null, channel_id: null, channel_name: null, work_item_id: null, external: ['no_tool_record'] },
    }),
    note('週報用條列，結論放前面（假資料）', { pinned: true, data_level: 'public' }),
    note('試用回饋集中在安裝流程（假資料）', {
      written_by: 'agent',
      source: { task_id: 'tsk_mock_trial', task_title: '試用整理', channel_id: 'chn_mock_product', channel_name: '產品', work_item_id: null, external: [] },
    }),
    note('機密等級的假記憶（主人目前讀不到）', { data_level: 'secret' }),
  ];
}

/** `agentOf`: the mock workspace's Agents (created ones included), looked up when the list is read. */
export function createMockMemory(me: { id: string }, agentOf: (agentId: string) => MockMemoryAgent | undefined,
  options: MockMemoryOptions = {}): MemoryApi {
  const ceiling = options.maxDataLevel ?? 'confidential';
  const slowMs = options.slowMs ?? 2000;
  const notes = new Map<string, MemoryRecord[]>();

  async function own(agentId: string) {
    const agent = agentOf(agentId);
    if (agent?.name.includes('[慢]')) await new Promise(resolve => { setTimeout(resolve, slowMs); });
    if (agent?.name.includes('[錯]')) throw new ApiFailure(500, memoryMessages);
    if (!agent || agent.kind === 'staff' || agent.owner_id !== me.id) throw new ApiFailure(404, memoryMessages);
    let list = notes.get(agentId);
    if (!list) {
      list = seed(agentId, agent.name, options.waitingBody);
      notes.set(agentId, list);
    }
    return list;
  }
  async function find(memoryId: string) {
    for (const [agentId, list] of notes) {
      const found = list.find(item => item.id === memoryId);
      if (found) {
        await own(agentId);
        return { list, found };
      }
    }
    throw new ApiFailure(404, memoryMessages);
  }
  const shown = (list: readonly MemoryRecord[]) => list.filter(item => dataLevelRank[item.data_level] <= dataLevelRank[ceiling]);
  const pinnedBytes = (list: readonly MemoryRecord[]) => list.filter(item => item.pinned).reduce((sum, item) => sum + bytes(item.body), 0);

  return {
    async list(agentId, query = {}): Promise<MemoryList> {
      const list = await own(agentId);
      const visible = shown(list);
      const terms = (query.q ?? '').trim().toLowerCase().split(/\s+/u).filter(Boolean);
      const picked = visible.filter(item => terms.every(term => item.body.toLowerCase().includes(term)));
      return {
        items: structuredClone(picked).sort((a, b) => Number(b.pinned) - Number(a.pinned)),
        pending_count: visible.filter(item => item.status === 'pending').length,
        total: visible.length,
        pinned_bytes: pinnedBytes(list),
        hidden_above_level: list.length - visible.length,
        max_data_level: ceiling,
      };
    },
    async create(agentId, input) {
      const list = await own(agentId);
      const parsed = memoryCreate.safeParse(input);
      if (!parsed.success) throw badRequest(input.body);
      if (dataLevelRank[parsed.data.data_level] > dataLevelRank[ceiling]) throw refused('not_allowed');
      check(parsed.data.body);
      if (list.length >= memoryAgentMax) throw refused('agent_full');
      if (parsed.data.pinned && pinnedBytes(list) + bytes(parsed.data.body) > memoryPinnedMaxBytes) throw refused('pinned_full');
      const stamp = now();
      const record: MemoryRecord = {
        id: nextId(), agent_id: agentId, body: parsed.data.body, pinned: parsed.data.pinned ?? false, status: 'active',
        written_by: 'owner', data_level: parsed.data.data_level,
        source: { task_id: null, task_title: null, channel_id: null, channel_name: null, work_item_id: null, external: [] },
        created_at: stamp, updated_at: stamp,
      };
      list.unshift(record);
      return structuredClone(record);
    },
    async update(memoryId, input) {
      const { list, found } = await find(memoryId);
      const parsed = memoryUpdate.safeParse(input);
      if (!parsed.success) throw badRequest(input.body);
      if (found.status === 'pending') throw new ApiFailure(400, memoryMessages);
      if (found.updated_at !== parsed.data.updated_at) throw new ApiFailure(409, memoryMessages);
      const body = parsed.data.body ?? found.body;
      if (parsed.data.body !== undefined) check(body);
      const pinned = parsed.data.pinned ?? found.pinned;
      const others = pinnedBytes(list.filter(item => item.id !== found.id));
      if (pinned && others + bytes(body) > memoryPinnedMaxBytes) throw refused('pinned_full');
      Object.assign(found, { body, pinned, updated_at: now() });
      return structuredClone(found);
    },
    async remove(memoryId) {
      const { list, found } = await find(memoryId);
      list.splice(list.indexOf(found), 1);
    },
    async confirm(memoryId, updatedAt) {
      const { found } = await find(memoryId);
      if (found.status !== 'pending') throw new ApiFailure(404, memoryMessages);
      if (found.updated_at !== updatedAt) throw new ApiFailure(409, memoryMessages);
      check(memoryCleanText(found.body));
      Object.assign(found, { status: 'active', updated_at: now() });
      return structuredClone(found);
    },
    async reject(memoryId) {
      const { list, found } = await find(memoryId);
      if (found.status !== 'pending') throw new ApiFailure(404, memoryMessages);
      list.splice(list.indexOf(found), 1);
    },
  };
}
