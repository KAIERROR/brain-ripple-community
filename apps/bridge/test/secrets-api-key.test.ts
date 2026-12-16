import type * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { keychainStore } from '../src/api-key.ts';

const seen = vi.hoisted(() => ({ argv: [] as string[], stdin: '', exit: 1 }));
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof childProcess>(),
  execFile: (file: string, args: string[], _options: unknown, done: (error: Error) => void) => {
    seen.argv.push(file, ...args);
    done(new Error('Command failed: ' + [file, ...args].join(' ')));
  },
  spawn: (file: string, args: string[]) => {
    seen.argv.push(file, ...args);
    const child = new EventEmitter() as EventEmitter & { stdin: { end: (text: string) => void } };
    child.stdin = { end: (text) => { seen.stdin += text; queueMicrotask(() => child.emit('exit', seen.exit)); } };
    return child;
  },
}));

const key = 'sk-ant-api03-' + 'T3stOnlyNotARealKey_'.repeat(3);
const message = async (work: Promise<unknown>) => {
  const error = await work.then(() => null, (problem: unknown) => problem as Error);
  expect(error).not.toBeNull();
  return String(error?.message) + String(error?.stack) + JSON.stringify(error);
};

describe('API key errors', () => {
  it('a keychain that refuses the key: the error and every command line are without it', async () => {
    for (const exit of [1, 0]) { // refused outright; and accepted but not there afterwards
      seen.exit = exit;
      expect(await message(keychainStore('test').set(key))).not.toContain('T3stOnly');
    }
    expect(seen.argv.join(' ')).not.toContain('T3stOnly');
    // It did try, over stdin.
    expect(seen.stdin).toContain(key);
  });

  it('a mistyped key is refused without being repeated', async () => {
    const mistyped = 'sk-ant-api03-T3stOnly with a space';
    expect(await message(keychainStore('test').set(mistyped))).not.toContain('T3stOnly');
  });
});
