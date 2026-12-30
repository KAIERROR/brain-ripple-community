import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseProcesses, ProcessesTooSlow, readProcesses } from '../src/processes.ts';
import { newPlace, removePlace, shellProgram, type Place } from './bridge-place.ts';

describe('what ps prints', () => {
  it('is read by column, whatever the width', () => {
    const { rows, whole } = parseProcesses('    1     0     1     0 Mon Dec  7 01:02:03 2026    \n54321     1 54320   501 Tue Dec 28 11:12:13 2026\n\n');
    expect(whole).toBe(true);
    expect([...rows.values()]).toEqual([
      { pid: 1, ppid: 0, pgid: 1, uid: 0, started: 'Mon Dec 7 01:02:03 2026' },
      { pid: 54321, ppid: 1, pgid: 54320, uid: 501, started: 'Tue Dec 28 11:12:13 2026' },
    ]);
  });

  it('a user with a negative number is one too', () => {
    expect(parseProcesses('7 1 7 -2 Mon Dec 28 01:02:03 2026').rows.get(7)?.uid).toBe(-2);
  });

  it('a line that cannot be read is left out, and the read does not count as whole', () => {
    const { rows, whole } = parseProcesses('7 1 7 501 Mon Dec 28 01:02:03 2026\n8 1 - 501 Mon Dec 28 01:02:03 2026\n');
    expect([...rows.keys()]).toEqual([7]);
    expect(whole).toBe(false);
  });

  it('a start time that cannot be read is empty', () => {
    expect(parseProcesses('7 1 7 501 -').rows.get(7)?.started).toBe('');
    expect(parseProcesses('7 1 7 501 Mon Dec 28').rows.get(7)?.started).toBe('');
  });

  it('a read with a start time that cannot be read does not count as whole', () => {
    expect(parseProcesses('7 1 7 501 -\n8 1 8 501 Mon Dec 28 01:02:03 2026\n').whole).toBe(false);
  });
});

describe('ps itself', () => {
  let place: Place;
  beforeEach(async () => { place = await newPlace(); });
  afterEach(() => removePlace(place));
  /** The start time, when a ps of the test's own says these words after it. */
  const said = async (words: string) =>
    (await readProcesses(await shellProgram(place, 'told-programs', `echo "1 1 1 1 01:02:03 2026 ${words}"`))).rows.get(1)?.started;

  it('the real one shows this program and the one that started it', async () => {
    const { rows, whole } = await readProcesses();
    expect(whole).toBe(true);
    expect(rows.get(process.pid)).toMatchObject({ ppid: process.ppid, uid: process.getuid?.() });
    expect(rows.get(process.ppid)?.started).toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  it('is asked for numbers and start times, never for the commands of the programs', async () => {
    expect(await said('$*')).toBe('01:02:03 2026 -A -o pid= -o ppid= -o pgid= -o uid= -o lstart=');
  });

  it('is asked in the same language and the same time zone every time', async () => {
    expect(await said('$LC_ALL $TZ')).toBe('01:02:03 2026 C UTC');
  });

  it('too slow is told apart from failed, and neither repeats what it printed', async () => {
    const failing = await shellProgram(place, 'failing-programs', "echo 'private words' >&2\nexit 1");
    const failed = await readProcesses(failing).catch((problem: unknown) => problem);
    expect(failed).not.toBeInstanceOf(ProcessesTooSlow);
    expect(String(failed)).toBe('Error: ps failed');
    expect(failed).not.toHaveProperty('cause');
    const slow = await readProcesses(await shellProgram(place, 'silent-programs', "echo 'private words' >&2\nready\nexec sleep 60")).catch((problem: unknown) => problem);
    expect(slow).toBeInstanceOf(ProcessesTooSlow);
    expect(String(slow)).toBe('Error: ps took too long');
    expect(slow).not.toHaveProperty('cause');
  });
});
