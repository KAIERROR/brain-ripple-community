import type { AppOptions } from './app.ts';
import { minExactLength } from '@brain-ripple/audit';
import { attachmentRetentionDays } from './attachment-retention.ts';
import { databaseUrlSettings } from './deployment-guard.ts';
import { memberRequestKeep } from './member-requests.ts';
import type { MemberRequestKeep } from './member-requests.ts';
import { onCallNotifier, onCallSecrets } from './on-call.ts';
import { takeoverApprovalWait } from './orchestration.ts';

/** What server.ts builds before the app: the permission client, the Bridge token key and the schedules. */
export type ServerParts = Required<Pick<AppOptions, 'authz' | 'bridgeTokenPepper' | 'schedules'>>;

export function serverAppOptions(env: NodeJS.ProcessEnv, parts: ServerParts): AppOptions & { attachmentRetentionDays: number; memberRequestKeep: MemberRequestKeep } {
  return { ...parts, attachmentRetentionDays: attachmentRetentionDays(env.ATTACHMENT_RETENTION_DAYS),
    memberRequestKeep: memberRequestKeep(env),
    staffChangeDrafts: onOrOff('STAFF_CHANGE_DRAFTS', env.STAFF_CHANGE_DRAFTS),
    serverSecrets: serverSecrets(env, parts.bridgeTokenPepper),
    notifyOnCall: onCallNotifier(env.ON_CALL_WEBHOOK_URL),
    sourceEmailHmacKey: env.KB_SOURCE_EMAIL_HMAC_KEY,
    // AGENT_QUESTIONS stays off in production until a task can ask only once: before that, a task that is claimed again
    // may post its question a second time. Google Drive is a switch of its own, for linking and for reading.
    driveEnabled: driveEnabled(env.DRIVE_ENABLED),
    orchestration: { agentQuestions: onOrOff('AGENT_QUESTIONS', env.AGENT_QUESTIONS),
      staffAiPlan: staffAiPlan(env.STAFF_AI_PLAN),
      takeoverApprovalWaitMs: takeoverApprovalWaitSetting(env.TAKEOVER_APPROVAL_WAIT_MS),
      limitBridgeRequests: onOrOff('BRIDGE_REQUEST_LIMIT', env.BRIDGE_REQUEST_LIMIT) } };
}

/** A switch is off when it is unset or empty. Any other word stops the server. */
function onOrOff(name: string, value: string | undefined) {
  const word = (value ?? '').trim().toLowerCase();
  if (['', 'off', '0', 'false'].includes(word)) return false;
  if (['on', '1', 'true'].includes(word)) return true;
  throw new Error(name + ' must be on or off');
}

export const staffAiPlan = (value: string | undefined) => onOrOff('STAFF_AI_PLAN', value);

/** Whether this server uses Google Drive at all (DRIVE_ENABLED). Signing in with Google does not depend on it. */
export const driveEnabled = (value: string | undefined) => onOrOff('DRIVE_ENABLED', value);

export function takeoverApprovalWaitSetting(value: string | undefined) {
  if (value === undefined || value.trim() === '') return takeoverApprovalWait(undefined);
  if (!/^\d{1,9}$/.test(value.trim())) return takeoverApprovalWait(Number.NaN);
  return takeoverApprovalWait(Number(value.trim()));
}

export function serverSecrets(env: NodeJS.ProcessEnv, bridgeTokenPepper?: string): string[] {
  const password = (value: string | undefined) => {
    try { return value ? decodeURIComponent(new URL(value).password) : ''; } catch { return ''; }
  };
  const values = [env.BETTER_AUTH_SECRET, env.BRIDGE_TOKEN_PEPPER, bridgeTokenPepper, env.KB_SOURCE_EMAIL_HMAC_KEY, env.GOOGLE_CLIENT_SECRET,
    env.GITHUB_CLIENT_SECRET, env.OPENFGA_API_TOKEN, ...databaseUrlSettings.map((name) => password(env[name])),
    ...onCallSecrets(env.ON_CALL_WEBHOOK_URL)];
  return [...new Set(values.filter((value): value is string => typeof value === 'string' && value.length >= minExactLength))];
}
