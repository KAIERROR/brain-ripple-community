// What the tests of protected-links.ts share: made-up authorized folders, and what is in them.
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { StoredFolder } from '../src/folders.ts';

export const entry = (path: string, access: StoredFolder['access'] = 'read_write', name = basename(path)): StoredFolder => ({
  id: 'fld_' + name.replace(/\W/g, '_').slice(0, 20).padEnd(4, '0'), path, name, access, max_data_level: 'public', agents: 'staff_and_personal',
  last_used: null, created_at: '2026-12-11T02:00:00.000Z',
});
const isLink = (item: object): item is readonly [string, string] => Array.isArray(item);
/** Makes folders (a trailing slash), files, files with a text (`{ path: text }`), and links (`[path, target]`) in `root`. */
export async function fill(root: string, ...items: (string | readonly [string, string] | Readonly<Record<string, string>>)[]) {
  for (const item of items) {
    if (typeof item === 'object' && !isLink(item)) {
      for (const [path, text] of Object.entries(item)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      }
      continue;
    }
    const path = join(root, typeof item === 'string' ? item : item[0]);
    await mkdir(typeof item === 'string' && item.endsWith('/') ? path : dirname(path), { recursive: true });
    if (typeof item !== 'string') await symlink(item[1], path);
    else if (!item.endsWith('/')) await writeFile(path, 'X');
  }
}
