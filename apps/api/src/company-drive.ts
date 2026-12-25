import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import { companyDriveSetting, isLocalOrCi } from './deployment-guard.ts';
import { DriveAuthError, driveDownloadType, driveFileText, driveFolderType, DriveUnavailableError, type DriveText } from './drive.ts';

/** One connected company folder: whose it is, and which folder was picked. */
export interface CompanyDriveLink { tenantId: string; id: string; rootFolderId: string }

export interface CompanyDriveFile {
  id: string;
  name: string;
  mime: string;
  /** Bytes. Null for a folder and for a Google document, which has no bytes of its own. */
  size: number | null;
  /** ISO time of the last change. */
  modified: string | null;
  parents: readonly string[];
  /** Null when size is null. */
  md5: string | null;
  isFolder: boolean;
}

/** Null: the file is missing or this connection may not read it. The two are never told apart. */
export type CompanyDriveText = DriveText | null;

export interface CompanyDriveOpened { stream: Readable; name: string; mime: string; size: number | null }

/**
 * Reads the company's shared folder; it never writes there. Every read rejects with DriveAuthError once the grant has ended,
 * and with DriveUnavailableError when the service cannot answer: a failed call never looks like a missing file. The caller
 * gives `stat`, `text` and `open` only ids that a walk from `rootFolderId` returned.
 */
export interface CompanyDrive {
  /**
   * One page of a folder's direct children. Folders are returned too; the caller walks them. `next` is the page to ask for
   * next, null after the last one. Rejects with 'not_found' for a folder that is missing or may not be read, so an empty
   * list always means that this connection sees nothing in the folder.
   */
  list(link: CompanyDriveLink, folderId: string, page: string | null): Promise<{ files: CompanyDriveFile[]; next: string | null }>;
  /** Null: missing, or this connection may not read it. */
  stat(link: CompanyDriveLink, fileId: string): Promise<CompanyDriveFile | null>;
  /** Text for the index. Never written to disk. */
  text(link: CompanyDriveLink, fileId: string): Promise<CompanyDriveText>;
  /**
   * The bytes as a stream, for opening; a Google document comes as its export. Never written to disk. Rejects with
   * 'not_found' when there is nothing to open. The stream fails when the connection drops: it never just ends early.
   */
  open(link: CompanyDriveLink, fileId: string): Promise<CompanyDriveOpened>;
  /** Ends the grant. True also when it had ended before. */
  revoke(link: CompanyDriveLink, signal: AbortSignal): Promise<boolean>;
}

/** One file or folder of the in-memory drive. */
export interface FixtureCompanyFile {
  id: string;
  name: string;
  /** Default text/plain. `driveFolderType` makes it a folder. */
  mime?: string;
  /** The folder it is in. A folder without one is a top folder. */
  parent?: string;
  /** Bytes, or text as UTF-8. For a Google document: what its export gives. */
  content?: Uint8Array | string;
  modified?: string;
  /**
   * 'denied': this connection may not see it, so no list has it. 'gone': deleted after it was listed. 'breaks': the
   * connection drops half way through the file, or while the folder is listed.
   */
  trouble?: 'denied' | 'gone' | 'breaks';
}

const chunkBytes = 64 * 1024;

/** Rejects instead of throwing when `work` throws. */
const answer = <T>(work: () => T) => new Promise<T>((resolve) => { resolve(work()); });

/**
 * For tests and local work: a folder tree in memory. Never contacts Google, never touches the disk. Simpler than a real one:
 * every link sees the same files, a file inside a denied folder is still read by its id, ending a grant never fails, and only
 * this instance remembers it.
 */
export function fixtureCompanyDrive(files: readonly FixtureCompanyFile[], pageSize = 100): CompanyDrive {
  const items = files.map(({ content = '', ...file }) => ({
    ...file, mime: file.mime ?? 'text/plain', data: typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content),
  }));
  type Item = (typeof items)[number];
  const ended = new Set<string>();
  const key = (link: CompanyDriveLink) => JSON.stringify([link.tenantId, link.id]);
  const find = (link: CompanyDriveLink, id: string) => {
    if (ended.has(key(link))) throw new DriveAuthError();
    const item = items.find((file) => file.id === id);
    return item && item.trouble !== 'denied' && item.trouble !== 'gone' ? item : null;
  };
  const view = (item: Item): CompanyDriveFile => {
    const own = driveDownloadType(item.mime) === item.mime;
    return {
      id: item.id, name: item.name, mime: item.mime, size: own ? item.data.byteLength : null, modified: item.modified ?? null,
      parents: item.parent === undefined ? [] : [item.parent],
      md5: own ? createHash('md5').update(item.data).digest('hex') : null, isFolder: item.mime === driveFolderType,
    };
  };
  function* chunks(item: Item) {
    const end = item.trouble === 'breaks' ? Math.floor(item.data.byteLength / 2) : item.data.byteLength;
    for (let at = 0; at < end; at += chunkBytes) yield item.data.subarray(at, Math.min(at + chunkBytes, end));
    if (item.trouble === 'breaks') throw new DriveUnavailableError('drive_error');
  }
  return {
    list: (link, folderId, page) => answer(() => {
      const folder = find(link, folderId);
      if (folder?.mime !== driveFolderType) throw new DriveUnavailableError('not_found');
      if (folder.trouble === 'breaks') throw new DriveUnavailableError('drive_error');
      const inside = items.filter((item) => item.parent === folderId && item.trouble !== 'denied');
      const from = page === null ? 0 : Number(page);
      if (!Number.isInteger(from) || from < 0) throw new DriveUnavailableError('drive_error');
      const to = from + pageSize;
      return { files: inside.slice(from, to).map(view), next: to < inside.length ? String(to) : null };
    }),
    stat: (link, fileId) => answer(() => {
      const item = find(link, fileId);
      return item && view(item);
    }),
    async text(link, fileId) {
      const item = find(link, fileId);
      if (!item) return null;
      if (item.trouble === 'breaks') throw new DriveUnavailableError('drive_error');
      return await driveFileText(item.mime, item.data);
    },
    open: (link, fileId) => answer(() => {
      const item = find(link, fileId);
      const mime = item && driveDownloadType(item.mime);
      if (!item || !mime) throw new DriveUnavailableError('not_found');
      return { stream: Readable.from(chunks(item), { objectMode: false }), name: item.name, mime, size: view(item).size };
    }),
    revoke: (link) => answer(() => {
      ended.add(key(link));
      return true;
    }),
  };
}

/** What COMPANY_DRIVE names; null when it is off. The in-memory one is refused outside local and CI. */
export function companyDriveFrom(env: NodeJS.ProcessEnv, files: readonly FixtureCompanyFile[]): CompanyDrive | null {
  if (companyDriveSetting(env) === 'none') return null;
  if (!isLocalOrCi(env)) throw new Error('COMPANY_DRIVE=fixture runs only locally or in CI');
  return fixtureCompanyDrive(files);
}
