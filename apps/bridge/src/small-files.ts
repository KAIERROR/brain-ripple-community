// Reads and writes the small files of the Bridge without the four threads that Node has for files. When a disk that
// went away holds all four, a folder can still be taken back and what is left of a company can still be deleted.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/** The text of a file, or null when there is none. The whole Bridge waits for it, so it follows no link to another disk
 *  and does not wait for the other end of a pipe. */
export function readSmall(path: string): string | null {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (problem) {
    if (['ENOENT', 'ENOTDIR'].includes((problem as NodeJS.ErrnoException).code ?? '')) return null;
    throw problem;
  }
  try {
    if (!fstatSync(file).isFile()) throw new Error('not a file');
    return readFileSync(file, 'utf8');
  } finally {
    closeSync(file);
  }
}

/** In place whole or not at all, and only for this user. Its folder has to be there. */
export function saveSmall(path: string, text: string) {
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } catch (problem) {
    rmSync(temporary, { force: true });
    throw problem;
  }
}
