import { describe, expect, it } from 'vitest';

import { diskInTime, diskSlots } from '../src/disk-slots.ts';
import { CannotWalk, realDisk, type Disk } from '../src/path-walk.ts';

/** Long enough for everything that does not wait for a read. */
const settled = () => new Promise(resolve => { setImmediate(resolve); });
const outcome = (answer: Promise<string>) => answer.catch((problem: unknown) => problem instanceof CannotWalk ? 'given up' : String(problem));
/** What came out of a read by now. */
const now = (answer: Promise<string>) => Promise.race([answer, settled().then(() => 'waiting')]);

/** Reads that go on until the test ends them. */
function reads() {
  const inTurn = diskSlots();
  const started: string[] = [];
  const ends = new Map<string, (text: string) => void>();
  const read = (path: string, until = new AbortController().signal) => outcome(inTurn(path, until, () => {
    started.push(path);
    return new Promise<string>(resolve => { ends.set(path, resolve); });
  }));
  const end = async (path: string) => {
    ends.get(path)?.('read ' + path);
    await settled();
  };
  return { inTurn, started, read, end };
}

describe('the reads of a disk', () => {
  it('give what they find, and their problem', async () => {
    const { inTurn, read, end } = reads();
    const answer = read('/a');
    await end('/a');
    expect(await now(answer)).toBe('read /a');
    expect(await outcome(inTurn('/a', new AbortController().signal, () => Promise.reject(new Error('no such file'))))).toBe('Error: no such file');
  });

  it('are done one at a time, in the order they came', async () => {
    for (const disk of ['', '/Volumes/One']) {
      const { started, read, end } = reads();
      for (const name of ['/a', '/b', '/c']) void read(disk + name);
      expect(started).toEqual([disk + '/a']);
      await end(disk + '/a');
      expect(started).toEqual([disk + '/a', disk + '/b']);
    }
  });

  it('are those of one disk, however its name is written', () => {
    const { started, read } = reads();
    for (const path of ['/Volumes/One', '/volumes/one/b']) void read(path);
    expect(started).toEqual(['/Volumes/One']);
  });

  it('do not wait for another disk', () => {
    const { started, read } = reads();
    for (const path of ['/Volumes/One/a', '/Volumes/Two/a', '/Users/a']) void read(path);
    expect(started).toEqual(['/Volumes/One/a', '/Volumes/Two/a', '/Users/a']);
  });

  it('go on at two disks in /Volumes at most', async () => {
    const { started, read, end } = reads();
    for (const path of ['/Volumes/One/a', '/Volumes/Two/a', '/Volumes/Three/a']) void read(path);
    expect(started).toEqual(['/Volumes/One/a', '/Volumes/Two/a']);
    await end('/Volumes/One/a');
    expect(started).toEqual(['/Volumes/One/a', '/Volumes/Two/a', '/Volumes/Three/a']);
  });
});

describe('a read whose time is up', () => {
  it('does not start when it still waits for another one', async () => {
    const { started, read, end } = reads();
    const time = new AbortController();
    const [first, second, third] = [read('/a'), read('/b', time.signal), read('/c')];
    time.abort();
    expect(await now(second)).toBe('given up');
    expect(await now(third)).toBe('waiting');
    await end('/a');
    expect(await now(first)).toBe('read /a');
    expect(started).toEqual(['/a', '/c']);
  });

  it('does not start when the time was up before', async () => {
    const { started, read } = reads();
    expect(await now(read('/a', AbortSignal.abort()))).toBe('given up');
    expect(started).toEqual([]);
  });

  it('gives nothing when it comes back later', async () => {
    const { read, end } = reads();
    const time = new AbortController();
    const late = read('/a', time.signal);
    time.abort();
    expect(await now(late)).toBe('given up');
    await end('/a');
    expect(await late).toBe('given up');
  });
});

describe('a disk that does not answer', () => {
  /** A disk with one read that was given up and is still open. */
  const stuck = (...paths: string[]) => {
    const all = reads();
    const time = new AbortController();
    for (const path of paths) void all.read(path, time.signal);
    return { ...all, giveUp: () => { time.abort(); } };
  };

  it('is not waited for, by those in the line and those that come later', async () => {
    const { started, read, giveUp } = stuck('/Volumes/One/a');
    const inLine = read('/Volumes/One/b');
    giveUp();
    expect(await now(inLine)).toBe('given up');
    expect(await now(read('/Volumes/One/c'))).toBe('given up');
    expect(started).toEqual(['/Volumes/One/a']);
  });

  it('is read again after the open read came back', async () => {
    const { started, read, end, giveUp } = stuck('/Volumes/One/a');
    giveUp();
    await end('/Volumes/One/a');
    void read('/Volumes/One/b');
    expect(started).toEqual(['/Volumes/One/a', '/Volumes/One/b']);
  });

  it('does not stop the other disks', () => {
    const { started, read, giveUp } = stuck('/Volumes/One/a');
    giveUp();
    for (const path of ['/Volumes/Two/a', '/a']) void read(path);
    expect(started).toEqual(['/Volumes/One/a', '/Volumes/Two/a', '/a']);
  });

  it('stops the others in /Volumes when there are two of them, and not the own disk of the Mac', async () => {
    const { started, read, giveUp } = stuck('/Volumes/One/a', '/Volumes/Two/a');
    const third = read('/Volumes/Three/a');
    expect(await now(third)).toBe('waiting');
    giveUp();
    expect(await now(third)).toBe('given up');
    void read('/a');
    expect(started).toEqual(['/Volumes/One/a', '/Volumes/Two/a', '/a']);
  });
});

describe('the disk with a time limit', () => {
  it('has a limit for every kind of read', async () => {
    const disk = diskInTime(() => AbortSignal.abort());
    for (const read of [() => disk.lstat('/'), () => disk.readlink('/'), () => disk.head(process.execPath), () => disk.mayRun('/')]) {
      await expect(read()).rejects.toThrow(CannotWalk);
    }
  });

  it('gives what the disk gives, and asks for the limit each time', async () => {
    const limits = [new AbortController().signal, AbortSignal.abort()];
    const disk = diskInTime(() => limits.shift() ?? AbortSignal.abort());
    expect(await disk.mayRun('/')).toBe(true);
    await expect(disk.mayRun('/')).rejects.toThrow(CannotWalk);
  });

  it('is one line for the whole Bridge', async () => {
    const time = new AbortController();
    const open: Disk = { ...realDisk, readlink: () => new Promise(() => { /* never comes back */ }) };
    const first = outcome(diskInTime(() => time.signal, open).readlink('/Volumes/Line/a'));
    time.abort();
    expect(await now(first)).toBe('given up');
    const other: Disk = { ...realDisk, readlink: () => Promise.resolve('read') };
    expect(await now(outcome(diskInTime(() => new AbortController().signal, other).readlink('/Volumes/Line/b')))).toBe('given up');
  });
});
