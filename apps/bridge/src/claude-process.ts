// Starts Claude Code for a task, unless it is a staff plan, and keeps hold of the process: a task may only count as ended
// when it is gone. With an opener of ours the SDK no longer reads the error output, so that is done here too: claude.ts
// tells from it that a session is gone (sessionMissing).
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { maskSecrets } from '@brain-ripple/audit/secret-mask';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SDKMessage, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';

import { spawnPath } from './exec.ts';

/** One Claude Code that was started. A task may start more than one: a stored session that is gone starts it again. */
export interface StartedClaude {
  pid: number;
  /** The system no longer has it. Until then its number cannot belong to another program. */
  gone: () => boolean;
  /** Once, when it is gone; at once if it already is. */
  onGone: (told: () => void) => void;
  kill: (signal: NodeJS.Signals) => void;
}

/** `started` hears of every Claude Code before it is given anything to do. */
export type ClaudeQuery = (input: Parameters<typeof query>[0], started?: (claude: StartedClaude) => void) => AsyncIterable<SDKMessage>;

/** The end of it is kept as it came while Claude Code runs: a key can arrive in two parts, and neither looks like one. */
export const keptStderrChars = 16_384;
/** Given to the reader of the error. As much as the SDK gives: engine.ts looks for words like 「429」 in it. */
const toldStderrChars = 2048;
/** The first line after a cut may begin inside a key. It is dropped, or this much of it when it is longer. */
const cutLineChars = 4096;
/** Claude Code has ended, but a child of its own may still hold the pipe. */
const stderrWaitMs = 200;

/** The end of what Claude Code wrote to stderr. Never logged and never sent: the Bridge reads from it why a run ended. */
class Stderr {
  private text = '';
  private cut = false;

  add(chunk: string) {
    this.text += chunk;
    if (this.text.length <= keptStderrChars) return;
    this.text = this.text.slice(-keptStderrChars);
    this.cut = true;
  }

  /** Masked first and cut to length after that, so that no half of a key is left at the front. */
  told(bridgeToken: string | undefined) {
    let text = this.text;
    if (this.cut) {
      const end = text.slice(0, cutLineChars).indexOf('\n');
      text = text.slice(end < 0 ? cutLineChars : end + 1);
    }
    return maskSecrets(text, bridgeToken === undefined ? {} : { bridgeToken }).value.slice(-toldStderrChars).trim();
  }
}

type Listener = Parameters<EventEmitter['on']>[1];

/** What the SDK sees of the process: `exit` comes when its error output was read, or a moment after the end. */
function spawnClaude({ command, args, cwd, env, signal }: SpawnOptions, stderr: Stderr, started?: (claude: StartedClaude) => void): SpawnedProcess {
  const child = spawnPath(command, args, { ...(cwd !== undefined && { cwd }), env, signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const gone = () => child.exitCode !== null || child.signalCode !== null;
  // Without a number it never started: the error below says so.
  if (child.pid !== undefined) started?.({
    pid: child.pid, gone, kill: signal => { child.kill(signal); },
    onGone: told => { if (gone()) told(); else child.once('exit', () => { told(); }); },
  });
  const events = new EventEmitter();
  const ended: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr.add(chunk); });
  child.stderr.on('error', () => { /* what was read until then counts */ });
  child.on('error', problem => { if (events.listenerCount('error') > 0) events.emit('error', problem); });
  child.once('exit', (code, by) => {
    let told = false;
    const tell = () => {
      if (told) return;
      told = true;
      clearTimeout(timer);
      Object.assign(ended, { code, signal: by });
      // A child that Claude Code left behind must not keep the Bridge running through this pipe.
      (child.stderr as unknown as Socket).unref();
      events.emit('exit', code, by);
    };
    const timer = setTimeout(tell, stderrWaitMs);
    if (child.stderr.closed) tell();
    else child.stderr.once('close', tell);
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    get killed() { return child.killed; },
    get exitCode() { return ended.code; },
    get signalCode() { return ended.signal; },
    kill: name => child.kill(name),
    on: (event: string, listener: Listener) => { events.on(event, listener); },
    once: (event: string, listener: Listener) => { events.once(event, listener); },
    off: (event: string, listener: Listener) => { events.off(event, listener); },
  };
}

const endedText = /^Claude Code process (?:exited with code|terminated by signal) /;

/** The SDK's `query`, with Claude Code started through exec.ts. `bridgeToken`: masked in what is told of its stderr. */
export const claudeQuery = (bridgeToken: () => string | undefined = () => undefined): ClaudeQuery => async function* ({ prompt, options }, started) {
  const stderr = new Stderr();
  try {
    yield* query({ prompt, options: { ...options, spawnClaudeCodeProcess: spawn => spawnClaude(spawn, stderr, started) } });
  } catch (problem) {
    if (!(problem instanceof Error) || !endedText.test(problem.message)) throw problem;
    const said = stderr.told(bridgeToken());
    throw said ? new Error(problem.message + '. stderr: ' + said) : problem;
  }
};

