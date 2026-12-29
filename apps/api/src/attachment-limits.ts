import { sql } from 'kysely';
import {
  attachmentLimitMaxMib, attachmentMemberDailyDefaultMib, attachmentWorkspaceDefaultMib,
} from '@brain-ripple/contracts/attachments';
import type { DbTransaction, openDb } from './db.ts';
import { ApiError } from './http.ts';

type Db = ReturnType<typeof openDb>;
export interface AttachmentLimits { memberDailyBytes: number; workspaceBytes: number }

const mib = 1024 * 1024;

function limitBytes(env: NodeJS.ProcessEnv, name: string, defaultMib: number): number {
  const value = (env[name] ?? '').trim();
  if (value === '') return defaultMib * mib;
  const size = /^\d{1,7}$/.test(value) ? Number(value) : NaN;
  if (!(size >= 1 && size <= attachmentLimitMaxMib)) {
    throw new Error(name + ' must be a whole number of MiB from 1 to ' + String(attachmentLimitMaxMib));
  }
  return size * mib;
}

/** The limits this deployment sets; unset or blank is the default, anything else invalid throws. */
export function attachmentLimits(env: NodeJS.ProcessEnv): AttachmentLimits {
  return {
    memberDailyBytes: limitBytes(env, 'ATTACHMENT_MEMBER_DAILY_MIB', attachmentMemberDailyDefaultMib),
    workspaceBytes: limitBytes(env, 'ATTACHMENT_WORKSPACE_MIB', attachmentWorkspaceDefaultMib),
  };
}

/** `db:migrate` stores the limits, as the owner: the API's role can neither read nor change the table. */
export async function saveAttachmentLimits(tx: DbTransaction, limits: AttachmentLimits): Promise<void> {
  await sql`update attachment_limits set member_daily_bytes = ${limits.memberDailyBytes},
    workspace_bytes = ${limits.workspaceBytes}`.execute(tx);
}

/** The server does not start with settings the database does not apply. */
export async function assertAttachmentLimits(db: Db, limits: AttachmentLimits): Promise<void> {
  const stored = (await sql<{ member: string; workspace: string }>`select member_daily_bytes::text as member,
    workspace_bytes::text as workspace from br_attachment_limit_settings()`.execute(db)).rows.at(0);
  if (stored?.member === String(limits.memberDailyBytes) && stored.workspace === String(limits.workspaceBytes)) return;
  throw new Error('ATTACHMENT_MEMBER_DAILY_MIB or ATTACHMENT_WORKSPACE_MIB differs from the limits in the database.'
    + ' Run db:migrate with the same settings and start again.');
}

/** Before a file is stored: refuses when it does not fit. The database checks again (163-attachment-limits.sql). */
export async function checkUploadRoom(tx: DbTransaction, bytes: number): Promise<void> {
  const refused = (await sql<{ refused: 'member' | 'workspace' | null }>`select br_attachment_room(${bytes}) as refused`
    .execute(tx)).rows.at(0)?.refused;
  if (refused === 'member') throw new ApiError('UPLOAD_LIMIT_MEMBER');
  if (refused === 'workspace') throw new ApiError('UPLOAD_LIMIT_WORKSPACE');
}

/** The answer for the database's own refusal (br_attachment_limit, br_document_limit, br_synced_document_limit). */
export function uploadLimitCode(dbCode: unknown) {
  return dbCode === 'BR001' ? 'UPLOAD_LIMIT_MEMBER' as const : dbCode === 'BR002' ? 'UPLOAD_LIMIT_WORKSPACE' as const
    : dbCode === 'BR003' ? 'DOCUMENT_LIMIT_MEMBER' as const : undefined;
}

/** The same for anything caught: undefined when it is not the database refusing for lack of room. */
export function uploadLimitOf(problem: unknown) {
  return uploadLimitCode(problem && typeof problem === 'object' && 'code' in problem ? problem.code : undefined);
}

