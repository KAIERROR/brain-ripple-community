import { z } from 'zod';

import { bridgeStdinCua, bridgeStdinIdentity, type BridgeStdinCua, type BridgeStdinIdentity } from '@brain-ripple/contracts/desktop';

import {
  folderCommand, folderCommandNames, type DesktopErrorCode, type FolderCommandDeps, type FolderCommandResult,
} from './desktop-folders.ts';
import { isExtensionCommand } from './extensions.ts';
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

const lineKeyPattern = /^[0-9a-f]{32}$/;

/** Line 4: this start's line key (128 bits, hex). The app answers a BRIDGE_KEYS request, and believes member_left,
 *  only with it. Empty or malformed = none. Never logged. */
export function lineKeyFromLine(line: ChannelLine): string | undefined {
  return typeof line === 'string' && lineKeyPattern.test(line) ? line : undefined;
}

export interface StdinStart {
  token: string;
  /** This pairing's desktop identity, from line 2 only. */
  desktop: BridgeStdinIdentity | undefined;
  /** The app's cua-driver socket, from line 3 only, and only with an identity on line 2. */
  cua: BridgeStdinCua | undefined;
  /** The line key from line 4, which goes on every BRIDGE_KEYS request and on member_left. */
  lineKey: string | undefined;
  /** Whether the rest of stdin is the folder channel (desktop mode and line 4 arrived). */
  channel: boolean;
}

/** Reads line 1 (the token) and, in desktop mode, line 2 (the identity), line 3 (the cua-driver socket) and line 4
 *  (the line key), each possibly empty; the rest stays in `lines` for the folder channel. Without desktop mode only
 *  line 1 is read, then `close` ends stdin. EOF before line 2, 3 or 4: what is missing stays off, no channel, and the
 *  Bridge still starts. No timeout: the app writes lines 1 to 4 in one write. */
export async function readStdinStart(lines: AsyncIterator<ChannelLine>, desktopMode: boolean, close: () => void): Promise<StdinStart> {
  const first = await lines.next();
  const token = tokenFromLine(first.done === false ? first.value : undefined);
  if (!desktopMode) {
    close();
    return { token, desktop: undefined, cua: undefined, lineKey: undefined, channel: false };
  }
  const second = await lines.next();
  if (second.done === true) return { token, desktop: undefined, cua: undefined, lineKey: undefined, channel: false };
  const desktop = identityFromLine(second.value);
  const third = await lines.next();
  if (third.done === true) return { token, desktop, cua: undefined, lineKey: undefined, channel: false };
  const cua = desktop === undefined ? undefined : cuaFromLine(third.value);
  const fourth = await lines.next();
  if (fourth.done === true) return { token, desktop, cua, lineKey: undefined, channel: false };
  return { token, desktop, cua, lineKey: lineKeyFromLine(fourth.value), channel: true };
}

/** What no answer and no log line may hold: the pairing token, the one-time tokens of the app's two sockets and the
 *  line key. */
export const stdinSecrets = (start: Pick<StdinStart, 'token' | 'cua'> & Partial<Pick<StdinStart, 'lineKey'>>): string[] =>
  [start.token, start.cua?.token, start.cua?.agent_browser?.token, start.lineKey].filter(secret => secret !== undefined);

const request = z.strictObject({
  id: z.string().min(1).max(128),
  command: z.string().max(64),
  input: z.unknown().optional(),
});

const isFolderCommand = (name: string) => (folderCommandNames as readonly string[]).includes(name);

export interface DesktopChannel {
  /** Runs one whitelisted command: folderCommand with this key's store and log, or userExtensions. */
  run: (command: string, input: unknown) => Promise<FolderCommandResult>;
  /** Writes one stdout line (the prefix and newline are added here). */
  write: (line: string) => void;
  /** Values no answer may contain (stdinSecrets, the current local_key). */
  secrets: () => readonly string[];
  log?: (line: string) => void;
  /** The app's answers to MCP keys requests (appKeyStore): taken out before a line is read as a command. */
  keysAnswer?: (line: ChannelLine) => boolean;
}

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

async function answer({ id, request: asked }: Asked, channel: DesktopChannel) {
  let result: FolderCommandResult = { ok: false, error: 'invalid' };
  if (asked) {
    try {
      result = await channel.run(asked.command, asked.input);
    } catch (problem) {
      // Only the error's kind goes to the log: a message could quote a path or a value from the request.
      channel.log?.('[bridge] desktop ' + asked.command + ' failed: ' + (problem as Error).name);
    }
  }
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
 * without a local_key, so this person may not use local folders now (local_not_allowed). A changed key simply wins:
 * the old key's folder stays where it is, handled by the existing forgetScope rule.
 */
export function folderRunner(key: () => string | null | undefined, roots: ScopeRoots = {}, places: FolderPlaces = {},
  running?: FolderCommandDeps['running']): DesktopChannel['run'] {
  return async (command, input) => {
    const current = key();
    if (current === undefined) return { ok: false, error: 'bridge_offline' };
    if (current === null) return { ok: false, error: 'local_not_allowed' };
    const { root } = scopePaths({ key: current }, roots);
    return folderCommand(command, input, { store: folderStore({ root, ...places }), log: folderLog(root), places, running });
  };
}

export function memberGate(run: DesktopChannel['run']) {
  let left = false;
  const started = new Set<Promise<unknown>>();
  const gated: DesktopChannel['run'] = (command, input) => {
    if (left) return Promise.resolve({ ok: false, error: 'bridge_offline' });
    const work = run(command, input);
    const settled = work.then(() => undefined, () => undefined);
    started.add(settled);
    void settled.then(() => started.delete(settled));
    return work;
  };
  return {
    run: gated,
    leave: async () => {
      left = true;
      await Promise.all([...started]);
    },
  };
}

export const answerLine = (line: ChannelLine, channel: DesktopChannel) => answer(askedIn(line), channel);

export async function serveDesktop(lines: AsyncIterator<ChannelLine>, channel: DesktopChannel) {
  for (let next = await lines.next(); !next.done; next = await lines.next()) {
    if (channel.keysAnswer?.(next.value)) continue;
    const asked = askedIn(next.value);
    const answered = answer(asked, channel);
    if (asked.request && isExtensionCommand(asked.request.command)) void answered.catch(() => undefined);
    else await answered;
  }
}
