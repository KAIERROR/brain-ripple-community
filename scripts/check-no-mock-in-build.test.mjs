import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { main, markers } from './check-no-mock-in-build.mjs';

const made = [];
afterEach(async () => { await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function dist(files) {
  const dir = await mkdtemp(join(tmpdir(), 'br-no-mock-'));
  made.push(dir);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  return dir;
}

function run(argv, env = {}) {
  const lines = [];
  const log = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
  return main(argv, env, log).then((code) => ({ code, out: lines.join('\n') }));
}

test('a clean production build passes', async () => {
  const dir = await dist({ 'index.html': '<script src="/assets/index-a1.js"></script>', 'assets/index-a1.js': 'const user={id:"usr_7"};' });
  expect(await run([dir])).toEqual({ code: 0, out: expect.stringContaining('no fake data') });
});

test.each([
  ['_mock_', 'assets/index-a1.js', 'const u="usr_mock_ana";'],
  ['_mock_', 'assets/this-mac-d4.js', 'const f={id:"fld_mock_clients"};'],
  ['_demo_', 'assets/chunk/members-b2.js', 'const u="usr_demo_1";'],
  ['br-mock-', 'assets/index-a1.js', 'const k=`br-mock-sidebar:${e}`;'],
  ['假資料', 'assets/index-a1.js', 'const t="週報寫好了（假資料）。";'],
  ['createMock', 'assets/index-a1.js', 'function createMockChat(){}'],
  ['createMock', 'assets/index-a1.js.map', '{"names":["createMockMembers"]}'],
])('a build carrying %s in %s fails and says how to fix it', async (marker, file, text) => {
  const dir = await dist({ 'index.html': '<html></html>', 'assets/vendor-z9.js': 'let a=1;', [file]: text });
  const { code, out } = await run([dir]);
  expect(code).toBe(1);
  expect(out).toContain(`${file} contains "${marker}"`);
  expect(out).toContain('Import mock-*.ts files only from mock-app.ts');
});

test('the mock page build (VITE_CHAT_MOCK=1) is not checked', async () => {
  const dir = await dist({ 'assets/mock-app-c3.js': 'createMockChat("usr_mock_ana")' });
  expect(await run([dir], { VITE_CHAT_MOCK: '1' })).toEqual({ code: 0, out: expect.stringContaining('not checked') });
  expect((await run([dir], { VITE_CHAT_MOCK: '0' })).code).toBe(1);
});

test('a build folder with no script (a failed or wrong build) fails rather than passing empty', async () => {
  const dir = await dist({ 'index.html': '<html></html>' });
  const { code, out } = await run([dir]);
  expect(code).toBe(1);
  expect(out).toContain('Run vite build first');
});

test('an empty build folder fails rather than passing empty', async () => {
  const { code, out } = await run([await dist({})]);
  expect(code).toBe(1);
  expect(out).toContain('Run vite build first');
});

test('a missing build folder fails rather than passing empty', async () => {
  const { code, out } = await run([join(tmpdir(), 'br-no-such-dist')]);
  expect(code).toBe(1);
  expect(out).toContain('Run vite build first');
});

test('every file of the web app that makes fake data has a marker that minifying leaves in place', async () => {
  const src = fileURLToPath(new URL('../apps/web/src', import.meta.url));
  const names = (await readdir(src, { recursive: true })).filter((name) => /\.tsx?$/.test(name) && !name.includes('.test.'));
  const makers = [];
  const unmarked = [];
  for (const name of names) {
    const text = await readFile(join(src, name), 'utf8');
    if (!/export function createMock/.test(text)) continue;
    makers.push(name);
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (!markers.some((marker) => marker !== 'createMock' && code.includes(marker))) unmarked.push(name);
  }
  expect(makers).toEqual(expect.arrayContaining(['mock-chat.ts', join('nav', 'sidebar-api.ts'), join('this-mac', 'mock-desktop.ts')]));
  expect(unmarked, 'give its fake ids a _mock_ part, or add a marker to scripts/check-no-mock-in-build.mjs').toEqual([]);
});
