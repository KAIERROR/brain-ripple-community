// How the names of protected files (protectedMetadata in sandbox.ts) are compared, for file tools and for commands.
import { join } from 'node:path';


/** Characters that do not count when names are compared: joiners, direction marks and the byte order mark. */
export const uncountedInNames = [
  '\u200C', '\u200D', '\u200E', '\u200F', '\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
  '\u206A', '\u206B', '\u206C', '\u206D', '\u206E', '\u206F', '\uFEFF'];

/** `name` for comparing with protectedMetadata, the way a Mac disk compares names: in any case, a letter that stands
 *  for others (\u017F for s, \uFB01 for fi) counts as those, and uncountedInNames are left out. */
export const plainName = (name: string) => uncountedInNames.reduce((rest, each) => rest.replaceAll(each, ''), name)
  .toLowerCase().toUpperCase().toLowerCase();

/** What commands may not write in a writable folder besides the protected names themselves: on macOS, the names that
 *  hold one of uncountedInNames and could be compared as a protected name. Those begin with a dot or with such a
 *  character, or lie directly in a .git folder; other names stay writable. None on Linux: names there are exact. */
export const otherSpellings = (root: string, platform: NodeJS.Platform) => platform === 'darwin'
  ? uncountedInNames.flatMap((each) => [`.*${each}*`, `${each}*`, `.git/*${each}*`].map((name) => join(root, '**', name)))
  : [];
