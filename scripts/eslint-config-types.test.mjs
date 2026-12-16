// the real eslint.config.js gives the API and the Bridge types, so br/cut-text blocks a cut to a cap there.
// Its own file (and so its own process): typescript-eslint keeps one project service per process, made with the first
// options it sees, and eslint-rules.test.mjs makes its own for snippets. This relies on vitest's default (forks,
// isolate: true: each test file in its own process); with --no-isolate both files would share one service.
import { ESLint } from 'eslint';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
// One instance for both files. Each real file loads its app's whole TypeScript program, so this stays at two files.
const real = new ESLint({ cwd: root });
// Longer than typedTimeout in eslint-rules.test.mjs:, the API's whole program took 74.6 s on a busy CI machine.
const typedTimeout = 180_000;

// A real file (it is in the TypeScript project) with one cut added: the rule must see it as a string.
test.each(['apps/bridge/src/engine.ts', 'apps/api/src/staff.ts'])(
  'the real eslint.config.js gives the API and the Bridge types, so the rule blocks there: %s', async (file) => {
    const code = await readFile(root + file, 'utf8') + "\nexport const s6p36cProbe = String(Date.now()).repeat(9).slice(0, 20000);\n";
    const [result] = await real.lintText(code, { filePath: root + file });
    expect(result.messages.filter((m) => m.ruleId === 'br/cut-text').map((m) => m.message), file)
      .toEqual([expect.stringContaining('最後才用 @brain-ripple/contracts/text 的 cutText')]);
  }, typedTimeout);
