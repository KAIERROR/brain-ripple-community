import { fork } from 'node:child_process';
import { sheetTextCaps, type SheetText, type SheetTextCaps } from '@brain-ripple/contracts/sheet-text';
import { zipCaps, type ZipCaps } from './zip.ts';

export type OfficeKind = 'xlsx' | 'docx' | 'pptx' | 'pdf';

export interface OfficeJob {
  kind: OfficeKind;
  data: Uint8Array;
  /** UTF-8 bytes of text at most; more answers 'too_large'. */
  maxBytes: number;
  caps: SheetTextCaps;
  zip: ZipCaps;
}

/** 'too_large': a size, archive or memory cap; 'invalid': not a readable file. */
export type OfficeText = SheetText | 'too_large' | 'invalid';
export type OfficeRead = OfficeText | 'timeout' | 'busy';

export interface OfficeLimits {
  /** Wall time for the child process to start, parse and answer. */
  timeoutMs: number;
  /** Resident memory threshold of the entire child process, in MiB. */
  memoryMb: number;
  /** How long a parse may wait for one of the shared slots before it answers 'busy'. */
  queueMs?: number;
  caps?: SheetTextCaps;
  zip?: ZipCaps;
}

export const officeLimits: OfficeLimits = { timeoutMs: 8_000, memoryMb: 192, queueMs: 5_000 };

const childUrl = new URL('./parse-child.ts', import.meta.url);
/** At most this many children at once in the whole API process, so the per-child budget bounds the total. */
export const maxConcurrentParses = 2;
/** Waiting parses past this answer 'busy' at once, so a burst cannot pile up downloaded files in memory. */
const maxWaitingParses = 8;
let activeParses = 0;
const waiting: (() => void)[] = [];

/** True when a slot is ours (the caller must release it), false when none came free in `waitMs`. */
function takeSlot(waitMs: number): Promise<boolean> {
  if (activeParses < maxConcurrentParses) {
    activeParses += 1;
    return Promise.resolve(true);
  }
  if (waitMs <= 0 || waiting.length >= maxWaitingParses) return Promise.resolve(false);
  return new Promise((resolve) => {
    const wake = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(wake), 1);
      resolve(false);
    }, waitMs);
    waiting.push(wake);
  });
}

/** A finished parse hands its slot straight to the oldest waiting one. */
function releaseSlot() {
  const next = waiting.shift();
  if (next) next();
  else activeParses -= 1;
}

/**
 * The text of an Office or PDF file, parsed in its own child process. Never throws for anything the file does: a
 * crash is 'invalid', a memory stop 'too_large', the time limit 'timeout', no free slot in `queueMs` 'busy'. The slot
 * is held until the child has exited, also when its answer or the deadline comes first. `data` is copied to the child.
 */
export async function readOfficeText(kind: OfficeKind, data: Uint8Array, maxBytes: number, limits: OfficeLimits = officeLimits): Promise<OfficeRead> {
  if (!await takeSlot(limits.queueMs ?? officeLimits.queueMs ?? 0)) return 'busy';

  const job: OfficeJob = { kind, data, maxBytes, caps: limits.caps ?? sheetTextCaps, zip: limits.zip ?? zipCaps };
  try {
    return await new Promise<OfficeRead>((resolve) => {
      const child = fork(childUrl, {
        // Do not inherit API credentials, loaders, debugger flags, or standard streams.
        env: {},
        // The child is a .ts file: named here, because Node before 22.18 does not strip types by itself.
        execArgv: ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'],
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let answer: OfficeRead | undefined;
      const stop = (result: OfficeRead) => {
        if (answer !== undefined) return;
        answer = result;
        clearTimeout(timer);
        child.kill('SIGKILL');
      };
      const timer = setTimeout(() => { stop('timeout'); }, limits.timeoutMs);
      child.once('message', (result: OfficeText) => { stop(result); });
      child.on('error', () => { stop('invalid'); });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        // No answer and nobody stopped it: it crashed or could not start. Say so, or every file just looks damaged.
        if (answer === undefined) console.warn(`[office] the parser process ended without an answer (${kind}, code ${String(code)}, signal ${String(signal)})`);
        resolve(answer ?? 'invalid');
      });
      child.send({ job, memoryMb: limits.memoryMb }, (error) => {
        if (error) stop('invalid');
      });
    });
  } catch {
    return 'invalid';
  } finally {
    releaseSlot();
  }
}
