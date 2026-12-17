import { createHash } from 'node:crypto';
import type { DepartedExportInfo } from '@brain-ripple/contracts/kb';
import { zipWriter } from './zip.ts';

export interface ExportLimits { docs: number; bytes: number }
/** Documents from..from + doc_count - 1 of the index; bytes is the UTF-8 size of their bodies. */
export interface ExportPart { from: number; doc_count: number; bytes: number }

/**
 * Consecutive parts that together hold every document exactly once. A part is closed before the document that would
 * take it over a limit; a document over limits.bytes on its own is a part of its own, never skipped. No documents: one
 * empty part, so the export still answers with its info file.
 */
export function planExportParts(sizes: readonly number[], limits: ExportLimits): ExportPart[] {
  const parts: ExportPart[] = [];
  let part: ExportPart = { from: 0, doc_count: 0, bytes: 0 };
  for (const [index, bytes] of sizes.entries()) {
    if (part.doc_count > 0 && (part.doc_count >= limits.docs || part.bytes + bytes > limits.bytes)) {
      parts.push(part);
      part = { from: index, doc_count: 0, bytes: 0 };
    }
    part.doc_count += 1;
    part.bytes += bytes;
  }
  parts.push(part);
  return parts;
}

/** One document of the whole export: its path and the UTF-8 size of its body, never the body. */
export interface ExportIndexRow { id: string; path: string; bytes: number }
/** The documents just listed, the name of each in the zip, the parts they are cut into, and the code of this outcome. */
export interface ExportPlan { index: readonly ExportIndexRow[]; names: string[]; parts: ExportPart[]; code: string }

/**
 * What one request works out from the documents it just listed, before it reads any text. The list of workspaces and
 * every part start here. `code` stands for the part, the id and the name of every document, in order: parts with the
 * same code together hold every document once, under one name. Sizes are not in it, so an edit that moves no document
 * to another part keeps the code.
 */
export function exportPlan(index: readonly ExportIndexRow[], limits: ExportLimits): ExportPlan {
  const parts = planExportParts(index.map((row) => row.bytes), limits);
  const names = exportNames(index.map((row) => row.path));
  const cut = parts.flatMap((part, at) => index.slice(part.from, part.from + part.doc_count)
    .map((row, offset) => [at + 1, row.id, names[part.from + offset]]));
  return { index, names, parts, code: createHash('sha256').update(JSON.stringify(cut)).digest('hex').slice(0, 16) };
}

/** A zip entry name from a stored document path: no leading slash, no empty, '.' or '..' parts, ending in .md. */
export function exportName(path: string): string {
  const parts = path.replaceAll('\\', '/').split('/').filter((part) => part !== '' && part !== '.' && part !== '..');
  const name = parts.join('/') || 'document';
  return name.toLowerCase().endsWith('.md') ? name : name + '.md';
}

/**
 * One name per document, over the whole export and not only one part: all parts can be unpacked into one folder and
 * nothing is overwritten. Names that differ only in case count as the same (the usual macOS and Windows disks).
 */
export function exportNames(paths: readonly string[]): string[] {
  const used = new Set<string>();
  // The next number to try per name, so many documents with one name stay linear.
  const next = new Map<string, number>();
  return paths.map((path) => {
    const base = exportName(path);
    let name = base;
    let copy = next.get(base.toLowerCase()) ?? 2;
    for (; used.has(name.toLowerCase()); copy += 1) name = base.replace(/\.md$/i, '-' + String(copy) + '.md');
    next.set(base.toLowerCase(), copy);
    used.add(name.toLowerCase());
    return name;
  });
}

/** The info file in each part. Not .md, so it never meets a document's name, and named by part for the same reason. */
export function exportInfoFile(info: DepartedExportInfo): { name: string; text: string } {
  const { part, part_count: parts, doc_count: docs, total_doc_count: total, plan } = info;
  return {
    name: `export-info-${String(part)}-of-${String(parts)}.txt`,
    text: `這是第 ${String(part)} 份，共 ${String(parts)} 份。\n這一份有 ${String(docs)} 篇文件，全部共 ${String(total)} 篇。\n`
      + `這次匯出的代碼：${plan}\n`
      + (parts > 1 ? '請把每一份都下載，而且每一份的代碼都一樣，才是完整的個人文件。\n' : ''),
  };
}

export const heldNoteName = 'not-included.txt';
export const heldNote = (count: number) => `這次匯出共有 ${String(count)} 篇文件的等級高於你離開時能讀的等級，所以沒有放進任何一份壓縮檔。`
  + '需要的話，請聯絡原本工作區的核心圈。\n';

export interface ExportDoc { path: string; body: string; frontmatter: Record<string, unknown>; updated_at: Date }

/** How much text is in memory at once while a part is packed; a larger document is read on its own. */
export const exportReadLimits: ExportLimits = { docs: 200, bytes: 1024 * 1024 };

/** The part number of ?part=: 1 without it, null for anything but a plain positive whole number (the same 404). */
export function exportPartNumber(query: string | undefined): number | null {
  if (query === undefined) return 1;
  return /^[1-9]\d{0,8}$/.test(query) ? Number(query) : null;
}

export function exportMarkdown(doc: ExportDoc): Buffer {
  // JSON strings are valid YAML double-quoted scalars.
  const front = Object.entries(doc.frontmatter).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n');
  return Buffer.from('---\n' + front + '\nupdated_at: ' + JSON.stringify(doc.updated_at.toISOString()) + '\n---\n\n'
    + doc.body, 'utf8');
}

/**
 * Part `number` as a zip, or null when there is no such part. `read(from, count)` returns the documents from..from +
 * count - 1 of `plan.index`; it is asked for a little at a time, so only the packed part stays in memory.
 * Documents that do not match the plan stop the export: a part that misses one must never look complete.
 * `held` is how many documents of the whole export are above the caller's level: every part says so, and nothing else
 * about them.
 */
export async function buildExportPart({ plan, held, number, read, now }: {
  plan: ExportPlan;
  held: number;
  number: number;
  read: (from: number, count: number) => Promise<readonly ExportDoc[]>;
  now: Date;
}): Promise<{ archive: Buffer; info: DepartedExportInfo } | null> {
  const { index, names, parts } = plan;
  const part = parts.at(number - 1);
  if (!part) return null;
  const info = { part: number, part_count: parts.length, doc_count: part.doc_count, total_doc_count: index.length, plan: plan.code };
  const zip = zipWriter();
  const about = exportInfoFile(info);
  zip.add({ name: about.name, data: Buffer.from(about.text, 'utf8'), modified: now });
  if (held > 0) zip.add({ name: heldNoteName, data: Buffer.from(heldNote(held), 'utf8'), modified: now });
  const sizes = index.slice(part.from, part.from + part.doc_count).map((row) => row.bytes);
  for (const batch of planExportParts(sizes, exportReadLimits)) {
    if (batch.doc_count === 0) continue;
    const from = part.from + batch.from;
    const docs = await read(from, batch.doc_count);
    if (docs.length !== batch.doc_count) throw new Error('departed export: the documents changed while reading');
    for (const [offset, doc] of docs.entries()) {
      if (index[from + offset].path !== doc.path) throw new Error('departed export: the documents changed while reading');
      zip.add({ name: names[from + offset], data: exportMarkdown(doc), modified: doc.updated_at });
    }
  }
  return { archive: zip.finish(), info };
}
