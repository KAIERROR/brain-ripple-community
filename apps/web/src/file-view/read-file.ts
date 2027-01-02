import { attachmentMaxBytes, attachmentViewMaxLines } from '@brain-ripple/contracts/attachments';

import { ApiFailure, apiFailure, fetchWithLimits } from '../api.ts';

// Reading text as it arrives, with a limit and strict UTF-8, follows text-preview.ts of Paperclip (THIRD_PARTY_NOTICES.md).

/** The most that is read of a text file. attachmentViewMaxLines counts as well, whichever comes first. */
export const textViewMaxBytes = 512 * 1024;

/** The file is there, but the app cannot show it. */
export class NotShowable extends Error {}

/** The three routes that hand out a file. Nothing else is ever read as one. */
const fileRoute = /^\/api\/(?:channels\/[\w-]{1,80}\/files|dms\/[\w-]{1,80}\/files|attachments)\/att_[\w-]{1,64}$/;

async function openFile(url: string, signal: AbortSignal) {
  if (!fileRoute.test(url)) throw new NotShowable('not a file of ours');
  const response = await fetchWithLimits(url, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal });
  if (!response.ok) throw apiFailure(response.status);
  return response;
}

/**
 * Hands `take` the body piece by piece, at most `most` bytes of it, until take answers false. True when the body goes on
 * after what was taken. The download stops with the reading.
 */
async function readPieces(response: Response, most: number, take: (piece: Uint8Array<ArrayBuffer>) => boolean) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return false;
      const room = most - bytes;
      bytes += next.value.byteLength;
      if (bytes > most) {
        take(next.value.subarray(0, room));
        return true;
      }
      if (!take(next.value)) return true;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface FileText {
  text: string;
  /** How many lines `text` has when the file goes on after it; null when this is all of the file. */
  cutAt: number | null;
}

/** The start of a text file: whole lines only, at most attachmentViewMaxLines of them. */
export async function readText(url: string, signal: AbortSignal): Promise<FileText> {
  const response = await openFile(url, signal);
  // Its errors are TypeErrors, as those of a lost connection are, so they are told apart here.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const decode = (piece?: Uint8Array<ArrayBuffer>) => {
    try {
      return piece ? decoder.decode(piece, { stream: true }) : decoder.decode();
    } catch {
      throw new NotShowable('not UTF-8');
    }
  };
  let text = '';
  let lines = 0;
  /** Where the last whole line so far ends. */
  let end = 0;
  /** False once the text goes on after the last line that is shown. */
  const add = (more: string) => {
    if (more.includes('\0')) throw new NotShowable('not text');
    text += more;
    while (lines < attachmentViewMaxLines) {
      const at = text.indexOf('\n', end);
      if (at < 0) return true;
      end = at + 1;
      lines += 1;
    }
    return text.length === end;
  };
  const more = await readPieces(response, textViewMaxBytes, piece => add(decode(piece)));
  if (!more && add(decode())) return { text, cutAt: null };
  if (end === 0) throw new NotShowable('one line, longer than what is read');
  return { text: text.slice(0, end), cutAt: lines };
}

/** All of a picture, as the type the server stored for it. */
export async function readPicture(url: string, type: string, signal: AbortSignal): Promise<Blob> {
  const response = await openFile(url, signal);
  const pieces: Uint8Array<ArrayBuffer>[] = [];
  const more = await readPieces(response, attachmentMaxBytes, piece => {
    pieces.push(piece);
    return true;
  });
  if (more) throw new NotShowable('larger than a file can be');
  return new Blob(pieces, { type });
}

export type ViewProblem = 'gone' | 'limited' | 'unreadable' | 'unreachable';

/** What to say about a failed read. A file that was deleted and one the person may not read look the same. */
export function viewProblem(problem: unknown): ViewProblem {
  if (problem instanceof NotShowable) return 'unreadable';
  if (!(problem instanceof ApiFailure)) return 'unreachable';
  if (problem.status === 403 || problem.status === 404) return 'gone';
  return problem.status === 429 ? 'limited' : 'unreachable';
}
