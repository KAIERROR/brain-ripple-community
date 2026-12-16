import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ghRunner, githubContext, githubFailure, parseGithubUrl, readGithub, untrustedGh } from '../src/github.ts';

describe('GitHub reference parsing', () => {
  it('accepts a repository, a file and a folder', () => {
    expect(parseGithubUrl('https://github.com/belltech/vault')).toEqual({ kind: 'repo', repo: 'belltech/vault' });
    expect(parseGithubUrl('https://github.com/belltech/vault/blob/main/docs/guide.md'))
      .toEqual({ kind: 'file', repo: 'belltech/vault', ref: 'main', path: 'docs/guide.md' });
    expect(parseGithubUrl('https://github.com/belltech/vault/tree/release%2F1.0/docs'))
      .toEqual({ kind: 'dir', repo: 'belltech/vault', ref: 'release/1.0', path: 'docs' });
  });

  it('leaves issues, other hosts and path tricks to the plain URL summary', () => {
    expect(parseGithubUrl('https://github.com/belltech/vault/issues/3')).toBeNull();
    expect(parseGithubUrl('https://github.com.evil.example/belltech/vault')).toBeNull();
    expect(parseGithubUrl('https://gitlab.com/belltech/vault')).toBeNull();
    expect(parseGithubUrl('https://github.com/belltech/vault/blob/main/../secret.md')).toBeNull();
    expect(parseGithubUrl('not a url')).toBeNull();
  });
});

describe('GitHub content', () => {
  const signal = new AbortController().signal;
  const source = { source_id: 'src_abc', uri: 'https://github.com/belltech/vault/blob/main/docs/guide.md', title: '指南' };

  it('reads a file with gh and keeps it as data', async () => {
    const calls: string[][] = [];
    const run = (args: string[]) => { calls.push(args); return Promise.resolve('# Guide\n內容'); };
    const text = await readGithub(source, signal, run);
    expect(text).toBe('# Guide\n內容');
    expect(calls[0]).toEqual(['api', '-H', 'Accept: application/vnd.github.raw', 'repos/belltech/vault/contents/docs/guide.md?ref=main']);
  });

  it('lists a folder', async () => {
    const run = () => Promise.resolve(JSON.stringify([{ name: 'a.md', type: 'file', size: 12 }, { name: 'sub', type: 'dir' }]));
    const text = await readGithub({ ...source, uri: 'https://github.com/belltech/vault/tree/main/docs' }, signal, run);
    expect(text).toContain('📄 a.md (12 bytes)');
    expect(text).toContain('📁 sub');
  });

  it('reports a readable reason instead of throwing', async () => {
    const notFound = () => Promise.reject(new Error('gh: Not Found (HTTP 404)'));
    expect(await readGithub(source, signal, notFound)).toContain('不存在');
    const missing = () => Promise.reject(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }));
    expect(await readGithub(source, signal, missing)).toContain('找不到本機的 gh');
  });

  it('under --trusted-executables no gh runs, and the source says why', async () => {
    expect(await readGithub(source, signal, untrustedGh)).toBe('這台電腦的 Bridge 只執行可驗證簽章的程式，不執行 gh，所以沒有讀這個 GitHub 來源。');
  });

  it('wraps each source in a data block and skips a failed one', async () => {
    const run = (args: string[]) => args.includes('repos/belltech/vault/contents/secret.md?ref=main')
      ? Promise.reject(new Error('gh: Not Found (HTTP 404)')) : Promise.resolve('ok');
    const items = await githubContext([
      { ...source, source_id: 'src_one' },
      { ...source, source_id: 'src_two', uri: 'https://github.com/belltech/vault/blob/main/secret.md' },
    ], signal, run);
    expect(items.find((item) => item.ref === 'source:src_one')?.text)
      .toBe('<data source="github" id="src_one">\nok\n</data>');
    expect(items.find((item) => item.ref === 'source:src_two')?.text)
      .toContain('<data source="github" id="src_two">\n這個 GitHub 來源不存在');
  });
});

describe('gh runs by its absolute path, never by name', () => {
  const signal = new AbortController().signal;
  let dir = '';
  let fakeGh = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bridge-gh-'));
    fakeGh = join(dir, 'gh');
    await writeFile(fakeGh, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n');
    await chmod(fakeGh, 0o755);
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  it('looks gh up once and runs the path it found', async () => {
    const looked: string[] = [];
    // The output shows the found path ran.
    const run = ghRunner((bin) => { looked.push(bin); return Promise.resolve(fakeGh); });
    expect(await run(['api', 'repos/a/b'], signal)).toBe('api\nrepos/a/b\n');
    expect(await run(['--version'], signal)).toBe('--version\n');
    expect(looked).toEqual(['gh']);
  });

  it('says missing, and looks again next time, when gh is not on PATH', async () => {
    let found: string | null = null;
    const run = ghRunner(() => Promise.resolve(found));
    const problem: unknown = await run(['api'], signal).catch((error: unknown) => error);
    expect(githubFailure(problem)).toBe('missing');
    found = fakeGh;
    expect(await run(['ok'], signal)).toBe('ok\n');
  });
});

