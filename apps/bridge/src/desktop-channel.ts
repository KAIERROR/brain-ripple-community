import { z } from 'zod';

import { bridgeStdinCua, bridgeStdinIdentity, type BridgeStdinCua, type BridgeStdinIdentity } from '@brain-ripple/contracts/desktop';

import {
  folderCommand, folderCommandNames, waitsForUse, type DesktopErrorCode, type FolderCommandResult,
} from './desktop-folders.ts';
import { isExtensionCommand } from './extensions.ts';
import type { FolderUse } from './folder-use.ts';
import { folderLog, folderStore, type FolderPlaces } from './folders.ts';
import { scopePaths, type ScopeRoots } from './local-scope.ts';

export const replyPrefix = 'BRIDGE_REPLY ';
export const maxLineBytes = 64 * 1024;

/** One stdin line, or the mark of a line that was too long (its bytes are dropped). */
export type ChannelLine = string | { oversize: true };

/** Splits a byte stream into lines; a line over `max` bytes yields `{ oversize: true }` once and is skipped. */
export async function* channelLines(input: AsyncIterable<Buffer | string>, max = maxLineBytes): AsyncGenerator<ChannelLine> {
  let held: Buffer[] = [];
  let size = 0;
  let dropping = false;
  for await (const chunk of input) {
    let bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    for (let end = bytes.indexOf(10); ; end = bytes.indexOf(10)) {
      const part = end === -1 ? bytes : bytes.subarray(0, end);
      if (!dropping) {
        if (size + part.length > max) {
          dropping = true;
          held = [];
          size = 0;
          yield { oversize: true };
        } else {
          held.push(part);
          size += part.length;
        }
      }
      if (end === -1) break;
      if (!dropping) yield Buffer.concat(held).toString('utf8').replace(/\r$/, '');
      held = [];
      size = 0;
      dropping = false;
      bytes = bytes.subarray(end + 1);
    }
  }
}

const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;

/** The token line. Anything else first (a request sent before the token) is refused and the Bridge does not start. */
export function tokenFromLine(line: ChannelLine | undefined) {
  const token = typeof line === 'string' ? line.trim() : '';
  if (!tokenPattern.test(token)) throw new Error('stdin 沒有收到配對權杖。');
  return token;
}

/** The desktop identity on line 2: empty or malformed = none. The line itself is never logged (it is the app's). */
export function identityFromLine(line: ChannelLine): BridgeStdinIdentity | undefined {
  if (typeof line !== 'string' || !line.trim()) return undefined;
  try {
    return bridgeStdinIdentity.parse(JSON.parse(line));
  } catch {
    console.warn('[bridge] stdin 第 2 行格式不對，不提供 Computer Use。');
    return undefined;
  }
}

export function cuaFromLine(line: ChannelLine): BridgeStdinCua | undefined {
  if (typeof line !== 'string' || !line.trim()) return undefined;
  try {
    return bridgeStdinCua.parse(JSON.parse(line));
  } catch {
    // The line holds the socket's token: never printed.
    console.warn('[bridge] stdin 第 3 行格式不對，不提供 Computer Use。');
    return undefined;
  }
}

export interface StdinStart {
  token: string;
  /** This pairing's desktop identity, from line 2 only. */
  desktop: BridgeStdinIdentity | undefined;
  /** The app's cua-driver socket, from line 3 only, and only with an identity on line 2. */
  cua: BridgeStdinCua | undefined;
  /** Whether the rest of stdin is the folder channel (desktop mode and line 3 arrived). */
  channel: boolean;
}

/** Reads line 1 (the token) and, in desktop mode, line 2 (the identity) and line 3 (the cua-driver socket), each
 *  possibly empty; the rest stays in `lines` for the folder channel. Without desktop mode only line 1 is read, then
 *  `close` ends stdin. EOF before line 2 or 3: what is missing stays off, no channel, and the Bridge still starts.
 *  No timeout: the app writes lines 1 to 3 in one write. */
export async function readStdinStart(lines: AsyncIterator<ChannelLine>, desktopMode: boolean, close: () => void): Promise<StdinStart> {
  const first = await lines.next();
  const token = tokenFromLine(first.done === false ? first.value : undefined);
  if (!desktopMode) {
    close();
    return { token, desktop: undefined, cua: undefined, channel: false };
  }
  const second = await lines.next();
  if (second.done === true) return { token, desktop: undefined, cua: undefined, channel: false };
  const desktop = identityFromLine(second.value);
  const third = await lines.next();
  if (third.done === true) return { token, desktop, cua: undefined, channel: false };
  const cua = desktop === undefined ? undefined : cuaFromLine(third.value);
  return { token, desktop, cua, channel: true };
}

/** What no answer and no log line may hold: the pairing token and the one-time tokens of the app's two sockets. */
export const stdinSecrets = (start: Pick<StdinStart, 'token' | 'cua'>): string[] =>
  [start.token, start.cua?.token, start.cua?.agent_browser?.token].filter(secret => secret !== undefined);

const request = z.strictObject({
  id: z.string().min(1).max(128),
  command: z.string().max(64),
  input: z.unknown().optional(),
});

const isFolderCommand = (name: string) => (folderCommandNames as readonly string[]).includes(name);

export interface CommandMoment {
  /** When the line was read, in performance.now() time: the wait for tasks to end is counted from here. */
  readAt: number;
  /** What the command changes is on the disk. The next line may be read; the answer may come later. */
  saved: () => void;
}

export interface DesktopChannel {
  /** Runs one whitelisted command: folderCommand with this key's store and log, or userExtensions. */
  run: (command: string, input: unknown, moment?: CommandMoment) => Promise<FolderCommandResult>;
  /** Writes one stdout line (the prefix and newline are added here). */
  write: (line: string) => void;
  /** Values no answer may contain (stdinSecrets, the current local_key). */
  secrets: () => readonly string[];
  log?: (line: string) => void;
  /** Without it, no command waits for anything but its turn. */
  waiting?: Waiting | undefined;
}

/** The key that one command works with. See folderRunner. */
export type KeyFor = (command: string, input: unknown) => string | null | undefined;

/** The commands that must not begin before the files of the tasks in use are read (waitsForUse). */
export interface Waiting {
  isReady: () => boolean;
  whenReady: () => Promise<void>;
  needs: (command: string, input: unknown) => Promise<boolean>;
  key: KeyFor;
  /** Calls `left` as soon as the person has left the workspace. */
  onLeave: (left: () => void) => void;
  /** For tests only: performance.now(), and a timer that gives how to stop it. */
  now?: () => number;
  after?: (ms: number, run: () => void) => () => void;
}

/** From the moment the line is read: after ten seconds the App says that nothing runs here, and then it must stay so. */
export const readyWaitMs = 5000;

interface Asked { id: string | null; request?: { command: string; input?: unknown } }
function askedIn(line: ChannelLine): Asked {
  let id: string | null = null;
  if (typeof line === 'string') {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      // Not JSON: refused below with id null.
    }
    const parsed = request.safeParse(raw);
    // A malformed request still gets its id back when it has a usable one, so the App can end that wait early.
    const rawId = (raw as { id?: unknown } | null | undefined)?.id;
    if (typeof rawId === 'string' && rawId.length > 0 && rawId.length <= 128) id = rawId;
    // Unknown commands stop here: they are never passed on (ruling (b) whitelist).
    if (parsed.success && (isFolderCommand(parsed.data.command) || isExtensionCommand(parsed.data.command))) return { id, request: parsed.data };
  }
  return { id };
}

async function answer({ id, request: asked }: Asked, channel: DesktopChannel, moment?: CommandMoment) {
  let result: FolderCommandResult = { ok: false, error: 'invalid' };
  if (asked) {
    try {
      result = await channel.run(asked.command, asked.input, moment);
    } catch (problem) {
      // Only the error's kind goes to the log: a message could quote a path or a value from the request.
      channel.log?.('[bridge] desktop ' + asked.command + ' failed: ' + (problem as Error).name);
    }
  }
  tell(id, result, channel);
}

function tell(id: Asked['id'], result: FolderCommandResult, channel: DesktopChannel) {
  const text = JSON.stringify({ id, ...result });
  const leaked = channel.secrets().some(secret => secret.length > 0 && text.includes(secret));
  const error: DesktopErrorCode = 'invalid';
  // The id comes from the request: it is not repeated either when it holds one of the values.
  const safeId = id !== null && channel.secrets().some(secret => secret.length > 0 && id.includes(secret)) ? null : id;
  channel.write(replyPrefix + (leaked ? JSON.stringify({ id: safeId, ok: false, error }) : text) + '\n');
}

/**
 * The folder commands of this Bridge's owner, under the local_key from the latest heartbeat (ruling (a)); the key
 * lives only in memory. `key()`: undefined = no heartbeat answer yet (bridge_offline); null = the heartbeat came
 * without a local_key, so this person may not use local folders now (local_not_allowed), and only the commands that take
 * something away still get a key. A changed key simply wins: the old key's folder stays where it is, handled by the
 * existing forgetScope rule. `right`: aborted when the key that is there now is taken away.
 */
export function folderRunner(key: KeyFor, roots: ScopeRoots = {}, places: FolderPlaces = {},
  use?: FolderUse, right?: () => AbortSignal): DesktopChannel['run'] {
  return async (command, input, moment) => {
    const current = key(command, input);
    const having = right?.();
    if (current === undefined) return { ok: false, error: 'bridge_offline' };
    if (current === null) return { ok: false, error: 'local_not_allowed' };
    const { root } = scopePaths({ key: current }, roots);
    return folderCommand(command, input, { store: folderStore({ root, ...places }), log: folderLog(root), places, key: current, use, moment,
      allowed: () => having?.aborted !== true });
  };
}

/** For `channel.waiting`, with the same key and places as the folderRunner. */
export function folderWaiting(use: FolderUse, key: Waiting['key'], onLeave: Waiting['onLeave'], roots: ScopeRoots = {}): Waiting {
  return {
    isReady: () => use.isReady,
    whenReady: () => use.whenReady(),
    // Without a key the command is refused at once.
    needs: async (command, input) => {
      const current = key(command, input);
      return typeof current === 'string' && waitsForUse(command, input, folderStore({ root: scopePaths({ key: current }, roots).root }).load);
    },
    key, onLeave,
  };
}

function signal() {
  let give = () => { /* set below, before anyone can call it */ };
  const given = new Promise<void>(resolve => { give = resolve; });
  return { given, give };
}

export function memberGate(run: DesktopChannel['run']) {
  let left = false;
  const told: (() => void)[] = [];
  const started = new Set<Promise<unknown>>();
  const gated: DesktopChannel['run'] = (command, input, moment) => {
    if (left) return Promise.resolve({ ok: false, error: 'bridge_offline' });
    const saving = signal();
    const work = run(command, input, {
      readAt: moment?.readAt ?? performance.now(),
      saved: () => { saving.give(); moment?.saved(); },
    });
    // Once it is saved, nothing of the command writes in the folder; ending the tasks is the Bridge's own business.
    const settled = Promise.race([saving.given, work.then(() => undefined, () => undefined)]);
    started.add(settled);
    void settled.then(() => started.delete(settled));
    return work;
  };
  return {
    run: gated,
    /** `run` is called when the person leaves, before anything is waited for. */
    onLeave: (run: () => void) => { told.push(run); },
    leave: async () => {
      left = true;
      for (const tellNow of told) tellNow();
      await Promise.all([...started]);
    },
  };
}

export const answerLine = (line: ChannelLine, channel: DesktopChannel) => answer(askedIn(line), channel);

/** One line of the App, until it begins or is given up. */
interface Entry {
  asked: Asked;
  readAt: number;
  key: string | null | undefined;
  /** A later line takes back what it asks for. Counts only when it lets that line go first. */
  overtaken: boolean;
  /** Put aside: it is answered with bridge_offline when this is called. */
  giveUp?: () => void;
}

const keyOf = ({ request: asked }: Asked, key: KeyFor) => key(asked?.command ?? '', asked?.input);

const named = (asked: { input?: unknown }) => (asked.input ?? {}) as { id?: unknown; all?: unknown };

/** What the person pressed last wins, also when what they pressed before is still waiting. */
function overtakes(later: Asked['request'], earlier: Asked['request']) {
  if (!later || !earlier) return false;
  const sameFolder = named(later).id === named(earlier).id;
  if (later.command === 'folder_revoke') {
    // A folder that is only being added has no id yet: it may be the one that was meant.
    return earlier.command === 'folder_add' || (earlier.command === 'folder_update' && (sameFolder || named(later).all === true));
  }
  return later.command === 'folder_update' && earlier.command === 'folder_update' && sameFolder;
}

const afterMs = (ms: number, run: () => void) => {
  const timer = setTimeout(run, ms);
  return () => { clearTimeout(timer); };
};

/** Answers the App's lines in their order. A line that has to wait for the tasks in use lets the next ones go first, and
 *  goes to the end of the line when it may begin: whatever it would have read before may have changed. */
export async function serveDesktop(lines: AsyncIterator<ChannelLine>, channel: DesktopChannel) {
  const { waiting } = channel;
  const now = waiting?.now ?? (() => performance.now());
  /** Everything that has not begun, in the order of the lines. */
  const open = new Set<Entry>();
  const aside = new Set<Promise<void>>();
  let gone = false;
  waiting?.onLeave(() => {
    gone = true;
    for (const entry of [...open]) entry.giveUp?.();
  });

  let last = Promise.resolve();
  const inTurn = (work: () => Promise<void> | void) => { last = last.then(work).catch(() => undefined); };

  // From here on it counts as started: nothing is waited for between the last look at it and this.
  function begin(entry: Entry) {
    open.delete(entry);
    const saving = signal();
    const answered = answer(entry.asked, channel, { readAt: entry.readAt, saved: saving.give });
    if (entry.asked.request && isExtensionCommand(entry.asked.request.command)) {
      void answered.catch(() => undefined);
      return undefined;
    }
    // The App matches an answer by its id, so one that still waits for tasks to end does not hold the next line.
    return Promise.race([saving.given, answered]);
  }

  function putAside(entry: Entry, { whenReady, key, after = afterMs }: Waiting) {
    aside.add(new Promise<void>(resolve => {
      const giveUp = () => {
        if (!open.delete(entry)) return;
        stopClock();
        tell(entry.asked.id, { ok: false, error: 'bridge_offline' }, channel);
        resolve();
      };
      const stopClock = after(Math.max(entry.readAt + readyWaitMs - now(), 0), giveUp);
      entry.giveUp = giveUp;
      void whenReady().then(() => {
        inTurn(async () => {
          if (!open.has(entry)) return;
          if (entry.overtaken || gone || keyOf(entry.asked, key) !== entry.key || now() - entry.readAt >= readyWaitMs) {
            giveUp();
            return;
          }
          stopClock();
          const work = begin(entry);
          resolve();
          await work;
        });
      });
    }));
  }

  async function first(entry: Entry) {
    const { request: asked } = entry.asked;
    if (!waiting || !asked || gone || waiting.isReady() || !await waiting.needs(asked.command, asked.input) || waiting.isReady()) {
      await begin(entry);
      return;
    }
    const leftMeanwhile = () => gone;
    putAside(entry, waiting);
    if (entry.overtaken || leftMeanwhile()) entry.giveUp?.();
  }

  for (let next = await lines.next(); !next.done; next = await lines.next()) {
    const asked = askedIn(next.value);
    const entry: Entry = { asked, readAt: now(), key: waiting && keyOf(asked, waiting.key), overtaken: false };
    for (const earlier of open) {
      if (!overtakes(entry.asked.request, earlier.asked.request)) continue;
      earlier.overtaken = true;
      earlier.giveUp?.();
    }
    open.add(entry);
    inTurn(() => first(entry));
  }
  await last;
  await Promise.all(aside);
  await last;
}
