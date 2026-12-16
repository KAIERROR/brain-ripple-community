import { describe, expect, test } from 'vitest';

import {
  aiExcludeDefaults, aiExcludeFolderRule, aiExcludeFolderSensitive, aiExcludeMatch, aiExcludeUpdate, isAiExcluded, isAiExcludedInFolders,
} from './kb.ts';

const defaults = [...aiExcludeDefaults];

describe('files the AI never reads: defaults', () => {
  test('*.key', () => {
    expect(isAiExcluded('keys/prod.key', defaults)).toBe(true);
    expect(isAiExcluded('notes/key.md', defaults)).toBe(false);
  });
  test('*.pem', () => {
    expect(isAiExcluded('certs/server.PEM', defaults)).toBe(true);
    expect(isAiExcluded('pem-guide.md', defaults)).toBe(false);
  });
  test('.env*', () => {
    for (const path of ['.env', '.env.local', 'app/.env.production']) expect(isAiExcluded(path, defaults), path).toBe(true);
    expect(isAiExcluded('docs/environment.md', defaults)).toBe(false);
  });
  test('*secret*', () => {
    for (const path of ['ops/api-secret.md', 'Ops/AWS_SECRET.md', 'secrets/db.md']) expect(isAiExcluded(path, defaults), path).toBe(true);
  });
  test('*credential*', () => {
    for (const path of ['a/credentials.json', 'Google Credential 說明.md']) expect(isAiExcluded(path, defaults), path).toBe(true);
  });
  test('*密碼*', () => {
    for (const path of ['內部/伺服器密碼.md', '密碼表']) expect(isAiExcluded(path, defaults), path).toBe(true);
    expect(isAiExcluded('內部/手冊.md', defaults)).toBe(false);
  });
});

describe('admin patterns', () => {
  test('a folder pattern covers everything under it', () => {
    expect(isAiExcluded('人資/薪資/2026.md', ['人資/薪資/*'])).toBe(true);
    expect(isAiExcluded('人資/薪資/年度/2026.md', ['人資/薪資/*'])).toBe(true);
    expect(isAiExcluded('人資/請假.md', ['人資/薪資/*'])).toBe(false);
  });
  test('regular-expression characters in a pattern are literal', () => {
    expect(isAiExcluded('a(b)+c.md', ['a(b)+c.md'])).toBe(true);
    expect(isAiExcluded('aaab+c.md', ['a(b)+c.md'])).toBe(false);
    expect(isAiExcluded('x-1.md', ['x-?.md'])).toBe(true);
  });
  test('the update refuses empty, control-character and over-long patterns, and more than 100', () => {
    expect(aiExcludeUpdate.safeParse({ patterns: ['人資/*'] }).success).toBe(true);
    for (const bad of ['', '  ', 'a\nb', 'a\\b', 'x'.repeat(201)]) {
      expect(aiExcludeUpdate.safeParse({ patterns: [bad] }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(aiExcludeUpdate.safeParse({ patterns: Array.from({ length: 101 }, (_, n) => 'p' + String(n)) }).success).toBe(false);
  });
});

describe('Drive folders and Unicode normalization', () => {
  test('a folder pattern matches a Drive file through any tail of its folder chain', () => {
    expect(isAiExcludedInFolders(['人資', '薪資'], '2026.xlsx', ['人資/薪資/*'])).toBe(true);
    expect(isAiExcludedInFolders(['我的雲端硬碟', '公司', '人資', '薪資', '年度'], '2026.xlsx', ['人資/薪資/*'])).toBe(true);
    expect(isAiExcludedInFolders(['人資', '請假'], '2026.xlsx', ['人資/薪資/*'])).toBe(false);
    expect(isAiExcludedInFolders(['人資'], '薪資', ['人資/薪資/*'])).toBe(false);
  });
  test('without folders it is the file-name check of ', () => {
    expect(isAiExcludedInFolders([], 'prod.KEY', [...aiExcludeDefaults])).toBe(true);
    expect(isAiExcludedInFolders([], '2026.xlsx', ['人資/薪資/*'])).toBe(false);
  });
  test('a decomposed (NFD) name matches a composed (NFC) pattern, and the other way round', () => {
    const composed = 'R\u00e9sum\u00e9';
    const decomposed = composed.normalize('NFD');
    expect(decomposed).not.toBe(composed);
    expect(isAiExcluded('hr/' + decomposed + '.md', ['hr/' + composed + '*'])).toBe(true);
    expect(isAiExcluded('hr/' + composed + '.md', ['hr/' + decomposed + '*'])).toBe(true);
    // Kana with a handakuten decomposes too (ハ + ゜ = パ).
    expect(isAiExcludedInFolders(['人資', '\u30cf\u309a'.normalize('NFD')], 'x', ['人資/\u30d1/*'])).toBe(true);
  });
});

describe('matching cost and edge cases', () => {
  test('a pathological pattern on a 512-character path answers in under 50 ms', () => {
    const pattern = '*a'.repeat(50) + '*b';
    const path = 'a'.repeat(512);
    const rounds = Array.from({ length: 5 }, () => {
      const started = Date.now();
      expect(aiExcludeMatch(pattern, path)).toBe(false);
      expect(isAiExcluded(path, [pattern, '*a*a*a*a*a*a*b', '*a*a*a*a*a*a*a*a*b'])).toBe(false);
      return Date.now() - started;
    });
    expect(Math.min(...rounds)).toBeLessThan(50);
    expect(aiExcludeMatch(pattern, 'a'.repeat(511) + 'b')).toBe(true);
  });
  test('* and ? also cover line breaks (a Drive file name is not checked for control characters)', () => {
    expect(isAiExcluded('.env\nx', defaults)).toBe(true);
    expect(isAiExcluded('x\n.env', ['*.env'])).toBe(true);
    expect(isAiExcluded('a\nb.key', defaults)).toBe(true);
    expect(aiExcludeMatch('a?b', 'a\nb')).toBe(true);
  });
  test('anchored at both ends; runs of * act as one', () => {
    expect(aiExcludeMatch('*.key', 'prod.key.md')).toBe(false);
    expect(aiExcludeMatch('key*', 'my-key')).toBe(false);
    expect(aiExcludeMatch('**.key', 'a/b.KEY')).toBe(true);
    expect(aiExcludeMatch('*', '')).toBe(true);
    expect(aiExcludeMatch('?', '')).toBe(false);
    expect(aiExcludeMatch('?', '密')).toBe(true);
  });
});

describe('which patterns folder names can trigger', () => {
  test('only a name-only pattern (no /, no ?, at most a leading *) ignores the folders', () => {
    for (const pattern of ['*.key', '*.pem', 'report.txt', '*報告.docx']) expect(aiExcludeFolderSensitive(pattern), pattern).toBe(false);
    for (const pattern of ['人資/薪資/*', '*密碼*', '.env*', '*secret*', 'a?b', '**.key', '薪資*']) {
      expect(aiExcludeFolderSensitive(pattern), pattern).toBe(true);
    }
  });
  test('the claim holds: a name-only pattern gives the same answer whatever the folders above', () => {
    const outer = [['.env'], ['密碼', 'x.key'], ['a', 'b?c'], []];
    for (const pattern of ['*.key', 'report.txt', '*報告.docx']) {
      for (const name of ['prod.key', 'report.txt', 'q3報告.docx', 'notes.md']) {
        const alone = isAiExcludedInFolders([], name, [pattern]);
        for (const folders of outer) expect(isAiExcludedInFolders(folders, name, [pattern]), pattern + ' ' + name).toBe(alone);
      }
    }
    // A folder-sensitive one does not: the outer 密碼 folder changes the answer.
    expect(isAiExcludedInFolders(['密碼'], 'notes.md', ['*密碼*'])).not.toBe(isAiExcludedInFolders([], 'notes.md', ['*密碼*']));
  });
});

describe('which patterns are folder rules', () => {
  test('only a pattern with / blocks Drive files whose folders cannot be seen; the defaults do not', () => {
    for (const pattern of ['人資/薪資/*', 'a/b', '*/x']) expect(aiExcludeFolderRule(pattern), pattern).toBe(true);
    for (const pattern of [...aiExcludeDefaults, '*.key', '薪資*', 'a?b']) expect(aiExcludeFolderRule(pattern), pattern).toBe(false);
  });
});
