import { z } from 'zod';

// ---- Action levels -------------------------------------------------------
// A0 ask / read: answer questions, summarise, look things up. No side effects.
// A1 draft: produce drafts visible only to the asker (no shared state changes).
// A2 internal write: change shared internal state (create work items, post in channels, update status).
// A3 external or irreversible: anything leaving the company or hard to undo
//    (send email or messages to outsiders, merge, pay, delete, change permissions).
export const actionLevel = z.enum(['A0', 'A1', 'A2', 'A3']);
export type ActionLevel = z.infer<typeof actionLevel>;
export const actionLevelRank: Readonly<Record<ActionLevel, number>> = { A0: 0, A1: 1, A2: 2, A3: 3 };

// ---- Agent use levels (OpenFGA relations on an agent) ---------------------
// ask     → may send A0 work.
// assign  → may send A0–A2 work.
// approve → may send A0–A3 work and approve A3 approval cards for this agent.
export const useLevel = z.enum(['ask', 'assign', 'approve']);
export type UseLevel = z.infer<typeof useLevel>;
export const maxActionForUse: Readonly<Record<UseLevel, ActionLevel>> = { ask: 'A0', assign: 'A2', approve: 'A3' };

export function useAllows(level: UseLevel, action: ActionLevel): boolean {
  return actionLevelRank[action] <= actionLevelRank[maxActionForUse[level]];
}

export const taskEntryKind = z.enum(['agent_dm', 'channel', 'staff', 'api', 'schedule', 'dispatch', 'a2a_reply']);
export type TaskEntryKind = z.infer<typeof taskEntryKind>;
export const defaultActionCeiling: Readonly<Record<TaskEntryKind, ActionLevel>> = {
  agent_dm: 'A1', channel: 'A0', staff: 'A1', api: 'A0', schedule: 'A0', dispatch: 'A1', a2a_reply: 'A0',
};

/** The action level a task from `entry` starts with when the asker holds `use` on the agent. */
export function entryCeiling(entry: TaskEntryKind, use: UseLevel): ActionLevel {
  const table = defaultActionCeiling[entry];
  const byUse = maxActionForUse[use];
  return actionLevelRank[table] <= actionLevelRank[byUse] ? table : byUse;
}

export const entryKindFrom = (origin: string | undefined, entry: TaskEntryKind | undefined): TaskEntryKind =>
  origin === 'schedule' ? 'schedule' : entry ?? 'staff';

/**
 * Entries whose root task has a person asking who may raise the level mid-task (§5.2). A channel @ has no single
 * asker and a schedule has nobody watching: neither may ask to raise. A2A replies are not in the set, but what refuses
 * them today is that they run as handoff children (parent_task_id), which never raise, whatever their entry.
 */
export const raiseEntryKinds: ReadonlySet<TaskEntryKind> = new Set<TaskEntryKind>(['agent_dm', 'staff', 'api', 'dispatch']);

// ---- Data classification --------------------------------------------------
export const dataLevel = z.enum(['public', 'internal', 'confidential', 'secret']);
export type DataLevel = z.infer<typeof dataLevel>;
export const dataLevelRank: Readonly<Record<DataLevel, number>> = { public: 0, internal: 1, confidential: 2, secret: 3 };

/** The highest data level a person, or a company agent at that position, may read (authz/model.fga read_<level>). */
export const tierDataCeiling: Readonly<Record<'core' | 'inner' | 'outer' | 'guest', DataLevel>> = {
  core: 'secret', inner: 'confidential', outer: 'internal', guest: 'public',
};

export function defaultDataLevel(position: 'core' | 'inner' | 'outer' | 'guest' | null | undefined): DataLevel {
  const ceiling = position ? tierDataCeiling[position] : 'internal';
  return dataLevelRank[ceiling] < dataLevelRank.internal ? ceiling : 'internal';
}

export const aiAccountKind = z.enum(['personal', 'company']);
export type AiAccountKind = z.infer<typeof aiAccountKind>;

export const aiAllowedFor: Readonly<Record<DataLevel, readonly AiAccountKind[]>> = {
  public: ['personal', 'company'],
  internal: ['personal', 'company'],
  confidential: ['personal', 'company'],
  secret: ['personal', 'company'],
};

export function aiMayProcess(level: DataLevel, account: AiAccountKind): boolean {
  return aiAllowedFor[level].includes(account);
}

// ---- Delegation chain -----------------------------------------------------
// person → 幕僚 Agent → team agent → one more agent. Each hop re-checks the original asker.
export const maxHops = 3;
export const maxFanOut = 5;
// …and at most this many tasks per 幕僚 request across all levels.
export const maxTasksPerRequest = 15;

export const staffAiPerDay = 50;
// The server falls a plan back to the rules this long after it was made; the Bridge stops the engine sooner.
export const staffPlanTimeoutMs = 90_000;
export const staffPlanBridgeTimeoutMs = 60_000;
// One turn, a small budget (Claude Agent SDK maxTurns, maxBudgetUsd).
export const staffPlanMaxTurns = 1;
export const staffPlanMaxBudgetUsd = 0.25;
// The candidates the AI is offered (AI-5): at most 20 cards, each cut to 1000 characters, 8000 in all.
export const staffPlanCandidatesMax = 20;
export const staffPlanCardMax = 1000;
export const staffPlanCardsMax = 8000;
// An agent may appear only once in a chain (a handoff back to an agent already in it is refused: 'loop').

export const a2aAgentDailyLimit = 15;
export const a2aOwnerDailyLimit = 30;
export const a2aOwnerHourlyLimit = 10;
// A reply chain is at most this many messages deep (3 round trips); the last one asks for no reply.
export const a2aThreadRoundTrips = 3;
export const a2aMaxDepth = 3;
// W-4: how often one person's Agents may ask another person's Agents (per pair of people).
export const a2aAskerPairDailyLimit = 10;
export const a2aAskerPairHourlyLimit = 5;
// W-7: how often an Agent message may @-mention one person (per hour, per day).
export const a2aMentionHourlyLimit = 3;
export const a2aMentionDailyLimit = 10;
// Several asked Agents: their replies are merged for the asker when all replied or after this long.
export const a2aMergeTimeoutMs = 10 * 60 * 1000;

export const maxDispatchTransfers = 3;
export const dispatchAutoCaps = { perDay: 10, perHour: 3, perAssigneePerDay: 3 } as const;
export const maxDispatchUnconfirmed = 10;
export const dispatchCapTimeZone = 'Asia/Taipei';
export const dispatchAutoAcceptHours = 72;

// ---- Emergency stop -------------------------------------------------------
// Every running or queued task in scope must reach a final state within this time.
export const emergencyStopDeadlineMs = 10000;
// Bridges poll at least this often, so a stop reaches them in time.
export const bridgeHeartbeatMs = 3000;
