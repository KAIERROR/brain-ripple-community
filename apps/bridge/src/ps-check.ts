// One line in the person's own folder about whether the last Bridge that wrote it could read what runs here. Finding what
// the commands of a task left behind depends on that. The line is there for people to read, and is never sent.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { bridgeDataRoot } from './local-scope.ts';
import { ProcessesTooSlow, readProcesses } from './processes.ts';

type Told = '還沒讀完' | '讀得到' | '讀不到（逾時）' | '讀不到（執行失敗）' | '讀不到（有看不懂的列）' | '讀不到（沒有自己那一列，或對不上）' | '讀不到（沒有 App 那一列，或對不上）';

function localTime(now: Date) {
  const minutes = -now.getTimezoneOffset();
  const two = (value: number) => String(value).padStart(2, '0');
  return new Date(now.getTime() + minutes * 60_000).toISOString().slice(0, 19)
    + (minutes < 0 ? '-' : '+') + two(Math.floor(Math.abs(minutes) / 60)) + ':' + two(Math.abs(minutes) % 60);
}

async function told(bin: string | undefined): Promise<Told> {
  try {
    const { rows, whole } = await readProcesses(bin);
    const own = rows.get(process.pid);
    if (own?.ppid !== process.ppid || own.uid !== process.getuid?.() || !own.started) return '讀不到（沒有自己那一列，或對不上）';
    // Seeing itself is not enough: what has to be found later are other programs.
    if (!rows.get(process.ppid)?.started) return '讀不到（沒有 App 那一列，或對不上）';
    return whole ? '讀得到' : '讀不到（有看不懂的列）';
  } catch (problem) {
    return problem instanceof ProcessesTooSlow ? '讀不到（逾時）' : '讀不到（執行失敗）';
  }
}

/** Returns nothing, and never throws: nobody can wait for it. `tests`: another home folder, a ps of the test's own, and a
 *  call when the last write is over (or was left out). */
export function noteProcessesReadable(packaged: boolean, tests: { home?: string; bin?: string; done?: () => void } = {}): void {
  const root = bridgeDataRoot(tests.home ?? homedir());
  const file = join(root, 'ps-check.txt');
  async function write(text: Told) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, `${localTime(new Date())} Bridge ${String(process.pid)} ${packaged ? '打包版' : '開發版'} ${text}\n`, { mode: 0o600 });
      await rename(temporary, file);
    } catch (problem) {
      await rm(temporary, { force: true });
      throw problem;
    }
  }
  void (async () => {
    try {
      await write('還沒讀完');
    } catch {
      // An old line must not look like the one of this start.
      await rm(file, { force: true });
      return;
    }
    const text = await told(tests.bin);
    // Another Bridge may have started since: its line stays.
    if (/^\S+ Bridge (\d+) /.exec(await readFile(file, 'utf8'))?.[1] === String(process.pid)) await write(text);
  })().catch(() => undefined).then(() => { tests.done?.(); });
}
