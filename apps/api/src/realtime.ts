import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { sql } from 'kysely';
import pg from 'pg';
import { WebSocketServer } from 'ws';
import type { RawData, WebSocket } from 'ws';
import { z } from 'zod';
import { clientEvent, closeCodes, heartbeatMs as defaultHeartbeatMs, realtimePath, serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import type { PromotionStatus } from '@brain-ripple/contracts/promotions';
import { AgentAccess } from './agents.ts';
import { unavailableAuthz } from './authz.ts';
import { AuthzSync } from './authz-sync.ts';
import { readChannels, readDmMessage, readDms, readMessage, readUnread, realtimeChannel } from './chat.ts';
import type { RealtimeNotice } from './chat.ts';
import { watchPool, withSessionReadOnly } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { readApprovalRow, readStaffMessageRow, readTaskRow, toApproval, toStaffMessage, toTask } from './orchestration.ts';
import { maskApprovals, maskStaffMessages, maskTasks } from './task-timeline.ts';
import { agentConversations, conversationOfMessage } from './agent-conversations.ts';
import { readLevelRaise, readStreamEvent } from './dm.ts';
import { readDecisionCard } from './decisions.ts';
import { readStaffPlanRecord } from './staff-plan-dispatch.ts';
import { sourceOf, upgradeSlots } from './source-limit.ts';
import type { UpgradeSlot, UpgradeSlots } from './source-limit.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;

const objectId = z.string().regex(/^[a-z]+_[A-Za-z0-9_-]{1,64}$/);
const noticeSchema = z.strictObject({
  tenant_id: objectId,
  scope: z.enum(['channel', 'dm', 'agent']),
  conversation_id: objectId,
  kind: z.enum(['message.created', 'message.edited', 'message.deleted', 'topic.renamed', 'dm.created', 'dm_message.created',
    'dm_message.edited', 'dm_message.deleted', 'channel.member_added', 'channel.member_removed',
    'channel.agent_auto_speak_changed', 'read.changed',
    'staff_message.created', 'task.updated', 'approval.requested', 'approval.decided', 'agent.status',
    'task.stream', 'level_raise.requested', 'level_raise.decided', 'decision_card.requested', 'decision_card.decided',
    'promotion.requested', 'promotion.decided', 'agent_conversation.changed', 'staff_plan.updated']),
  message_id: objectId.optional(),
  user_id: objectId.optional(),
  seq: z.number().int().positive().optional(),
});

// ---- Bus -------------------------------------------------------------------------
// Replaceable transport between writers and the gateway.

export interface RealtimeBus {
  publish(notice: RealtimeNotice): Promise<void>;
  subscribe(handler: (notice: RealtimeNotice) => void): () => void;
  /** Called after a lost connection is restored; notifications sent in between are gone. */
  onReconnect(handler: () => void): () => void;
  /** Resolves once the bus is listening; reconnects keep the same subscriptions. */
  ready(): Promise<void>;
  close(): Promise<void>;
}

export function createPgRealtimeBus(connectionString: string, log: Log = (message) => { console.warn(message); }): RealtimeBus {
  const handlers = new Set<(notice: RealtimeNotice) => void>();
  const publisher = watchPool(new pg.Pool({ connectionString, max: 1 }), 'realtime publisher', log);
  let client: pg.Client | undefined;
  let stopped = false;
  const reconnectHandlers = new Set<() => void>();
  let connectedBefore = false;
  let delay = 250;
  let markReady: () => void = () => undefined;
  let readyPromise = new Promise<void>((resolve) => { markReady = resolve; });

  const reconnect = (current: pg.Client) => {
    if (stopped || client !== current) return;
    client = undefined;
    readyPromise = new Promise<void>((resolve) => { markReady = resolve; });
    current.removeAllListeners();
    current.on('error', () => undefined);
    void current.end().catch(() => undefined);
    // Never log payloads, cookies or connection strings.
    log('[realtime] LISTEN connection lost; reconnecting in ' + String(delay) + ' ms');
    setTimeout(() => { void connect(); }, delay).unref();
    delay = Math.min(delay * 2, 10_000);
  };

  const connect = async () => {
    if (stopped) return;
    const next = new pg.Client({ connectionString, application_name: (process.env.PGAPPNAME ?? 'brain-ripple') + '-realtime-listen' });
    client = next;
    next.on('error', () => { reconnect(next); });
    next.on('end', () => { reconnect(next); });
    next.on('notification', (message) => {
      if (message.channel !== realtimeChannel || !message.payload) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(message.payload);
      } catch {
        log('[realtime] ignored malformed notification');
        return;
      }
      const notice = noticeSchema.safeParse(parsed);
      if (!notice.success) {
        log('[realtime] ignored notification with unexpected shape');
        return;
      }
      for (const handler of handlers) handler(notice.data);
    });
    try {
      await next.connect();
      await next.query('LISTEN ' + realtimeChannel);
      delay = 250;
      if (connectedBefore) for (const handler of reconnectHandlers) handler();
      connectedBefore = true;
      markReady();
    } catch {
      reconnect(next);
    }
  };
  void connect();

  return {
    async publish(notice) {
      await publisher.query('select pg_notify($1, $2)', [realtimeChannel, JSON.stringify(noticeSchema.parse(notice))]);
    },
    onReconnect(handler) {
      reconnectHandlers.add(handler);
      return () => { reconnectHandlers.delete(handler); };
    },
    subscribe(handler) {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    },
    ready: () => readyPromise,
    async close() {
      stopped = true;
      const current = client;
      client = undefined;
      current?.removeAllListeners();
      current?.on('error', () => undefined);
      await Promise.allSettled([current?.end(), publisher.end()]);
    },
  };
}

// ---- Gateway ---------------------------------------------------------------------

export interface GatewayOptions {
  db: Db;
  bus: RealtimeBus;
  resolveSession: (request: Request) => Promise<DbSession | null>;
  trustedOrigins: ReadonlySet<string>;
  heartbeatMs?: number;
  pongTimeoutMs?: number;
  maxConnectionsPerUser?: number;
  /**
   * Upgrades that do not end in a connection. A source (sourceOf) has two buckets, one for upgrades with a session
   * cookie and one for those without. Default 60 a minute each: 120 a minute per source in all.
   */
  upgradeLimit?: UpgradeSlots;
  /** Whether the request carries a session cookie, good or not. Without this option every upgrade counts as one without. */
  hasSessionCookie?: (headers: Headers) => boolean;
  log?: Log;
  agents?: AgentAccess;
}

interface Connection {
  socket: WebSocket;
  session: DbSession;
  headers: Headers;
  lastPong: number;
}

/** The slot an upgrade took before its handshake, and where it came from. */
interface Upgrade {
  slot: UpgradeSlot;
  source: string;
  withCookie: boolean;
}

const maxFrameBytes = 1024;

function requestHeaders(request: IncomingMessage) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
  }
  return headers;
}

export function attachRealtime(server: Server, options: GatewayOptions) {
  const {
    db, bus, resolveSession, trustedOrigins, heartbeatMs = defaultHeartbeatMs, pongTimeoutMs = 60_000,
    maxConnectionsPerUser = 5, upgradeLimit = upgradeSlots(), hasSessionCookie = () => false,
    log = (message: string) => { console.warn(message); },
  } = options;
  const agents = options.agents ?? new AgentAccess(new AuthzSync(db, unavailableAuthz, log));
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxFrameBytes });
  const connections = new Map<string, Set<Connection>>();
  const membership = new Map<string, boolean>();
  let queue = Promise.resolve();

  const userKey = (session: DbSession) => session.tenantId + '|' + session.userId;

  const send = (connection: Connection, event: ServerEvent) => {
    if (connection.socket.readyState === connection.socket.OPEN) connection.socket.send(JSON.stringify(serverEvent.parse(event)));
  };
  const sendAll = (targets: Iterable<Connection>, events: ServerEvent[]) => {
    for (const connection of targets) for (const event of events) send(connection, event);
  };

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (new URL(request.url ?? '/', 'http://localhost').pathname !== realtimePath) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    // Every upgrade takes a slot of its source before the handshake; one that ends in a connection gives it back in
    // accept(). With and without a session cookie count apart, so upgrades without one leave room for signed-in people.
    const headers = requestHeaders(request);
    const source = sourceOf(headers);
    const withCookie = hasSessionCookie(headers);
    const slot = upgradeLimit.take((withCookie ? 'signed:' : 'anon:') + source);
    if (!slot) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => { void accept(ws, request, { slot, source, withCookie }); });
  };
  server.on('upgrade', onUpgrade);

  async function accept(socket: WebSocket, request: IncomingMessage, upgrade: Upgrade) {
    const state: { connection?: Connection } = {};
    socket.on('error', () => undefined);
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        socket.close(closeCodes.policyViolation, 'pong only');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse((Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)).toString('utf8'));
      } catch {
        parsed = undefined;
      }
      if (!clientEvent.safeParse(parsed).success) {
        socket.close(closeCodes.policyViolation, 'pong only');
        return;
      }
      if (state.connection) state.connection.lastPong = Date.now();
    });
    socket.on('close', () => {
      const { connection } = state;
      if (!connection) return;
      const set = connections.get(userKey(connection.session));
      set?.delete(connection);
      if (set?.size === 0) connections.delete(userKey(connection.session));
    });

    // Cross-site WebSocket hijacking guard: browsers always send Origin; it must be one of ours.
    const origin = request.headers.origin;
    if (!origin || !trustedOrigins.has(origin)) {
      socket.close(closeCodes.originRejected, 'origin');
      return;
    }
    const headers = requestHeaders(request);
    let session: DbSession | null;
    try {
      session = await resolveSession(new Request('http://localhost' + realtimePath, { headers }));
    } catch {
      socket.close(1011, 'session');
      return;
    }
    if (socket.readyState !== socket.OPEN) return;
    if (!session) {
      // The cookie signed nobody in, so this counts as an upgrade without one. It moves only when that bucket has a slot
      // left; otherwise it keeps the slot it has. Either way it holds one, so a source stays within its two buckets.
      if (upgrade.withCookie && upgradeLimit.take('anon:' + upgrade.source)) upgrade.slot.giveBack();
      socket.close(closeCodes.unauthorized, 'unauthorized');
      return;
    }
    const key = userKey(session);
    const set = connections.get(key) ?? new Set<Connection>();
    if (set.size >= maxConnectionsPerUser) {
      socket.close(closeCodes.tooManyConnections, 'too many connections');
      return;
    }
    const connection: Connection = { socket, session, headers, lastPong: Date.now() };
    state.connection = connection;
    set.add(connection);
    connections.set(key, set);
    upgrade.slot.giveBack();
    send(connection, { type: 'hello', user_id: session.userId, server_time: new Date().toISOString() });
  }

  // Heartbeat: ping every heartbeatMs, drop silent clients, and close sockets whose session ended.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const set of connections.values()) {
      for (const connection of set) {
        if (now - connection.lastPong > pongTimeoutMs) {
          connection.socket.terminate();
          continue;
        }
        send(connection, { type: 'ping' });
        void resolveSession(new Request('http://localhost' + realtimePath, { headers: connection.headers }))
          .then((session) => {
            if (session?.userId !== connection.session.userId || session.tenantId !== connection.session.tenantId) {
              connection.socket.close(closeCodes.unauthorized, 'session ended');
            }
          }, () => undefined);
      }
    }
  }, heartbeatMs);
  heartbeat.unref();

  const online = (tenantId: string) => {
    const users = new Map<string, Set<Connection>>();
    for (const set of connections.values()) {
      const first = set.values().next().value;
      if (first?.session.tenantId === tenantId) users.set(first.session.userId, set);
    }
    return users;
  };

  const asRecipient = <T>(session: DbSession, operation: (tx: DbTransaction) => Promise<T>) =>
    withSessionReadOnly(db, session, operation);

  async function isMember(tx: DbTransaction, session: DbSession, channelId: string) {
    const key = session.tenantId + '|' + channelId + '|' + session.userId;
    const cached = membership.get(key);
    if (cached !== undefined) return cached;
    const row = (await sql<{ role: string | null }>`select br_channel_role(${session.tenantId}, ${channelId}) as role`
      .execute(tx)).rows.at(0);
    const member = Boolean(row?.role);
    membership.set(key, member);
    return member;
  }

  async function membersChanged(notice: RealtimeNotice, recipients: Map<string, Set<Connection>>) {
    const readers = [...new Set([...(notice.kind === 'channel.member_added' && notice.user_id ? [notice.user_id] : []),
      ...[...recipients.keys()].filter((userId) => userId !== notice.user_id)])].slice(0, 20);
    for (const userId of readers) {
      const session = { tenantId: notice.tenant_id, userId };
      const members = await asRecipient(session, async (tx) => {
        if (!await isMember(tx, session, notice.conversation_id)) return null;
        const channel = (await sql<{ visibility: string }>`select visibility from channels where tenant_id = ${session.tenantId}
          and id = ${notice.conversation_id}`.execute(tx)).rows.at(0);
        if (channel?.visibility !== 'private') return [];
        return (await sql<{ user_id: string }>`select user_id from channel_members where tenant_id = ${session.tenantId}
          and channel_id = ${notice.conversation_id}`.execute(tx)).rows.map((row) => row.user_id);
      });
      if (members === null) continue;
      for (const member of members) {
        const targets = recipients.get(member);
        if (targets) sendAll(targets, [{ type: 'channel.members_changed', channel_id: notice.conversation_id }]);
      }
      return;
    }
  }

  async function deliver(notice: RealtimeNotice) {
    const recipients = online(notice.tenant_id);
    if (notice.kind === 'channel.member_added' || notice.kind === 'channel.member_removed') {
      if (!notice.user_id) return;
      const added = notice.kind === 'channel.member_added';
      membership.set(notice.tenant_id + '|' + notice.conversation_id + '|' + notice.user_id, added);
      const targets = recipients.get(notice.user_id);
      if (targets) {
        const session = { tenantId: notice.tenant_id, userId: notice.user_id };
        const channel = (await asRecipient(session, (tx) => readChannels(tx, session, notice.conversation_id))).at(0);
        // The person's sidebar follows: a channel they joined, or one they still read without being in it (public, so
        // my_role changes), is put in again; one they no longer read goes.
        if (channel) sendAll(targets, [{ type: 'channel.joined', channel }]);
        else if (!added) sendAll(targets, [{ type: 'channel.left', channel_id: notice.conversation_id }]);
      }
      await membersChanged(notice, recipients);
      return;
    }
    if (notice.scope === 'agent') {
      await deliverAgentNotice(notice, recipients);
      return;
    }
    if (notice.kind === 'read.changed') {
      // Keep the reader's other windows in step. Read back under the reader's own RLS; nobody else is sent anything.
      if (!notice.user_id) return;
      const targets = recipients.get(notice.user_id);
      if (!targets) return;
      const session = { tenantId: notice.tenant_id, userId: notice.user_id };
      const scope = notice.scope;
      const entry = (await asRecipient(session, (tx) =>
        readUnread(tx, session, { scope, id: notice.conversation_id }))).at(0);
      if (entry) sendAll(targets, [{ type: 'unread.changed', entry }]);
      return;
    }
    await Promise.all([...recipients].map(async ([userId, targets]) => {
      const session = { tenantId: notice.tenant_id, userId };
      const events = await asRecipient(session, async (tx): Promise<ServerEvent[]> => {
        if (notice.scope === 'agent') return [];
        const conversation = { scope: notice.scope, id: notice.conversation_id };
        switch (notice.kind) {
          case 'channel.agent_auto_speak_changed': {
            if (notice.scope !== 'channel') return [];
            // Read membership live. Even public channels only notify their current members about this setting.
            const setting = (await sql<{ agent_auto_speak: boolean }>`select agent_auto_speak from channels
              where tenant_id = ${session.tenantId} and id = ${notice.conversation_id}
                and br_channel_role(tenant_id, id) is not null`.execute(tx)).rows.at(0);
            return setting ? [{
              type: 'channel.agent_auto_speak_changed', channel_id: notice.conversation_id, enabled: setting.agent_auto_speak,
            }] : [];
          }
          case 'message.created':
          case 'message.edited':
          case 'message.deleted': {
            if (!notice.message_id || !(await isMember(tx, session, notice.conversation_id))) return [];
            const message = await readMessage(tx, session, notice.message_id, agents);
            if (message?.channel_id !== notice.conversation_id) return [];
            if (notice.kind === 'message.edited') return [{ type: 'message.edited', message }];
            if (notice.kind === 'message.deleted') {
              const entry = (await readUnread(tx, session, conversation)).at(0);
              return [{ type: 'message.deleted', message }, ...(entry ? [{ type: 'unread.changed' as const, entry }] : [])];
            }
            const entry = (await readUnread(tx, session, conversation)).at(0);
            return [{ type: 'message.created', message }, ...(entry ? [{ type: 'unread.changed' as const, entry }] : [])];
          }
          case 'topic.renamed': {
            if (!notice.message_id || !(await isMember(tx, session, notice.conversation_id))) return [];
            const message = await readMessage(tx, session, notice.message_id, agents);
            if (message?.channel_id !== notice.conversation_id) return [];
            return [{ type: 'topic.renamed', channel_id: message.channel_id, message_id: message.id, topic: message.topic }];
          }
          case 'dm.created': {
            const dm = (await readDms(tx, session, notice.conversation_id)).at(0);
            return dm ? [{ type: 'dm.created', dm }] : [];
          }
          case 'dm_message.created': {
            if (!notice.message_id) return [];
            const message = await readDmMessage(tx, session, notice.message_id, agents);
            if (message?.dm_id !== notice.conversation_id) return [];
            const entry = (await readUnread(tx, session, conversation)).at(0);
            return [{ type: 'dm_message.created', message }, ...(entry ? [{ type: 'unread.changed' as const, entry }] : [])];
          }
          case 'dm_message.edited': {
            if (!notice.message_id) return [];
            const message = await readDmMessage(tx, session, notice.message_id, agents);
            if (message?.dm_id !== notice.conversation_id || message.deleted_at) return [];
            return [{ type: 'dm_message.edited', message }];
          }
          case 'dm_message.deleted': {
            if (!notice.message_id) return [];
            const message = await readDmMessage(tx, session, notice.message_id, agents);
            if (message?.dm_id !== notice.conversation_id || !message.deleted_at) return [];
            const entry = (await readUnread(tx, session, conversation)).at(0);
            return [{ type: 'dm_message.deleted', message }, ...(entry ? [{ type: 'unread.changed' as const, entry }] : [])];
          }
          default:
            return [];
        }
      });
      sendAll(targets, events);
    }));
  }

  async function deliverAgentNotice(notice: RealtimeNotice, recipients: Map<string, Set<Connection>>) {
    const id = notice.conversation_id;
    const kind = notice.kind;
    if (kind === 'staff_message.created' || kind === 'approval.requested' || kind === 'approval.decided'
      || kind === 'task.stream' || kind === 'level_raise.requested' || kind === 'level_raise.decided'
      || kind === 'decision_card.requested' || kind === 'decision_card.decided'
      || kind === 'promotion.requested' || kind === 'promotion.decided' || kind === 'agent_conversation.changed'
        || kind === 'staff_plan.updated') {
      if (!notice.user_id) return;
      const targets = recipients.get(notice.user_id);
      if (!targets) return;
      const session = { tenantId: notice.tenant_id, userId: notice.user_id };
      const events = await asRecipient(session, async (tx): Promise<ServerEvent[]> => {
        if (kind === 'staff_message.created') {
          const row = await readStaffMessageRow(tx, session, id);
          if (!row || (row.agent_id && !await agents.levelOf(tx, session, row.agent_id))) return [];
          const message = (await maskStaffMessages(tx, session, agents, [toStaffMessage(row)])).at(0);
          if (!message) return [];
          const conversation = await conversationOfMessage(tx, session, agents, row.agent_id);
          return [{ type: kind, message }, ...(conversation ? [{ type: 'agent_conversation.changed' as const, conversation }] : [])];
        }
        if (kind === 'agent_conversation.changed') {
          const conversation = (await agentConversations(tx, session, agents, id)).at(0);
          return conversation ? [{ type: 'agent_conversation.changed', conversation }] : [];
        }
        if (kind === 'task.stream') {
          const event = notice.seq ? await readStreamEvent(tx, session, id, notice.seq) : null;
          if (!event) return [];
          if (event.type === 'step_state') return [{ ...event, type: 'task.step_state', task_id: id }];
          return [event.type === 'step'
            ? { type: 'task.step', task_id: id, seq: event.seq, label: event.label, ...(event.step_id && { step_id: event.step_id }) }
            : { type: 'task.text_delta', task_id: id, seq: event.seq, text: event.text }];
        }
        if (kind === 'level_raise.requested' || kind === 'level_raise.decided') {
          const card = await readLevelRaise(tx, session, id);
          if (!card) return [];
          return [kind === 'level_raise.requested'
            ? { type: 'task.level_raise_requested', task_id: card.task_id, level_raise: card }
            : { type: 'task.level_raise_decided', task_id: card.task_id, level_raise: card }];
        }
        if (kind === 'staff_plan.updated') {
          const plan = await readStaffPlanRecord(tx, session, agents, id);
          return plan ? [{ type: kind, plan }] : [];
        }
        if (kind === 'decision_card.requested' || kind === 'decision_card.decided') {
          const card = await readDecisionCard(tx, session, agents, id);
          return card ? [{ type: kind, card }] : [];
        }
        if (kind === 'promotion.requested' || kind === 'promotion.decided') {
          const promotion = (await sql<{ id: string; status: PromotionStatus }>`select id, status from message_promotions
            where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx)).rows.at(0);
          if (!promotion) return [];
          return [kind === 'promotion.requested'
            ? { type: kind, promotion_id: promotion.id }
            : { type: kind, promotion_id: promotion.id, status: promotion.status }];
        }
        const found = await readApprovalRow(tx, session, id);
        if (!found) return [];
        const approval = (await maskApprovals(tx, session, agents, [toApproval(found, session.userId)])).at(0);
        if (!approval) return [];
        // A DM task's card is also embedded in its thread (task.approval_requested), for its asker only. Only the
        // entry is read from the task row; the task itself is not sent.
        const task = kind === 'approval.requested' && approval.origin_user_id === session.userId
          ? await readTaskRow(tx, session, found.task_id) : undefined;
        return [{ type: kind, approval },
          ...(task?.handoff.entry?.kind === 'agent_dm' ? [{ type: 'task.approval_requested' as const, task_id: task.id, approval }] : [])];
      });
      sendAll(targets, events);
      return;
    }
    await Promise.all([...recipients].map(async ([userId, targets]) => {
      const session = { tenantId: notice.tenant_id, userId };
      const events = await asRecipient(session, async (tx): Promise<ServerEvent[]> => {
        switch (notice.kind) {
          case 'task.updated': {
            const row = await readTaskRow(tx, session, id);
            if (!row) return [];
            const view = (await maskTasks(tx, session, agents, [toTask(row, session)])).at(0);
            return view ? [{ type: 'task.updated', task: view }] : [];
          }
          case 'agent.status': {
            const found = await agents.levelOf(tx, session, id);
            return found ? [{ type: 'agent.status', agent_id: id, status: found.row.status }] : [];
          }
          default:
            return [];
        }
      });
      sendAll(targets, events);
    }));
  }

  // One notice at a time keeps per-conversation order (message before its unread update).
  // Notifications may have been missed while LISTEN was down. Close every socket with 1012 (service restart):
  // clients reconnect with backoff and catch up through REST, so no new event type is needed.
  const stopResync = bus.onReconnect(() => {
    log('[realtime] LISTEN restored; closing sockets so clients resync');
    for (const set of connections.values()) for (const connection of set) connection.socket.close(1012, 'resync');
  });
  const unsubscribe = bus.subscribe((notice) => {
    queue = queue.then(() => deliver(notice)).catch(() => { log('[realtime] delivery failed for one notification'); });
  });

  return {
    connectionCount: () => [...connections.values()].reduce((total, set) => total + set.size, 0),
    async close() {
      unsubscribe();
      stopResync();
      clearInterval(heartbeat);
      server.off('upgrade', onUpgrade);
      for (const set of connections.values()) for (const connection of set) connection.socket.close(1001, 'server shutting down');
      await queue;
      await new Promise<void>((resolve) => {
        const deadline = setTimeout(() => {
          for (const client of wss.clients) client.terminate();
        }, 2000);
        deadline.unref();
        wss.close(() => {
          clearTimeout(deadline);
          resolve();
        });
      });
    },
  };
}

