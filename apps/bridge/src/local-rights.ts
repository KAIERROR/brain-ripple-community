// Whether the person may use local work on this computer now, as the latest heartbeat says it, and what follows from it:
// tasks that run are stopped, new ones do not begin, and a command that still waits may not give anything more.
import type { Arrival, FolderUse } from './folder-use.ts';

/** What the person reads as the result of a task that ended, or did not begin, because of this. */
export const withdrawnText = '你現在的身分不能在這台 Mac 上做事，所以這件工作停了。';
/** The service may give a task just before the heartbeat that says the person may work here again. */
export const arrivalWaitMs = 3000;

export interface LocalRightsOptions {
  use: Pick<FolderUse, 'heard'>;
  /** A key came that was not there before. */
  onKey?: (key: string) => void;
}

interface Answer { local_key?: string | undefined; local_key_off?: string | undefined }

/** Commands that can only take something away, or show what is left to take away. They work without the right. */
const onlyLess = (command: string, input: unknown) =>
  ['folders_list', 'folders_saved', 'folder_revoke', 'extensions_list', 'mcp_off_sent'].includes(command)
  || (command === 'extension_set' && (input as { enabled?: unknown } | null | undefined)?.enabled === false);

export class LocalRights {
  private readonly options: LocalRightsOptions;
  /** Undefined: no heartbeat was answered yet. Null: the person may not use local work now. */
  private now: string | null | undefined;
  /** The key to list and remove with while `now` is null: from the service, or else the last one of this Bridge. */
  private off: string | undefined;
  private last: string | undefined;
  private left = false;
  private readonly heardKeys = new Set<string>();
  private readonly waiting = new Set<() => void>();
  private right = new AbortController();

  constructor(options: LocalRightsOptions) {
    this.options = options;
  }

  /** From each heartbeat that the service answered. */
  heard(answer: Answer) {
    if (this.left) return;
    const before = this.now;
    const key = answer.local_key ?? null;
    this.now = key;
    this.off = answer.local_key_off;
    for (const each of [answer.local_key, answer.local_key_off]) if (each) this.heardKeys.add(each);
    if (key !== null) this.last = key;
    if (typeof before === 'string' && before !== key) {
      this.right.abort();
      this.right = new AbortController();
    }
    this.options.use.heard(key);
    this.wake();
    if (key !== null && key !== before) this.options.onKey?.(key);
  }

  /** The person is no longer a member. Nothing begins here after this. */
  leave() {
    this.left = true;
    this.wake();
  }

  /** Aborted as soon as the key that is there now is taken away or is another one. */
  signal() { return this.right.signal; }

  /** The key for one command of the App. Without the right only for what makes it less. */
  keyFor(command: string, input: unknown) {
    return this.now === null && onlyLess(command, input) ? this.off ?? this.last ?? null : this.now;
  }

  /** Every key that this Bridge has heard: no answer to the App may hold one. */
  secrets(): string[] { return [...this.heardKeys]; }

  /** For one task that has come. All its waits together last no longer than `arrivalWaitMs`. */
  arriving(key: string, signal: AbortSignal): Arrival {
    let until: number | undefined;
    // Before the first heartbeat nobody knows the key: the service has just given the task, so it runs.
    const may = () => !this.left && (this.now === undefined || this.now === key);
    return {
      may,
      wait: async () => {
        until ??= performance.now() + arrivalWaitMs;
        while (this.now === null && !this.left && !signal.aborted && performance.now() < until) {
          await this.change(until - performance.now(), signal);
        }
        return !signal.aborted && may();
      },
    };
  }

  private wake() { for (const run of [...this.waiting]) run(); }

  private change(limitMs: number, signal: AbortSignal) {
    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, limitMs);
      this.waiting.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
