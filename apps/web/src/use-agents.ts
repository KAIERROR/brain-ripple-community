import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { ApiFailure } from './api.ts';
import type { MyPermissions, Tier } from '@brain-ripple/contracts/members';

import type { Agent, AgentsApi, AgentTask, Approval, Bridge, StaffMessage, TenantRole } from './agents-api.ts';
import { withShownName } from './agent-name.ts';
import { createLoader, startPolling } from './hooks/core.ts';
import { useSnapshotList } from './use-chat.ts';
import type { ChatState } from './use-chat.ts';

function upsert<T extends { id: string }>(list: readonly T[], item: T) {
  return list.some(current => current.id === item.id)
    ? list.map(current => current.id === item.id ? item : current) : [...list, item];
}

export function isOpen(task: AgentTask) {
  return !finalTaskStatuses.includes(task.status);
}

/** A REST read can land after a newer live update: never move a task back to an older or still-open state. */
export function newerTask(current: AgentTask | undefined, next: AgentTask) {
  if (!current) return next;
  if (!isOpen(current) && isOpen(next)) return current;
  if (current.output_removed && !next.output_removed) return current;
  return next.updated_at < current.updated_at ? current : next;
}
const keep = (map: Map<string, AgentTask>, task: AgentTask) => new Map(map).set(task.id, newerTask(map.get(task.id), task));

export function isRewritten(before: AgentTask | undefined, next: AgentTask) {
  if (next.output_removed && !before?.output_removed) return true;
  return before?.updated_at === next.updated_at && before.status === next.status && before.progress === next.progress;
}
/** Finished tasks on screen read one by one after a reconnect, when the newest list no longer holds them. */
const maxReadAgain = 20;

/** Tasks read again, without moving one back. The same map when nothing changed, so that nothing is drawn or read for it. */
export function mergeRead(current: Map<string, AgentTask>, read: readonly AgentTask[]) {
  return read.filter(task => JSON.stringify(task) !== JSON.stringify(current.get(task.id))).reduce((map, task) => keep(map, task), current);
}

export const runningReadMs = 10_000;
/**
 * Read the open tasks again every runningReadMs: the server marks a running task as one that may control my computer
 * without sending an event. Failed reads are left to the next one, except that a session that ended is told.
 */
export function rereadRunning(tasks: AgentsApi['tasks'], onTasks: (tasks: AgentTask[]) => void, onEnded: (problem: ApiFailure) => void,
  options: Parameters<typeof startPolling>[2] = {}) {
  const loader = createLoader({
    load: () => tasks(), onData: onTasks,
    onError: problem => { if (problem instanceof ApiFailure && problem.status === 401) onEnded(problem); },
  });
  const stop = startPolling(loader.run, runningReadMs, options);
  return () => { stop(); loader.stop(); };
}

/**
 * My Brain Bridges, read again when the person comes back to the window or the connection does (one paired or signed in
 * meanwhile). Undefined until they were read once; a read that fails keeps the last answer: not known is never 「none」.
 */
function useBridges(api: Pick<AgentsApi, 'bridges'>, resync: number) {
  const [bridges, setBridges] = useState<Bridge[]>();
  const asked = useRef(0);
  const shown = useRef(0);
  const readBridges = useCallback(() => {
    const turn = ++asked.current;
    api.bridges().then(list => {
      if (turn < shown.current) return;
      shown.current = turn;
      setBridges(list);
    }, () => { /* settings can still be opened */ });
  }, [api]);
  useEffect(() => {
    readBridges();
    window.addEventListener('focus', readBridges);
    return () => { window.removeEventListener('focus', readBridges); };
  }, [readBridges, resync]);
  return { bridges, readBridges };
}

/**
 * Only the list says which Mac may allow an MCP tool for the whole conversation (allow_tool_bridge_id); a card that came by
 * itself does not. Nothing else of the cards here changes: one answered while the list was read does not come back.
 * A read that fails leaves the card with its other buttons.
 */
export async function readToolMac(card: Approval, read: AgentsApi['approvals'], change: (next: (current: Approval[]) => Approval[]) => void) {
  if (!card.action.startsWith('mcp.')) return;
  const listed = await read().catch((): Approval[] => []);
  change(current => current.map(item => {
    const opener = listed.find(found => found.id === item.id)?.allow_tool_bridge_id;
    return opener === undefined ? item : { ...item, allow_tool_bridge_id: opener };
  }));
}

export function useAgents(api: AgentsApi, chat: Pick<ChatState, 'subscribe' | 'resync' | 'fail'>) {
  const [role, setRole] = useState<TenantRole>('member');
  const [permissions, setPermissions] = useState<MyPermissions>();
  const [tier, setTier] = useState<Tier>();
  const [companyName, setCompanyName] = useState<string>();
  // Whether GET /api/me has answered: until then the role and permissions above are only the defaults.
  const [identity, setIdentity] = useState<'loading' | 'ok' | 'failed'>('loading');
  // An Agent created (or changed) here while the list is being read is newer than that answer: it is kept.
  const [agents, agentList] = useSnapshotList<Agent>();
  const [tasks, setTasks] = useState(new Map<string, AgentTask>());
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [staff, setStaff] = useState<StaffMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  // `loaded` is also true after a failed read; this one says whether the open tasks are really the server's.
  const [openTasksRead, setOpenTasksRead] = useState<'loading' | 'ok' | 'failed'>('loading');
  const { subscribe, resync, fail } = chat;
  const [rewrites, setRewrites] = useState(0);
  const tasksRef = useRef(tasks);
  useEffect(() => { tasksRef.current = tasks; }, [tasks]);
  const failRef = useRef(fail);
  useEffect(() => { failRef.current = fail; }, [fail]);
  const { bridges, readBridges } = useBridges(api, resync);

  const report = useCallback((problem: unknown) => {
    if (problem instanceof ApiFailure && problem.status === 404) return;
    failRef.current(problem);
  }, []);

  // Two reads overlap while the page opens (its own, and the one when the connection is there): an answer asked for
  // earlier that comes later does not put back what the newer one replaced.
  const asked = useRef(0);
  const shown = useRef(0);
  const refresh = useCallback(async () => {
    const turn = ++asked.current;
    const applyAgents = agentList.read();
    try {
      const [, list, open, pending, page] = await Promise.all([
        api.me().then(me => {
          setRole(me.tenant_role);
          setPermissions(me.permissions);
          setTier(me.tier);
          setCompanyName(me.tenant_name);
          setIdentity('ok');
        }, (problem: unknown) => {
          // A later failure does not forget who was already known.
          setIdentity(current => current === 'ok' ? 'ok' : 'failed');
          throw problem;
        }),
        api.agents(), api.tasks(), api.approvals(), api.staffMessages(),
      ]);
      if (turn < shown.current) { applyAgents(); return; }
      shown.current = turn;
      applyAgents(list.map(withShownName));
      setTasks(current => {
        // Keep finished tasks already on screen (their cards stay); replace the open set with the server's.
        const merged = new Map([...current].filter(([, task]) => !isOpen(task)));
        for (const task of open) merged.set(task.id, newerTask(current.get(task.id), task));
        return merged;
      });
      setOpenTasksRead('ok');
      setApprovals(pending);
      setStaff(current => [...page.items, ...current.filter(message => message.agent_id)]);
    } catch (problem) {
      applyAgents();
      if (turn < shown.current) return;
      setOpenTasksRead('failed');
      report(problem);
    } finally {
      setLoaded(true);
    }
  }, [api, report, agentList]);

  const apply = useCallback((event: ServerEvent) => {
    switch (event.type) {
      case 'task.updated':
        if (isRewritten(tasksRef.current.get(event.task.id), event.task)) setRewrites(count => count + 1);
        setTasks(current => keep(current, event.task));
        break;
      case 'approval.requested':
        setApprovals(current => upsert(current, event.approval));
        void readToolMac(event.approval, () => api.approvals(), setApprovals);
        break;
      case 'approval.decided':
        setApprovals(current => current.filter(item => item.id !== event.approval.id));
        break;
      case 'staff_message.created':
        // My own message also comes back on my other connections; the id makes it idempotent.
        setStaff(current => upsert(current, event.message));
        break;
      case 'agent.status':
        agentList.change(current => current.map(agent => agent.id === event.agent_id ? { ...agent, status: event.status } : agent));
        break;
      default:
        break;
    }
  }, [api, agentList]);

  useEffect(() => { void Promise.resolve().then(refresh); }, [refresh, resync]);
  useEffect(() => {
    const finished = [...tasksRef.current.values()].filter(task => !isOpen(task));
    if (finished.length === 0) return;
    let active = true;
    const readAgain = (found: readonly AgentTask[]) => {
      if (active) setTasks(current => found.reduce((map, task) => map.has(task.id) ? keep(map, task) : map, current));
    };
    void (api.recentTasks?.() ?? Promise.resolve([])).catch(() => []).then(recent => {
      readAgain(recent);
      const read = new Set(recent.map(task => task.id));
      for (const { id } of finished.filter(task => !read.has(task.id)).slice(-maxReadAgain)) {
        api.task(id).then(task => { readAgain([task]); }, () => { /* hidden or gone: the card stays as it was */ });
      }
    });
    return () => { active = false; };
  }, [api, resync]);
  // The 幕僚's own messages after a removal (an Agent conversation reads its thread again: `resync` below).
  useEffect(() => {
    if (rewrites === 0) return;
    let active = true;
    api.staffMessages().then(page => {
      if (active) setStaff(current => page.items.reduce((list, message) => upsert(list, message), current));
    }, report);
    return () => { active = false; };
  }, [api, rewrites, report]);
  useEffect(() => subscribe(apply), [subscribe, apply]);
  useEffect(() => api.listen?.(apply), [api, apply]);

  // Only the Agent list (e.g. one created in another tab). A full refresh here could race live task updates.
  const reloadAgents = useCallback(async () => {
    const applyAgents = agentList.read();
    try {
      applyAgents((await api.agents()).map(withShownName));
    } catch (problem) {
      applyAgents();
      report(problem);
    }
  }, [api, report, agentList]);

  const remember = useCallback((task: AgentTask) => {
    setTasks(current => keep(current, task));
  }, []);
  const addStaff = useCallback((message: StaffMessage) => { setStaff(current => upsert(current, message)); }, []);
  const addAgent = useCallback((agent: Agent) => { agentList.change(current => upsert(current, withShownName(agent))); }, [agentList]);
  const settle = useCallback((approval: Approval) => {
    setApprovals(current => current.filter(item => item.id !== approval.id));
  }, []);

  const openTasks = useMemo(() => [...tasks.values()].filter(isOpen)
    .sort((a, b) => b.created_at.localeCompare(a.created_at)), [tasks]);
  const running = openTasks.some(task => task.status === 'running');
  useEffect(() => running ? rereadRunning(() => api.tasks(), read => {
    setTasks(current => mergeRead(current, read));
  }, report) : undefined, [running, api, report]);
  const agentMap = useMemo(() => new Map(agents.map(agent => [agent.id, agent])), [agents]);

  return {
    api, role, permissions, tier, companyName, identity,
    isAdmin: permissions ? permissions.manage_team_agents : role === 'owner' || role === 'admin', agents, agentMap, tasks, openTasks, openTasksRead, approvals, staff,
    // Counts reconnects and rewritten work: what reads its own history reads it again when this changes.
    loaded, resync: resync + rewrites, refresh, reloadAgents, remember, addStaff, addAgent, settle, report, bridges, readBridges,
  };
}

export type AgentsState = ReturnType<typeof useAgents>;

