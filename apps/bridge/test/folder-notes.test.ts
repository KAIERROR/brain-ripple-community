import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { folderNotes, newRun } from '../src/folder-notes.ts';
import { saveSmall } from '../src/small-files.ts';

let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bridge-notes-'));
  dir = join(root, 'data', 'notes');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const day = (number: number) => () => new Date(Date.UTC(2026, 0, number));
/** The notes as a Bridge that was just started has them. */
const started = (options: Parameters<typeof folderNotes>[1] = {}) => folderNotes(dir, { run: newRun(), now: day(1), ...options });
const cannotSave = () => { throw new Error('no space left'); };

const names = () => readdirSync(dir).sort();
const contentOf = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8'));
const contents = () => names().map(contentOf);
const put = (name: string, content: object | string) => {
  writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
};

const row = { id: 'fld_1', path: '/Users/me/work' };
const numbers = { dev: 5n, ino: 70n };
const noteOf = (more: object = {}) => ({
  kind: 'folder', folder_id: row.id, path: row.path, numbers: null, access: 'read_write', since: day(1)().toISOString(), ...more,
});

describe('the note of a folder that is given', () => {
  it('says which folder it is, and is only for this user', () => {
    started().given(row, numbers);
    expect(contents()).toEqual([noteOf({ numbers: { dev: '5', ino: '70' } })]);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, names()[0] ?? '')).mode & 0o777).toBe(0o600);
  });

  it('is a new one each time, with the first day', () => {
    const run = newRun();
    started({ run }).given(row, numbers);
    const before = names();
    started({ run, now: day(9) }).given(row, numbers);
    expect(names()).toHaveLength(1);
    expect(names()).not.toEqual(before);
    expect(contents()).toEqual([noteOf({ numbers: { dev: '5', ino: '70' } })]);
  });

  it('leaves the notes of other folders', () => {
    const notes = started();
    notes.given(row, numbers);
    notes.given({ ...row, id: 'fld_2' }, numbers);
    notes.given({ ...row, path: '/Users/me/other' }, numbers);
    notes.given(row, { ...numbers, ino: 71n });
    notes.given(row, { ...numbers, dev: 6n });
    notes.given(row, null);
    expect(names()).toHaveLength(6);
  });

  it('is an error when it cannot be written, and the one before stays', () => {
    started().given(row, numbers);
    const before = names();
    expect(() => { started({ save: cannotSave }).given(row, numbers); }).toThrow('no space left');
    expect(names()).toEqual(before);
  });

  it('is an error when the notes have no folder', () => {
    writeFileSync(join(root, 'data'), 'a file');
    expect(() => { started().given(row, numbers); }).toThrow();
  });

  it('leaves one that another Bridge writes at the same time', () => {
    started().given(row, numbers);
    const [before] = names();
    const other = 'note_aaaaaaaaaaaaaaaa.json';
    started({ save: (path, text) => {
      put(other, text);
      saveSmall(path, text);
    } }).given(row, numbers);
    expect(names()).toHaveLength(2);
    expect(names()).toContain(other);
    expect(names()).not.toContain(before);
  });
});

describe('the notes of the folders that can be written now', () => {
  it('are written once in each run', () => {
    const notes = started();
    expect(notes.current([{ ...row, numbers }])).toEqual([]);
    const first = names();
    expect(first).toHaveLength(1);
    expect(notes.current([{ ...row, numbers }])).toEqual([]);
    expect(names()).toEqual(first);

    expect(started().current([{ ...row, numbers }])).toEqual([]);
    expect(names()).toHaveLength(1);
    expect(names()).not.toEqual(first);
  });

  it('are written again for another folder at the same path', () => {
    const notes = started();
    notes.current([{ ...row, numbers }]);
    notes.current([{ ...row, numbers: { ...numbers, ino: 71n } }]);
    expect(contents()).toHaveLength(2);
  });

  it('are the only ones missing when one cannot be written', () => {
    const other = { id: 'fld_2', path: '/Users/me/other', numbers };
    const notes = started({ save: (path, text) => {
      if (text.includes(row.path)) cannotSave();
      saveSmall(path, text);
    } });
    expect(notes.current([{ ...row, numbers }, other])).toEqual([{ ...row, numbers }]);
    expect(contents()).toEqual([noteOf({ folder_id: other.id, path: other.path, numbers: { dev: '5', ino: '70' } })]);
  });
});

describe('the note of a folder that is taken back', () => {
  it('is there already when this run wrote one', () => {
    const notes = started();
    notes.given(row, numbers);
    const before = names();
    expect(notes.takenBack(row)).toBe(true);
    expect(names()).toEqual(before);
  });

  it('is written without looking at the folder when this run wrote none', () => {
    started().given(row, numbers);
    expect(started().takenBack(row)).toBe(true);
    expect(contents()).toHaveLength(2);
    expect(contents()).toContainEqual(noteOf());
  });

  it('is missing when it cannot be written, which is no error', () => {
    expect(started({ save: cannotSave }).takenBack(row)).toBe(false);
  });
});

describe('the notes of the folders in an old list', () => {
  it('are written once when only this version wrote the list', () => {
    const rows = ['none', 'read', 'moved', 'noted'].map(id => ({ id, path: '/Users/me/' + id }));
    started().given({ id: 'x', path: '/x' }, null);
    put('note_readreadreadread.json', noteOf({ folder_id: 'read', path: '/Users/me/read', access: 'read' }));
    put('note_movedmovedmoved1.json', noteOf({ folder_id: 'moved', path: '/Users/me/before' }));
    put('note_notednotednoted1.json', noteOf({ folder_id: 'noted', path: '/Users/me/noted' }));
    const before = names();
    expect(started().old(rows, false)).toEqual([]);
    const written = names().filter(name => !before.includes(name));
    expect(names()).toHaveLength(before.length + 3);
    expect(written.map(contentOf)).toEqual(expect.arrayContaining(
      ['none', 'read', 'moved'].map(id => noteOf({ folder_id: id, path: '/Users/me/' + id }))));

    const after = names();
    started().old(rows, false);
    expect(names()).toEqual(after);
  });

  it('are new in each run when an earlier version can change the list', () => {
    started().old([row], true);
    const before = names();
    const notes = started();
    expect(notes.isOldNoted(row, true)).toBe(false);
    notes.old([row], true);
    expect(notes.isOldNoted(row, true)).toBe(true);
    expect(names()).toHaveLength(1);
    expect(names()).not.toEqual(before);
    for (const name of names()) rmSync(join(dir, name));
    expect(notes.isOldNoted(row, true)).toBe(false);
  });

  it('do not change any more when two Bridges have written them', () => {
    const [app, terminal] = [started(), started()];
    app.old([row], true);
    terminal.old([row], true);
    const before = names();
    app.old([row], true);
    terminal.old([row], true);
    expect(names()).toEqual(before);
  });

  it('are only looked at to know if they are there', () => {
    const notes = started();
    expect(notes.isOldNoted(row, false)).toBe(false);
    notes.given({ id: 'x', path: '/x' }, null);
    expect(notes.isOldNoted(row, false)).toBe(false);
    expect(contents()).toHaveLength(1);
  });

  it('are not there when the notes cannot be read', () => {
    writeFileSync(join(root, 'data'), 'a file');
    expect(started().isOldNoted(row, false)).toBe(false);
  });
});

describe('a note that this version does not know', () => {
  it('stays as it is and does not hide the others', () => {
    started().given(row, null);
    const others = {
      'note_unknownunknown12.json': '{"kind":"unknown","since":"2026-01-01T00:00:00.000Z"}',
      'note_fromlaterversion.json': JSON.stringify(noteOf({ kind: 'later', folder_id: 'fld_2', path: '/Users/me/other' })),
      'note_damageddamaged12.json': '{"kind":"fol',
      'note_halfwrittennote1.json.0a1b2c.tmp': JSON.stringify(noteOf({ folder_id: 'fld_2', path: '/Users/me/other' })),
    };
    for (const [name, text] of Object.entries(others)) put(name, text);
    const [noted, missing] = [row, { id: 'fld_2', path: '/Users/me/other' }];
    expect(started({ save: cannotSave }).old([noted, missing], false)).toEqual([missing]);
    expect(started().old([noted, missing], false)).toEqual([]);
    started().current([{ ...noted, numbers: null }]);
    expect(names()).toHaveLength(6);
    for (const [name, text] of Object.entries(others)) expect(readFileSync(join(dir, name), 'utf8')).toBe(text);
  });
});

describe('the folders a server is checked for', () => {
  it('have their path and every number they had', () => {
    const notes = started();
    notes.given(row, numbers);
    notes.given(row, { ...numbers, ino: 71n });
    notes.given(row, null);
    notes.given({ ...row, id: 'fld_2' }, { ...numbers, ino: 72n });
    put('note_readreadreadread.json', noteOf({ numbers: { dev: '5', ino: '73' }, access: 'read' }));
    const reach = notes.reach([row]);
    expect(reach).toHaveLength(3);
    expect(reach).toEqual(expect.arrayContaining([{ path: row.path }, { path: row.path, ...numbers }, { path: row.path, dev: 5n, ino: 71n }]));
  });

  it('have their path when the notes cannot be read', () => {
    writeFileSync(join(root, 'data'), 'a file');
    expect(started().reach([row])).toEqual([{ path: row.path }]);
  });
});

describe('this run', () => {
  it('is the same for all commands of the Bridge', () => {
    const own = { id: 'fld_' + root, path: root };
    folderNotes(dir).given(own, null);
    const before = names();
    expect(folderNotes(dir).takenBack(own)).toBe(true);
    expect(names()).toEqual(before);
  });
});
