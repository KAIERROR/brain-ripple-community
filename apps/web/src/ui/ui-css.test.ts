import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { compile } from 'tailwindcss';
import { beforeAll, expect, test } from 'vitest';

import { uiScope } from './class-names.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const packages = createRequire(import.meta.url);
const styles: Record<string, () => string> = {
  'tailwindcss/theme.css': () => readFileSync(packages.resolve('tailwindcss/theme.css'), 'utf8'),
  'tw-animate-css': () => read('../../node_modules/tw-animate-css/dist/tw-animate.css'),
};

/** The folders where the build looks for class names, as ui.css lists them. */
const lookedIn = [...read('./ui.css').matchAll(/^@source '(\S+\/)\*\.tsx';$/gm)].map(match => match[1] ?? '');
const codeIn = (folder: string) => readdirSync(new URL(folder, import.meta.url))
  .filter(file => /\.tsx?$/.test(file) && !file.includes('.test.')).map(file => read(folder + file));

/** Every word of the parts and of the screens built from them. */
function wordsOfTheParts() {
  return lookedIn.flatMap(codeIn).flatMap(code => code.split(/[\s'"`]+/));
}

/** The style rules of a sheet as [selector, declarations], out of whatever layer, media or support rule holds them. */
function rules(css: string): [string, string][] {
  const found: [string, string][] = [];
  let depth = 0;
  let start = 0;
  let head = '';
  for (let at = 0; at < css.length; at += 1) {
    if (css[at] === ';' && depth === 0) start = at + 1;
    if (css[at] === '{') {
      if (depth === 0) {
        head = css.slice(start, at).trim();
        start = at + 1;
      }
      depth += 1;
    }
    if (css[at] === '}') {
      depth -= 1;
      if (depth > 0) continue;
      const body = css.slice(start, at).trim();
      if (/^@(?:media|supports|layer)\b/.test(head)) found.push(...rules(body));
      else if (!head.startsWith('@')) found.push([head, body]);
      start = at + 1;
    }
  }
  return found;
}

/** A selector list taken apart at its own commas, not at those inside brackets or after a backslash. */
function eachOf(list: string): string[] {
  const found: string[] = [];
  let one = '';
  let depth = 0;
  for (const piece of list.match(/\\.|[^\\]/gs) ?? []) {
    if (piece === '(' || piece === '[') depth += 1;
    if (piece === ')' || piece === ']') depth -= 1;
    if (piece === ',' && depth === 0) {
      found.push(one);
      one = '';
    } else one += piece;
  }
  return [...found, one];
}
const ofTheParts = (list: string) => eachOf(list).every(selector => selector.includes('.' + uiScope));

let built = '';
beforeAll(async () => {
  const sheet = await compile(read('./ui.css'), {
    base: '.',
    loadStylesheet: (id, base) => {
      const content = styles[id];
      if (!content) return Promise.reject(new Error('ui.css imports ' + id + ', which this test does not know'));
      return Promise.resolve({ path: id, base, content: content() });
    },
  });
  built = sheet.build(wordsOfTheParts()).replace(/\/\*[\s\S]*?\*\//g, '');
});

test('nothing outside the shared parts is drawn differently: elsewhere the sheet only sets variables', () => {
  const all = rules(built);
  expect(all.filter(([selector]) => ofTheParts(selector)).length).toBeGreaterThan(100);
  const elsewhere = all.filter(([selector]) => !ofTheParts(selector) && !selector.startsWith('.base-ui-disable-scrollbar'));
  const drawn = elsewhere.filter(([, body]) => body.split(';').some(line => line.trim() !== '' && !line.trim().startsWith('--')));
  expect(drawn).toEqual([]);
});

test('the variables it sets have names the app does not use', () => {
  const names = (css: string) => new Set([...css.matchAll(/(?:^|[{;\s])(--[\w-]+)\s*:/g)].map(match => match[1]));
  const own = names(read('../theme.css') + read('../style.css'));
  expect(own.size).toBeGreaterThan(20);
  const set = rules(built).filter(([selector]) => !ofTheParts(selector)).flatMap(([, body]) => [...names(body)]);
  expect(set.length).toBeGreaterThan(5);
  expect(set.filter(name => own.has(name))).toEqual([]);
});

test('a class name the parts use has its rule, and one they do not use has none', () => {
  expect(built).toContain('.bg-primary');
  expect(built).toContain('\\:animate-in');
  expect(built).toContain('\\@2xl\\:table-cell');
  expect(built).not.toContain('.bg-fuchsia-500');
});

test('the build looks for class names in every folder that draws with the parts', () => {
  const folders = readdirSync(new URL('../', import.meta.url), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name !== 'ui').map(entry => `../${entry.name}/`);
  const drawing = folders.filter(folder => codeIn(folder).some(code => code.includes("from '../ui/")));
  expect(drawing).toContain('../audit/');
  // An answer of an Agent takes only the table, and style.css dresses it.
  expect(drawing.filter(folder => !lookedIn.includes(folder))).toEqual(['../agent-reply/']);
});

test('motion stays inside the names of this sheet: the app has no keyframes of the same name', () => {
  const frames = (css: string) => [...css.matchAll(/@keyframes\s+([\w-]+)/g)].map(match => match[1]);
  const own = new Set(frames(read('../theme.css') + read('../style.css')));
  expect(frames(built)).toContain('enter');
  expect(frames(built).filter(name => own.has(name))).toEqual([]);
});
