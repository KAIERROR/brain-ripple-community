import type { Authz } from '../src/authz.ts';

const keep = 40;
const reason = (error: unknown) => (error instanceof Error ? error.name + ': ' + error.message : String(error)).slice(0, 200);

/**
 * What went wrong behind a test lately. The product hides these on purpose (a permission call that fails or takes too
 * long is only "unavailable", a sync only "did not finish"), so a red run did not say why. Printed when a step fails.
 */
export class RecentTrouble {
  private readonly lines: string[] = [];
  private readonly open = new Map<symbol, { what: string; started: number }>();
  /** Calls that worked but took longer than `slowMs`: printed after a green run too, so a higher limit hides nothing. */
  readonly slow: string[] = [];
  private readonly slowMs: number;

  constructor(slowMs: number) {
    this.slowMs = slowMs;
  }

  note(line: string) {
    this.lines.push(new Date().toISOString().slice(11, 23) + ' ' + line);
    if (this.lines.length > keep) this.lines.shift();
  }

  async watch<T>(what: string, work: () => Promise<T>, slowMs = this.slowMs): Promise<T> {
    const key = Symbol(what);
    const started = performance.now();
    const took = () => ' after ' + String(Math.round(performance.now() - started)) + ' ms';
    this.open.set(key, { what, started });
    try {
      const value = await work();
      if (performance.now() - started > slowMs) {
        this.slow.push(what + ' answered' + took());
        this.note(what + ' answered' + took());
      }
      return value;
    } catch (error) {
      this.note(what + ' failed' + took() + ': ' + reason(error));
      throw error;
    } finally {
      this.open.delete(key);
    }
  }

  /** The same permission service with every call watched. Goes inside withTimeout, which replaces the error. */
  authz(inner: Authz): Authz {
    return new Proxy(inner, {
      get: (target, name) => {
        const value: unknown = Reflect.get(target, name);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) =>
          this.watch('permission service ' + String(name), () => Reflect.apply(value, target, args) as Promise<unknown>);
      },
    });
  }

  report() {
    const open = [...this.open.values()].map(({ what, started }) =>
      what + ' still open after ' + String(Math.round(performance.now() - started)) + ' ms');
    return [...this.lines, ...open].map((line) => '  ' + line).join('\n') || '  nothing noted';
  }
}
