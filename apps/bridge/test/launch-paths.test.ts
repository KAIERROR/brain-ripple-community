import { describe, expect, it } from 'vitest';

import { mentions, pathPieces, type Home } from '../src/launch-paths.ts';

const home: Home = { dir: '/Users/me', user: 'me' };
const pieces = (text: string) => [...pathPieces(text, home)];

// Each text is written so that only one of the ways to cut it gives the expected path.
describe('the pieces of an argument or environment variable that may be a path', () => {
  it('has the whole text, spaces included', () => {
    expect(pieces('my tools/link/run.js')).toContain('my tools/link/run.js');
  });

  it('has what comes after each =', () => {
    expect(pieces('--set=/out/x=link/run.js')).toEqual(expect.arrayContaining(['/out/x=link/run.js', 'link/run.js']));
  });

  it('has each part between colons, a comma is part of the name', () => {
    expect(pieces('/out/x:a,b/link')).toContain('a,b/link');
  });

  it('has each part between commas, a colon is part of the name', () => {
    expect(pieces('/out/x,a:b/link')).toContain('a:b/link');
  });

  it('has each part of a list with both colons and commas', () => {
    expect(pieces('/out/x,link/run.js:y')).toContain('link/run.js');
  });

  it('has a path written right after a flag', () => {
    expect(pieces('-r/out/link/hook.js')).toContain('/out/link/hook.js');
    expect(pieces('-xr/out/link/hook.js')).toContain('/out/link/hook.js');
  });

  it('has a relative path written right after a flag', () => {
    expect(pieces('-rlink/hook.js')).toContain('link/hook.js');
    expect(pieces('-Clink')).toContain('link');
  });

  it('reads a file address', () => {
    expect(pieces('--import=file:///out/my%20tools/link')).toContain('/out/my tools/link');
    expect(pieces('file:my%20tools/link')).toContain('my tools/link');
  });

  it('leaves the host out of a file address', () => {
    expect(pieces('file://localhost/my%20tools/link')).toContain('/my tools/link');
  });

  it('keeps what is not valid in a file address as it is', () => {
    expect(pieces('file:///a%zz%20b%ff/link')).toContain('/a%zz b%ff/link');
  });

  it('has the path before a question mark or # as well', () => {
    expect(pieces('./link/hook.js?v=1')).toContain('./link/hook.js');
    expect(pieces('./link/hook.js#top')).toEqual(expect.arrayContaining(['./link/hook.js', './link/hook.js#top']));
  });

  it('reads ~ as the home folder', () => {
    expect(pieces('~/link')).toContain('/Users/me/link');
    expect(pieces('~')).toContain('/Users/me');
  });

  it('reads ~ and the user name as the home folder', () => {
    expect(pieces('~me/link')).toContain('/Users/me/link');
  });

  it('reads $HOME as the home folder', () => {
    expect(pieces('$HOME/link')).toContain('/Users/me/link');
  });

  it('reads ${HOME} as the home folder', () => {
    expect(pieces('${HOME}/link')).toContain('/Users/me/link');
  });

  it('reads the home folder in the middle of a text', () => {
    expect(pieces('-r~/link')).toContain('/Users/me/link');
  });

  it('takes no other name for the home folder', () => {
    for (const text of ['~other/link', 'a~b/link', '$HOMEPAGE/link']) {
      expect(pieces(text).filter(piece => piece.startsWith('/Users/me')), text).toEqual([]);
    }
  });

  it('has a quoted path with its spaces', () => {
    expect(pieces('--require "my tools/link/hook.js"')).toContain('my tools/link/hook.js');
    expect(pieces("--require 'my tools/link/hook.js'")).toContain('my tools/link/hook.js');
    expect(pieces('--require "my tools/link/hook.js')).toContain('my tools/link/hook.js');
  });

  it('has a path with a quoted part and a & in its name', () => {
    expect(pieces('--require "my tools"/a&b/hook.js')).toContain('my tools/a&b/hook.js');
  });

  it('has a quoted path between two commands', () => {
    expect(pieces('cd x;"my tools/link/run.js";ls')).toContain('my tools/link/run.js');
  });

  it('has a path with a space behind a backslash', () => {
    expect(pieces(String.raw`node my\ tools/link/run.js`)).toContain('my tools/link/run.js');
  });

  it('keeps a backslash between single quotes', () => {
    expect(pieces(String.raw`'my\tools/link x'`)).toContain(String.raw`my\tools/link x`);
  });

  it('has a path in quotes inside quotes', () => {
    expect(pieces(`sh -c "node 'my tools/link/run.js'"`)).toContain('my tools/link/run.js');
  });

  it('has a path between any two separators, also after an open quote', () => {
    for (const separator of ["'", '"', '`', ';', '&', '|', '(', ')', '<', '>']) {
      expect(pieces(`o'x${separator}link/run.js${separator}y`), separator).toContain('link/run.js');
    }
  });

  it('has a path between spaces with a quote and a & in its name', () => {
    expect(pieces("--require o'brien/a&b/hook.js --no-warnings")).toContain("o'brien/a&b/hook.js");
  });

  it('has nothing for a text that cannot be a path', () => {
    expect(pieces('')).toEqual([]);
    expect(pieces('a\0b')).toEqual([]);
  });

  it('leaves out what is too long for a path, and has the path at its end', () => {
    const found = pieces('x='.repeat(5000) + 'link/run.js');
    expect(found).toContain('link/run.js');
    expect(found.filter(piece => piece.length > 4096).length).toBe(0);
  });
});

describe('a folder written somewhere in a text', () => {
  it('finds the folder and what is in it', () => {
    expect(mentions('pre/fix#/out/work/run.js', '/out/work', home)).toBe(true);
    expect(mentions('pre/fix#/out/work', '/out/work/', home)).toBe(true);
  });

  it('does not take a longer name for the folder', () => {
    expect(mentions('pre/fix#/out/work-old/run.js', '/out/work', home)).toBe(false);
    expect(mentions('pre/fix#/out/work2', '/out/work', home)).toBe(false);
  });

  it('does not take the same names inside another folder for it', () => {
    expect(mentions('pre/fix#/backup/out/work/run.js', '/out/work', home)).toBe(false);
  });

  it('looks further after a longer name', () => {
    expect(mentions('pre/fix#/out/work-old#/out/work/run.js', '/out/work', home)).toBe(true);
  });

  it('knows a folder in /private without /private', () => {
    for (const top of ['tmp', 'var', 'etc']) {
      expect(mentions(`pre/fix#/${top}/work/run.js`, `/private/${top}/work`, home), top).toBe(true);
    }
  });

  it('knows /tmp, /var and /etc with /private', () => {
    for (const top of ['tmp', 'var', 'etc']) {
      expect(mentions(`pre/fix#/private/${top}/work/run.js`, `/${top}/work`, home), top).toBe(true);
    }
  });

  it('takes upper and lower case as one', () => {
    expect(mentions('pre/fix#/OUT/Work/run.js', '/out/work', home)).toBe(true);
  });

  it('takes both ways to write an accent as one', () => {
    expect(mentions('pre/fix#/out/cafe\u0301/run.js', '/out/caf\u00e9', home)).toBe(true);
  });

  it('knows the home folder in every way it is written', () => {
    for (const way of ['~', '~me', '$HOME', '${HOME}']) {
      expect(mentions(`pre/fix#${way}/work/run.js`, '/Users/me/work', home), way).toBe(true);
    }
  });

  it('finds the whole disk in any text', () => {
    expect(mentions('run.js', '/', home)).toBe(true);
  });
});
