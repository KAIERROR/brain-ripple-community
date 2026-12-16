import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = fileURLToPath(new URL('.', import.meta.url));
const gate = "process.env['BR_KEYCHAIN_TEST'] === '1'";

describe('keychain tests run only with BR_KEYCHAIN_TEST=1', () => {
  it('every block that calls /usr/bin/security is behind the gate', async () => {
    const files = (await readdir(here)).filter((name) => name.endsWith('.test.ts') && name !== 'keychain-gate.test.ts');
    const callers = [];
    for (const name of files) {
      const text = await readFile(join(here, name), 'utf8');
      // A describe or it that runs /usr/bin/security (a mocked runner only names it in a string it compares).
      for (const block of text.split(/\n(?=(?:describe|it|test)[.(])/)) {
        if (/(run|execFile\w*|spawn\w*|capture)\('\/usr\/bin\/security'|keychainStore\([^)]*,/.test(block)) {
          callers.push(name);
          expect(block.split('\n')[0], name + ': 呼叫 /usr/bin/security 的 describe 要加 ' + gate + ' 條件，沒設就跳過')
            .toContain(gate);
        }
      }
    }
    // The K-4 test is the one known today; if it moves, this still finds it.
    expect(callers).toContain('claude-s5d06.test.ts');
  });
});
