// Measures on a Mac which ordinary folders count as git's own data, and how long the question takes. Made-up files only.
//   node measure.ts places | names | list | time
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const { inGitData, isGitFolder } = await import('../../../src/git-data.ts');
const home = homedir();
const places = { home, Documents: join(home, 'Documents'), Desktop: join(home, 'Desktop'), iCloud: join(home, 'Library/Mobile Documents/com~apple~CloudDocs') };
const code = (problem: unknown) => (problem as NodeJS.ErrnoException).code ?? String(problem);
const say = (what: object) => { console.log(JSON.stringify(what)); };
const mode = process.argv[2];

// What a question for a missing name answers: ENOENT is the good one.
if (mode === 'names') {
  for (const [name, place] of Object.entries(places)) {
    say({ mode, name, folder: await lstat(place).then(() => 'there', code), missing: await lstat(join(place, 'HEAD')).then(() => 'there', code) });
  }
}
// The control: does macOS keep this process out of the folder at all? Alone in a process, for it can wait for a window.
if (mode === 'list') {
  const name = process.argv[3] as keyof typeof places;
  say({ mode, name, list: await readdir(places[name]).then(() => 'readable', code) });
}
if (mode === 'places') {
  for (const [name, place] of Object.entries(places)) {
    const project = join(place, 'measure-git-data');
    try {
      await mkdir(join(project, 'src'), { recursive: true });
      await writeFile(join(project, 'src/a.md'), 'made up');
      say({ mode, name, file_refused: await inGitData(join(project, 'src/a.md'), join(project, 'src/a.md')), folder_refused: await isGitFolder(project) });
    } catch (problem) { say({ mode, name, not_measured: code(problem) }); }
    await rm(project, { recursive: true, force: true }).catch(() => undefined);
  }
  // The other way round: a real repository's data is refused, so the "no" above says something.
  const bare = join(home, 'measure-bare-data');
  execFileSync('git', ['init', '--bare', '-q', bare]);
  say({ mode, name: 'a bare repository', file_refused: await inGitData(join(bare, 'hooks/a'), join(bare, 'hooks/a')), folder_refused: await isGitFolder(bare) });
  await rm(bare, { recursive: true, force: true });
}
if (mode === 'time') {
  const old = await import('./git-data-before.ts') as { inGitData: (root: string, written: string, real: string) => Promise<boolean> };
  for (const depth of [3, 8, 15]) {
    const root = join(home, 'measure-time');
    const folder = join(root, ...Array.from({ length: depth }, (_, index) => 'd' + String(index)));
    await mkdir(folder, { recursive: true });
    const files = Array.from({ length: 1000 }, (_, index) => join(folder, `f${String(index)}.md`));
    for (const [version, ask] of [['before', (file: string) => old.inGitData(root, file, file)], ['now', (file: string) => inGitData(file, file)]] as const) {
      for (const file of files.slice(0, 100)) await ask(file); // warm
      const took: number[] = [];
      for (const file of files) { const start = performance.now(); await ask(file); took.push(performance.now() - start); }
      took.sort((a, b) => a - b);
      say({ mode, version, folders_to_the_top: folder.split('/').length - 1, median_ms: Number(took[500]?.toFixed(3)), p95_ms: Number(took[950]?.toFixed(3)), most_ms: Number(took[999]?.toFixed(3)) });
    }
    await rm(root, { recursive: true, force: true });
  }
}
