import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { audit } from '@brain-ripple/audit';
import { serve } from '@hono/node-server';
import type { Server } from 'node:http';
import { assertAttachmentLimits, attachmentLimits } from './attachment-limits.ts';
import { AttachmentRetention, attachmentRetentionDays } from './attachment-retention.ts';
import { KbImportPreviewRetention } from './kb-import-preview-retention.ts';
import { LinkBackfill } from './kb-link-backfill.ts';
import { KbPersonalRetention } from './kb-retention.ts';
import { createAuthenticated } from './auth.ts';
import { bridgeSlotLimits } from './bridge-slots.ts';
import { memoryAuthz, unavailableAuthz, withTimeout } from './authz.ts';
import { openFgaFromEnv } from './authz-openfga.ts';
import { serverPoolOptions } from './db-timeouts.ts';
import { openDb } from './db.ts';
import { DispatchAutoAccept } from './dispatch-auto-accept.ts';
import { DispatchTasks } from './dispatch-tasks.ts';
import { assertDefinerOwnersBypassRls } from './definer-owners.ts';
import { checkProductionAuth, publicApiBase, serverAddress } from './server-env.ts';
import { deploymentProblems, syncDatabaseUrl } from './deployment-guard.ts';
import { TierChanges } from './members.ts';
import { MemberRequestRetention, memberRequestKeep } from './member-requests.ts';
import { DispatchOverdue } from './dispatch-overdue.ts';
import { NotificationDigest } from './notification-digest.ts';
import { startPromotionSweep } from './promotions.ts';
import { attachRealtime, createPgRealtimeBus } from './realtime.ts';
import { Scheduler } from './scheduler.ts';
import { hasSessionCookie } from './session-cookie.ts';
import { SessionRetention } from './session-retention.ts';
import { ScheduleService } from './schedules.ts';
import { openSignInDb } from './sign-in-db.ts';
import { serverAppOptions } from './server-options.ts';

const warn = (message: string) => { console.warn(message); };
const localEnv = new URL('../../../.env', import.meta.url);
if (existsSync(localEnv)) {
  const env = parseEnv(readFileSync(localEnv, 'utf8'));
  for (const [key, value] of Object.entries(env)) {
    if (key !== 'GOOGLE_CLIENT_SECRET' && key !== 'GITHUB_CLIENT_SECRET') process.env[key] ??= value;
  }
}
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const secret = process.env.BETTER_AUTH_SECRET;
if (!secret || secret.length < 32) throw new Error('Set BETTER_AUTH_SECRET to a local random value of at least 32 characters');
checkProductionAuth(process.env);
const problems = deploymentProblems(process.env);
if (problems.length > 0) throw new Error('Refusing to start outside local or CI:\n- ' + problems.join('\n- '));
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('DATABASE_SYNC_URL is required');
const uploadLimits = attachmentLimits(process.env);

const db = openDb(url, undefined, serverPoolOptions(process.env).request);
await assertDefinerOwnersBypassRls(db);
await assertAttachmentLimits(db, uploadLimits);
const authzSyncDb = openDb(syncUrl, undefined, serverPoolOptions(process.env).authzSync);
const pendingSetting = (name: string) => {
  const value = process.env[name];
  if (value === undefined || value === '') return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new Error(name + ' must be a whole number of 0 or more');
  return number;
};
const authzPendingWait = {
  pendingWaitMs: pendingSetting('AUTHZ_PENDING_WAIT_MS'), stalePendingMs: pendingSetting('AUTHZ_PENDING_STALE_MS'),
  maxWaiters: pendingSetting('AUTHZ_PENDING_MAX_WAITERS'),
};
const signInDb = openSignInDb(url);
attachmentRetentionDays(process.env.ATTACHMENT_RETENTION_DAYS);
memberRequestKeep(process.env);
const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
const githubClientId = process.env.GITHUB_CLIENT_ID;
const githubClientSecret = process.env.GITHUB_CLIENT_SECRET;
const webPort = Number(process.env.WEB_PORT ?? '5173');
if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) throw new Error('WEB_PORT must be a valid port');
const apiPort = Number(process.env.API_PORT ?? '4310');
if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) throw new Error('API_PORT must be a valid port');
const { webOrigin, apiHost } = serverAddress(process.env, webPort);
// Permissions: OpenFGA when OPENFGA_API_URL is set (dev:up sets it). AUTHZ_MODE=memory runs the same model in
// this process (local only). Neither: team agents stay hidden and cannot be created (fail closed).
const authzMode = process.env.OPENFGA_API_URL ? 'openfga' : process.env.AUTHZ_MODE ?? 'none';
if (!['openfga', 'memory', 'none'].includes(authzMode)) throw new Error('AUTHZ_MODE must be memory or none');
const authz = authzMode === 'openfga' ? withTimeout(openFgaFromEnv(process.env, warn) ?? unavailableAuthz, 2500)
  : authzMode === 'memory' ? withTimeout(memoryAuthz()) : unavailableAuthz;
// Bridge token HMAC key. BRIDGE_TOKEN_PEPPER when set; otherwise derived from the auth secret, so paired Bridges
// survive restarts. Never logged.
const bridgeTokenPepper = process.env.BRIDGE_TOKEN_PEPPER
  ?? createHmac('sha256', secret).update('brain-ripple bridge token pepper v1').digest('hex');
const scheduler = process.env.SCHEDULER === 'off' ? undefined : new Scheduler({ connectionString: url, log: warn });
const schedules = new ScheduleService(db, audit, { scheduler, baseUrl: publicApiBase(process.env, webOrigin, apiPort), log: warn, syncDb: authzSyncDb });
const appOptions = serverAppOptions(process.env, { authz, bridgeTokenPepper, schedules });
warn('[bridge] BRIDGE_REQUEST_LIMIT is ' + (appOptions.orchestration?.limitBridgeRequests
  ? 'on: one Bridge may have ' + String(bridgeSlotLimits.requests) + ' requests with content at the same time' : 'off'));
warn('[bridge] AGENT_QUESTIONS is ' + (appOptions.orchestration?.agentQuestions ? 'on' : 'off'));
warn('[on-call] ON_CALL_WEBHOOK_URL is ' + (!appOptions.notifyOnCall ? 'not set: notices go only to this log'
  : authzMode === 'none' ? 'set, but without a permission service no change is retried and nothing is sent'
    : 'set: notices go to this log and to the webhook'));
const { app, resolveSession, trustedOrigins, agentAccess, authzSync, orchestrator, kb } = createAuthenticated(db, {
  baseURL: process.env.BETTER_AUTH_URL ?? 'http://localhost:' + String(apiPort),
  webOrigin,
  secret,
  google: clientId && clientSecret ? { clientId, clientSecret } : undefined,
  github: githubClientId && githubClientSecret ? { clientId: githubClientId, clientSecret: githubClientSecret } : undefined,
}, audit, { ...appOptions, authzSyncDb, authzPendingWait, signInDb });
if (authzMode !== 'none') authzSync.start(['tnt_belltech']);
const purgeTaskEvents = () => orchestrator.purgeTaskEvents().catch(() => { warn('[orchestration] task event cleanup failed'); });
const purgeUnanswered = () => orchestrator.purgeUnansweredQuestions().catch(() => { warn('[kb] unanswered question cleanup failed'); });
const eventRetentionTimer = setInterval(() => { void purgeTaskEvents(); void purgeUnanswered(); }, 60 * 60 * 1000);
eventRetentionTimer.unref();
void purgeTaskEvents();
void purgeUnanswered();
// Work whose Bridge went offline or was revoked shows as waiting for a Bridge.
const stopBridgeSweep = orchestrator.startBridgeSweep();
kb.start();
// The links of documents that a sync or an import brought.
const linkBackfill = new LinkBackfill(db, authzSyncDb, warn);
linkBackfill.start();
if (scheduler) {
  await scheduler.start();
  await schedules.start();
  await new AttachmentRetention(db, audit, { retentionDays: appOptions.attachmentRetentionDays, log: warn, syncDb: authzSyncDb }).start(scheduler);
  await new KbPersonalRetention(db, audit, (tenantId, objects) => kb.pushSettings(tenantId, objects), warn, authzSyncDb).start(scheduler);
  await new KbImportPreviewRetention(db, warn, authzSyncDb).start(scheduler);
  await new MemberRequestRetention(db, audit, { keep: appOptions.memberRequestKeep, log: warn, syncDb: authzSyncDb }).start(scheduler);
  await new SessionRetention(db, { log: warn }).start(scheduler);
  await new NotificationDigest(db, orchestrator, { log: warn }).start(scheduler);
  await new DispatchOverdue(db, orchestrator, audit, { log: warn }).start(scheduler);
  await startPromotionSweep(scheduler, db, authzSyncDb, audit, warn);
  await new DispatchAutoAccept(db, orchestrator, audit, { log: warn }).start(scheduler);
  // Dispatch cards whose Agent has no task yet, or whose task should have stopped, every 5 minutes.
  await new DispatchTasks(db, audit, { sync: authzSync, access: agentAccess, orchestrator }, { log: warn }).start(scheduler);
}
const server = serve({ fetch: app.fetch, hostname: apiHost, port: apiPort }) as Server;
const bus = createPgRealtimeBus(url);
const gateway = attachRealtime(server, { db, bus, resolveSession, hasSessionCookie, trustedOrigins, agents: agentAccess });

const tierChanges = new TierChanges(db, audit, authzSync, orchestrator);
let tierChangeSweep: Promise<void> | undefined;
const tierChangeTimer = setInterval(() => {
  tierChangeSweep ??= tierChanges.sweep().catch(() => { warn('[members] tier change sweep failed'); })
    .finally(() => { tierChangeSweep = undefined; });
}, 5000);
tierChangeTimer.unref();

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(eventRetentionTimer);
  stopBridgeSweep();
  kb.stop();
  await linkBackfill.stop();
  await scheduler?.stop();
  await gateway.close();
  await new Promise((resolve) => { server.close(resolve); });
  orchestrator.cloud.abort(orchestrator.cloud.activeIds());
  await orchestrator.cloud.idle();
  clearInterval(tierChangeTimer);
  await tierChangeSweep;
  await authzSync.stop();
  await bus.close();
  await db.destroy();
  await signInDb.destroy();
  await authzSyncDb.destroy();
  process.exit(0);
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
