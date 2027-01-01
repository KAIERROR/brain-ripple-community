import { z } from 'zod';

import { utf8Length } from './text.ts';

export const AttachmentId = z.string().regex(/^att_[A-Za-z0-9_-]{1,64}$/);
export type AttachmentId = z.infer<typeof AttachmentId>;

export const attachmentMaxBytes = 10 * 1024 * 1024;
/** Upload request body limit (multipart overhead); larger → 413 without reading on. */
export const attachmentUploadMaxBytes = attachmentMaxBytes + 64 * 1024;
export const attachmentNameMaxBytes = 200;

export const attachmentRetentionDefaultDays = 365;
export const attachmentRetentionMaxDays = 3650;
export const attachmentUnsentHours = 24;
export const attachmentRetention = z.object({
  sent_days: z.number().int().min(1).max(attachmentRetentionMaxDays),
  unsent_hours: z.literal(attachmentUnsentHours),
});
export type AttachmentRetention = z.infer<typeof attachmentRetention>;

/** Upload limits: what one member uploads in 24 hours and what a workspace keeps, in MiB. Task, DM and channel files
 *  count together, and so does every version of a document (a sync's only toward the workspace). Deleting a file or a
 *  document makes room in the workspace, not in the member's 24 hours.
 *  Set by ATTACHMENT_MEMBER_DAILY_MIB and ATTACHMENT_WORKSPACE_MIB. */
export const attachmentMemberDailyDefaultMib = 500;
export const attachmentWorkspaceDefaultMib = 10 * 1024;
export const attachmentLimitMaxMib = 1024 * 1024;
/** The refusal per limit, the same on the server and in the web app. Neither says how much is used. */
export const attachmentLimitMessages = {
  UPLOAD_LIMIT_MEMBER: '你在 24 小時內上傳的檔案和存的文件已達上限，請稍後再上傳。刪除檔案不會恢復這個額度。',
  UPLOAD_LIMIT_WORKSPACE: '工作區的空間不足，這個檔案沒有上傳。請先刪除不需要的檔案，或聯絡管理員。',
} as const;

/** GET → storageUsage: who uses the workspace's room, for the core tier only. Numbers only: no names of files or
 *  documents, no text. Files in direct messages, with a person or with an agent (the task files above), are in none of
 *  these numbers, and a person who uploaded only those has no row, so the numbers together can be less than what the
 *  workspace keeps. The limits above still count those files. */
export const storageUsagePath = '/api/workspace/storage-usage';
export const storageUsageRow = z.object({
  /** The uploader or the version's author as stored (a person's id); null: versions from a sync or an import. */
  user_id: z.string().min(1).max(200).nullable(),
  /** null for those, and for someone no longer in the workspace. */
  name: z.string().nullable(),
  /** Files this person uploaded in channels. */
  file_bytes: z.int().min(0),
  /** Every version of a document this person made, including documents in the trash. */
  version_bytes: z.int().min(0),
});
export type StorageUsageRow = z.infer<typeof storageUsageRow>;
export const storageUsage = z.object({
  workspace_bytes: z.int().min(1),
  /** The sum of the rows below, so without files in direct messages: it can be less than what the workspace keeps. */
  used_bytes: z.int().min(0),
  /** The largest first. */
  items: storageUsageRow.array(),
});
export type StorageUsage = z.infer<typeof storageUsage>;

export const attachmentTypes = [
  'text/plain', 'text/markdown', 'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp',
] as const;
export const attachmentType = z.enum(attachmentTypes);
export type AttachmentType = z.infer<typeof attachmentType>;

const extensionTypes: Readonly<Record<string, AttachmentType>> = {
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', pdf: 'application/pdf', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
};
/** How the app shows a file in place. Decided by the stored type only (attachmentTypeOf), never by the name. */
export const attachmentViews: Readonly<Record<AttachmentType, 'pdf' | 'image' | 'markdown' | 'text'>> = {
  'application/pdf': 'pdf', 'image/png': 'image', 'image/jpeg': 'image', 'image/gif': 'image', 'image/webp': 'image',
  'text/markdown': 'markdown', 'text/plain': 'text',
};
/** Lines shown of a text file; the rest is in the download. The file itself is at most attachmentMaxBytes. */
export const attachmentViewMaxLines = 2000;

/** The extension the Bridge and downloads use for a type. */
export const attachmentExtension: Readonly<Record<AttachmentType, string>> = {
  'text/plain': 'txt', 'text/markdown': 'md', 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg',
  'image/gif': 'gif', 'image/webp': 'webp',
};

// Cc (C0, DEL, C1) and the bidirectional controls (LRM/RLM, ALM, embeddings/overrides, isolates).
const unsafeNameCharacter = /[\p{Cc}؜‎‏‪-‮⁦-⁩/\\]/u;
/** A display name: refused when it could inject a header, walk a path or disguise its extension. */
// .max: a name has at least as many bytes as characters, so this only rejects earlier what the byte check rejects.
export const attachmentName = z.string().min(1).max(attachmentNameMaxBytes)
  .refine(name => !unsafeNameCharacter.test(name), 'control, bidirectional or path characters')
  .refine(name => !name.includes('..') && name.trim() !== '.', 'dot segments')
  .refine(name => utf8Length(name) <= attachmentNameMaxBytes, 'longer than 200 bytes');

/** Where a runner saves an attachment: id and the extension of the DETECTED type, never the original name. */
export const attachmentFileName = (id: AttachmentId, type: AttachmentType) => `${id}.${attachmentExtension[type]}`;

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0) =>
  bytes.length >= at + prefix.length && prefix.every((byte, index) => bytes[at + index] === byte);
const ascii = (text: string) => Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));

function sniffBinary(bytes: Uint8Array): AttachmentType | null {
  if (startsWith(bytes, ascii('%PDF-'))) return 'application/pdf';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))) return 'image/gif';
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) return 'image/webp';
  return null;
}

/** Strict UTF-8 (no overlongs, no surrogates, at most U+10FFFF) without NUL. */
function validUtf8(bytes: Uint8Array) {
  for (let index = 0; index < bytes.length;) {
    const lead = bytes[index] ?? 0;
    if (lead === 0) return false;
    if (lead < 0x80) { index += 1; continue; }
    const extra = lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : 0;
    if (extra === 0 || index + extra >= bytes.length) return false;
    const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
    const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
    const second = bytes[index + 1] ?? 0;
    if (second < low || second > high) return false;
    for (let next = 2; next <= extra; next += 1) {
      const byte = bytes[index + next] ?? 0;
      if (byte < 0x80 || byte > 0xbf) return false;
    }
    index += extra + 1;
  }
  return true;
}

// Markup a browser could render as a document or script, refused even as text (checked after a BOM and spaces).
const markup = /^<(?:\?xml|svg|!doctype\s+html|html|head|body|script)(?![a-z0-9])/i;
function startsWithMarkup(bytes: Uint8Array) {
  let index = startsWith(bytes, [0xef, 0xbb, 0xbf]) ? 3 : 0;
  while (index < bytes.length && [0x09, 0x0a, 0x0c, 0x0d, 0x20].includes(bytes[index] ?? 0)) index += 1;
  return markup.test(String.fromCharCode(...bytes.subarray(index, index + 32)));
}

const isText = (bytes: Uint8Array) => validUtf8(bytes) && !startsWithMarkup(bytes);

const typeAliases: Readonly<Record<string, AttachmentType>> = { 'text/x-markdown': 'text/markdown' };

/** The declared MIME type without parameters (aliases mapped), or '' for none / application/octet-stream. */
function declaredType(declared: string) {
  const plain = declared.split(';')[0]?.trim().toLowerCase() ?? '';
  return plain === 'application/octet-stream' ? '' : typeAliases[plain] ?? plain;
}

/**
 * The name's extension: what follows the last dot, when it looks like one (a letter, then letters or digits, at most
 * 10). 「notes v1.2」 or 「v1.2 final」 have none, so they are judged by content; 「a.svg」 or 「x.tar.gz」 still do.
 */
function extensionOf(name: string): string | null {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return null;
  const extension = name.slice(dot + 1);
  return /^[A-Za-z][A-Za-z0-9]{0,9}$/.test(extension) ? extension.toLowerCase() : null;
}

/**
 * The type of an attachment from its CONTENT, or null (rejection `type`). The declared MIME type and the name's
 * extension may only confirm it: either one naming another type (or any type outside the list, e.g. SVG or HTML)
 * refuses the file. Text is text/markdown when the declaration or the extension says so, else text/plain.
 */
export function attachmentTypeOf(bytes: Uint8Array, declared: string, name: string): AttachmentType | null {
  if (bytes.length === 0) return null;
  const claimed = declaredType(declared);
  const extension = extensionOf(name);
  if (claimed && !attachmentType.safeParse(claimed).success) return null;
  if (extension !== null && !(extension in extensionTypes)) return null;
  const byExtension = extension === null ? null : extensionTypes[extension] ?? null;
  let detected = sniffBinary(bytes);
  if (detected === null) {
    if (!isText(bytes)) return null;
    detected = claimed === 'text/markdown' || byExtension === 'text/markdown' ? 'text/markdown' : 'text/plain';
  }
  const text = (type: string) => type === 'text/plain' || type === 'text/markdown';
  const agrees = (type: string | null) => !type || type === detected || (text(type) && text(detected));
  return agrees(claimed) && agrees(byExtension) ? detected : null;
}

/** RFC 5987 encoding for Content-Disposition filename*. */
const encodeFileName = (name: string) =>
  encodeURIComponent(name).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

/** Response headers for every attachment download (people and Bridges). */
export function attachmentDownloadHeaders(record: { id: AttachmentId; name: string; mime_type: AttachmentType }) {
  const fallback = attachmentFileName(record.id, record.mime_type);
  return {
    'Content-Type': record.mime_type,
    'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeFileName(record.name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    'Cache-Control': 'private, no-store',
  } as const;
}

