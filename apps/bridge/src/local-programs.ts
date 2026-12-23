/** Why the vault's window may not open now: programs are in use (in_use), or commands here run without the sandbox (unsupported). */
export type HoldRefusal = 'in_use' | 'unsupported';

/**
 * The programs that run on this Mac as the person, outside the command sandbox: the MCP servers they added, started by
 * the Bridge or reached at a loopback address. The vault's window and these programs take turns: the window opens
 * only while the Bridge uses none, and it starts or connects to none until the window is closed.
 */
export class LocalPrograms {
  private readonly running = new Set<symbol>();
  private windowOpen = false;

  /** The vault's window is open, or about to open. */
  get held() { return this.windowOpen; }

  /** A place for one program, taken before it starts or is connected to. Call the result once it is gone, or the
   *  connection is. Undefined: not now. */
  start(): (() => void) | undefined {
    if (this.windowOpen) return undefined;
    const place = Symbol('program');
    this.running.add(place);
    return () => { this.running.delete(place); };
  }

  /** Null: from now on nothing starts, until `release`. */
  async hold(sandbox: () => Promise<{ available: boolean }>): Promise<HoldRefusal | null> {
    const { available } = await sandbox().catch(() => ({ available: false }));
    // Nothing is awaited from here on: no program can start between the two checks and the hold.
    if (!available) return 'unsupported';
    if (this.running.size > 0) return 'in_use';
    this.windowOpen = true;
    return null;
  }

  release() { this.windowOpen = false; }
}

/** One for the whole Bridge. */
export const localPrograms = new LocalPrograms();

/** What Claude hears about a command that would run without the sandbox meanwhile. */
export const vaultOpenText = 'The person has their password vault open on this Mac, so this command was not run. Tell them: it can run after they close the vault window.';
