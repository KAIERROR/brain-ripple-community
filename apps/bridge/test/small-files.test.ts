import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readSmall, saveSmall } from '../src/small-files.ts';

let dir: string;
const at = (...names: string[]) => join(dir, ...names);
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bridge-small-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('a small file', () => {
  it('is read back as it was saved', () => {
    saveSmall(at('one'), 'first');
    saveSmall(at('one'), 'second');
    expect(readSmall(at('one'))).toBe('second');
    expect(readdirSync(dir)).toEqual(['one']);
  });

  it('is only for this user', () => {
    saveSmall(at('one'), 'text');
    expect(statSync(at('one')).mode & 0o777).toBe(0o600);
  });

  it('is null when there is none, or no folder for one', () => {
    writeFileSync(at('file'), '');
    expect(readSmall(at('none'))).toBeNull();
    expect(readSmall(at('none', 'one'))).toBeNull();
    expect(readSmall(at('file', 'one'))).toBeNull();
  });

  it('is not read through a link', () => {
    writeFileSync(at('one'), 'text');
    symlinkSync(at('one'), at('link'));
    expect(() => readSmall(at('link'))).toThrow('ELOOP');
  });

  it('takes the place of a link, and leaves what it leads to', () => {
    writeFileSync(at('other'), 'text');
    symlinkSync(at('other'), at('one'));
    saveSmall(at('one'), 'new');
    expect(readSmall(at('one'))).toBe('new');
    expect(readSmall(at('other'))).toBe('text');
  });

  it('is not a pipe', () => {
    execFileSync('mkfifo', [at('pipe')]);
    expect(() => readSmall(at('pipe'))).toThrow('not a file');
  });

  it('leaves nothing half done when it cannot be put in place', () => {
    mkdirSync(at('one'));
    writeFileSync(at('one', 'in-it'), 'text');
    expect(() => { saveSmall(at('one'), 'new'); }).toThrow();
    expect(readdirSync(dir)).toEqual(['one']);
    expect(readFileSync(at('one', 'in-it'), 'utf8')).toBe('text');
  });
});
