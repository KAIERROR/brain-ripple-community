// Whether a sandboxed command may read a path under given settings, read the way sandbox-runtime builds its macOS
// profile: denyRead closes, allowRead opens again inside it, and a denyRead entry that lies inside an allowRead entry
// is closed again after the allows. A glob entry is always closed again after the allows, except for an allowRead
// entry the glob itself covers.
import { sep } from 'node:path';
import { denyGlobRegex } from '@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js';

const isGlob = (entry: string) => /[*?[\]]/u.test(entry);
const covers = (root: string, path: string) => isGlob(root)
  ? new RegExp(denyGlobRegex(root)).test(path)
  : path === root || path.startsWith(root === sep ? root : root + sep);
const below = (root: string, path: string) => path !== root && covers(root, path);

export function commandMayRead(filesystem: { denyRead?: string[] | undefined; allowRead?: string[] | undefined } | undefined, path: string) {
  const denies = filesystem?.denyRead ?? [];
  const allows = filesystem?.allowRead ?? [];
  if (!denies.some((root) => covers(root, path))) return true;
  if (!allows.some((root) => covers(root, path))) return false;
  const closedAgain = denies.filter((deny) => isGlob(deny) || allows.some((allow) => below(allow, deny)));
  return !closedAgain.some((deny) => covers(deny, path) && !(isGlob(deny) && allows.some((allow) => covers(deny, allow) && covers(allow, path))));
}
