
/** A path that looks like a test: *.test.*, *.spec.*, *.integration.* (JavaScript or TypeScript). */
export const looksLikeTest = /\.(test|spec|integration)\.[cm]?[jt]sx?$/;

/**
 * A glob as vitest and Playwright write them, as a regular expression over a path relative to `root` ('' or 'dir/').
 * Supports **, *, ?, [..], {a,b} and the extglobs ?(..) and @(..), which is all the patterns here use.
 */
export function globToRegExp(glob, root = '') {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    const next = glob[i + 1];
    if (c === '*' && next === '*') {
      // **/ matches no folder or any number of them; a trailing ** matches anything.
      if (glob[i + 2] === '/') { out += '(?:[^/]+/)*'; i += 2; } else { out += '.*'; i += 1; }
    } else if (c === '*') out += '[^/]*';
    else if ((c === '?' || c === '@') && next === '(') {
      const end = glob.indexOf(')', i);
      out += '(?:' + glob.slice(i + 2, end).split('|').map(escape).join('|') + ')' + (c === '?' ? '?' : '');
      i = end;
    } else if (c === '?') out += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i);
      out += glob.slice(i, end + 1);
      i = end;
    } else if (c === '{') {
      const end = glob.indexOf('}', i);
      out += '(?:' + glob.slice(i + 1, end).split(',').map((part) => globToRegExp(part).source.slice(1, -1)).join('|') + ')';
      i = end;
    } else out += escape(c);
  }
  return new RegExp('^' + escape(root) + out + '$');
}
function escape(text) { return text.replace(/[.+^$()|\\/]/g, '\\$&'); }

export function quickSkipsFrom(ci) {
  const commands = ci.split('\n').map((line) => line.replace(/(^|\s)#.*$/, '').trim()).filter((line) => /\bpnpm test\b/.test(line));
  return {
    exclude: commands.flatMap((line) => [...line.matchAll(/--exclude[= ](['"])([^'"]+)\1/g)].map((match) => globToRegExp(match[2]))),
    rerun: commands.filter((line) => !line.includes('--exclude')),
  };
}

/**
 * The files no runner picks up. `runners`: [{ name, include: RegExp[], exclude?: RegExp[] }]. `skipped`: files a
 * runner includes but its CI step leaves out (quick's --exclude), with `rerun`, the commands that run such files on
 * their own: such a file counts only when one of them names it (quickSkipsFrom).
 * Returns [{ file, why }].
 */
export function uncollected(files, runners, skipped = { exclude: [], rerun: [] }) {
  const problems = [];
  for (const file of files.filter((path) => looksLikeTest.test(path))) {
    const owners = runners.filter((runner) => runner.include.some((re) => re.test(file))
      && !(runner.exclude ?? []).some((re) => re.test(file)));
    if (owners.length === 0) problems.push({ file, why: hint(file) });
    else if (skipped.exclude.some((re) => re.test(file)) && !skipped.rerun.some((command) => command.split(/\s+/).includes(file))) {
      problems.push({ file, why: 'quick 的 --exclude 會跳過它，而 ci.yml 沒有另一個步驟跑它：在 check 加一步 `pnpm test ' + file + '`（照 authz.integration.test.ts），或改名不用 .integration.test.' });
    }
  }
  return problems;
}

/** How to make a file run, by where it is. */
function hint(file) {
  if (file.startsWith('apps/web/src/')) return 'web 專案只收 vitest.config.ts 裡 web 的 include：改成 .test.ts 或 .test.tsx，或把它的樣式加進 include。';
  if (file.startsWith('apps/web/e2e/')) return 'e2e 只收 apps/web/e2e 裡的 *.spec.ts：改名成 .spec.ts。';
  if (file.startsWith('apps/api/')) return 'API 的測試只有 apps/api/test/*.integration.ts（node --test）：放進 apps/api/test/ 並改名成 .integration.ts。';
  return '沒有任何 runner 的樣式對得上：改名成 .test.ts（packages、Bridge）或 .test.mjs（scripts），或把它的資料夾加進 vitest.config.ts 的 projects。';
}
