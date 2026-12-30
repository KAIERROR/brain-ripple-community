// Node does the asynchronous work on files in a few threads. Here all of them are busy, as when a disk hardly answers:
// what still changes on the disk did not wait for one of them.
import { execFileSync } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

/** As many as Node has, unless UV_THREADPOOL_SIZE says otherwise. */
const threads = Number(process.env['UV_THREADPOOL_SIZE'] ?? 4);

/** Each thread opens a pipe that nobody writes to, and waits. `free` lets all of them go on. */
export function busyThreads(dir: string) {
  const pipes = Array.from({ length: threads }, (_, index) => join(dir, 'pipe-' + String(index)));
  execFileSync('mkfifo', pipes);
  const readers = pipes.map(pipe => open(pipe, 'r'));
  return {
    async free() {
      // Opened for both, so that this one waits for nobody.
      const writers = pipes.map(pipe => openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK));
      for (const reader of await Promise.all(readers)) await reader.close();
      for (const writer of writers) closeSync(writer);
    },
  };
}
