// The disk of command-versions.ts for any system: real copies made by cp, found by their paths and not by their numbers.
import { execFile } from 'node:child_process';

import type { CopyDisk } from '../src/version-disk.ts';

export const plainDisk = (more: Partial<CopyDisk> = {}): CopyDisk => ({
  place: (_, path) => path,
  shares: () => Promise.resolve(true),
  free: () => Promise.resolve(Infinity),
  copy: (from, names, to) => new Promise((resolve) => {
    execFile('/bin/cp', ['-RPp', ...names.map(name => './' + name), to + '/'], { cwd: from }, () => { resolve(); });
  }),
  // A file system may keep a small file without a block of its own.
  whole: () => true,
  unlock: () => Promise.resolve(),
  ...more,
});
