import { useCallback, useEffect, useRef, useState } from 'react';
import {
  agentFolderList, agentFolderName, agentFolderRecord, agentFolderRefusal, agentFolderRefusalMessages, sidebarApiPaths,
  stripInvisible, systemFolderNames,
} from '@brain-ripple/contracts/sidebar';
import type { AgentFolder, AgentFolderRefusal } from '@brain-ripple/contracts/sidebar';

import { ApiFailure, request } from '../api.ts';

export type { AgentFolder };

export interface AgentFoldersApi {
  list(): Promise<AgentFolder[]>;
  create(name: string): Promise<AgentFolder>;
  rename(id: string, name: string): Promise<AgentFolder>;
  /** Its Agents go back to 未分組. */
  remove(id: string): Promise<void>;
  /** Into that folder, out of any other; answers every folder again. */
  file(agentId: string, folderId: string): Promise<AgentFolder[]>;
  /** Out of its folder (back to 未分組). */
  unfile(agentId: string): Promise<void>;
}

const messages = { 404: '找不到這個分組或 Agent，請重新整理後再試。', 503: '系統忙碌，請稍後再試。' };

export const httpAgentFoldersApi: AgentFoldersApi = {
  list: async () => agentFolderList.parse(await request(sidebarApiPaths.folders, undefined, 'GET', messages)).items,
  create: async name => agentFolderRecord.parse(await request(sidebarApiPaths.folders, { name }, 'POST', messages)),
  rename: async (id, name) => agentFolderRecord.parse(await request(sidebarApiPaths.folder(id), { name }, 'PATCH', messages)),
  remove: async id => { await request(sidebarApiPaths.folder(id), undefined, 'DELETE', messages); },
  file: async (agentId, folderId) =>
    agentFolderList.parse(await request(sidebarApiPaths.file(agentId), { folder_id: folderId }, 'PUT', messages)).items,
  unfile: async agentId => { await request(sidebarApiPaths.file(agentId), undefined, 'DELETE', messages); },
};

/** What to show for a failed change: the contract's fixed text for a refusal (name_taken, …), else the usual one. */
export function folderProblem(error: unknown) {
  if (error instanceof ApiFailure) {
    const refusal = agentFolderRefusal.safeParse(error.code);
    return refusal.success ? agentFolderRefusalMessages[refusal.data] : error.message;
  }
  return '沒有改成，請稍後再試。';
}

/** The text the name field refuses before sending (the same rule as the server's agentFolderName), or undefined. */
export function folderNameProblem(name: string) {
  if (name.trim() === '') return '請輸入分組名稱。';
  if (name.trim().length > 40) return '分組名稱最多 40 個字。';
  return agentFolderName.safeParse(name).success ? undefined : '分組名稱有不能用的字元。';
}

// ---- FAKE server for the mock preview (VITE_CHAT_MOCK=1) -----------------------------------------------------------

type MockStore = Pick<Storage, 'getItem' | 'setItem'>;
interface MockAgent { id: string; name: string; kind: string; owner_id: string }
const nameKey = (name: string) => stripInvisible(stripInvisible(name).normalize('NFKC').toLowerCase());

export function createMockAgentFolders(userId: string, agents: () => Promise<readonly MockAgent[]>,
  store: MockStore = localStorage): AgentFoldersApi {
  const key = 'br-mock-agent-folders:' + userId;
  let counter = 0;
  const newId = () => 'afd_mock_' + Date.now().toString(36) + '_' + String(++counter);
  const read = (): AgentFolder[] | undefined => {
    try {
      const kept: unknown = JSON.parse(store.getItem(key) ?? 'null');
      return kept === null ? undefined : agentFolderList.parse(kept).items;
    } catch { return undefined; }
  };
  const write = (items: AgentFolder[]) => {
    const ordered = items.map((folder, position) => ({ ...folder, position }));
    try { store.setItem(key, JSON.stringify({ items: ordered })); } catch { /* private mode: lasts for this page */ }
    return ordered;
  };
  const load = async () => {
    const kept = read();
    if (kept) return kept;
    const all = await agents();
    const own = (name: string) => all.filter(agent => agent.kind === 'personal' && agent.name === name).map(agent => agent.id);
    return write([
      { id: newId(), name: systemFolderNames.pinned, system: 'pinned', position: 0, agent_ids: [] },
      { id: newId(), name: '寫作', system: null, position: 1, agent_ids: [...own('寫作助理'), ...own('週報助理')] },
      { id: newId(), name: '研究', system: null, position: 2, agent_ids: own('研究助理') },
      { id: newId(), name: systemFolderNames.archived, system: 'archived', position: 3, agent_ids: [] },
    ]);
  };
  const refuse = (refusal: AgentFolderRefusal) =>
    Promise.reject(new ApiFailure(refusal === 'stale_order' ? 409 : 400, undefined, refusal));
  const taken = (items: AgentFolder[], name: string, except?: string) =>
    items.some(folder => folder.id !== except && nameKey(folder.name) === nameKey(name));
  return {
    list: load,
    create: async name => {
      const items = await load();
      if (!agentFolderName.safeParse(name).success) return Promise.reject(new ApiFailure(400));
      if (taken(items, name.trim())) return refuse('name_taken');
      const folder: AgentFolder = { id: newId(), name: name.trim(), system: null, position: items.length, agent_ids: [] };
      return write([...items, folder]).at(-1) ?? folder;
    },
    rename: async (id, name) => {
      const items = await load();
      const folder = items.find(item => item.id === id);
      if (!folder) return Promise.reject(new ApiFailure(404));
      if (folder.system) return refuse('system_folder');
      if (!agentFolderName.safeParse(name).success) return Promise.reject(new ApiFailure(400));
      if (taken(items, name.trim(), id)) return refuse('name_taken');
      const saved = write(items.map(item => item.id === id ? { ...item, name: name.trim() } : item));
      return saved.find(item => item.id === id) ?? folder;
    },
    remove: async id => {
      const items = await load();
      const folder = items.find(item => item.id === id);
      if (!folder) return Promise.reject(new ApiFailure(404));
      if (folder.system) return refuse('system_folder');
      write(items.filter(item => item.id !== id));
    },
    file: async (agentId, folderId) => {
      const items = await load();
      const agent = (await agents()).find(item => item.id === agentId);
      const folder = items.find(item => item.id === folderId);
      if (!agent || !folder) return Promise.reject(new ApiFailure(404));
      if (!folder.system && agent.kind === 'staff') return refuse('staff_folder');
      return write(items.map(item => ({
        ...item, agent_ids: item.id === folderId
          ? [...item.agent_ids.filter(id => id !== agentId), agentId] : item.agent_ids.filter(id => id !== agentId),
      })));
    },
    unfile: async agentId => {
      write((await load()).map(item => ({ ...item, agent_ids: item.agent_ids.filter(id => id !== agentId) })));
    },
  };
}

// ---- The screen's copy -----------------------------------------------------------------------------------------------

export interface AgentFolders {
  status: 'loading' | 'ready' | 'error';
  items: readonly AgentFolder[];
  retry: () => void;
  /** Each answers undefined when done, or the text to show. */
  create: (name: string) => Promise<string | undefined>;
  rename: (id: string, name: string) => Promise<string | undefined>;
  remove: (id: string) => Promise<string | undefined>;
  file: (agentId: string, folderId: string) => Promise<string | undefined>;
  unfile: (agentId: string) => Promise<string | undefined>;
}

/** The person's folders, read once and again after every change (another tab's change shows on the next one). */
export function useAgentFolders(api: AgentFoldersApi): AgentFolders {
  const [state, setState] = useState<Pick<AgentFolders, 'status' | 'items'>>({ status: 'loading', items: [] });
  // A read that started before a later one may answer after it; only the latest counts.
  const latest = useRef(0);
  const load = useCallback(() => {
    const ticket = ++latest.current;
    return api.list().then(
      items => { if (ticket === latest.current) setState({ status: 'ready', items }); },
      () => { if (ticket === latest.current) setState(current => ({ ...current, status: current.items.length ? 'ready' : 'error' })); },
    );
  }, [api]);
  useEffect(() => { void load(); }, [load]);
  const change = useCallback(async (operation: () => Promise<unknown>) => {
    let problem: string | undefined;
    try {
      await operation();
    } catch (error) {
      problem = folderProblem(error);
    }
    await load();
    return problem;
  }, [load]);
  return {
    ...state,
    retry: () => { void load(); },
    create: name => change(() => api.create(name)),
    rename: (id, name) => change(() => api.rename(id, name)),
    remove: id => change(() => api.remove(id)),
    file: (agentId, folderId) => change(() => api.file(agentId, folderId)),
    unfile: agentId => change(() => api.unfile(agentId)),
  };
}
