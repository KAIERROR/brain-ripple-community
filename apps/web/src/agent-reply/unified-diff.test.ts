// How a diff that an Agent wrote is read. FAKE data only.
import { expect, test } from 'vitest';

import { readDiff } from './unified-diff.ts';

const signs = { add: '+', del: '-', same: ' ' };
/** Each line of code as old number|new number|sign and words, and each note after a #. */
const read = (...lines: string[]) => readDiff(lines.join('\n'))?.files.map(({ path, from, status, rows }) => ({
  path, status, ...(from !== undefined && { from }),
  rows: rows.map(row => row.kind === 'note' ? '# ' + row.text : `${String(row.oldLine ?? '')}|${String(row.newLine ?? '')}|${signs[row.kind]}${row.text}`),
}));

test('each line of a diff has its number before and after the change', () => {
  const lines = ['diff --git a/src/total.ts b/src/total.ts', 'index 1234567..89abcde 100644', '--- a/src/total.ts', '+++ b/src/total.ts',
    '@@ -12,3 +12,4 @@ function total() {', ' const rows = 0;', '-const tax = 0.05;', '+const tax = rate(country);', '+const fee = 1;', ' return rows;'];
  expect(read(...lines)).toEqual([{ path: 'src/total.ts', status: 'changed', rows: [
    '# @@ -12,3 +12,4 @@ function total() {', '12|12| const rows = 0;', '13||-const tax = 0.05;', '|13|+const tax = rate(country);',
    '|14|+const fee = 1;', '14|15| return rows;',
  ] }]);
  expect(readDiff(lines.join('\r\n') + '\r\n')).toMatchObject({ added: 2, removed: 1 });
});

test('a diff without headers, or with a hunk header that has no numbers, is read without numbers', () => {
  expect(read(' same', '-old', '+new')).toEqual([{ path: '', status: 'changed', rows: ['|| same', '||-old', '||+new'] }]);
  expect(read('--- a/a.ts', '+++ b/a.ts', '@@ ... @@', ' same', '-old', '+new'))
    .toEqual([{ path: 'a.ts', status: 'changed', rows: ['# @@ ... @@', '|| same', '||-old', '||+new'] }]);
  expect(read('--- a/a.ts', '+++ b/a.ts', ' same', '+new')).toEqual([{ path: 'a.ts', status: 'changed', rows: ['|| same', '||+new'] }]);
});

test('a hunk header that counts too many lines does not take in the next file', () => {
  const first = ['--- a/a.ts', '+++ b/a.ts', '@@ -1,9 +1,9 @@', '-a', '+b'];
  const second = ['--- a/b.ts', '+++ b/b.ts', '@@ -5 +5 @@', '-x', '+y'];
  const both = [
    { path: 'a.ts', status: 'changed', rows: ['# @@ -1,9 +1,9 @@', '1||-a', '|1|+b'] },
    { path: 'b.ts', status: 'changed', rows: ['# @@ -5 +5 @@', '5||-x', '|5|+y'] },
  ];
  expect(read(...first, ...second)).toEqual(both);
  expect(read(...first, 'diff --git a/b.ts b/b.ts', ...second)).toEqual(both);
  // One line too many on each side.
  expect(read('--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,2 @@', '-a', '+b', ...second))
    .toEqual([{ ...both[0], rows: ['# @@ -1,2 +1,2 @@', '1||-a', '|1|+b'] }, both[1]]);
  // The next file's hunk has a header without numbers, or none.
  expect(read(...first, '--- a/b.ts', '+++ b/b.ts', '@@ ... @@', '-x', '+y'))
    .toEqual([both[0], { ...both[1], rows: ['# @@ ... @@', '||-x', '||+y'] }]);
  expect(read(...first, '--- a/b.ts', '+++ b/b.ts', '-x', '+y')).toEqual([both[0], { ...both[1], rows: ['||-x', '||+y'] }]);
  // Names without a/ and b/.
  expect(read(...first, '--- b.ts', '+++ b.ts', '@@ ... @@', '-x', '+y'))
    .toEqual([both[0], { ...both[1], rows: ['# @@ ... @@', '||-x', '||+y'] }]);
});

test('changed lines that look like the names of a file stay lines', () => {
  expect(read('@@ -1,3 +1,3 @@', ' keep', '--- old note', '+++ new note', ' keep too')).toEqual([{ path: '', status: 'changed', rows: [
    '# @@ -1,3 +1,3 @@', '1|1| keep', '2||--- old note', '|2|+++ new note', '3|3| keep too',
  ] }]);
  expect(read('@@ -1 +1 @@', '--- old note', '+++ new note', '@@ -9 +9 @@', '-a', '+b')?.[0]?.rows)
    .toEqual(['# @@ -1 +1 @@', '1||--- old note', '|1|+++ new note', '# @@ -9 +9 @@', '9||-a', '|9|+b']);
});

test('new, deleted and renamed files are told apart, also with spaces or Chinese in their names', () => {
  expect(read('diff --git a/my file.txt b/my file.txt', 'new file mode 100644', '--- /dev/null', '+++ b/my file.txt', '@@ -0,0 +1 @@', '+a'))
    .toEqual([{ path: 'my file.txt', status: 'added', rows: ['# @@ -0,0 +1 @@', '|1|+a'] }]);
  expect(read('--- a/old.txt\t2026-12-31', '+++ /dev/null', '@@ -1 +0,0 @@', '-a'))
    .toEqual([{ path: 'old.txt', status: 'deleted', rows: ['# @@ -1 +0,0 @@', '1||-a'] }]);
  expect(read('diff --git a/old name.md b/new name.md', 'similarity index 90%', 'rename from old name.md', 'rename to new name.md',
    '--- a/old name.md', '+++ b/new name.md', '@@ -1 +1 @@', '-a', '+b'))
    .toEqual([{ path: 'new name.md', from: 'old name.md', status: 'renamed', rows: ['# @@ -1 +1 @@', '1||-a', '|1|+b'] }]);
  const quoted = String.raw`a/\345\240\261.md`;
  expect(read(`diff --git "${quoted}" "${quoted.replace('a/', 'b/')}"`, '-a', '+b'))
    .toEqual([{ path: '報.md', status: 'changed', rows: ['||-a', '||+b'] }]);
});

test('what is not code stays as a note and does not count as a change', () => {
  const message = ['Subject: FAKE', '', '- a point', '---', ' total.ts | 2 +-', ''];
  const lines = [...message, 'diff --git a/total.ts b/total.ts', 'old mode 100644', 'new mode 100755', '--- a/total.ts', '+++ b/total.ts',
    '@@ -1 +1 @@', '-a', '\\ No newline at end of file', '+b', '-- ', '2.39.0',
    'diff --git a/a.png b/a.png', 'Binary files a/a.png and b/a.png differ'];
  expect(read(...lines)).toEqual([
    { path: 'total.ts', status: 'changed', rows: [...message.map(line => '# ' + line), '# old mode 100644', '# new mode 100755',
      '# @@ -1 +1 @@', '1||-a', '# \\ No newline at end of file', '|1|+b', '# -- ', '# 2.39.0'] },
    { path: 'a.png', status: 'changed', rows: ['# Binary files a/a.png and b/a.png differ'] },
  ]);
  expect(readDiff(lines.join('\n'))).toMatchObject({ added: 1, removed: 1 });
});

test('a new file that can be run or is a link says so, and a rename stays when the names cannot be read', () => {
  expect(read('diff --git a/run.sh b/run.sh', 'new file mode 100755', '--- /dev/null', '+++ b/run.sh', '@@ -0,0 +1 @@', '+a'))
    .toEqual([{ path: 'run.sh', status: 'added', rows: ['# new file mode 100755', '# @@ -0,0 +1 @@', '|1|+a'] }]);
  expect(read('diff --git a/link b/link', 'new file mode 120000', '--- /dev/null', '+++ b/link', '@@ -0,0 +1 @@', '+a')?.[0]?.rows[0])
    .toBe('# new file mode 120000');
  expect(read('diff --git old.md new.md', 'similarity index 90%', 'rename from old.md', 'rename to new.md', '@@ -1 +1 @@', '-a', '+b'))
    .toEqual([{ path: '', status: 'changed', rows: ['# rename from old.md', '# rename to new.md', '# @@ -1 +1 @@', '1||-a', '|1|+b'] }]);
});

test('text in which nothing is added or removed, and a three-way diff, cannot be read', () => {
  expect(readDiff('')).toBeUndefined();
  expect(readDiff('only\nwords')).toBeUndefined();
  expect(readDiff('diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from a.ts\nrename to b.ts')).toBeUndefined();
  expect(readDiff('@@@ -1,1 -1,1 +1,1 @@@\n++a')).toBeUndefined();
});

test('a diff of more than 3000 lines is left as plain code', () => {
  expect(readDiff('+a\n'.repeat(3000))).toMatchObject({ added: 3000 });
  expect(readDiff('+a\n'.repeat(3001))).toBeUndefined();
});

test('a very long line of names is read at once', () => {
  expect(readDiff('diff --git ' + 'a '.repeat(200_000) + '\n-a\n+b')).toMatchObject({ added: 1, removed: 1 });
});
