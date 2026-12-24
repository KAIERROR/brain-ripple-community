import { readFileSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Authz } from '../src/authz.ts';

const slowMs = 500;

/** How much of the last ten seconds something on this machine waited for a processor, the disk or memory. Linux only. */
function pressure() {
  return ['cpu', 'io', 'memory'].flatMap((name) => {
    try {
      const found = /^some avg10=([\d.]+)/.exec(readFileSync('/proc/pressure/' + name, 'utf8'));
      return found ? [name + ' ' + found[1] + '%'] : [];
    } catch {
      return [];
    }
  });
}

/** Prints how long the permission service took over a preview's questions when that is half a second or more, and how
 *  busy this process and the machine were: a deadline that passed does not say which of them was slow. It changes no
 *  answer and no deadline, and prints numbers only. */
export function withPreviewTimes(authz: Authz): Authz {
  return {
    ...authz,
    previewKbReaders: async (tenantId, userIds, space, docs, signal) => {
      const loop = monitorEventLoopDelay({ resolution: 20 });
      loop.enable();
      const start = performance.now();
      let ended = 'failed';
      try {
        const readers = await authz.previewKbReaders(tenantId, userIds, space, docs, signal);
        ended = 'answered';
        return readers;
      } finally {
        loop.disable();
        const ms = performance.now() - start;
        if (ms >= slowMs) {
          console.log(['previewKbReaders ' + ended + ' after ' + ms.toFixed(0) + ' ms',
            String(docs.length * userIds.length) + ' checks', 'event loop at most ' + (loop.max / 1e6).toFixed(0) + ' ms late',
            'load ' + loadavg()[0].toFixed(1) + ' on ' + String(availableParallelism()) + ' processors',
            ...pressure()].join(', '));
        }
      }
    },
  };
}
