import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  bridgeBatchHeader, bridgeTask, claimResponse, completeRequest, eventsRequest, eventsResponse, heartbeatRequest, heartbeatResponse,
} from '@brain-ripple/contracts/bridge';
import { kbClaimResponse, kbCompleteRequest, kbDocDetail, kbSearchResult, kbTree } from '@brain-ripple/contracts/kb';
import type { kbSyncJob } from '@brain-ripple/contracts/kb';
import {
  memoryBridgeSave, memoryBridgeSaveResult, memoryBridgeSearch, memoryBridgeSearchResult, memoryContentRefusal,
  memoryToolIsInternal,
} from '@brain-ripple/contracts/memory';
import type { MemoryBridgeSaveResult } from '@brain-ripple/contracts/memory';
import { bridgeTakeoverState, takeoverPaths } from '@brain-ripple/contracts/takeover-payment';
import type { z } from 'zod';

export const now = () => performance.now();

type Task = z.input<typeof bridgeTask>;
type Event = z.infer<typeof eventsRequest>['events'][number];
type Outcome = 'allowed' | 'pending' | 'denied';
type EventResult = Omit<z.input<typeof eventsResponse>['results'][number], 'index'>;

export interface FakeKbDoc { id: string; space: string; path: string; title: string; body: string }

type ApprovalExtra = Omit<z.infer<typeof heartbeatResponse>['approvals'][number], 'task_id' | 'decision'>;

export interface FakeService {
  url: string;
  token: string;
  heartbeats: { at: number; body: z.infer<typeof heartbeatRequest> }[];
  events: Map<string, Event[]>;
  completions: Map<string, { at: number; body: z.infer<typeof completeRequest> }>;
  violations: string[];
  push(task: Partial<Task> & { task_id: string; prompt: string }): void;
  cancel(...taskIds: string[]): void;
  /** Without `extra`: names the task's latest card, as the service does. */
  decide(taskId: string, decision: 'approve' | 'reject' | 'keep_draft', extra?: ApprovalExtra): void;
  cards: Map<string, { approval_id: string; issued_at: string }[]>;
  /** events: false = an older service, whose 'pending' replies do not name the card. */
  namesCards: { events: boolean };
  /** A denied action request also says that no card could show it. */
  noCard: { tooLong: boolean };
  /** Holds the reply to an action request, so a heartbeat can answer its card first. A status replaces the reply (lost). */
  beforeActionReply?: () => Promise<number | undefined>;
  /** localKey: the key of the person's own folders on this computer. When set, every heartbeat names it. localKeyOff: the
   *  same key for a person who may not use local work now. */
  registered: { desktopKey: string | null | undefined; localKey?: string; localKeyOff?: string };
  takeover: { waiting: boolean };
  /** what a takeover_request gets: a card in this state, no card for a reason, or a plain status code. */
  takeoverCard: { denied?: 'unattended' | 'takeover_waiting'; state: 'waiting' | 'done' | 'cancelled' | 'expired' | number };
  deviceReports: { service: 'asks' | 'silent' | 'rejects' };
  /** Whether the service has the change drafts: it says so, says nothing, or is too old to know their feature name. */
  changeDrafts: { service: 'on' | 'off' | 'rejects' };
  /** Whether the service takes step_id and step_state. Off: it says nothing, as one from before them. */
  stepStates: { service: 'on' | 'off' };
  answerDecision(taskId: string, answer: { option_id: string | null; note?: string; outcome?: 'answered' | 'timeout_recommended' | 'timeout_cancel' }): void;
  decideRaise(taskId: string, decision: 'approve' | 'reject', ceiling: 'A0' | 'A1' | 'A2'): void;
  instruct(taskId: string, body: string): void;
  attachments: Map<string, Uint8Array>;
  /** Outcome for action_request / handoff_request / level_raise_request / decision_request events. */
  outcomes: { action: Outcome; handoff: Outcome; raise: Outcome; decision: Outcome };
  /** What the next agent_message and agent_ask events get, in order; with none left, 'posted'. 'drop' or a status code: the
   *  service has the event, but the Bridge gets no answer or an error. */
  speech: (EventResult | 'drop' | number)[];
  cancelDeliveredAt: Map<string, number>;
  /** Fault injection: return a status code to answer with, or 'drop' to reset the connection. */
  fault: ((path: string) => number | 'drop' | 'silent' | undefined) | null;
  /** What an injected status answers with: a text as it is, anything else as JSON. */
  faultBody: unknown;
  faultHeaders: Record<string, string>;
  /** Holds the rest of a claim's answer with work or a fault, once it has begun, until `rest` ends. */
  claimAnswer: { rest?: Promise<void>; begun: boolean };
  /** Every request path with the status it got ('drop' for a reset connection, 'silent' for no answer at all). */
  answers: { path: string; status: number | 'drop' | 'silent' }[];
  /** Every try of a batch of task events, the ones a fault answers too, with its number (Bridge-Batch) if it has one. */
  batches: { task: string; number: string | undefined; body: string }[];
  kbDocs: FakeKbDoc[];
  kbCalls: string[];
  kbJobs: z.infer<typeof kbSyncJob>[];
  kbClaims: number;
  kbCompletions: Map<string, { at: number; body: z.infer<typeof kbCompleteRequest> }>;
  memoryNotes: { id: string; body: string }[];
  memoryCalls: { task: string; kind: 'save' | 'search'; authorization: string; body: unknown }[];
  memorySaveAnswer: MemoryBridgeSaveResult | null;
  /**
   * Polls `check` every 20 ms until it holds. The limit (20 s by default) is only a safety net for a test that really
   * hangs:, main's quick run 48145286873 with three quick jobs on the CI machine waited about 6.5 s for a task
   * that takes under 1 s when the machine is free, so a test waits for its condition, not for a guessed time.
   */
  waitFor(check: () => boolean, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export function baseTask(): Omit<Task, 'task_id' | 'prompt'> {
  return {
    agent: { name: '產品經理', system_prompt: '你是產品經理。', model: { engine: 'claude', model: 'sonnet' } },
    context: [{ ref: 'msg_1', text: '頻道背景' }],
    action_level: 'A2',
    data_level: 'internal',
    allowed_accounts: ['personal', 'company'],
  };
}

export async function startFakeService(token = 'x'.repeat(40)): Promise<FakeService> {
  const queue: Task[] = [];
  const waiters: (() => void)[] = [];
  const cancels = new Set<string>();
  const approvals = new Map<string, { decision: 'approve' | 'reject' | 'keep_draft' } & ApprovalExtra>();
  const decisions = new Map<string, { option_id: string | null; note: string; outcome: 'answered' | 'timeout_recommended' | 'timeout_cancel' }>();
  const raises = new Map<string, { decision: 'approve' | 'reject'; action_ceiling: 'A0' | 'A1' | 'A2' }>();
  const instructions = new Map<string, string[]>();
  let instructionIds = 0;
  let handoffs = 0;
  let cardCount = 0;
  const service: Omit<FakeService, 'url' | 'close' | 'waitFor'> = {
    token,
    heartbeats: [],
    events: new Map(),
    completions: new Map(),
    violations: [],
    outcomes: { action: 'pending', handoff: 'allowed', raise: 'pending', decision: 'pending' },
    noCard: { tooLong: false },
    speech: [],
    attachments: new Map(),
    cancelDeliveredAt: new Map(),
    fault: null,
    faultBody: null,
    faultHeaders: {},
    claimAnswer: { begun: false },
    answers: [],
    batches: [],
    kbDocs: [],
    kbCalls: [],
    kbJobs: [],
    kbClaims: 0,
    kbCompletions: new Map(),
    memoryNotes: [],
    memoryCalls: [],
    memorySaveAnswer: null,
    push(task) {
      queue.push(bridgeTask.parse({ ...baseTask(), ...task }));
      waiters.splice(0).forEach(wake => { wake(); });
    },
    cancel(...taskIds) { taskIds.forEach(id => cancels.add(id)); },
    decide(taskId, decision, extra) {
      const card = service.cards.get(taskId)?.at(-1);
      approvals.set(taskId, { decision, ...(extra ?? (decision !== 'keep_draft' && card && { approval_id: card.approval_id })) });
    },
    cards: new Map(),
    namesCards: { events: true },
    registered: { desktopKey: undefined },
    takeover: { waiting: false },
    takeoverCard: { state: 'waiting' },
    deviceReports: { service: 'silent' },
    changeDrafts: { service: 'off' },
    stepStates: { service: 'off' },
    answerDecision(taskId, answer) {
      decisions.set(taskId, { option_id: answer.option_id, note: answer.note ?? '', outcome: answer.outcome ?? 'answered' });
    },
    decideRaise(taskId, decision, ceiling) { raises.set(taskId, { decision, action_ceiling: ceiling }); },
    instruct(taskId, body) { instructions.set(taskId, [...instructions.get(taskId) ?? [], body]); },
  };

  async function body(request: IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') as unknown;
  }
  const exposed: { current?: FakeService } = {};
  const pathOf = new WeakMap<ServerResponse, string>();
  function send(response: ServerResponse, status: number, value?: unknown, headers: Record<string, string> = {}) {
    service.answers.push({ path: pathOf.get(response) ?? '', status });
    const text = value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
    response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(text);
  }
  async function heldAnswer(response: ServerResponse, status: number, value: unknown, rest: Promise<void>) {
    response.writeHead(status, { 'content-type': 'application/json' }).write(' ');
    service.claimAnswer.begun = true;
    await rest;
    response.end(JSON.stringify(value));
  }
  function check<T>(schema: z.ZodType<T>, value: unknown, where: string): T | null {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      service.violations.push(`${where}: ${parsed.error.message}`);
      return null;
    }
    return parsed.data;
  }

  const server = createServer((request, response) => {
    void (async () => {
      if (request.headers.authorization !== `Bearer ${token}`) { send(response, 401); return; }
      const path = request.url ?? '';
      const data = await body(request);
      pathOf.set(response, path);
      const batchOf = /^\/api\/bridge\/tasks\/([^/]+)\/events$/.exec(path)?.[1];
      const number = request.headers[bridgeBatchHeader.toLowerCase()];
      if (batchOf) service.batches.push({ task: batchOf, number: typeof number === 'string' ? number : undefined, body: JSON.stringify(data) });
      // `fault` is set on the returned object (a copy of `service`), so read it there.
      const injected = exposed.current?.fault?.(path);
      if (injected === 'drop') {
        service.answers.push({ path, status: 'drop' });
        request.socket.destroy();
        return;
      }
      if (injected === 'silent') {
        service.answers.push({ path, status: 'silent' });
        return;
      }
      if (injected !== undefined && path === '/api/bridge/claim' && service.claimAnswer.rest) {
        await heldAnswer(response, injected, exposed.current?.faultBody, service.claimAnswer.rest);
        return;
      }
      if (injected !== undefined) {
        send(response, injected, exposed.current?.faultBody ?? { error: { code: 'INJECTED' } }, exposed.current?.faultHeaders);
        return;
      }
      if (path === '/api/bridge/heartbeat') {
        const parsed = check(heartbeatRequest, data, 'heartbeat');
        if (!parsed) { send(response, 400); return; }
        service.heartbeats.push({ at: now(), body: parsed });
        if (service.deviceReports.service === 'rejects' && parsed.device_capabilities !== undefined) { send(response, 400); return; }
        if (service.changeDrafts.service === 'rejects' && parsed.features?.includes('change_drafts_v1')) { send(response, 400); return; }
        const cancel = parsed.running_task_ids.filter(id => cancels.has(id));
        cancel.forEach(id => { cancels.delete(id); service.cancelDeliveredAt.set(id, now()); });
        const decided = parsed.running_task_ids.flatMap(id => {
          const decided = approvals.get(id);
          if (!decided) return [];
          approvals.delete(id);
          return [{ task_id: id, ...decided }];
        });
        const raised = parsed.running_task_ids.flatMap(id => {
          const raise = raises.get(id);
          if (!raise) return [];
          raises.delete(id);
          return [{ task_id: id, ...raise }];
        });
        const answered = parsed.running_task_ids.flatMap(id => {
          const answer = decisions.get(id);
          if (!answer) return [];
          decisions.delete(id);
          return [{ task_id: id, card_id: 'dcc_' + id, ...answer }];
        });
        const told = parsed.running_task_ids.flatMap(id => {
          const bodies = instructions.get(id) ?? [];
          instructions.delete(id);
          return bodies.map(text => ({ task_id: id, id: 'ins_' + String(++instructionIds), body: text }));
        });
        { send(response, 200, heartbeatResponse.parse({
          cancel_task_ids: cancel, approvals: decided,
          ...(service.deviceReports.service === 'asks' && { device_capability_protocol: 1 as const }),
          ...(service.changeDrafts.service === 'on' && { change_draft_protocol: 1 as const }),
          ...(service.stepStates.service === 'on' && { step_state_protocol: 1 as const }),
          ...(service.takeover.waiting && { takeover_waiting: true }),
          ...(service.registered.desktopKey !== undefined && { desktop_public_key: service.registered.desktopKey }),
          ...(service.registered.localKey !== undefined && { local_key: service.registered.localKey }),
          ...(service.registered.localKeyOff !== undefined && { local_key_off: service.registered.localKeyOff }),
          ...(raised.length > 0 && { level_raises: raised }), ...(told.length > 0 && { instructions: told }),
          ...(answered.length > 0 && { decisions: answered }),
        })); return; }
      }
      if (path === '/api/bridge/claim') {
        if (!queue.length) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 500);
            waiters.push(() => { clearTimeout(timer); resolve(); });
          });
        }
        const claimed = claimResponse.parse({ task: queue.shift() ?? null });
        if (claimed.task && service.claimAnswer.rest) {
          await heldAnswer(response, 200, claimed, service.claimAnswer.rest);
          return;
        }
        { send(response, 200, claimed); return; }
      }
      const events = /^\/api\/bridge\/tasks\/([^/]+)\/events$/.exec(path);
      if (events?.[1]) {
        const parsed = check(eventsRequest, data, 'events');
        if (!parsed) { send(response, 400); return; }
        const list = service.events.get(events[1]) ?? [];
        list.push(...parsed.events);
        service.events.set(events[1], list);
        const speech: { lost?: 'drop' | number } = {};
        const results = parsed.events.flatMap((event, index): ({ index: number } & EventResult)[] => {
          if (event.type === 'takeover_request') {
            const { denied } = service.takeoverCard;
            return [denied ? { index, outcome: 'denied' as const, reason: denied } : { index, outcome: 'pending' as const, takeover_id: 'tko_1' }];
          }
          if (event.type === 'action_request' && (event.computer_use ?? event.mcp) && service.takeover.waiting) {
            return [{ index, outcome: 'denied' as const, reason: 'takeover_waiting' as const }];
          }
          if (event.type === 'action_request' && service.outcomes.action === 'pending') {
            const card = { approval_id: `apr_cu${String(cardCount += 1)}`, issued_at: new Date(Date.UTC(2026, 11, 6, 8, 0, cardCount)).toISOString() };
            service.cards.set(events[1] ?? '', [...service.cards.get(events[1] ?? '') ?? [], card]);
            return [{ index, outcome: 'pending' as const, ...(service.namesCards.events && { approval_id: card.approval_id }),
              ...((event.computer_use ?? event.mcp) && { issued_at: card.issued_at }) }];
          }
          if (event.type === 'action_request') return [{ index, outcome: service.outcomes.action, ...(service.noCard.tooLong && { too_long: true as const }) }];
          if (event.type === 'level_raise_request') return [{ index, outcome: service.outcomes.raise }];
          if (event.type === 'decision_request') return [{ index, outcome: service.outcomes.decision }];
          if (event.type === 'handoff_request') {
            handoffs += 1;
            const outcome = service.outcomes.handoff;
            return [{ index, outcome, ...(outcome === 'allowed' ? { task_id: `tsk_handoff${String(handoffs)}` } : {}) }];
          }
          if (event.type === 'agent_message' || event.type === 'agent_ask') {
            const answer = exposed.current?.speech.shift() ?? { outcome: 'posted' as const, message_id: 'msg_speech' };
            if (typeof answer === 'object') return [{ index, ...answer }];
            speech.lost = answer;
          }
          return [];
        });
        if (speech.lost === 'drop') {
          service.answers.push({ path, status: 'drop' });
          request.socket.destroy();
          return;
        }
        if (speech.lost !== undefined) { send(response, speech.lost, { error: { code: 'FAKE' } }); return; }
        const lost = parsed.events.some(event => event.type === 'action_request') ? await exposed.current?.beforeActionReply?.() : undefined;
        if (lost !== undefined) { send(response, lost); return; }
        { send(response, 200, eventsResponse.parse({ results })); return; }
      }
      if (path === takeoverPaths.bridgeState('tko_1')) {
        const { state } = service.takeoverCard;
        service.answers.push({ path, status: typeof state === 'number' ? state : 200 });
        if (typeof state === 'number') { send(response, state, { error: { code: 'FAKE' } }); return; }
        { send(response, 200, bridgeTakeoverState.parse({ id: 'tko_1', state })); return; }
      }
      const complete = /^\/api\/bridge\/tasks\/([^/]+)\/complete$/.exec(path);
      if (complete?.[1]) {
        const parsed = check(completeRequest, data, 'complete');
        if (!parsed) { send(response, 400); return; }
        service.completions.set(complete[1], { at: now(), body: parsed });
        { send(response, 204); return; }
      }
      const attachment = /^\/api\/bridge\/tasks\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
      if (attachment?.[1] && attachment[2]) {
        const bytes = service.attachments.get(attachment[1] + '/' + attachment[2]);
        if (!bytes) { send(response, 404, { error: { code: 'NOT_FOUND' } }); return; }
        service.answers.push({ path, status: 200 });
        response.writeHead(200, { 'content-type': 'application/pdf' }).end(Buffer.from(bytes));
        return;
      }
      const kbDocOf = (doc: FakeKbDoc, commit = 'a'.repeat(40)) => ({
        id: doc.id, source_id: 'kbs_fixture', space: doc.space, path: doc.path, title: doc.title,
        data_level: 'internal' as const, archived: false, commit, updated_at: new Date().toISOString(),
      });
      const kbList = /^\/api\/bridge\/tasks\/([^/]+)\/kb\/list$/.exec(path);
      if (kbList?.[1]) {
        service.kbCalls.push(kbList[1] + ':list');
        const grouped = new Map<string, FakeKbDoc[]>();
        for (const doc of service.kbDocs) grouped.set(doc.space, [...grouped.get(doc.space) ?? [], doc]);
        { send(response, 200, kbTree.parse({
          items: [...grouped].map(([space, docs]) => ({ source_id: 'kbs_fixture', space, docs: docs.map((doc) => kbDocOf(doc)) })),
        })); return; }
      }
      const kbSearch = /^\/api\/bridge\/tasks\/([^/]+)\/kb\/search$/.exec(path);
      if (kbSearch?.[1]) {
        service.kbCalls.push(kbSearch[1] + ':search');
        const query = (data as { query?: string }).query ?? '';
        const items = service.kbDocs.flatMap((doc) => {
          const at = (doc.title + '\n' + doc.body).toLowerCase().indexOf(query.toLowerCase());
          if (at < 0) return [];
          const before = doc.body.slice(0, at).trimEnd();
          const heading = /(^|\n)#{1,6} ([^\n]+)$/.exec(before)?.[2] ?? null;
          return [{ doc: kbDocOf(doc), snippet: doc.body.slice(Math.max(0, at), at + 160).trim(),
            anchor: heading === null ? null : heading.replace(/\s+/g, '-') }];
        });
        { send(response, 200, kbSearchResult.parse({ items, total: items.length })); return; }
      }
      const kbRead = /^\/api\/bridge\/tasks\/([^/]+)\/kb\/docs\/([^/]+)$/.exec(path);
      if (kbRead?.[1] && kbRead[2]) {
        service.kbCalls.push(kbRead[1] + ':read');
        const doc = service.kbDocs.find((item) => item.id === kbRead[2]);
        if (!doc) { send(response, 404, { error: { code: 'NOT_FOUND' } }); return; }
        const headings = [...doc.body.matchAll(/^#{1,6} (.+)$/gm)].map((match, index) => {
          const text = match[1] ?? '';
          return { depth: 2, text, anchor: text.replace(/\s+/g, '-') || 'h' + String(index) };
        });
        { send(response, 200, kbDocDetail.parse({
          ...kbDocOf(doc), body: doc.body, headings, links: [], backlinks: [],
          web_url: 'https://app.example.test/kb/docs/' + doc.id, obsidian_url: 'obsidian://vault/' + doc.path,
        })); return; }
      }
      const memory = /^\/api\/bridge\/tasks\/([^/]+)\/memories\/(save|search)$/.exec(path);
      if (memory?.[1] && (memory[2] === 'save' || memory[2] === 'search')) {
        service.memoryCalls.push({ task: memory[1], kind: memory[2], authorization: request.headers.authorization ?? '', body: data });
        if (memory[2] === 'save') {
          const parsed = check(memoryBridgeSave, data, 'memorySave');
          if (!parsed) { send(response, 400); return; }
          const answer = exposed.current?.memorySaveAnswer;
          if (answer) { send(response, 200, memoryBridgeSaveResult.parse(answer)); return; }
          const reason = memoryContentRefusal(parsed.body);
          if (reason) { send(response, 200, memoryBridgeSaveResult.parse({ outcome: 'refused', reason })); return; }
          const id = 'mem_fake' + String(service.memoryNotes.length + 1);
          service.memoryNotes.push({ id, body: parsed.body });
          // Missing tools_used counts as external (MM-4), like the service.
          const internal = parsed.tools_used?.every(memoryToolIsInternal) === true;
          { send(response, 200, memoryBridgeSaveResult.parse({ outcome: 'saved', id, status: internal ? 'active' : 'pending' })); return; }
        }
        const parsed = check(memoryBridgeSearch, data, 'memorySearch');
        if (!parsed) { send(response, 400); return; }
        const items = service.memoryNotes.filter((note) => note.body.includes(parsed.query)).slice(0, parsed.limit)
          .map((note) => ({ ...note, data_level: 'internal' as const, written_by: 'agent' as const }));
        { send(response, 200, memoryBridgeSearchResult.parse({ outcome: 'found', items })); return; }
      }
      if (path === '/api/bridge/kb/claim') {
        service.kbClaims += 1;
        { send(response, 200, kbClaimResponse.parse({ job: service.kbJobs.shift() ?? null })); return; }
      }
      const kbComplete = /^\/api\/bridge\/kb\/runs\/([^/]+)\/complete$/.exec(path);
      if (kbComplete?.[1]) {
        const parsed = check(kbCompleteRequest, data, 'kbComplete');
        if (!parsed) { send(response, 400); return; }
        service.kbCompletions.set(kbComplete[1], { at: now(), body: parsed });
        { send(response, 204); return; }
      }
      { send(response, 404); return; }
    })();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const result: FakeService = {
    ...service,
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    async waitFor(predicate, timeoutMs = 20_000) {
      const deadline = now() + timeoutMs;
      while (!predicate()) {
        if (now() > deadline) throw new Error('waitFor timed out');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    },
    close() {
      server.closeAllConnections();
      return new Promise(resolve => server.close(() => { resolve(); }));
    },
  };
  exposed.current = result;
  return result;
}
