import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const src = fileURLToPath(new URL('../src/', import.meta.url));

// Only reads the code: a Bridge that wrote the key to its old place is never run here, so no keychain is touched.
it('no Bridge code names the old keychain item or runs the keychain tool', async () => {
  const names = (await readdir(src, { recursive: true })).filter(name => name.endsWith('.ts'));
  expect(names).toContain('cli.ts');
  for (const name of names) {
    const text = await readFile(join(src, name), 'utf8');
    expect(text, name).not.toContain('brain-ripple.claude-api-key');
    expect(text, name).not.toMatch(/generic-password|\/usr\/bin\/security/);
  }
});
