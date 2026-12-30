// The server calls for an Agent's 記憶: an interface the mock workspace also fills (mock-memory.ts), the http version, and the
// sentences a failure shows. A 400 shows only a memoryRefusalMessages sentence; anything else the server puts in a 400
// reads as the general one, so no piece of a note and no server text reaches the page.
import {
  memoryApiPaths, memoryConfirm, memoryCreate, memoryList, memoryListQuery, memoryRecord, memoryRefusalMessages, memoryUpdate,
} from '@brain-ripple/contracts/memory';
import type { MemoryCreate, MemoryList, MemoryRecord, MemoryUpdate } from '@brain-ripple/contracts/memory';

import { apiFailure, errorCode, fetchWithLimits } from '../api.ts';

export interface MemoryQuery { q?: string }

export interface MemoryApi {
  list(agentId: string, query?: MemoryQuery): Promise<MemoryList>;
  create(agentId: string, input: MemoryCreate): Promise<MemoryRecord>;
  update(id: string, input: MemoryUpdate): Promise<MemoryRecord>;
  remove(id: string): Promise<void>;
  confirm(id: string, updatedAt: string): Promise<MemoryRecord>;
  reject(id: string): Promise<void>;
}

export const memoryMessages = {
  400: '這則記憶沒有存，請檢查內容後再試。',
  403: '你不能管理這個 Agent 的記憶。',
  404: '只有這個 Agent 的主人看得到它的記憶。',
  409: '這一則剛被變更，已重新載入。',
  429: '操作太頻繁，請稍等幾秒。',
  503: '服務暫時忙碌，請稍後再試。',
};

const knownRefusals: ReadonlySet<string> = new Set(Object.values(memoryRefusalMessages));

/** A 400's sentence when it is one of the contract's own; otherwise undefined (the general sentence). */
export async function memoryRefusal(response: Response): Promise<string | undefined> {
  try {
    const body = await response.clone().json() as { error?: { message?: unknown } } | null;
    const reason = body?.error?.message;
    return typeof reason === 'string' && knownRefusals.has(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}

async function call(path: string, method: string, body?: object): Promise<unknown> {
  const response = await fetchWithLimits(path, {
    credentials: 'include', cache: 'no-store', method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const reason = response.status === 400 ? await memoryRefusal(response) : undefined;
    throw apiFailure(response.status, reason ? { ...memoryMessages, 400: reason } : memoryMessages, await errorCode(response));
  }
  if (response.status === 204) return null;
  return response.json();
}

const id = (value: string) => encodeURIComponent(value);

export const httpMemoryApi: MemoryApi = {
  async list(agentId, query = {}) {
    const parsed = memoryListQuery.parse({ q: query.q ?? '' });
    const search = parsed.q ? '?' + new URLSearchParams({ q: parsed.q }).toString() : '';
    return memoryList.parse(await call(memoryApiPaths.list(id(agentId)) + search, 'GET'));
  },
  async create(agentId, input) {
    return memoryRecord.parse(await call(memoryApiPaths.list(id(agentId)), 'POST', memoryCreate.parse(input)));
  },
  async update(memoryId, input) {
    return memoryRecord.parse(await call(memoryApiPaths.memory(id(memoryId)), 'PATCH', memoryUpdate.parse(input)));
  },
  async remove(memoryId) { await call(memoryApiPaths.memory(id(memoryId)), 'DELETE'); },
  async confirm(memoryId, updatedAt) {
    return memoryRecord.parse(await call(memoryApiPaths.confirm(id(memoryId)), 'POST', memoryConfirm.parse({ updated_at: updatedAt })));
  },
  async reject(memoryId) { await call(memoryApiPaths.reject(id(memoryId)), 'POST'); },
};

