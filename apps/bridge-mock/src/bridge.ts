import { randomUUID } from 'node:crypto';
import {
  bridgeBatchHeader, bridgeNotMemberError, bridgePaths, claimResponse, completeRequest, eventsRequest, eventsResponse, heartbeatRequest,
  heartbeatResponse,
} from '@brain-ripple/contracts/bridge';
import type { BridgeEvent, BridgeFeature, DeviceCapability } from '@brain-ripple/contracts/bridge';
import type { KbDocDetail, KbSearchResult, KbTree } from '@brain-ripple/contracts/kb';
import type { BridgeStdinIdentity } from '@brain-ripple/contracts/desktop';
import type {
  ChangeDraftChannelResult, ChangeDraftCreate, ChangeDraftCreateResult, ChangeDraftPeopleResult,
} from '@brain-ripple/contracts/change-drafts';
import type { DriveReadResult, DriveSearchResult } from '@brain-ripple/contracts/drive';
import type { MemoryBridgeSaveResult, MemoryBridgeSearchResult } from '@brain-ripple/contracts/memory';
import type { tableCreate, TableDetail, TableList, TableQaPage, tableQaQuery, TableRefusal, TableRow, tableRowUpdate } from '@brain-ripple/contracts/tables';
import { attachmentMaxBytes } from '@brain-ripple/contracts/attachments';
import { chatApiError } from '@brain-ripple/contracts/chat';
import { bridgeHeartbeatMs } from '@brain-ripple/contracts/policy';
import { bridgeTakeoverState, takeoverPaths } from '@brain-ripple/contracts/takeover-payment';
import type { ActionLevel } from '@brain-ripple/contracts/policy';
import { cutForSending } from '@brain-ripple/contracts/text';
import type { z } from 'zod';

import { answersOnly, askableAgents, ownerAnswerMaxMs, withoutActions } from './agent-part.ts';
import type { AgentSpeech, AgentSpeechResult } from './agent-part.ts';
import { computerUseApproved } from './desktop-proof.ts';

import { chooseAccount, parseScript, staffPlanReply, type AccountSummary, type BridgeTask, type ErrorKind } from './scenario.ts';

type CompleteRequest = z.infer<typeof completeRequest>;
type ApprovalEntry = z.infer<typeof heartbeatResponse>['approvals'][number];
type RaiseDecision = NonNullable<z.infer<typeof heartbeatResponse>['level_raises']>[number];
type DecisionDelivery = NonNullable<z.infer<typeof heartbeatResponse>['decisions']>[number];
type DispatchUpdate = NonNullable<z.infer<typeof heartbeatResponse>['dispatch_updates']>[number];
export type DecisionCardAsk = Omit<Extract<BridgeEvent, { type: 'decision_request' }>, 'type'>;
export interface DecisionAnswer { option_id: string | null; note: string; outcome: DecisionDelivery['outcome'] }
/** what a runner puts on a 「請你接手」 card (bridge.ts takeover_request without its type). */
export type TakeoverAsk = Omit<Extract<BridgeEvent, { type: 'takeover_request' }>, 'type'>;
/** done: the person pressed 「完成了，繼續」. unattended: a schedule or webhook run, nobody to ask. waited: another card of
 *  this person was open; it ended, and no card was made for this one. refused: no card for another reason. */
export type TakeoverEnd = 'done' | 'unattended' | 'waited' | 'refused';
export { askableAgents } from './agent-part.ts';
export type { AgentSpeechResult } from './agent-part.ts';
export type EventsResponse = z.infer<typeof eventsResponse>;
/** What a runner may follow of its own approval card. `waiting`: the card is open. `rejected`: the answer to this card was a
 *  plain no; a takeover, a cut-off wait and a card the service refused at once do not call it. */
export interface ActionCard {
  waiting?: (approvalId?: string) => void;
  rejected?: () => void;
}
export type BridgeExecution = (task: BridgeTask, tools: {
  signal: AbortSignal;
  emit: (events: BridgeEvent[]) => Promise<EventsResponse>;
  /** tooLong: no card was made, because one could not show all of it; nobody refused it. */
  requestAction: (event: Extract<BridgeEvent, { type: 'action_request' }>, takenOver?: () => void, tooLong?: () => void,
    card?: ActionCard) => Promise<boolean>;
  kb?: BridgeKbTools;
  repo?: BridgeRepoTools;
  drive?: BridgeDriveTools;
  /** Agent DM tasks only (claimed with `stream: true`): asks the asker to raise THIS task's limit (≤ A2) and waits
   *  for the card. The new limit when approved; null when the service refused it (above A2, ask-only asker, already
   *  at that limit) or the asker rejected it. */
  requestLevelRaise?: (toLevel: ActionLevel, reason: string) => Promise<ActionLevel | null>;
  /** Agent DM tasks only: a piece of the reply while it is written. Batched (streamBatchMs / streamBatchChars) and
   *  sent as text_delta; emit() and complete send what is buffered first, so the service sees the same order. */
  streamText?: (text: string) => void;
  /** 補充指示 for this running task, in order; ones that arrived before the listener are given to it first.
   *  Returns the unsubscribe. The service only sends them for Agent DM tasks. */
  onInstruction?: (listener: (body: string) => void) => () => void;
  onDispatchUpdate?: (listener: (update: DispatchUpdate) => void) => () => void;
  /** Agent DM tasks only: bytes of one of this task's attachments (PDF, images; text arrives inline). */
  attachment?: (attachmentId: string) => Promise<Uint8Array>;
  /** Asks the asker to choose (decision card) and waits for the answer; null when the service refused the card.
   *  A card left unanswered past its due time with on_timeout 'stay' keeps the run waiting. */
  requestDecision?: (card: DecisionCardAsk) => Promise<DecisionAnswer | null>;
  /** Asks other Agents (only where askableAgents gives a list). Sent once, never again by itself; when the owner has to look
   *  at the question first, it waits for the owner. */
  askAgents?: (question: AgentSpeech) => Promise<AgentSpeechResult>;
  // ---- Takeover by the person ----
  /** Asks the asker to take over the Agent browser and waits for the card. Returns only when the Agent may go on as far
   *  as the service knows; cancelled ends the run as stopped, expired as on_hold. */
  requestTakeover?: (card: TakeoverAsk) => Promise<TakeoverEnd>;
  /** The Agent's memory for this task: only when the claim says `memory.tools` (the server decides everything else). */
  memory?: BridgeMemoryTools;
  /** The workspace's shared tables, always as the task's asker (undefined when the Bridge offers none). */
  tables?: BridgeTableTools;
  /** Preparing one change to a person, for the asker to press: only when the claim says `change_drafts`. */
  changeDrafts?: BridgeChangeDraftTools;
}) => Promise<CompleteRequest>;

export interface BridgeKbTools {
  list(): Promise<KbTree>;
  search(query: string, limit?: number): Promise<KbSearchResult>;
  read(docId: string): Promise<KbDocDetail>;
}

export interface BridgeDriveTools {
  search(query: string, limit?: number): Promise<DriveSearchResult>;
  read(fileId: string): Promise<DriveReadResult>;
}

export interface BridgeMemoryTools {
  save(body: string, toolsUsed?: readonly string[]): Promise<MemoryBridgeSaveResult>;
  search(query: string, limit?: number): Promise<MemoryBridgeSearchResult>;
}

/**
 * What one table call came to. The service's "no" is an answer for the model, not an error of the run:
 * `refused` a rule (tableRefusal; stale_row carries the row as it is now), `not_found` also a table the asker cannot
 * read, `busy` still over the rate limit after waiting, `changed` the table was changed during the call, `unsure` a
 * write whose answer never came (it may be there).
 */
export type TableCall<T> = { outcome: 'ok'; value: T }
  | { outcome: 'refused'; reason: TableRefusal; row?: TableRow }
  | { outcome: 'not_found' | 'forbidden' | 'bad_request' | 'busy' | 'changed' | 'unsure' };

/** Shared tables through the service (contracts tableQaBridgePaths), which checks every rule at every call. */
export interface BridgeTableTools {
  list(): Promise<TableCall<TableList>>;
  query(tableId: string, input: z.input<typeof tableQaQuery>): Promise<TableCall<TableQaPage>>;
  create(input: z.infer<typeof tableCreate>): Promise<TableCall<TableDetail>>;
  insert(tableId: string, rows: TableRow['cells'][]): Promise<TableCall<{ items: TableRow[] }>>;
  update(tableId: string, rowId: string, input: z.infer<typeof tableRowUpdate>): Promise<TableCall<TableRow>>;
}

/** What a change-draft call came to besides the service's own answer: `unavailable` this run has no such tools (any more),
 *  `busy` still over the rate limit after waiting, `unsure` a card whose answer never came (it may be there). */
export type ChangeDraftCall<T> = T | { outcome: 'unavailable' | 'bad_request' | 'busy' | 'unsure' };

/** Looking people and channels up, and preparing one change (contracts changeDraftBridgePaths). Nothing here applies one. */
export interface BridgeChangeDraftTools {
  people(query: string): Promise<ChangeDraftCall<ChangeDraftPeopleResult>>;
  channels(query: string): Promise<ChangeDraftCall<ChangeDraftChannelResult>>;
  create(input: ChangeDraftCreate): Promise<ChangeDraftCall<ChangeDraftCreateResult>>;
}

export interface BridgeRepoTools {
  list(repo: string, path?: string): Promise<RepoListing>;
  read(repo: string, path: string): Promise<string>;
}

export interface RepoListing { items: { path: string; type: 'file' | 'dir' }[] }

/** `owner/name` of each GitHub reference the asker attached to this task (lower case). */
export function taskRepos(task: Pick<BridgeTask, 'github'>) {
  const repos = new Set<string>();
  for (const ref of task.github ?? []) {
    const match = /^https:\/\/github\.com\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,99})\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,99})(?:[/?#]|$)/.exec(ref.uri);
    if (match?.[1] && match[2]) repos.add((match[1] + '/' + match[2].replace(/\.git$/, '')).toLowerCase());
  }
  return repos;
}

export function scopedRepoTools(repo: BridgeRepoTools | undefined, task: Pick<BridgeTask, 'github'>): BridgeRepoTools | undefined {
  const allowed = taskRepos(task);
  if (!repo || !allowed.size) return undefined;
  const check = (name: string) => {
    if (!allowed.has(name.toLowerCase())) throw new Error('repo not attached to this task');
  };
  return {
    list: async (name, path) => { check(name); return repo.list(name, path); },
    read: async (name, path) => { check(name); return repo.read(name, path); },
  };
}


export interface BridgeOptions {
  apiUrl: string;
  token: string;
  accounts: AccountSummary[];
  deviceCapabilities?: readonly DeviceCapability[];
  execute?: BridgeExecution;
  features?: BridgeFeature[];
  /** ≤ 3000 (contract bridgeHeartbeatMs). Default 1000 so a stop arrives quickly. */
  heartbeatMs?: number;
  /** How long an Agent's question or answer waits for its owner's card. Default ownerAnswerMaxMs. */
  ownerAnswerMs?: number;
  /** Tasks run at the same time. Default 5. */
  maxTasks?: number;
  /** [慢] runs slowSteps steps, one every slowStepMs. Default 30 × 1000 ms. */
  slowSteps?: number;
  slowStepMs?: number;
  /** kb and drive get the task's signal: it aborts when the task is stopped or the Bridge ends. */
  kb?: (taskId: string, signal: AbortSignal) => BridgeKbTools | undefined;
  repo?: BridgeRepoTools;
  drive?: (taskId: string, signal: AbortSignal) => BridgeDriveTools | undefined;
  memory?: (taskId: string) => BridgeMemoryTools | undefined;
  /** Shared-table tools for a running task; `signal` ends a wait when the run ends. undefined = none. */
  tables?: (taskId: string, signal: AbortSignal) => BridgeTableTools | undefined;
  /** Change-draft tools for a task whose claim offers them. undefined = none. */
  changeDrafts?: (taskId: string, signal: AbortSignal) => BridgeChangeDraftTools | undefined;
  log?: (line: string) => void;
  /**
   * How the Bridge waits before retrying a 503 or a lost connection (task calls and claim). Default: a real, abortable
   * sleep. Tests pass one that records the delays and returns at once, so they check the backoff without real time.
   */
  backoff?: (delayMs: number, what: string, signal: AbortSignal) => Promise<void>;
  onRunning?: (count: number) => void;
  onHeartbeat?: (answer: z.infer<typeof heartbeatResponse>) => void;
  desktop?: BridgeStdinIdentity;
  computerUse?: { enabled: () => boolean | Promise<boolean>; heard: (enabled: boolean, keyMatches: boolean) => void };
  onNotMember?: (localKey: string) => Promise<void>;
  /** Nothing is asked of the service before this is over, whatever comes of it. */
  before?: Promise<unknown>;
  /** Runs while the Bridge stops, which waits for it. `rejected`: the service does not take this Bridge any more. */
  beforeEnd?: (rejected: boolean, limitMs: number) => Promise<void>;
}

export class HttpError extends Error {
  readonly status: number;
  readonly localKey: string | undefined;
  readonly retryAfterMs: number;
  /** Another batch was sent under this batch's number (409 BATCH_MISMATCH). */
  readonly batchMismatch: boolean;
  constructor(status: number, message: string, localKey?: string, retryAfterMs = 0, batchMismatch = false) {
    super(message);
    this.status = status;
    this.localKey = localKey;
    this.retryAfterMs = retryAfterMs;
    this.batchMismatch = batchMismatch;
  }
}

/** The error for a failed response. A 401 whose body is BRIDGE_NOT_MEMBER carries the key to forget (K-3); a 409 says
 *  whether it is about the batch's number. */
async function httpFailure(response: Response, path: string) {
  let localKey: string | undefined;
  let batchMismatch = false;
  if (response.status === 401) {
    try {
      localKey = bridgeNotMemberError.parse(await response.json()).local_key;
    } catch {
      // A plain 401: the token is unknown, revoked or expired; nothing is deleted.
    }
  } else if (response.status === 409) {
    try {
      batchMismatch = chatApiError.parse(await response.json()).error.code === 'BATCH_MISMATCH';
    } catch {
      // Any other 409 body: the task is final.
    }
  } else {
    await response.body?.cancel();
  }
  const seconds = Number(response.headers.get('retry-after') ?? 0);
  return new HttpError(response.status, `${path} → HTTP ${String(response.status)}${batchMismatch ? ' BATCH_MISMATCH' : ''}`, localKey,
    seconds > 0 ? seconds * 1000 : 0, batchMismatch);
}

export function memberLeftKey(error: unknown) {
  return error instanceof HttpError && error.status === 401 ? error.localKey : undefined;
}

class Stopped extends Error {}

/** text_delta batching: a batch goes out after this long, or as soon as it holds this many characters. */
export const streamBatchMs = 250;
export const streamBatchChars = 4000;

/** Splits text into pieces of at most `size` UTF-16 units without cutting a surrogate pair. */
export function textPieces(text: string, size = 20000) {
  const pieces: string[] = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + size, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
    pieces.push(text.slice(at, end));
    at = end;
  }
  return pieces;
}

/** The longest answer the contract takes from one Agent to another (agent_message). */
const agentAnswerMax = 4000;

/** Longest wait between retries of a 429, a 503 or a connection error (contract: ≤ 5 s). */
export const maxRetryDelayMs = 5000;

export type Failure = 'revoked' | 'task_gone' | 'task_final' | 'retry' | 'other';

/** How the contract says a Bridge must treat an error from a Bridge-token route. */
export function classifyFailure(error: unknown): Failure {
  if (error instanceof HttpError) {
    if (error.status === 401) return 'revoked';
    if (error.status === 403 || error.status === 404) return 'task_gone';
    if (error.status === 409) return 'task_final';
    if ([429, 502, 503, 504].includes(error.status)) return 'retry';
    return 'other';
  }
  // fetch() rejects with TypeError on refused/reset connections; AbortSignal.timeout gives TimeoutError.
  if (error instanceof TypeError) return 'retry';
  if (error instanceof Error && error.name === 'TimeoutError') return 'retry';
  return 'other';
}

/** Backoff for attempt n (0-based): 250 ms, 500 ms, 1 s, 2 s, 4 s, then 5 s. */
export function retryDelay(attempt: number) {
  return Math.min(maxRetryDelayMs, 250 * 2 ** Math.min(attempt, 10));
}

export interface RunningBridge {
  /** Resolves when the Bridge has stopped (after stop(), or a revoked token). */
  done: Promise<void>;
  /** Stops claiming, reports running tasks as stopped, then resolves `done`. */
  stop(): Promise<void>;
  /** Ends these tasks the way the service does; an id that does not run is skipped. `why`: what their result says. */
  stopTasks(ids: readonly string[], why?: string): void;
  runningTaskIds(): string[];
}

export function startBridge(options: BridgeOptions): RunningBridge {
  const heartbeatMs = options.heartbeatMs ?? 1000;
  if (heartbeatMs > bridgeHeartbeatMs) throw new Error(`heartbeatMs must be ≤ ${String(bridgeHeartbeatMs)}`);
  const maxTasks = options.maxTasks ?? 5;
  const slowSteps = options.slowSteps ?? 30;
  const slowStepMs = options.slowStepMs ?? 1000;
  const log = options.log ?? noop;
  const backoff = options.backoff ?? ((delayMs: number, _what: string, signal: AbortSignal) => sleep(delayMs, signal));
  const lifetime = new AbortController();
  // Ends first: a Bridge that stops asks for no more work.
  const claiming = new AbortController();
  interface Running {
    abort: AbortController;
    /** Steps that wait for a person, by the id of their own card. */
    waiting: Map<string, (entry: ApprovalEntry) => void>;
    /** Answers heard before the step's `pending` reply arrived, by card id. Gone when the run ends. */
    early: Map<string, ApprovalEntry>;
    raise?: (decision: RaiseDecision) => void;
    /** 補充指示 that arrived before a listener; the listener gets them first. */
    instructions: string[];
    listener?: (body: string) => void;
    updates: DispatchUpdate[];
    updated?: (update: DispatchUpdate) => void;
    decision?: (answer: DecisionDelivery) => void;
    kept?: boolean;
    /** What its result says when it was stopped for a reason of this computer. */
    why?: string;
  }
  const running = new Map<string, Running>();
  const pendingRaises = new Map<string, RaiseDecision>();
  const pendingDecisions = new Map<string, DecisionDelivery>();
  const usedApprovalIds = new Set<string>();
  let desktopKeyMismatch = false;
  const stoppingNow = () => lifetime.signal.aborted;
  const claimsOver = () => claiming.signal.aborted;
  const state: { stopping: Promise<void> | null; fatal: Error | null; left: string | null; claims: boolean } =
    { stopping: null, fatal: null, left: null, claims: true };

  /** `unanswered` ends the request only until its answer begins: an answer that has begun is read to its end. */
  async function request<T>(path: string, body: unknown, schema: z.ZodType<T> | null, timeoutMs = 10000,
    unanswered?: AbortSignal, batch?: string): Promise<T | undefined> {
    unanswered?.throwIfAborted();
    const waiting = new AbortController();
    const quit = () => { waiting.abort(); };
    unanswered?.addEventListener('abort', quit, { once: true });
    const response = await fetch(new URL(path, options.apiUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json',
        ...(batch !== undefined && { [bridgeBatchHeader]: batch }) },
      body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), lifetime.signal, waiting.signal]),
    }).finally(() => { unanswered?.removeEventListener('abort', quit); });
    if (!response.ok) throw await httpFailure(response, path);
    if (!schema) {
      await response.body?.cancel();
      return undefined;
    }
    return schema.parse(await response.json());
  }

  async function download(path: string, signal: AbortSignal) {
    const response = await fetch(new URL(path, options.apiUrl), {
      headers: { authorization: `Bearer ${options.token}` },
      signal: AbortSignal.any([AbortSignal.timeout(30000), lifetime.signal, signal]),
    });
    if (!response.ok) throw await httpFailure(response, path);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > attachmentMaxBytes) throw new Error(`${path}: attachment larger than the limit`);
    return bytes;
  }

  // Retries a task call while the service answers 429 or 503 or cannot be reached. Gives up only when the task is
  // aborted (cancel / Bridge stop) or the error is not retryable.
  async function retrying<T>(what: string, call: () => Promise<T>, signal: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        if (signal.aborted || stoppingNow() || classifyFailure(error) !== 'retry') throw error;
        const asked = error instanceof HttpError ? error.retryAfterMs : 0;
        const delay = Math.min(maxRetryDelayMs, Math.max(retryDelay(attempt), asked));
        log(`${what}: service unavailable (${(error as Error).message}); retrying in ${String(delay)} ms`);
        await backoff(delay, what, signal);
      }
    }
  }

  function failFatal(error: unknown) {
    if (classifyFailure(error) === 'revoked') {
      const left = memberLeftKey(error);
      // The member-left answer wins over a plain 401 seen first: its key must still be forgotten.
      if (left !== undefined) state.left ??= left;
      if (!state.fatal || left !== undefined) state.fatal = error as Error;
      log(left !== undefined ? 'The owner of this Bridge left the workspace (401 BRIDGE_NOT_MEMBER); stopping.'
        : 'Bridge token rejected (401: revoked or unknown); stopping.');
      void stop();
      return true;
    }
    return false;
  }

  async function mayBegin(over: AbortSignal) {
    if (!options.before || over.aborted) return;
    let stopped = noop;
    const ended = new Promise<void>(resolve => { stopped = resolve; });
    over.addEventListener('abort', stopped, { once: true });
    await Promise.race([options.before.catch(noop), ended]);
    over.removeEventListener('abort', stopped);
  }

  // ---- Heartbeat ------------------------------------------------------------
  let serverAcceptsCapabilities = false;
  let serverHasChangeDrafts = false;
  let serverTakesStepStates = false;
  const takeoverWaiters: (() => void)[] = [];
  async function heartbeatOnce() {
    const enabled = options.computerUse ? await options.computerUse.enabled() : undefined;
    // A server from before change_drafts_v1 refuses the whole heartbeat that names it.
    const features = options.features?.filter(feature => feature !== 'change_drafts_v1' || serverHasChangeDrafts);
    const body = heartbeatRequest.parse({
      accounts: options.accounts, running_task_ids: [...running.keys()].slice(0, 20),
      ...(serverAcceptsCapabilities && { device_capabilities: options.deviceCapabilities }),
      ...(enabled !== undefined && { computer_use_enabled: enabled }),
      ...(desktopKeyMismatch && { desktop_key_mismatch: true }),
      ...(features?.length && { features }),
    });
    const answer = await required(request(bridgePaths.heartbeat, body, heartbeatResponse));
    serverAcceptsCapabilities = answer.device_capability_protocol === 1;
    serverHasChangeDrafts = answer.change_draft_protocol === 1;
    serverTakesStepStates = answer.step_state_protocol === 1;
    options.onHeartbeat?.(answer);
    if (options.desktop) desktopKeyMismatch = answer.desktop_public_key !== options.desktop.desktop_public_key;
    if (enabled !== undefined) options.computerUse?.heard(enabled, Boolean(options.desktop) && !desktopKeyMismatch);
    stopTasks(answer.cancel_task_ids);
    if (answer.takeover_waiting !== true) for (const go of takeoverWaiters.splice(0)) go();
    for (const entry of answer.approvals) {
      const task = running.get(entry.task_id);
      if (entry.decision === 'keep_draft') {
        if (task) {
          task.kept = true;
          task.abort.abort();
        }
        continue;
      }
      if (task) hearApproval(task, entry);
    }
    for (const answered of answer.decisions ?? []) {
      const task = running.get(answered.task_id);
      if (task?.decision) task.decision(answered);
      else if (task) pendingDecisions.set(answered.task_id, answered);
    }
    for (const raise of answer.level_raises ?? []) {
      const task = running.get(raise.task_id);
      if (task?.raise) task.raise(raise);
      else if (task) pendingRaises.set(raise.task_id, raise);
    }
    for (const { task_id, body: text } of answer.instructions ?? []) {
      const task = running.get(task_id);
      if (task?.listener) task.listener(text);
      else task?.instructions.push(text);
    }
    for (const update of answer.dispatch_updates ?? []) {
      const task = running.get(update.task_id);
      if (task?.updated) task.updated(update);
      else task?.updates.push(update);
    }
  }
  const heartbeatLoop = (async () => {
    await mayBegin(lifetime.signal);
    let failures = 0;
    while (!lifetime.signal.aborted) {
      let wait = heartbeatMs;
      try {
        await heartbeatOnce();
        failures = 0;
      } catch (error) {
        if (stoppingNow() || failFatal(error)) break;
        // After an API rollback, a legacy server can reject the extension. Renegotiate on the next heartbeat.
        if (error instanceof HttpError && error.status === 400) {
          serverAcceptsCapabilities = false;
          serverHasChangeDrafts = false;
          serverTakesStepStates = false;
        }
        // Any other answer (503, connection error, …) never stops the Bridge: keep the tasks and retry.
        wait = Math.min(heartbeatMs, retryDelay(failures));
        failures += 1;
        log(`heartbeat failed: ${(error as Error).message}`);
      }
      await sleep(wait, lifetime.signal).catch(noop);
    }
  })();

  // ---- Tasks ------------------------------------------------------------------
  /** A service from before step states refuses the whole request that has one: it gets the same steps without them. */
  function knownEvents(events: BridgeEvent[]) {
    if (serverTakesStepStates) return events;
    return events.filter(event => event.type !== 'step_state')
      .map(event => event.type === 'step' ? { ...event, step_id: undefined } : event);
  }

  async function sendEvents(taskId: string, signal: AbortSignal, events: BridgeEvent[]): Promise<EventsResponse> {
    const known = knownEvents(events);
    if (events.length > 0 && known.length === 0) return { results: [] };
    const body = eventsRequest.parse({ events: known });
    // One number for every try of this batch: the service may have carried out a try whose answer was lost.
    const batch = known.some(event => event.type === 'agent_ask' || event.type === 'agent_message') ? undefined : randomUUID();
    return retrying(`${taskId}: events`, () => required(request(bridgePaths.events(taskId), body, eventsResponse, undefined, undefined, batch)), signal);
  }

  function textStream(taskId: string, signal: AbortSignal) {
    let buffer = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let chain: Promise<void> = Promise.resolve();
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (buffer) {
        const pieces = textPieces(buffer);
        buffer = '';
        chain = chain.then(async () => {
          for (let at = 0; at < pieces.length; at += 50) {
            await sendEvents(taskId, signal, pieces.slice(at, at + 50).map(text => ({ type: 'text_delta' as const, text })));
          }
        }).catch((error: unknown) => {
          if (!signal.aborted) log(`${taskId}: text pieces not sent: ${(error as Error).message}`);
        });
      }
      return chain;
    };
    return {
      push(text: string) {
        if (!text || signal.aborted) return;
        buffer += text;
        if (buffer.length >= streamBatchChars) void flush();
        else timer ??= setTimeout(() => { void flush(); }, streamBatchMs);
      },
      flush,
    };
  }

  // Complete is retried until the Bridge itself stops (a cancelled task still has to report `stopped`).
  async function complete(taskId: string, body: CompleteRequest) {
    const parsed = completeRequest.parse(body);
    await retrying(`${taskId}: complete`, () => request(bridgePaths.complete(taskId), parsed, null), lifetime.signal);
  }

  /**
   * The memory, table and change-draft tools of one run. An error that a tool throws is handled like on every task
   * call: 503 and lost connections are retried (backoff ≤ 5 s); 401, 403, 404 and 409 stop the run and reach endTask
   * (401 stops the Bridge). The table and change-draft clients answer some of these themselves instead of throwing.
   * A `refused` answer is no error: the runner tells the model the fixed sentence.
   */
  function taskCall(taskId: string, kind: 'memory' | 'table' | 'change draft', abort: AbortController, ended: { error?: Error }) {
    return async <T>(what: string, work: () => Promise<T>) => {
      try {
        return await retrying(`${taskId}: ${kind} ${what}`, work, abort.signal);
      } catch (error) {
        if (classifyFailure(error) !== 'other' && !abort.signal.aborted) {
          ended.error = error instanceof Error ? error : new Error(String(error));
          abort.abort();
        }
        throw error;
      }
    };
  }

  function taskMemory(taskId: string, tools: BridgeMemoryTools, abort: AbortController, ended: { error?: Error }): BridgeMemoryTools {
    const call = taskCall(taskId, 'memory', abort, ended);
    return {
      save: (body, toolsUsed) => call('save', () => tools.save(body, toolsUsed)),
      search: (query, limit) => call('search', () => tools.search(query, limit)),
    };
  }

  /** The client itself never throws a write that may be done (`unsure`), so a retry here never writes twice. */
  function taskTables(taskId: string, tools: BridgeTableTools, abort: AbortController, ended: { error?: Error }): BridgeTableTools {
    const call = taskCall(taskId, 'table', abort, ended);
    return {
      list: () => call('list', () => tools.list()),
      query: (tableId, input) => call('query', () => tools.query(tableId, input)),
      create: (input) => call('create', () => tools.create(input)),
      insert: (tableId, rows) => call('insert', () => tools.insert(tableId, rows)),
      update: (tableId, rowId, input) => call('update', () => tools.update(tableId, rowId, input)),
    };
  }

  /** Like the tables: a card that may be there is `unsure`, never thrown, so a retry here never asks for a second one. */
  function taskChangeDrafts(taskId: string, tools: BridgeChangeDraftTools, abort: AbortController, ended: { error?: Error }): BridgeChangeDraftTools {
    const call = taskCall(taskId, 'change draft', abort, ended);
    return {
      people: (query) => call('people', () => tools.people(query)),
      channels: (query) => call('channels', () => tools.channels(query)),
      create: (input) => call('create', () => tools.create(input)),
    };
  }

  async function runTask(claimed: BridgeTask, abort: AbortController) {
    const task = withoutActions(claimed);
    const { signal } = abort;
    const stream = task.stream ? textStream(task.task_id, signal) : undefined;
    const draft = { text: '', streamed: '' };
    const kept = () => running.get(task.task_id)?.kept === true;
    const draftText = () => (draft.text || draft.streamed || '（工作在 A3 核准前暫停，還沒有輸出。）').slice(0, 20000);
    const hints = [...task.approved_actions ?? []];
    const withApproval = (event: BridgeEvent): BridgeEvent => {
      // A Computer Use step is approved only on its own card (computerUseAnswer), never from these hints.
      if (event.type !== 'action_request' || event.level !== 'A3' || event.approval_id || event.computer_use) return event;
      const at = hints.findIndex(hint => hint.action === event.action && hint.detail === event.detail);
      const hint = at >= 0 ? hints.splice(at, 1)[0] : undefined;
      return hint ? { ...event, approval_id: hint.approval_id } : event;
    };
    const send = (events: BridgeEvent[]) => {
      for (const event of events) if (event.type === 'text') draft.text = event.text;
      return sendEvents(task.task_id, signal, events.map(withApproval));
    };
    const emit = async (events: BridgeEvent[]) => {
      await stream?.flush();
      return send(events);
    };
    const decide = async (card: DecisionCardAsk) => {
      await stream?.flush();
      return requestDecision(task.task_id, signal, card);
    };
    const dm = stream ? {
      requestLevelRaise: (toLevel: ActionLevel, reason: string) => requestLevelRaise(task.task_id, signal, toLevel, reason),
      streamText: (text: string) => {
        draft.streamed += text;
        stream.push(text);
      },
      attachment: (id: string) => download(bridgePaths.attachment(task.task_id, id), signal),
    } : {};
    const onHold = (base: Pick<CompleteRequest, 'engine' | 'account' | 'model_used'>): CompleteRequest => ({
      status: 'on_hold', text: draftText(), summary: '已保留草稿，等待重新送出核准。', engine: base.engine,
      account: base.account, model_used: base.model_used,
    });
    const onInstruction = (listener: (body: string) => void) => {
      const entry = running.get(task.task_id);
      if (!entry) return noop;
      entry.listener = listener;
      for (const body of entry.instructions.splice(0)) listener(body);
      return () => { if (entry.listener === listener) delete entry.listener; };
    };
    const onDispatchUpdate = (listener: (update: DispatchUpdate) => void) => {
      const entry = running.get(task.task_id);
      if (!entry) return noop;
      entry.updated = listener;
      for (const update of entry.updates.splice(0)) listener(update);
      return () => { if (entry.updated === listener) delete entry.updated; };
    };
    // The service gave it away just as the stop began: no AI starts for it, and it is handed back like the work that ran.
    if (claimsOver()) {
      await complete(task.task_id, {
        status: 'stopped', text: '工作已停止（取消或停止）。', summary: '', engine: 'mock', account: task.allowed_accounts[0] ?? 'personal', model_used: '',
      });
      return;
    }
    if (options.execute) {
      const ended: { error?: Error } = {};
      try {
        const kb = options.kb?.(task.task_id, signal);
        const repo = scopedRepoTools(options.repo, task);
        const drive = task.drive ? options.drive?.(task.task_id, signal) : undefined;
        const memoryTools = task.memory?.tools ? options.memory?.(task.task_id) : undefined;
        const memory = memoryTools && taskMemory(task.task_id, memoryTools, abort, ended);
        const tableTools = options.tables?.(task.task_id, signal);
        const tables = tableTools && taskTables(task.task_id, tableTools, abort, ended);
        const draftTools = task.change_drafts ? options.changeDrafts?.(task.task_id, signal) : undefined;
        const changeDrafts = draftTools && taskChangeDrafts(task.task_id, draftTools, abort, ended);
        const result = await options.execute(task, {
          signal,
          emit,
          requestAction: async (event, takenOver, tooLong, card) => {
            if (event.computer_use && (task.local !== true || !options.desktop)) return false;
            if (event.mcp && task.local !== true) return false;
            const response = await emit([event]);
            const result = response.results[0];
            if (result?.outcome === 'pending') {
              card?.waiting?.(result.approval_id);
              if (event.computer_use) return await computerUseAnswer(task.task_id, signal, result, takenOver, card);
              const entry = await waitForApproval(task.task_id, result.approval_id, signal);
              if (entry.decision === 'reject' && entry.reason === 'takeover') takenOver?.();
              if (plainNo(entry, result.approval_id)) card?.rejected?.();
              return entry.decision === 'approve';
            }
            if ((event.computer_use ?? event.mcp) && result?.reason === 'takeover_waiting') {
              await takeoverEnded(signal);
              takenOver?.();
              return false;
            }
            if (result?.too_long) tooLong?.();
            return result?.outcome === 'allowed';
          },
          ...(kb && { kb }),
          ...(repo && { repo }),
          ...(drive && { drive }),
          ...(memory && { memory }),
          ...(tables && { tables }),
          ...(changeDrafts && { changeDrafts }),
          // Like a Computer Use step: only on local tasks of a Bridge with a desktop key.
          ...(task.local === true && options.desktop && {
            requestTakeover: (card: TakeoverAsk) => requestTakeover(task.task_id, abort, ended, () => emit([{ type: 'takeover_request', ...card }])),
          }),
          ...dm,
          onInstruction,
          onDispatchUpdate,
          ...(answersOnly(task) ? { requestAction: () => Promise.resolve(false) } : { requestDecision: decide }),
          ...(askableAgents(task) && { askAgents: (question: AgentSpeech) => sendSpeech(task.task_id, abort, ended, question) }),
        });
        if (ended.error !== undefined) throw ended.error;
        await stream?.flush();
        const answer = task.a2a?.role === 'reply' && result.status === 'succeeded' ? cutForSending(result.text.trim(), agentAnswerMax) : '';
        // Only a finished answer goes to the Agent that asked. The text also stays in the result, unless the task ends here.
        if (answer) {
          const sent = await sendSpeech(task.task_id, abort, ended, { type: 'agent_message', to_agent_ids: [], body: answer });
          log(`${task.task_id}: answer to another Agent: ${sent.outcome}`);
        }
        await complete(task.task_id, kept() ? onHold(result) : result);
      } catch (error) {
        if (ended.error !== undefined) throw ended.error;
        if (!signal.aborted) throw error;
        const base = { engine: 'mock' as const, account: task.allowed_accounts[0] ?? 'personal', model_used: '' };
        await complete(task.task_id, kept() ? onHold(base) : {
          status: 'stopped', text: running.get(task.task_id)?.why ?? '工作已停止（取消或停止）。', summary: '', ...base,
        });
      }
      return;
    }
    if (task.staff_plan) {
      await runStaffPlan(task, signal);
      return;
    }
    const choice = chooseAccount(task, options.accounts);
    const base = choice.ok
      ? { engine: choice.engine, account: choice.account, model_used: choice.model }
      : { engine: 'mock' as const, account: task.allowed_accounts[0] ?? 'personal', model_used: '' };
    const finish = (status: CompleteRequest['status'], text: string, error_kind?: ErrorKind) =>
      complete(task.task_id, {
        status, text, summary: text.slice(0, 500), ...base, ...(error_kind ? { error_kind } : {}),
      });
    if (!choice.ok) {
      log(`${task.task_id}: refused (${choice.reason})`);
      await finish('failed', choice.reason, 'blocked');
      return;
    }
    const script = parseScript(task.prompt);
    const notes: string[] = [];
    const instructions: string[] = [];
    const unsubscribe = onInstruction(body => { instructions.push(body); });
    if (choice.fallback) {
      notes.push(`偏好的模型 ${task.agent.model.engine}:${task.agent.model.model || '預設'} 不可用，改用 ${choice.engine}:${choice.model}。`);
    }
    try {
      await send([{ type: 'step', label: `假 Bridge 開始：${task.agent.name}` }]);
      if (script.fail) {
        await finish('failed', `假 Bridge 劇本：失敗（${script.fail}）。`, script.fail);
        return;
      }
      if (script.raiseTo) {
        const level = await requestLevelRaise(task.task_id, signal, script.raiseTo, '假 Bridge 劇本 [放寬]：需要更高的動作上限。');
        notes.push(level ? `動作上限已放寬到 ${level}。` : '放寬沒有通過，照原來的上限繼續。');
      }
      if (script.decide) {
        const answer = await decide({
          question: '假 Bridge 劇本 [決定]：先做哪一個？',
          options: [{ id: 'first', label: '先做 A', detail: '' }, { id: 'second', label: '先做 B', detail: '' }],
          recommended: { option_id: 'first', reason: 'A 比較快。' },
          risk: '選 B 會晚一天。',
          ...(script.decide === 'cancel' && { on_timeout: 'cancel' as const, due_in_minutes: 5 }),
        });
        notes.push(answer ? `決定卡：${answer.outcome}，選項 ${answer.option_id ?? '無'}${answer.note ? `（${answer.note}）` : ''}。` : '決定卡沒有建立。');
      }
      if (script.approvalA3) {
        const result = await send([{
          type: 'action_request', level: 'A3', action: 'mock.external_action', detail: '假 Bridge 劇本 [A3]：需要核准的外部動作。',
        }]);
        const outcome = result.results[0]?.outcome ?? 'denied';
        if (outcome === 'denied') {
          await finish('failed', 'A3 動作被拒絕（沒有權限）。', 'blocked');
          return;
        }
        if (outcome === 'pending') {
          const { decision } = await waitForApproval(task.task_id, result.results[0]?.approval_id, signal);
          if (decision !== 'approve') {
            await finish('cancelled', 'A3 動作被拒絕，工作取消。');
            return;
          }
        }
        notes.push(outcome === 'allowed' && task.approved_actions?.length ? 'A3 動作用重新送出後的核准（假裝）完成。' : 'A3 動作已核准並（假裝）完成。');
      }
      if (script.slow) {
        for (let step = 1; step <= slowSteps; step += 1) {
          await sleep(slowStepMs, signal);
          await sendEvents(task.task_id, signal, [{ type: 'step', label: `慢工作 ${String(step)}/${String(slowSteps)}` }]);
        }
      }
      if (script.handoffTo) {
        const result = await sendEvents(task.task_id, signal, [{
          type: 'handoff_request', to_agent_id: script.handoffTo, title: `交接給 ${script.handoffTo}`,
          instructions: task.prompt.replace(/\[交接\s+agt_[A-Za-z0-9_-]+\]/, '').trim() || '（無指示）',
          action_level: task.action_level,
        }]);
        const first = result.results[0];
        if (first?.outcome !== 'allowed') {
          await finish('failed', `交接給 ${script.handoffTo} 被拒絕。`, 'blocked');
          return;
        }
        notes.push(`已交接給 ${script.handoffTo}${first.task_id ? `（${first.task_id}）` : ''}。`);
      }
      notes.push(...dmNotes(task, instructions));
      for (const file of task.attachments ?? []) {
        if (file.text !== undefined) continue;
        const bytes = await download(bridgePaths.attachment(task.task_id, file.id), signal);
        notes.push(`附檔 ${file.id} 已下載（${String(bytes.length)} bytes）。`);
      }
      const text = [`假 Bridge 回覆（${choice.engine}:${choice.model}）：已處理「${task.prompt.slice(0, 200)}」。`, ...notes].join('\n');
      if (stream) {
        // Three pieces, then the full text, like a streaming engine.
        const third = Math.ceil(text.length / 3);
        for (const piece of [text.slice(0, third), text.slice(third, 2 * third), text.slice(2 * third)]) dm.streamText?.(piece);
      }
      await emit([{ type: 'text', text }, { type: 'usage', tokens: 42 }]);
      await finish('succeeded', text);
    } catch (error) {
      if (error instanceof Stopped || signal.aborted) {
        const ended = kept() ? complete(task.task_id, onHold(base))
          : finish('stopped', running.get(task.task_id)?.why ?? '工作已停止（取消或停止）。');
        await ended.catch((cause: unknown) => {
          if (classifyFailure(cause) === 'task_final') return; // already stopped on the service: fine
          if (failFatal(cause)) return;
          log(`${task.task_id}: could not report stop: ${(cause as Error).message}`);
        });
        return;
      }
      throw error;
    } finally {
      unsubscribe();
    }
  }

  async function runStaffPlan(task: BridgeTask, signal: AbortSignal) {
    const account = options.accounts.find(item => item.engine === 'claude' && task.allowed_accounts.includes(item.account));
    const base = account
      ? { engine: 'claude' as const, account: account.account, model_used: account.models[0] ?? '' }
      : { engine: 'mock' as const, account: task.allowed_accounts[0] ?? 'personal', model_used: '' };
    try {
      if (!account) {
        await complete(task.task_id, { status: 'failed', text: '這台 Bridge 不能跑幕僚任務。', summary: '', ...base, error_kind: 'unsupported' });
        return;
      }
      const reply = staffPlanReply(task.prompt);
      // [提案逾時]: no answer at all; the service's sweep ends the task and the Bridge is told to stop.
      if (reply.kind === 'silent') await sleep(2_147_483_647, signal);
      else {
        await sendEvents(task.task_id, signal, [{ type: 'usage', tokens: 42 }]);
        await complete(task.task_id, { status: 'succeeded', text: reply.text, summary: '', ...base });
      }
    } catch (error) {
      if (!(error instanceof Stopped || signal.aborted)) throw error;
      await complete(task.task_id, { status: 'stopped', text: '工作已停止（取消或停止）。', summary: '', ...base }).catch((cause: unknown) => {
        if (classifyFailure(cause) === 'task_final' || failFatal(cause)) return;
        log(`${task.task_id}: could not report stop: ${(cause as Error).message}`);
      });
    }
  }

  /**
   * One question or answer between Agents. Sent once: the service cannot tell a repeat from a second message, and after a lost
   * reply the Bridge does not know whether it is in the channel. 401, 403, 404 and 409 end the task as usual.
   */
  async function sendSpeech(taskId: string, abort: AbortController, ended: { error?: Error }, speech: AgentSpeech): Promise<AgentSpeechResult> {
    const { signal } = abort;
    if (signal.aborted) throw new Stopped();
    const body = eventsRequest.parse({ events: [speech] });
    // An answer to an earlier card of this task is not for this one.
    pendingDecisions.delete(taskId);
    let result: EventsResponse['results'][number] | undefined;
    try {
      result = (await required(request(bridgePaths.events(taskId), body, eventsResponse))).results[0];
    } catch (error) {
      if (abort.signal.aborted) throw new Stopped();
      if (['revoked', 'task_gone', 'task_final'].includes(classifyFailure(error))) {
        ended.error = error instanceof Error ? error : new Error(String(error));
        abort.abort();
        throw error;
      }
      log(`${taskId}: ${speech.type}: no clear answer, not sent again (${error instanceof HttpError ? error.message : 'connection'})`);
      return { outcome: 'unsure' };
    }
    if (result?.outcome === 'posted') return { outcome: 'posted', refused: result.refused_count ?? 0, ...(result.answer && { answer: result.answer }) };
    if (result?.outcome === 'denied') return { outcome: 'denied', reason: result.error_kind };
    if (result?.outcome !== 'confirm_card') return { outcome: 'unsure' };
    const answered = await ownerAnswer(taskId, signal);
    if (answered?.outcome !== 'answered') return { outcome: 'dropped' };
    if (answered.option_id === 'approve') return { outcome: 'approved' };
    return answered.option_id === 'revise' ? { outcome: 'rewrite', note: answered.note } : { outcome: 'dropped' };
  }

  /** The owner's answer on the card of a question or an answer; undefined when none came in time (the service does not tell the Bridge). */
  async function ownerAnswer(taskId: string, signal: AbortSignal) {
    const limit = new AbortController();
    const end = () => { limit.abort(); };
    signal.addEventListener('abort', end, { once: true });
    if (signal.aborted) end();
    const timer = setTimeout(end, options.ownerAnswerMs ?? ownerAnswerMaxMs);
    try {
      return await waitForDecision(taskId, limit.signal);
    } catch (error) {
      if (signal.aborted) throw error;
      return undefined;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
    }
  }

  async function requestDecision(taskId: string, signal: AbortSignal, card: DecisionCardAsk): Promise<DecisionAnswer | null> {
    const response = await sendEvents(taskId, signal, [{ type: 'decision_request', ...card }]);
    if (response.results[0]?.outcome !== 'pending') return null;
    const answered = await waitForDecision(taskId, signal);
    return { option_id: answered.option_id, note: answered.note, outcome: answered.outcome };
  }

  function waitForDecision(taskId: string, signal: AbortSignal) {
    return new Promise<DecisionDelivery>((resolve, reject) => {
      const early = pendingDecisions.get(taskId);
      if (early) {
        pendingDecisions.delete(taskId);
        resolve(early);
        return;
      }
      const entry = running.get(taskId);
      if (signal.aborted || !entry) { reject(new Stopped()); return; }
      const abort = () => {
        delete entry.decision;
        reject(new Stopped());
      };
      entry.decision = answered => {
        signal.removeEventListener('abort', abort);
        delete entry.decision;
        resolve(answered);
      };
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  async function requestLevelRaise(taskId: string, signal: AbortSignal, toLevel: ActionLevel, reason: string) {
    const response = await sendEvents(taskId, signal, [{ type: 'level_raise_request', to_level: toLevel, reason: reason.slice(0, 1000) }]);
    if (response.results[0]?.outcome !== 'pending') return null;
    const decision = await waitForRaise(taskId, signal);
    return decision.decision === 'approve' ? decision.action_ceiling : null;
  }

  function waitForRaise(taskId: string, signal: AbortSignal) {
    return new Promise<RaiseDecision>((resolve, reject) => {
      const early = pendingRaises.get(taskId);
      if (early) {
        pendingRaises.delete(taskId);
        resolve(early);
        return;
      }
      const entry = running.get(taskId);
      if (signal.aborted || !entry) { reject(new Stopped()); return; }
      const abort = () => {
        delete entry.raise;
        reject(new Stopped());
      };
      entry.raise = decision => {
        signal.removeEventListener('abort', abort);
        delete entry.raise;
        resolve(decision);
      };
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  // Ends one task after an error, as the contract says. Only 401 reaches the Bridge-wide stop.
  function endTask(taskId: string, error: unknown) {
    const kind = classifyFailure(error);
    if (error instanceof HttpError && error.batchMismatch) {
      log(`${taskId}: the service has another batch of events under this number (409); stopped`);
    } else if (kind === 'task_final') {
      log(`${taskId}: already final on the service (409); stopped quietly`);
    } else if (kind === 'task_gone') {
      log(`${taskId}: ended by the service (${(error as Error).message}); Bridge keeps running`);
    } else if (!failFatal(error)) {
      log(`${taskId}: ${(error as Error).message}`);
    }
  }

  /** The person said no to this very card: never the no the Bridge gives itself for a lost card, nor an approval that lapsed. */
  const plainNo = (entry: ApprovalEntry, approvalId: string | undefined) =>
    entry.decision === 'reject' && entry.reason === undefined && entry.delivery_refused === undefined
      && approvalId !== undefined && entry.approval_id === approvalId;

  async function computerUseAnswer(taskId: string, signal: AbortSignal, result: EventsResponse['results'][number],
    takenOver?: () => void, asked?: ActionCard) {
    const identity = options.desktop;
    if (!identity || !result.approval_id || !result.issued_at || usedApprovalIds.has(result.approval_id)) return false;
    const card = { approval_id: result.approval_id, issued_at: result.issued_at };
    const entry = await waitForApproval(taskId, card.approval_id, signal);
    if (entry.approval_id !== card.approval_id) return false;
    if (entry.decision === 'reject' && entry.reason === 'takeover') takenOver?.();
    if (plainNo(entry, card.approval_id)) asked?.rejected?.();
    return computerUseApproved(identity, card, entry);
  }

  function takeoverEnded(signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) { reject(new Stopped()); return; }
      const abort = () => { reject(new Stopped()); };
      signal.addEventListener('abort', abort, { once: true });
      takeoverWaiters.push(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      });
    });
  }

  /** Contract takeoverPaths.bridgeState: one 「請你接手」 card from the request to its end. Never goes on by
   *  itself: only on the service's 「done」. */
  async function requestTakeover(taskId: string, abort: AbortController, ended: { error?: Error }, send: () => Promise<EventsResponse>): Promise<TakeoverEnd> {
    const { signal } = abort;
    const result = (await send()).results[0];
    if (result?.outcome === 'denied' && result.reason === 'takeover_waiting') {
      await takeoverEnded(signal);
      return 'waited';
    }
    if (result?.outcome !== 'pending' || !result.takeover_id) return result?.reason === 'unattended' ? 'unattended' : 'refused';
    const path = takeoverPaths.bridgeState(result.takeover_id);
    for (;;) {
      await sleep(heartbeatMs, signal);
      let state;
      try {
        ({ state } = await retrying(`${taskId}: takeover`, async () => {
          const response = await fetch(new URL(path, options.apiUrl), {
            headers: { authorization: `Bearer ${options.token}` },
            signal: AbortSignal.any([AbortSignal.timeout(10000), lifetime.signal, signal]),
          });
          if (!response.ok) throw await httpFailure(response, path);
          return bridgeTakeoverState.parse(await response.json());
        }, signal));
      } catch (error) {
        // Nobody knows any more whether the person is done: the run ends (401, 403, 404 and 409 as for any task call).
        if (!signal.aborted) {
          ended.error = error instanceof Error ? error : new Error(String(error));
          abort.abort();
        }
        throw error;
      }
      if (state === 'waiting') continue;
      if (state === 'done') return 'done';
      const entry = running.get(taskId);
      if (state === 'expired' && entry) entry.kept = true;
      abort.abort();
      throw new Stopped();
    }
  }

  /** An answer is only for the step whose card it names. */
  function hearApproval(task: Running, entry: ApprovalEntry) {
    const id = entry.approval_id;
    if (id === undefined) {
      // It names no card, so it approves nothing: a no for the steps that wait now, and never kept for a later one.
      for (const answer of [...task.waiting.values()]) answer({ task_id: entry.task_id, decision: 'reject' });
      return;
    }
    if (usedApprovalIds.has(id)) return; // a repeat
    const answer = task.waiting.get(id);
    if (answer) answer(entry);
    else task.early.set(id, entry);
  }

  /** The answer to this one card. A card without an id (an older service) or used before is a no. */
  function waitForApproval(taskId: string, approvalId: string | undefined, signal: AbortSignal) {
    return new Promise<ApprovalEntry>((resolve, reject) => {
      const task = running.get(taskId);
      if (signal.aborted || !task) { reject(new Stopped()); return; }
      if (approvalId === undefined || usedApprovalIds.has(approvalId)) {
        resolve({ task_id: taskId, decision: 'reject' });
        return;
      }
      const abort = () => {
        task.waiting.delete(approvalId);
        reject(new Stopped());
      };
      const answered = (entry: ApprovalEntry) => {
        signal.removeEventListener('abort', abort);
        task.waiting.delete(approvalId);
        task.early.delete(approvalId);
        usedApprovalIds.add(approvalId);
        resolve(entry);
      };
      const early = task.early.get(approvalId);
      if (early) { answered(early); return; }
      task.waiting.set(approvalId, answered);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  function launch(task: BridgeTask) {
    const abort = new AbortController();
    running.set(task.task_id, { abort, waiting: new Map(), early: new Map(), instructions: [], updates: [] });
    options.onRunning?.(running.size);
    log(`${task.task_id}: claimed (${task.action_level}, ${task.data_level})`);
    void runTask(task, abort)
      .catch((error: unknown) => { endTask(task.task_id, error); })
      .finally(() => {
        running.delete(task.task_id);
        options.onRunning?.(running.size);
        pendingRaises.delete(task.task_id);
        pendingDecisions.delete(task.task_id);
        log(`${task.task_id}: done`);
      });
  }

  const claimLoop = (async () => {
    await mayBegin(claiming.signal);
    let failures = 0;
    while (!claiming.signal.aborted) {
      if (running.size >= maxTasks) {
        await sleep(200, claiming.signal).catch(noop);
        continue;
      }
      try {
        // Long poll: the service holds the request for up to 25 s.
        const { task } = await required(request(bridgePaths.claim, {}, claimResponse, 30000, claiming.signal));
        failures = 0;
        if (task && !running.has(task.task_id)) launch(task);
      } catch (error) {
        // First the answer, then the stop: that the person left still counts while the Bridge stops.
        if (failFatal(error) || claimsOver()) break;
        const delay = retryDelay(failures + 2); // 1 s, 2 s, 4 s, then 5 s
        failures += 1;
        log(`claim failed: ${(error as Error).message}; retrying in ${String(delay)} ms`);
        await backoff(delay, 'claim', claiming.signal).catch(noop);
      }
    }
    state.claims = false;
  })();

  function stopTasks(ids: readonly string[], why?: string) {
    for (const id of ids) {
      const task = running.get(id);
      if (!task) continue;
      // One that was already told to stop keeps its first reason.
      if (why !== undefined && !task.abort.signal.aborted) task.why = why;
      task.abort.abort();
    }
  }

  function stop() {
    state.stopping ??= (async () => {
      claiming.abort();
      for (const { abort } of running.values()) abort.abort();
      const deadline = Date.now() + 5000;
      const knew = state.fatal !== null;
      const ended = Promise.resolve(options.beforeEnd?.(knew, 5000)).catch(noop);
      while ((state.claims || running.size) && Date.now() < deadline) await sleep(50);
      await ended;
      // An answer that came during the stop may have been the first to say that this Bridge is not taken any more.
      if (!knew && state.fatal !== null) await Promise.resolve(options.beforeEnd?.(true, 5000)).catch(noop);
      lifetime.abort();
      await Promise.allSettled([heartbeatLoop, claimLoop]);
    })();
    return state.stopping;
  }

  const done = (async () => {
    await Promise.allSettled([heartbeatLoop, claimLoop]);
    await state.stopping;
    if (state.left !== null && options.onNotMember) {
      try {
        await options.onNotMember(state.left);
      } catch (problem) {
        log('could not delete the local work data of the person who left: ' + (problem instanceof Error ? problem.message : 'unknown'));
      }
    }
    if (state.fatal) throw state.fatal;
  })();

  return { done, stop, stopTasks, runningTaskIds: () => [...running.keys()] };
}

function noop() {
  // intentionally empty
}

export function dmNotes(task: Pick<BridgeTask, 'history' | 'attachments'>, instructions: readonly string[]) {
  const notes: string[] = [];
  const history = task.history ?? [];
  if (history.length > 0) {
    const asked = history.findLast(turn => turn.role === 'user')?.text ?? '';
    notes.push(`帶了 ${String(history.length)} 段先前對話；上一輪提問：「${asked.slice(0, 200)}」。`);
  }
  for (const file of task.attachments ?? []) {
    notes.push(`附檔「${file.name}」（${file.mime_type}）` + (file.text === undefined ? '' : `：${file.text.slice(0, 100)}`));
  }
  if (instructions.length > 0) notes.push('已收到補充指示：' + instructions.join('；'));
  return notes;
}

async function required<T>(promise: Promise<T | undefined>): Promise<T> {
  const value = await promise;
  if (value === undefined) throw new Error('empty response');
  return value;
}

export function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Stopped());
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Stopped());
    }, { once: true });
  });
}
