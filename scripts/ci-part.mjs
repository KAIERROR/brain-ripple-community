// CI runs the integration and e2e tests on several machines. Every machine works out the same split from the file sizes
// and takes its own part, so each file runs on exactly one of them.
import { readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Biggest first, each group to the part that has the least so far.
 * @param {{ files: string[], size: number }[]} groups files that must run on the same machine
 * @param {string} part for example '1/2'
 * @returns {string[]} the files of that part
 */
export function filesOfPart(groups, part) {
  const [, index, total] = (/^([1-9])\/([1-9])$/.exec(part) ?? []).map(Number);
  if (!index || index > total) throw new Error(`Not a part, use for example 1/2: ${part}`);
  const parts = Array.from({ length: total }, () => ({ size: 0, files: [] }));
  const name = (group) => group.files.join();
  for (const group of [...groups].sort((a, b) => b.size - a.size || (name(a) < name(b) ? -1 : 1))) {
    const least = parts.reduce((best, one) => (one.size < best.size ? one : best));
    least.size += group.size;
    least.files.push(...group.files);
  }
  const { files } = parts[index - 1];
  // An empty list would mean "run everything" to the test runners.
  if (!files.length) throw new Error(`Nothing to run in part ${part}`);
  return files;
}

/** The files with this ending in a folder and in the folders below it, so that none is left out in silence. */
export const filesIn = (folder, ending) => readdirSync(folder, { recursive: true }).filter((file) => file.endsWith(ending));

/** One group: these files of a folder. */
export const group = (folder, files) => ({
  files, size: files.reduce((sum, file) => sum + statSync(new URL(file, folder)).size, 0),
});

const tests = new URL('../apps/api/test/', import.meta.url);
/** The API's integration test files of one part, from apps/api. */
export const integrationPart = (part) => filesOfPart(
  filesIn(tests, '.integration.ts').map((file) => group(tests, [file])), part,
).map((file) => 'test/' + file);

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(integrationPart(process.argv[2] ?? '').join(' '));
