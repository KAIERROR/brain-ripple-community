import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';

export interface ZipCaps {
  /** Entries listed in the archive, read or not (a million tiny entries is its own attack). */
  entries: number;
  /** Inflated bytes of one entry that is read. */
  entryBytes: number;
  /** Inflated bytes of all read entries together. */
  totalBytes: number;
}

/** Limits on the archive entries used to extract text. */
export const zipCaps: ZipCaps = { entries: 5_000, entryBytes: 32 * 1024 * 1024, totalBytes: 64 * 1024 * 1024 };

export type ZipRead = Map<string, Uint8Array> | 'too_large' | 'invalid';

const LOCAL_HEADER = [0x50, 0x4b, 0x03, 0x04];
const COMPRESSED_CHUNK_BYTES = 1024;

/**
 * The entries whose name `want` accepts, inflated. 'too_large' when an entry, the total or the entry count passes its
 * cap (checked after each small slice of compressed input); 'invalid' when this is no ZIP archive, it is
 * damaged, or an entry uses a compression other than stored or deflate.
 */
export function readZip(data: Uint8Array, want: (name: string) => boolean, caps: ZipCaps = zipCaps): ZipRead {
  if (data.length < 4 || LOCAL_HEADER.some((byte, index) => data[index] !== byte)) return 'invalid';
  const read = new Map<string, Uint8Array>();
  const open = new Set<string>();
  let entries = 0;
  let total = 0;
  let failed: 'too_large' | 'invalid' | undefined;
  const unzip = new Unzip((file) => {
    if (failed) return;
    entries += 1;
    if (entries > caps.entries) { failed = 'too_large'; return; }
    // Same name twice: the first one counts, like most readers; a later copy is not read.
    if (!want(file.name) || read.has(file.name)) return;
    const chunks: Uint8Array[] = [];
    let size = 0;
    read.set(file.name, new Uint8Array(0));
    open.add(file.name);
    file.ondata = (error, chunk, final) => {
      if (failed) return;
      if (error) { failed = 'invalid'; return; }
      size += chunk.length;
      total += chunk.length;
      if (size > caps.entryBytes || total > caps.totalBytes) { failed = 'too_large'; file.terminate(); return; }
      chunks.push(chunk);
      if (final) { read.set(file.name, join(chunks, size)); open.delete(file.name); }
    };
    try { file.start(); } catch { failed = 'invalid'; }
  });
  unzip.register(UnzipInflate);
  unzip.register(UnzipPassThrough);
  try {
    for (let at = 0; at < data.length && !failed; at += COMPRESSED_CHUNK_BYTES) {
      const end = Math.min(at + COMPRESSED_CHUNK_BYTES, data.length);
      unzip.push(data.subarray(at, end), end === data.length);
    }
  } catch {
    failed ??= 'invalid';
  }
  // An entry that started but never ended: the archive was cut short.
  if (!failed && open.size > 0) return 'invalid';
  return failed ?? read;
}

function join(chunks: readonly Uint8Array[], size: number) {
  if (chunks.length === 1 && chunks[0]) return chunks[0];
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}
