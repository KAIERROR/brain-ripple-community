import { setTimeout as pause } from 'node:timers/promises';

import { sql } from 'kysely';
import { z } from 'zod';

import { driveFile, driveMessages, driveOffMessage, driveScope } from '@brain-ripple/contracts/drive';
import type { DriveFile, DriveReadResult, DriveSearchResult, DriveUnavailableReason } from '@brain-ripple/contracts/drive';
import { aiExcludeFolderRule, aiExcludeFolderSensitive, isAiExcludedInFolders, kbMaxFileBytes } from '@brain-ripple/contracts/kb';
import { cutText } from '@brain-ripple/contracts/text';
import { officeLimits, readOfficeText, type OfficeKind, type OfficeLimits } from '@brain-ripple/office';

import type { Audit } from './audit-port.ts';
import { withSystemTenant } from './db.ts';
import type { DbTransaction, openDb } from './db.ts';

type Db = ReturnType<typeof openDb>;

/** The stored grant was refused by Google (revoked, expired, scope removed). The tool asks to link again. */
export class DriveAuthError extends Error {
  constructor() { super('Google Drive grant is not valid'); }
}

export class DriveUnavailableError extends Error {
  readonly reason: 'rate_limited' | 'too_large' | 'not_found' | 'drive_error';
  constructor(reason: DriveUnavailableError['reason']) {
    super('Google Drive cannot serve this call: ' + reason);
    this.reason = reason;
  }
}

export type DriveReadOutcome = { file: DriveFile; text: string } | 'unsupported' | 'too_large' | 'folder_too_deep' | 'folder_unknown' | null;

/** One person's Drive, reached with their own access token. null from read = missing or not shared with them. */
export interface DriveFolders { paths: readonly (readonly string[])[]; cut: boolean; unknown: boolean }

export type DriveExcluded = (file: { name: string } & DriveFolders) => false | 'excluded' | 'folder_unknown' | 'folder_too_deep';

export const driveExcludedBy = (patterns: readonly string[]): DriveExcluded => ({ name, paths, cut, unknown }) => {
  const chains = paths.length > 0 ? paths : [[]];
  if (chains.some((folders) => isAiExcludedInFolders(folders, name, patterns))) return 'excluded';
  if (unknown && patterns.some(aiExcludeFolderRule)) return 'folder_unknown';
  // When unsure, do not read: only rules decided by the file name alone are safe without the outer folders.
  return cut && patterns.some(aiExcludeFolderSensitive) ? 'folder_too_deep' : false;
};

export interface DriveClient {
  /** Excluded files are left out, as if they were not there. */
  search(accessToken: string, query: string, limit: number, excluded: DriveExcluded): Promise<DriveFile[]>;
  /** `excluded` is checked on the file's metadata, before any content is fetched: a match answers null. */
  read(accessToken: string, fileId: string, excluded: DriveExcluded): Promise<DriveReadOutcome>;
  /**
   * Ends the whole grant this token belongs to. True also when it had ended before; false when Google refused.
   * Rejects when there was no usable answer (no connection, a server error): asking again can help.
   */
  revoke(token: string, signal: AbortSignal): Promise<boolean>;
}

/** Folders followed upwards at most on one way up; with more above, the chain is cut (DriveFolders.cut). */
export const driveFolderDepth = 20;
/** Ways up followed at most (a folder with several parents); more cut the result too. */
export const driveFolderPaths = 10;

interface FolderInfo { name: string; parents: readonly string[]; root: boolean }

async function walkFolders(parents: readonly string[], lookup: (id: string) => Promise<FolderInfo | null>,
  hiddenParents = false): Promise<DriveFolders> {
  const paths: string[][] = [];
  let cut = false;
  // `hiddenParents`: the file had parents the person cannot see and none are left.
  let unknown = hiddenParents;
  const walk = async (id: string, below: readonly string[], seen: ReadonlySet<string>) => {
    if (paths.length >= driveFolderPaths) { cut = true; return; }
    if (seen.has(id)) { unknown = true; paths.push([...below]); return; }
    if (below.length >= driveFolderDepth) { cut = true; paths.push([...below]); return; }
    const folder = await lookup(id);
    if (!folder) { unknown = true; paths.push([...below]); return; }
    const names = [folder.name, ...below];
    if (folder.parents.length === 0) {
      if (!folder.root) unknown = true;
      paths.push(names);
      return;
    }
    const next = new Set(seen).add(id);
    for (const parent of folder.parents) await walk(parent, names, next);
  };
  for (const parent of parents) await walk(parent, [], new Set());
  return { paths, cut, unknown };
}

const googleDoc = 'application/vnd.google-apps.document';
const googleSlides = 'application/vnd.google-apps.presentation';
const textExportTypes = new Set([googleDoc, googleSlides]);
const textTypes = new Set(['text/plain', 'text/markdown', 'text/x-markdown']);
const googleSheet = 'application/vnd.google-apps.spreadsheet';
const excel = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const officeTypes = new Map<string, OfficeKind>([
  [googleSheet, 'xlsx'], [excel, 'xlsx'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
  ['application/pdf', 'pdf'],
]);
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

export const driveFolderType = 'application/vnd.google-apps.folder';

/**
 * The type a download of this file has: its own, or the one a Google document is exported as. Null when there is nothing
 * to download (a folder, a form).
 */
export function driveDownloadType(mimeType: string): string | null {
  if (!mimeType.startsWith('application/vnd.google-apps.')) return mimeType;
  if (textExportTypes.has(mimeType)) return 'text/plain';
  return mimeType === googleSheet ? excel : null;
}

export type DriveText = { text: string } | 'unsupported' | 'too_large';

/** The text of a downloaded (or exported) file, with the size cap. */
export async function driveFileText(mimeType: string, data: Uint8Array, limits: OfficeLimits = officeLimits): Promise<DriveText> {
  const kind = officeTypes.get(mimeType);
  if (!kind && !textExportTypes.has(mimeType) && !textTypes.has(mimeType)) return 'unsupported';
  if (data.byteLength > kbMaxFileBytes) return 'too_large';
  let text: string;
  if (kind) {
    const parsed = await readOfficeText(kind, data, kbMaxFileBytes, limits);
    if (parsed === 'busy') throw new DriveUnavailableError('rate_limited');
    // Too slow to parse counts as too large: the person can split the file; a damaged one is not a format we read.
    if (parsed === 'timeout' || parsed === 'too_large') return 'too_large';
    if (parsed === 'invalid') return 'unsupported';
    text = parsed.text;
  } else {
    text = new TextDecoder().decode(data);
  }
  return bytes(text) > kbMaxFileBytes ? 'too_large' : { text };
}

/** True when a stored account scope (comma or space separated) includes drive.readonly. */
export function hasDriveScope(scope: string | null | undefined) {
  return (scope ?? '').split(/[\s,]+/).includes(driveScope);
}

interface GoogleErrorBody { error?: { errors?: { reason?: string }[] } }
interface GoogleProblem {
  status?: number; code?: number | string;
  // A text-mode call (export, media) gets the error body as a string.
  response?: { status?: number; data?: GoogleErrorBody | string };
}

function errorReason(data: GoogleErrorBody | string | undefined) {
  let body = data;
  if (typeof body === 'string') {
    try { body = JSON.parse(body) as GoogleErrorBody; } catch { return ''; }
  }
  return body?.error?.errors?.[0]?.reason ?? '';
}

/** 'too_large' when gaxios refused a download by its Content-Length (`maxContentLength`). */
async function overDownloadCap<T>(download: Promise<T>): Promise<T | 'too_large'> {
  try {
    return await download;
  } catch (problem) {
    if (/over (the )?limit/.test((problem as { message?: string } | null)?.message ?? '')) return 'too_large';
    throw problem;
  }
}

/**
 * The bytes of a streamed download, or 'too_large' as soon as more than `cap` bytes came; leaving the loop cancels
 * the rest. gaxios enforces `maxContentLength` on the body only on its own fetch path, so this does not rely on it.
 */
async function readCapped(body: unknown, cap: number): Promise<Uint8Array | 'too_large'> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
    size += bytes.byteLength;
    if (size > cap) return 'too_large';
    chunks.push(bytes);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const bytes of chunks) { out.set(bytes, at); at += bytes.byteLength; }
  return out;
}

/** How one failed Google call maps to the connector's outcomes. `missing` is what a 404 means for this call. */
export function classifyGoogleError(problem: unknown): 'auth' | 'missing' | DriveUnavailableError['reason'] {
  const cause = (problem ?? {}) as GoogleProblem;
  const status = cause.response?.status ?? cause.status ?? (typeof cause.code === 'number' ? cause.code : undefined);
  const reason = errorReason(cause.response?.data);
  if (status === 401) return 'auth';
  if (status === 404) return 'missing';
  if (status === 429 || ['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded'].includes(reason)) return 'rate_limited';
  if (status === 403) {
    if (reason === 'exportSizeLimitExceeded') return 'too_large';
    if (['insufficientPermissions', 'authError'].includes(reason)) return 'auth';
    return 'not_found'; // e.g. cannotDownloadFile: the same answer as a file the person cannot open
  }
  return 'drive_error'; // 5xx, timeouts, network errors
}

export const driveDeadlineMs = 25_000;
export const driveTokenTimeoutMs = 8_000;
export const driveCallTimeoutMs = 10_000;
/** All the time a person waits for Google when a grant ends; their tokens are already deleted here by then. */
export const driveRevokeTimeoutMs = 5_000;
const driveRevokePauseMs = 300;
const googleRevokeUrl = 'https://oauth2.googleapis.com/revoke';

/** Rejects with DriveUnavailableError('drive_error') when `work` takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new DriveUnavailableError('drive_error')); }, ms);
    work.then((value) => { clearTimeout(timer); resolve(value); }, (problem: unknown) => {
      clearTimeout(timer);
      reject(problem instanceof Error ? problem : new Error(String(problem)));
    });
  });
}

export interface GoogleDriveOptions {
  /** Per-call time limit (ms). Default driveCallTimeoutMs. */
  timeoutMs?: number;
  /** Tests only: answers Google's HTTP calls (gaxios fetchImplementation, and the revoke call). */
  fetch?: typeof fetch;
  /** Time and memory caps for parsing Office files. Default officeLimits. */
  office?: OfficeLimits;
}

/** Production client: the official `@googleapis/drive` (Apache-2.0), Drive API v3, read-only calls only. */
export function googleDriveClient(options: GoogleDriveOptions = {}): DriveClient {
  const fields = 'id,name,mimeType,webViewLink,modifiedTime,size,parents';
  const call = { timeout: options.timeoutMs ?? driveCallTimeoutMs, retry: false, ...(options.fetch && { fetchImplementation: options.fetch }) };
  const open = async (accessToken: string) => {
    const { drive, auth } = await import('@googleapis/drive');
    const oauth = new auth.OAuth2();
    oauth.setCredentials({ access_token: accessToken });
    return drive({ version: 'v3', auth: oauth });
  };
  const guard = async <T>(request: () => Promise<T>, missing: T): Promise<T> => {
    try {
      return await request();
    } catch (problem) {
      const kind = classifyGoogleError(problem);
      if (kind === 'auth') throw new DriveAuthError();
      if (kind === 'missing') return missing;
      throw new DriveUnavailableError(kind);
    }
  };
  type Drive = Awaited<ReturnType<typeof open>>;
  const folderChain = (client: Drive) => {
    const cache = new Map<string, Promise<FolderInfo | null>>();
    // The real id of My Drive's root ('root' is only an alias), asked once per search or read and only when a folder
    // without a parent turns up. Any failure fails the call, like a folder lookup.
    let myDrive: Promise<string | null> | undefined;
    const myDriveRoot = () => (myDrive ??= guard(async () => (await client.files.get({ fileId: 'root', fields: 'id' }, call)).data.id ?? null, null));
    const fetchFolder = async (id: string): Promise<FolderInfo | null> => {
      try {
        const folder = await client.files.get({ fileId: id, fields: 'id,name,parents,driveId', supportsAllDrives: true }, call);
        const parents = folder.data.parents ?? [];
        const root = parents.length === 0 && (
          (Boolean(folder.data.driveId) && folder.data.id === folder.data.driveId)
          || (Boolean(folder.data.id) && folder.data.id === await myDriveRoot()));
        return { name: folder.data.name ?? '', parents, root };
      } catch (problem) {
        const kind = classifyGoogleError(problem);
        if (kind === 'missing' || kind === 'not_found') return null;
        if (kind === 'auth') throw new DriveAuthError();
        throw new DriveUnavailableError(kind);
      }
    };
    const lookup = (id: string) => {
      let folder = cache.get(id);
      if (!folder) {
        folder = fetchFolder(id);
        cache.set(id, folder);
      }
      return folder;
    };
    return (parents: readonly string[] | null | undefined) => parents?.length
      ? walkFolders(parents, lookup)
      : Promise.resolve<DriveFolders>({ paths: [], cut: false, unknown: true });
  };
  const view = (file: { id?: string | null; name?: string | null; mimeType?: string | null;
    webViewLink?: string | null; modifiedTime?: string | null }) => driveFile.parse({
    id: file.id, name: cutText(file.name ?? '', 500), mime_type: cutText(file.mimeType ?? '', 200),
    web_view_link: file.webViewLink ?? null, modified_time: file.modifiedTime ?? null,
  });
  return {
    async search(accessToken, query, limit, excluded) {
      const client = await open(accessToken);
      const quoted = query.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      const listed = await guard(() => client.files.list({
        q: `trashed = false and (name contains '${quoted}' or fullText contains '${quoted}')`,
        pageSize: limit, fields: `files(${fields})`, supportsAllDrives: true, includeItemsFromAllDrives: true,
      }, call), null);
      const foldersOf = folderChain(client);
      const shown: DriveFile[] = [];
      for (const found of (listed?.data.files ?? []).filter((file) => file.id)) {
        if (!excluded({ name: found.name ?? '', ...await foldersOf(found.parents) })) shown.push(view(found));
      }
      return shown;
    },
    async read(accessToken, fileId, excluded) {
      const client = await open(accessToken);
      const meta = await guard(() => client.files.get({ fileId, fields, supportsAllDrives: true }, call), null);
      if (!meta) return null;
      const file = view(meta.data);
      const verdict = excluded({ name: meta.data.name ?? '', ...await folderChain(client)(meta.data.parents) });
      if (verdict === 'excluded') return null;
      if (verdict) return verdict;
      let text: string;
      if (textExportTypes.has(file.mime_type)) {
        const exported = await guard(() => client.files.export({ fileId, mimeType: 'text/plain' }, { ...call, responseType: 'text' }), null);
        if (!exported) return null;
        text = String(exported.data);
      } else if (textTypes.has(file.mime_type)) {
        if (Number(meta.data.size ?? 0) > kbMaxFileBytes) return 'too_large';
        const media = await guard(() => client.files.get({ fileId, alt: 'media', supportsAllDrives: true }, { ...call, responseType: 'text' }), null);
        if (!media) return null;
        text = typeof media.data === 'string' ? media.data : JSON.stringify(media.data);
      } else if (officeTypes.has(file.mime_type)) {
        if (Number(meta.data.size ?? 0) > kbMaxFileBytes) return 'too_large';
        const streamed = { ...call, responseType: 'stream' as const, maxContentLength: kbMaxFileBytes };
        const download = await guard(() => overDownloadCap(file.mime_type === googleSheet
          ? client.files.export({ fileId, mimeType: excel }, streamed)
          : client.files.get({ fileId, alt: 'media', supportsAllDrives: true }, streamed)), null);
        if (!download) return null;
        const data = download === 'too_large' ? download : await guard(() => readCapped(download.data, kbMaxFileBytes), null);
        if (!data) return null;
        if (data === 'too_large') return 'too_large';
        const parsed = await driveFileText(file.mime_type, data, options.office);
        if (typeof parsed === 'string') return parsed;
        text = parsed.text;
      } else {
        return 'unsupported';
      }
      return bytes(text) > kbMaxFileBytes ? 'too_large' : { file, text };
    },
    async revoke(token, signal) {
      // The token goes in the body, never in the address: addresses end up in logs.
      const answer = await (options.fetch ?? fetch)(googleRevokeUrl,
        { method: 'POST', body: new URLSearchParams({ token }), redirect: 'error', signal });
      if (answer.status === 400) {
        // The token is already unknown to Google: nothing is left to end. The answer itself is never kept or logged.
        const refusal = z.object({ error: z.string() }).safeParse(await answer.json().catch(() => null));
        return refusal.data?.error === 'invalid_token';
      }
      await answer.body?.cancel();
      if (answer.status >= 500) throw new DriveUnavailableError('drive_error');
      return answer.ok;
    },
  };
}

/** A fixture Drive file: visible only to the listed people (emails), like a file shared with them. */
export interface FixtureDriveFile {
  id: string; name: string; mime_type: string; shared_with: readonly string[]; text: string;
  modified_time?: string;
  parent?: string;
  also_in?: readonly string[];
}

export interface FixtureDriveFolder {
  id: string; name: string; parent?: string; shared_with?: readonly string[];
  also_in?: readonly string[];
}

/** Token the fixture client accepts: `fixture-drive:<email>`. Anything else acts like a revoked grant. */
export const fixtureDriveToken = (email: string) => 'fixture-drive:' + email.toLowerCase();

/** Dev / CI stand-in: never contacts Google. Same visibility rule as Drive: only files shared with the token's person. */
export function fixtureDriveClient(files: readonly FixtureDriveFile[], folders: readonly FixtureDriveFolder[] = []): DriveClient {
  const person = (accessToken: string) => {
    const email = /^fixture-drive:(.+)$/.exec(accessToken)?.[1];
    if (!email) throw new DriveAuthError();
    return email;
  };
  const visible = (email: string) => files.filter((file) => file.shared_with.some((who) => who.toLowerCase() === email));
  const parentsOf = (item: { parent?: string; also_in?: readonly string[] }) => [...(item.parent ? [item.parent] : []), ...(item.also_in ?? [])];
  const seen = (email: string, id: string) => {
    const folder = folders.find((item) => item.id === id);
    return Boolean(folder) && (!folder?.shared_with || folder.shared_with.some((who) => who.toLowerCase() === email));
  };
  // Same walk, caps and visibility rule as Google: a folder not shared with the person ends the chain. A file declared
  // with no parent sits at the top of My Drive (a shorthand for tests); one whose parents are all hidden has none.
  const verdict = async (email: string, file: FixtureDriveFile, excluded: DriveExcluded) => excluded({
    name: file.name,
    ...await walkFolders(parentsOf(file).filter((parent) => seen(email, parent)), (id) => {
      const folder = folders.find((item) => item.id === id);
      const hidden = !folder || (folder.shared_with && !folder.shared_with.some((who) => who.toLowerCase() === email));
      return Promise.resolve(hidden ? null : {
        name: folder.name, parents: parentsOf(folder).filter((parent) => seen(email, parent)), root: parentsOf(folder).length === 0,
      });
    }, parentsOf(file).length > 0 && !parentsOf(file).some((parent) => seen(email, parent))),
  });
  const view = (file: FixtureDriveFile): DriveFile => ({
    id: file.id, name: file.name, mime_type: file.mime_type,
    web_view_link: file.mime_type === googleDoc ? `https://docs.google.com/document/d/${file.id}/edit`
      : `https://drive.google.com/file/d/${file.id}/view`,
    modified_time: file.modified_time ?? null,
  });
  return {
    async search(accessToken, query, limit, excluded) {
      const email = person(accessToken);
      const words = query.toLowerCase();
      const shown: DriveFile[] = [];
      for (const file of visible(email)
        .filter((item) => item.name.toLowerCase().includes(words) || item.text.toLowerCase().includes(words)).slice(0, limit)) {
        if (!await verdict(email, file, excluded)) shown.push(view(file));
      }
      return shown;
    },
    async read(accessToken, fileId, excluded) {
      const email = person(accessToken);
      const file = visible(email).find((item) => item.id === fileId);
      if (!file) return null;
      const check = await verdict(email, file, excluded);
      if (check === 'excluded') return null;
      if (check) return check;
      // Fixture Office files carry their text already; the parsing itself is tested on the Google client.
      if (!textExportTypes.has(file.mime_type) && !textTypes.has(file.mime_type) && !officeTypes.has(file.mime_type)) return 'unsupported';
      if (bytes(file.text) > kbMaxFileBytes) return 'too_large';
      return { file: view(file), text: file.text };
    },
    revoke: () => Promise.resolve(true),
  };
}

/** The person's current Drive access token (refreshed when needed); null = not linked or the grant failed. */
export type DriveTokens = (userId: string) => Promise<string | null>;

/** What was stored for a grant that is now deleted here: the refresh token, else the access token (still encrypted). */
export interface DeletedDriveGrant { stored: string | null }

interface GoogleAccount { id: string; scope: string | null; has_token: boolean }

async function googleAccount(db: Db | DbTransaction, userId: string) {
  return (await sql<GoogleAccount>`select id, scope,
      ("accessToken" is not null or "refreshToken" is not null) as has_token
    from "account" where "userId" = ${userId} and "providerId" = 'google' order by "createdAt" limit 1`.execute(db)).rows.at(0);
}

/** Minimal shape of better-auth's server API this connector uses. */
export interface AccessTokenApi {
  getAccessToken(input: { body: { accountId: string; userId: string } }): Promise<{ accessToken?: string | null }>;
}

/** Tokens through better-auth: decrypts, refreshes an expiring token with the refresh token and stores it again. */
export function betterAuthDriveTokens(db: Db, api: AccessTokenApi): DriveTokens {
  return async (userId) => {
    const account = await googleAccount(db, userId);
    if (!account?.has_token || !hasDriveScope(account.scope)) return null;
    try {
      const tokens = await api.getAccessToken({ body: { accountId: account.id, userId } });
      return tokens.accessToken ?? null;
    } catch {
      return null; // refresh failed (revoked / expired grant): ask to link again
    }
  };
}

/** 'off': the server does not use Google Drive (DRIVE_ENABLED). */
const unavailable = (reason: DriveUnavailableReason | 'off') => (reason === 'off'
  ? { status: 'unavailable' as const, reason: 'drive_error' as const, message: driveOffMessage }
  : { status: 'unavailable' as const, reason, message: driveMessages[reason] });

function failed(problem: unknown) {
  if (problem instanceof DriveAuthError) return unavailable('not_linked');
  if (problem instanceof DriveUnavailableError) return unavailable(problem.reason);
  console.warn('[drive] call failed: ' + (problem instanceof Error ? problem.name : 'unknown'));
  return unavailable('drive_error');
}

/**
 * Deletes a person's stored Google tokens and drops drive.readonly from the scope (unlink, member removal).
 * Null when there was no grant, or when another request has just ended it. The sign-in row itself stays.
 * Pass the result to DriveService.revoke after the commit.
 */
export async function deleteDriveGrant(tx: DbTransaction, userId: string): Promise<DeletedDriveGrant | null> {
  const account = await googleAccount(tx, userId);
  if (!account || (!account.has_token && !hasDriveScope(account.scope))) return null;
  // Locked, so a refresh that finishes now cannot put a newer token in between.
  const held = (await sql<DeletedDriveGrant>`select coalesce("refreshToken", "accessToken") as stored
    from "account" where id = ${account.id} for update`.execute(tx)).rows.at(0);
  // The other request that was here first deleted it, asks Google and tells.
  if (account.has_token && !held?.stored) return null;
  const scope = (account.scope ?? '').split(/[\s,]+/).filter((item) => item && item !== driveScope).join(',');
  await sql`update "account" set "accessToken" = null, "refreshToken" = null, "idToken" = null,
      "accessTokenExpiresAt" = null, "refreshTokenExpiresAt" = null, scope = ${scope || null}, "updatedAt" = now()
    where id = ${account.id}`.execute(tx);
  return { stored: held?.stored ?? null };
}

/**
 * Records that Google did not confirm the end of a person's grant: who, never the token or what Google said.
 * For after the commit, like DriveService.revoke; the change stands, so a failure here is only logged.
 */
export async function recordRevokeFailure(db: Db, audit: Audit,
  { tenantId, actorId, userId }: { tenantId: string; actorId: string; userId: string }) {
  try {
    await withSystemTenant(db, tenantId, async (tx) => {
      await sql`select set_config('app.user_id', ${actorId}, true)`.execute(tx);
      await audit.record(tx, { tenantId, actorId, action: 'drive.revoke_failed', objectId: userId });
    });
  } catch (problem) {
    console.warn('[drive] recording an unconfirmed revoke failed: ' + (problem instanceof Error ? problem.name : 'unknown'));
  }
}

export class DriveService {
  private readonly db: Db;
  /** What ends a grant; `reader` is what searches and reads. Both are the same client unless keepOnlyRevoke was called. */
  private client: Pick<DriveClient, 'revoke'> | undefined;
  private reader: DriveClient | undefined;
  private readonly tokens: DriveTokens;
  private readonly limits: { deadlineMs: number; tokenMs: number };
  private readonly openToken: ((stored: string) => Promise<string>) | undefined;

  /**
   * client undefined: Google is not configured here; every call answers not_linked.
   * openToken decrypts a stored token; without it a deleted grant is not revoked at Google.
   */
  constructor(db: Db, client: DriveClient | undefined, tokens: DriveTokens,
    limits: { deadlineMs?: number; tokenMs?: number; openToken?: (stored: string) => Promise<string> } = {}) {
    this.db = db;
    this.client = client;
    this.reader = client;
    this.tokens = tokens;
    this.limits = { deadlineMs: limits.deadlineMs ?? driveDeadlineMs, tokenMs: limits.tokenMs ?? driveTokenTimeoutMs };
    this.openToken = limits.openToken;
  }

  /**
   * For a server that does not use Google Drive: lets go of search and read, which then answer that it is not in use.
   * A stored link is still seen and ended, and Google is still asked to revoke it.
   */
  keepOnlyRevoke() {
    const { client } = this;
    if (client) this.client = { revoke: (token, signal) => client.revoke(token, signal) };
    this.reader = undefined;
  }

  /** The person's token within its own time limit; a slow refresh is a Drive error, not "not linked". */
  private token(userId: string) {
    return within(this.tokens(userId), this.limits.tokenMs);
  }

  get available() { return this.reader !== undefined; }

  async linked(userId: string) {
    const account = await googleAccount(this.db, userId);
    return Boolean(this.client && account?.has_token && hasDriveScope(account.scope));
  }

  async signsInWithGoogle(userId: string) {
    return (await googleAccount(this.db, userId)) !== undefined;
  }

  /** Deletes the stored Google tokens and drops drive.readonly from the scope. Null when there was no grant. */
  unlink(tx: DbTransaction, userId: string) {
    return deleteDriveGrant(tx, userId);
  }

  /**
   * Asks Google to end a grant that is deleted here. Call it after the commit: a call to Google must not hold a
   * transaction, and a rollback must not end the grant. Never rejects: whatever Google does, the deletion stands.
   * False when Google did not confirm it: tell the person, and recordRevokeFailure. The token is not kept for later.
   */
  async revoke(grant: DeletedDriveGrant | null | undefined): Promise<boolean> {
    if (!grant) return true;
    const { client, openToken } = this;
    const { stored } = grant;
    if (!stored || !client || !openToken) return false;
    try {
      const signal = AbortSignal.timeout(driveRevokeTimeoutMs);
      const revoked = await within((async () => {
        const token = await openToken(stored);
        try {
          return await client.revoke(token, signal);
        } catch {
          // Once more, inside the same time limit; rejects here when that is over.
          await pause(driveRevokePauseMs, undefined, { signal });
          return client.revoke(token, signal);
        }
      })(), driveRevokeTimeoutMs);
      if (!revoked) console.warn('[drive] Google refused to revoke a deleted grant');
      return revoked;
    } catch (problem) {
      // The name only: a message could quote the request, and with it the token.
      console.warn('[drive] revoking a deleted grant failed: ' + (problem instanceof Error ? problem.name : 'unknown'));
      return false;
    }
  }

  async search(userId: string, query: string, limit: number, excluded: DriveExcluded): Promise<DriveSearchResult> {
    const { reader: client } = this;
    if (!client) return unavailable(this.client ? 'off' : 'not_linked');
    try {
      return await within((async (): Promise<DriveSearchResult> => {
        const token = await this.token(userId);
        if (!token) return unavailable('not_linked');
        return { status: 'ok', items: await client.search(token, query, limit, excluded) };
      })(), this.limits.deadlineMs);
    } catch (problem) {
      return failed(problem);
    }
  }

  async read(userId: string, fileId: string, excluded: DriveExcluded): Promise<DriveReadResult> {
    const { reader: client } = this;
    if (!client) return unavailable(this.client ? 'off' : 'not_linked');
    try {
      return await within((async (): Promise<DriveReadResult> => {
        const token = await this.token(userId);
        if (!token) return unavailable('not_linked');
        const outcome = await client.read(token, fileId, excluded);
        if (outcome === null) return unavailable('not_found');
        if (typeof outcome === 'string') return unavailable(outcome);
        return { status: 'ok', ...outcome };
      })(), this.limits.deadlineMs);
    } catch (problem) {
      return failed(problem);
    }
  }
}

export { unavailable as driveUnavailableResult };
