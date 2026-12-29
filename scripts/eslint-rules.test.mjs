// the rules in scripts/eslint-rules.mjs block what they should and pass what they should, and
// eslint.config.js uses them. Files here are linted as text under their would-be paths (they need not exist).
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import config from '../eslint.config.js';
import { agentChangeHelpers, agentWrite, plugin, s6p36, summaryFragments } from './eslint-rules.mjs';

const eslint = new ESLint({
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  overrideConfigFile: true,
  overrideConfig: [{ files: ['**/*.{ts,tsx,mjs}'], languageOptions: { parser: tseslint.parser } }, ...s6p36],
});
// br/cut-text needs types to tell a string from an array. The snippets are type-checked against a tiny project in a
// temporary folder (the repo's compiler options, one empty file), laid out like the repo so the rule's file globs match.
// Under the repo, each would-be file under apps/*/src fell into that app's tsconfig and loaded the whole app program:
// this file took 36 s and peaked near 1.6 GB locally, and one test took 386 s in a loaded queue batch (run
// 48317953167). Here: the whole file in a few seconds.
// The real eslint.config.js is checked in eslint-config-types.test.mjs (its own process: typescript-eslint keeps one
// project service per process, made with the first options it sees).
const typedRoot = mkdtempSync(join(tmpdir(), 'br-cut-text-'));
afterAll(() => rmSync(typedRoot, { recursive: true, force: true }));
writeFileSync(join(typedRoot, 'tsconfig.json'), JSON.stringify({
  extends: fileURLToPath(new URL('../tsconfig.base.json', import.meta.url)), files: ['empty.ts'],
}));
writeFileSync(join(typedRoot, 'empty.ts'), 'export {};\n');
const typedFiles = ['apps/api/src/x.ts', 'apps/bridge/src/x.ts', 'apps/api/src/x.test.ts', 'apps/web/src/x.ts'];
const typed = new ESLint({
  cwd: typedRoot,
  overrideConfigFile: true,
  overrideConfig: [{
    files: ['**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: { allowDefaultProject: typedFiles, defaultProject: 'tsconfig.json' }, tsconfigRootDir: typedRoot },
    },
  }, ...s6p36],
});
/** The messages for `code` type-checked as `file` (a path like apps/api/src/x.ts). */
async function typedMessages(file, code) {
  const [result] = await typed.lintText(code, { filePath: join(typedRoot, file) });
  return result.messages;
}
// For every test that type-checks a snippet or lints a whole real repo file (the same limit in
// eslint-config-types.test.mjs). It leaves room for a busy CI machine; each such test takes well under 2 s locally.
// The 20 s default was not enough: in a loaded queue batch, rule 6's real orchestration.ts took 119 s on main (
// run 48429963273), behind the typed tests that loaded whole app programs before this file moved them to a tiny project.
const typedTimeout = 60_000;
async function problems(file, code) {
  const [result] = await eslint.lintText(code, { filePath: file });
  return result.messages.map((message) => message.message);
}

describe('rules', () => {
  test('eslint.config.js uses every block', () => {
    for (const block of s6p36) expect(config).toContain(block);
  });

  test('every br rule is set by a block, and each block that sets one sets it to error', () => {
    const set = s6p36.flatMap((block) => Object.entries(block.rules)).filter(([name]) => name.startsWith('br/'));
    expect(new Set(set.map(([name]) => name))).toEqual(new Set(Object.keys(plugin.rules).map((name) => 'br/' + name)));
    expect(set.filter(([, level]) => level !== 'error')).toEqual([]);
  });

  test('a hard-coded data level is blocked in the API, the Bridge and the packages', async () => {
    for (const code of [
      "const task = { dataLevel: 'internal' };",
      "insert({ data_level: 'secret' });",
      "const row = { 'data_level': 'confidential' };",
      "const t = { dataLevel: 'public' as const };",
    ]) {
      for (const file of ['apps/api/src/x.ts', 'apps/bridge/src/x.ts', 'packages/contracts/src/x.ts']) {
        expect(await problems(file, code), file + ' ' + code).toEqual([expect.stringContaining('不要寫死資料等級')]);
      }
    }
  });

  test('a computed data level, other keys, tests and mocks pass', async () => {
    for (const [file, code] of [
      ['apps/api/src/x.ts', 'const task = { dataLevel: this.dataLevelFor(input.dataLevel ?? defaultDataLevel(tier), n, level) };'],
      ['apps/api/src/x.ts', 'const task = { dataLevel };'],
      ['apps/api/src/x.ts', "const level = form.get('data_level') ?? 'internal';"],
      // contracts dm.ts: the refusal message for a data_level problem, not a level.
      ['packages/contracts/src/x.ts', "const messages = { data_level: '檔案等級高於這段對話可用的上限。' };"],
      ['apps/api/src/x.test.ts', "const task = { dataLevel: 'internal' };"],
      ['apps/api/test/x.integration.ts', "const task = { dataLevel: 'internal' };"],
    ]) {
      expect(await problems(file, code), file + ' ' + code).toEqual([]);
    }
  });

  test('TODO, FIXME, 暫時 and 之後再 comments are blocked in production code', async () => {
    for (const code of ['// TODO: handle 429', '/* FIXME later */ const a = 1;', '// 暫時這樣寫', '// 暫時先跳過驗證', 'const a = 1; // 之後再改', '/** HACK */']) {
      for (const file of ['apps/api/src/x.ts', 'apps/web/src/x.tsx', 'packages/audit/src/x.ts', 'scripts/x.mjs']) {
        expect(await problems(file, code), file + ' ' + code).toEqual([expect.stringContaining('正式程式碼不要留')]);
      }
    }
    expect(await problems('apps/api/src/x.ts', '// 暫時這樣寫')).toEqual([expect.stringContaining('「暫時這樣」')]);
  });

  test('ticket references, words in strings, and tests pass', async () => {
    for (const [file, code] of [
      ['apps/api/src/x.ts', '// S6p-37：清 setTimeout，改等狀態'],
      ['apps/web/src/x.tsx', "const text = '服務暫時無法使用，TODO 清單';"],
      ['apps/api/src/x.ts', '// 暫存檔放在系統的暫存目錄'],
      ['apps/api/src/x.ts', '// 權限服務暫時無法使用時回 503，請稍後再試'],
      ['apps/api/src/x.ts', '// a todo list (lower case is a word, not a marker)'],
      ['apps/api/src/x.test.ts', '// TODO: more cases'],
      ['apps/web/e2e/x.spec.ts', '// TODO: more cases'],
      ['apps/web/src/mock-x.ts', '// 暫時的假資料'],
    ]) {
      expect(await problems(file, code), file + ' ' + code).toEqual([]);
    }
  });

  test('running a program by name is blocked in the Bridge and the desktop scripts', async () => {
    for (const code of [
      "await capture('gh', args);",
      "spawn('git', ['status']);",
      'execFileSync(`codex`, []);',
      "child_process.spawn('claude', []);",
      "execSync('gh auth status');",
      "await execPath('gh', []);",
      "spawnPath('codex', []);",
    ]) {
      for (const file of ['apps/bridge/src/x.ts', 'apps/bridge-mock/src/x.ts', 'apps/desktop/scripts/x.mjs']) {
        expect(await problems(file, code), file + ' ' + code).toEqual([expect.stringContaining('不要用名字執行程式')]);
      }
    }
  });

  test('an absolute path, a path found once, and other apps pass', async () => {
    for (const [file, code] of [
      ['apps/bridge/src/x.ts', 'await capture(gh, args);'],
      ['apps/bridge/src/x.ts', 'spawn(process.execPath, [script]);'],
      ['apps/bridge/src/x.ts', "spawn('/usr/bin/security', ['find-generic-password']);"],
      ['apps/bridge/src/x.ts', 'execFile(`${dir}/codex`, []);'],
      ['apps/bridge/src/x.test.ts', "spawn('git', []);"],
      ['apps/bridge/src/x.ts', "const match = /a/.exec('abc'); db.exec('select 1');"],
      ['apps/api/src/x.ts', "spawn('git', []);"],
    ]) {
      expect(await problems(file, code), file + ' ' + code).toEqual([]);
    }
  });

  test('a task, approval or 幕僚 message leaves the API only through its mask', async () => {
    for (const code of [
      'return toTask(row);',
      'return rows.map(toApproval);',
      'const items = page.map((row) => ({ ...toStaffMessage(row), extra: 1 }));',
      // The wrong mask does not count.
      'await maskApprovals(tx, session, access, rows.map(toTask));',
      'export async function readApproval(tx, session, id) { const row = await readApprovalRow(tx, session, id); return row ? toApproval(row, session.userId) : null; }',
      "import * as orchestration from './orchestration.ts';\nreturn orchestration.toTask(row);",
      'const convert = toStaffMessage;',
    ]) {
      for (const file of ['apps/api/src/x.ts', 'apps/api/src/orchestration.ts', 'apps/api/src/task-timeline.ts']) {
        expect(await problems(file, code), file + ' ' + code).toEqual([expect.stringContaining('送出前要先遮')]);
      }
    }
    expect(await problems('apps/api/src/x.ts', "import { toTask as convert } from './orchestration.ts';"))
      .toEqual([expect.stringContaining('不要改名匯入')]);
  });

  test('inside its mask, a type, an import, and the files that make them pass', async () => {
    for (const [file, code] of [
      ['apps/api/src/x.ts', 'const [view] = await maskTasks(tx, session, o.access, [toTask(row)]);'],
      ['apps/api/src/x.ts', 'return maskApprovals(tx, session, o.access, rows.map((row) => toApproval(row, session.userId)));'],
      ['apps/api/src/x.ts', 'const views = await maskStaffMessages(tx, session, this.o.access, page.map(toStaffMessage));'],
      ['apps/api/src/x.ts', "import { toTask } from './orchestration.ts';\ntype Row = Parameters<typeof toStaffMessage>[0];"],
      ['apps/api/src/x.ts', 'const shape = { toTask: 1 }; other.toTask(1);'],
      ['apps/api/src/x.ts', "import * as orchestration from './orchestration.ts';\nawait maskTasks(tx, session, access, rows.map(orchestration.toTask));"],
      // Where the converters are made, and re-exported.
      ['apps/api/src/orchestration.ts', 'export function toTask(row) { return row; }\nexport const toApproval = (row) => row;'],
      ['apps/api/src/x.ts', "export { toStaffMessage } from './orchestration.ts';"],
      ['apps/api/src/x.test.ts', 'return toTask(row);'],
    ]) {
      expect(await problems(file, code), file + ' ' + code).toEqual([]);
    }
  });

  test('a permission outage read as "no permission" is blocked in the API', async () => {
    for (const code of [
      'const ok = await this.authz.checkTenant(t, u, p).catch(() => false);',
      'const ids = await authz.listReadableKbDocs(t, u).catch(() => []);',
      'const level = await o.authz.useLevel(t, u, a).catch(() => null);',
      "const ok = await this.authz.canJoinPublic(t, u, c).catch((error) => { log('authz down'); return false; });",
      'const level = await this.authz.agentUseLevel(t, a, b).then((l) => l).catch(() => undefined);',
      'async function f() { try { return await this.authz.checkAgentTenant(t, a, p); } catch { return false; } }',
      'async function f() { let ok; try { ok = await authz.canReadKbDoc(t, u, d); } catch { ok = false; } return ok; }',
      // An answer-path function name in another file is not on the list.
      'async function retrieve() { try { return await authz.listReadableKbDocs(t, u); } catch { return []; } }',
      "async function f() { try { return await authz.checkTenant(t, u, p); } catch { throw new ApiError('FORBIDDEN'); } }",
      "async function f() { try { return await authz.canReadKbDoc(t, u, d); } catch { return reply.code(404).send({ error: 'not_found' }); } }",
      "const level = await authz.useLevel(t, u, a).catch(() => 'none');",
      'const decision = await authz.checkTenant(t, u, p).catch(() => ({ allowed: false }));',
      'const ok = await Promise.all(ids.map((id) => authz.canReadKbDoc(t, u, id))).catch(() => []);',
      // A handler that logs and falls through, or rethrows only after a denial path.
      "async function f() { let ok; try { ok = await authz.canReadKbDoc(t, u, d); } catch (error) { log(error); } return ok; }",
      'async function f() { try { return await authz.checkTenant(t, u, p); } catch (error) { if (quiet) return false; throw error; } }',
      'try { ok = await authz.checkTenant(t, u, p); } catch (error) { if (error instanceof TypeError) throw error; ok = false; }',
      'const ok = await authz.checkTenant(t, u, p).then((value) => value, () => false);',
      'const ok = await withSession(db, session, (tx) => access.sync.check(tx, session, p)).catch((e) => { if (e instanceof AuthzUnavailable) return false; throw e; });',
      "try { await this.sync.require(tx, session, 'manage_team_agents'); } catch { return null; }",
      'const found = await access.confirmedLevelOf(tx, session, id).catch(() => null);',
      'try { return await this.levelOf(tx, session, id); } catch { return null; }',
      // A named handler is not read; allSettled lets an outage be skipped.
      'const ok = await authz.checkTenant(t, u, p).catch(denyAll);',
      'const results = await Promise.allSettled(ids.map((id) => authz.canReadKbDoc(t, u, id)));',
      'const ok = await access.sync.check(tx, session, p).catch((e) => e instanceof AuthzUnavailable ? false : Promise.reject(e));',
      'try { return await authz.checkTenant(t, u, p); } catch (e) { return e instanceof AuthzUnavailable ? false : true; }',
      "const ok = await authz.checkTenant(t, u, p).catch(() => ({ allowed: false, reason: 'authz_unavailable' }));",
      "try { return await authz.checkTenant(t, u, p); } catch { throw new ApiError('FORBIDDEN', 'permission service unavailable'); }",
      'const ok = await authz.checkTenant(t, u, p).catch((e) => (log(503), null));',
      'const holds = await this.sync.agentHolds(tx, t, a, p).catch(() => false);',
      'const uses = await this.sync.agentUses(tx, t, a, b).catch(() => false);',
      'const matches = await this.sync.positionMatches(tx, t, a, tier).catch(() => false);',
      'try { await Promise.all(ids.map(async (id) => { seen.push(await authz.canReadKbDoc(t, u, id)); })); } catch { seen = []; }',
    ]) {
      expect(await problems('apps/api/src/x.ts', code), code).toEqual([expect.stringContaining('權限服務故障不是「沒權限」')]);
    }
    expect(await problems('apps/api/src/kb-answer.ts', 'async function audience() { try { return await authz.listReadableKbDocs(t, u); } catch { return []; } }'))
      .toEqual([expect.stringContaining('權限服務故障不是「沒權限」')]);
    expect(await problems('apps/api/src/kb-answer.ts', 'class K { async retrieve() { try { r = await this.authz.checkTenant(t, u, p); } catch { return []; } } }'))
      .toEqual([expect.stringContaining('權限服務故障不是「沒權限」')]);
  });

  test('a rethrown outage, a 503, other calls, the listed answer paths and tests pass', async () => {
    for (const [file, code] of [
      ['apps/api/src/x.ts', 'try { ok = await authz.checkTenant(t, u, p); } catch (error) { if (error instanceof AuthzUnavailable) throw error; return false; }'],
      ['apps/api/src/x.ts', "try { ok = await authz.checkTenant(t, u, p); } catch { return reply.code(503).send({ error: 'authz_unavailable' }); }"],
      ['apps/api/src/x.ts', "await this.authz.useLevel(t, u, a).catch((error) => { throw new HttpError(503, 'authz', error); });"],
      ['apps/api/src/x.ts', 'try { ok = await authz.checkTenant(t, u, p); } catch (error) { log(error); throw error; }'],
      ['apps/api/src/x.ts', "const ok = await authz.checkTenant(t, u, p).catch(() => { throw new ApiError('UNAVAILABLE'); });"],
      ['apps/api/src/x.ts', 'try { ok = await authz.checkTenant(t, u, p); } catch (error) { if (error instanceof AuthzUnavailable) { throw error; } ok = false; }'],
      ['apps/api/src/x.ts', 'try { ok = await authz.checkTenant(t, u, p); } catch { throw new AuthzUnavailable(); }'],
      // check and require on something that is not AuthzSync are other work.
      ['apps/api/src/x.ts', 'const ok = await schema.check(body).catch(() => false);'],
      ['apps/api/src/x.ts', 'const ok = await Promise.allSettled(files.map((file) => upload(file)));'],
      // Writes and other work: their failures are logged and retried, not read as a permission.
      ['apps/api/src/x.ts', "await this.reconcile(t).catch(() => { log('reconcile failed'); });"],
      ['apps/api/src/x.ts', 'const body = await request.clone().json().catch(() => null);'],
      ['apps/api/src/x.ts', 'try { await authz.syncTenantTiers(t, rows); } catch { return null; }'],
      ['apps/api/src/extractors.ts', 'export class E { async extract() { try { r = await this.authz.listReadableKbDocs(t, u); } catch { return null; } } }'],
      ['apps/api/src/kb-answer.ts', 'class K { async stillReadable() { try { r = await this.authz.listReadableKbDocs(t, u); } catch { return []; } } }'],
      ['apps/api/src/x.test.ts', 'const ok = await authz.checkTenant(t, u, p).catch(() => false);'],
    ]) {
      expect(await problems(file, code), file + ' ' + code).toEqual([]);
    }
  });

  test('a second connection or a wait inside a transaction is blocked in the API', async () => {
    for (const [code, message] of [
      ['await withSession(db, session, async (tx) => { await withSystemTenant(db, session.tenantId, (other) => read(other)); });', '第二條連線'],
      ['return withSystemTenant(this.db, t, async (tx) => { const rows = await this.db.transaction().execute(read); });', '第二條連線'],
      ['await withSessionReadOnly(db, s, async (tx) => { const client = await pool.connect(); });', '第二條連線'],
      ['await withSession(db, s, async (tx) => { await this.withSession(db, s, read); });', '第二條連線'],
      ['await withSession(db, s, async (tx) => { while (!done) await sleep(500); });', '交易裡不要等待'],
      ['await withSession(db, s, async (tx) => { await new Promise((resolve) => setTimeout(resolve, 100)); });', '交易裡不要等待'],
      ['await withSystemTenant(db, t, async (tx) => { await sql`select pg_sleep(1)`.execute(tx); });', '交易裡不要等待'],
      ['await withKb(db, s, async (tx) => { await withSystemTenant(db, t, read); });', '第二條連線'],
      ['await withKbSync(db, t, async (tx) => { await sleep(100); });', '交易裡不要等待'],
      ['await o.run(session, async (tx) => { await withKb(db, session, read); });', '第二條連線'],
      ['await withSession(db, s, async (tx) => { await this.run(s, read); });', '第二條連線'],
      ['await db.transaction().execute(async (tx) => { await delay(50); });', '交易裡不要等待'],
      ['return c.json(await run(session, async (tx) => { await withSystemTenant(db, t, read); }));', '第二條連線'],
      ['await asRecipient(session, async (tx) => { await sleep(100); });', '交易裡不要等待'],
      ['await withSession(db, s, async (tx) => { await run(s, read); });', '第二條連線'],
      ['await withSession(db, s, async (tx) => { const client = await this.pool.connect(); });', '第二條連線'],
      ['await withSession(db, s, () => sleep(100));', '交易裡不要等待'],
      ['await o.run(s, (tx) => withKb(db, s, read));', '第二條連線'],
    ]) {
      expect(await problems('apps/api/src/x.ts', code), code).toEqual([expect.stringContaining(message)]);
    }
  });

  test('one transaction after another, the same tx passed down, and tests pass', async () => {
    for (const [file, code] of [
      ['apps/api/src/x.ts', 'const a = await withSession(db, s, (tx) => read(tx));\nawait sleep(100);\nawait withSystemTenant(db, t, (tx) => write(tx, a));'],
      ['apps/api/src/x.ts', 'await withSession(db, s, async (tx) => { await insertTask(tx, s, input); await this.audit.log(tx, event); });'],
      ['apps/api/src/x.ts', 'export function withSession(db, s, operation) { return db.transaction().execute((tx) => operation(tx)); }'],
      ['apps/api/src/x.ts', 'await withSession(db, s, async (tx) => { await socket.connect(); });'],
      ['apps/api/test/x.integration.ts', 'await withSession(db, s, async () => { await withSystemTenant(db, t, read); await sleep(10); });'],
    ]) {
      expect(await problems(file, code), file + ' ' + code).toEqual([]);
    }
  });

  // [code, the suggested fix or null]: each is blocked in the API and the Bridge.
  const cutToCap = [
      ['declare const text: string;\nexport const a = text.slice(0, 20000);', 'cutText(text, 20000)'],
      ["declare const name: string | undefined;\nexport const a = (name ?? '').slice(0, 500);", "cutText(name ?? '', 500)"],
      ['declare const text: string;\nexport const a = text.substring(0, 200);', 'cutText(text, 200)'],
      ['declare const problem: Error;\nexport const a = problem.message.slice(0, 300);', 'cutText(problem.message, 300)'],
      ['declare const text: string;\nconst githubMaxChars = 60000;\nexport const a = text.slice(0, githubMaxChars);', 'cutText(text, githubMaxChars)'],
      ["export const clip = (text: string, max: number) => text.slice(0, max - 1) + '…';", 'cutText(text, max - 1)'],
      ["declare const lines: string[];\nexport const a = ('結果：' + lines.join('、')).slice(0, 8000);", "cutText('結果：' + lines.join('、'), 8000)"],
      ["declare const text: string;\ndeclare const prefix: string;\nexport const a = text.slice(0, 8000 - prefix.length);", 'cutText(text, 8000 - prefix.length)'],
      ["declare const text: string;\ndeclare const n: number;\nexport const a = text.slice(0, Math.min(n, 500));", 'cutText(text, Math.min(n, 500))'],
      // May be undefined: blocked, but the author picks what an absent text becomes.
      ["declare const stderr: string | undefined;\nexport const a = stderr?.split('\\n')[0]?.slice(0, 200);", null],
  ];
  test.each(cutToCap.map(([code, fix]) => [fix ?? 'no suggestion: the text may be undefined', code, fix]))(
    'a string cut to a length cap is blocked in the API and the Bridge: %s', async (_, code, fix) => {
      for (const file of ['apps/api/src/x.ts', 'apps/bridge/src/x.ts']) {
        const messages = await typedMessages(file, code);
        expect(messages.map((m) => m.message), file + ' ' + code).toEqual([expect.stringContaining('最後才用 @brain-ripple/contracts/text 的 cutText')]);
        const suggestion = messages[0]?.suggestions?.[0]?.fix.text ?? null;
        expect(suggestion, file + ' ' + code).toBe(fix);
      }
    }, typedTimeout);

  test.each([
      ['apps/api/src/x.ts', 'declare const rows: { id: string }[];\ndeclare const limit: number;\nexport const a = [rows.slice(0, 200), rows.slice(0, limit)];'],
      ['apps/bridge/src/x.ts', "declare const chars: string[];\nconst leadMaxChars = 80;\nexport const a = chars.slice(0, leadMaxChars - 1).join('');"],
      ['apps/api/src/x.ts', "declare const digest: string;\nexport const a = 'lk_' + digest.slice(0, 32);"],
      ['apps/api/src/x.ts', "declare const path: string;\ndeclare const end: number;\nexport const a = [path.slice(0, path.indexOf('/')), path.slice(0, end), path.slice(0, -1)];"],
      ['apps/api/src/x.ts', "declare const escapeIndex: number;\ndeclare const text: string;\nexport const a = text.slice(0, escapeIndex);"],
      // cutText is a call, not a .slice: passes (the import does not resolve in the temporary project; it need not).
      ['apps/bridge/src/x.ts', "import { cutText } from '@brain-ripple/contracts/text';\ndeclare const text: string;\nexport const a = cutText(text, 20000);"],
      ['apps/api/src/x.test.ts', 'declare const text: string;\nexport const a = text.slice(0, 20000);'],
      ['apps/web/src/x.ts', 'declare const text: string;\nexport const a = text.slice(0, 20000);'],
  ])('arrays, short cuts, cuts at a found position, cutText itself, tests and the web app pass (%#: %s)', async (file, code) => {
    expect((await typedMessages(file, code)).map((m) => m.message), file + ' ' + code).toEqual([]);
  }, typedTimeout);

  test('without types a cut to a cap is reported as undecided, not passed', async () => {
    for (const code of ['declare const text: string;\nexport const a = text.slice(0, 20000);',
      'declare const rows: number[];\nexport const a = rows.slice(0, 200);']) {
      expect(await problems('apps/bridge/src/x.ts', code)).toEqual([expect.stringContaining('br/cut-text 沒有型別資訊')]);
    }
    expect(await problems('apps/api/src/x.ts', "declare const path: string;\nexport const a = path.slice(0, path.indexOf('/'));")).toEqual([]);
  });

  test('in the Bridge only exec.ts reaches child_process, however it is loaded', async () => {
    for (const code of [
      "import { execFile } from 'node:child_process';\nconst run = promisify(execFile);\nexport const ghTools = (bin = 'gh') => run(bin, []);",
      "import { spawn as start } from 'child_process';",
      "import * as cp from 'node:child_process';",
      "const cp = require('node:child_process');",
      "const cp = await import('node:child_process');",
    ]) {
      expect(await problems('apps/bridge/src/x.ts', code), code).toEqual(expect.arrayContaining([expect.stringContaining('只有 apps/bridge/src/exec.ts 可以用 child_process')]));
    }
    expect(await problems('apps/bridge/src/exec.ts', "import { execFile, spawn } from 'node:child_process';")).toEqual([]);
    expect(await problems('apps/bridge/src/x.ts', "import { execPath, finder } from './exec.ts';\nconst gh = finder('gh');\nawait execPath(await gh(), []);")).toEqual([]);
  });

  test('only claude-process.ts starts the Claude Code of a task, however the SDK is loaded', async () => {
    for (const file of ['apps/bridge/src/x.ts', 'apps/bridge/src/claude.ts', 'apps/bridge/src/exec.ts']) {
      for (const code of [
        "import { query } from '@anthropic-ai/claude-agent-sdk';",
        "import { startup as warm } from '@anthropic-ai/claude-agent-sdk';",
        "import { prewarm } from '@anthropic-ai/claude-agent-sdk';",
        "import * as sdk from '@anthropic-ai/claude-agent-sdk';",
        "export { query } from '@anthropic-ai/claude-agent-sdk';",
        "const sdk = require('@anthropic-ai/claude-agent-sdk');",
        "const { query } = await import('@anthropic-ai/claude-agent-sdk');",
      ]) {
        expect(await problems(file, code), file + ': ' + code)
          .toEqual(expect.arrayContaining([expect.stringContaining('只有 apps/bridge/src/claude-process.ts 可以匯入 query、startup、prewarm')]));
      }
    }
    for (const file of ['apps/bridge/src/claude-process.ts', 'apps/bridge/src/staff-plan.ts']) {
      expect(await problems(file, "import { query } from '@anthropic-ai/claude-agent-sdk';")).toEqual([]);
      expect(await problems(file, "import { spawn } from 'node:child_process';")).toEqual([expect.stringContaining('只有 apps/bridge/src/exec.ts 可以用 child_process')]);
    }
    expect(await problems('apps/bridge/src/x.ts', "import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';\nimport type { Options } from '@anthropic-ai/claude-agent-sdk';")).toEqual([]);
  });
});


describe('rule 6: Agent answer details stay with the reader', () => {
  const details = '只有能用那個 Agent 的人看得到';
  const source = "import { channelMessageSource } from './chat.ts';\n";
  const blocked = [
    ['s.body next to the fragment', source + 'export const q = sql`select m.body, s.body from ${channelMessageSource} where m.id = ${id}`;'],
    ['a column list made in this file', source + 'const columns = sql`m.id, m.body, s.body as agent_summary_body`;\nexport const q = sql`select ${columns} from ${channelMessageSource}`;'],
    ['messageColumns imported from chat.ts', "import { channelMessageSource, messageColumns } from './chat.ts';\nexport const q = sql`select ${messageColumns} from ${channelMessageSource}`;"],
    ['select *', source + 'export const q = sql`select * from ${channelMessageSource} where m.id = ${id}`;'],
    ['select *, more', source + 'export const q = sql`select *, m.seq from ${channelMessageSource}`;'],
    ['s.*', source + 'export const q = sql`select m.id, s.* from ${channelMessageSource}`;'],
    ['the whole row as a value', source + 'export const q = sql`select m.id, to_jsonb(s) as extra from ${channelMessageSource}`;'],
    ['the join written out, another alias', 'export const q = sql`select m.id, d.body from messages m join agent_summary_details d on d.message_id = m.id`;'],
    ['the table without an alias', 'export const q = sql`select agent_summary_details.body from agent_summary_details where message_id = ${id}`;'],
    ['the table without an alias, then on', 'export const q = sql`select m.id, agent_summary_details.body from messages m left join agent_summary_details on agent_summary_details.message_id = m.id`;'],
    ['a column part the rule cannot read', source + 'export const read = (cols) => sql`select ${cols} from ${channelMessageSource}`;'],
    ['one side of a condition', source + 'export const q = sql`select m.body ${wide ? sql`, s.body` : sql``} from ${channelMessageSource}`;'],
    // Reported once, on the outer query.
    ['a subquery written inside the query', source + 'export const q = sql`select t.x from (${sql`select s.body as x from ${channelMessageSource}`}) t`;'],
    ['through a namespace import', "import * as chat from './chat.ts';\nexport const q = sql`select s.body from ${chat.channelMessageSource}`;"],
    ['an allow line two lines up', source + '// br-allow-summary-details: 只給讀的人自己看\n\nexport const q = sql`select s.body from ${channelMessageSource}`;'],
    ['a column added to the table later', source + 'export const q = sql`select s.notes from ${channelMessageSource}`;'],
    ['the S6p-70 context query', source + 'const columns = sql`m.id, m.channel_id, m.topic, m.author_id, m.body,\n  coalesce(s.agent_id, m.via_agent_id) as via_agent_id, s.body as agent_summary_body`;\n'
      + 'export const q = sql`select * from (select ${columns}, m.seq from ${channelMessageSource}\n  where m.tenant_id = ${t} and m.channel_id = ${c} and m.deleted_at is null\n  ${topic ? sql`and m.topic = ${topic}` : sql``} order by m.seq desc limit 20) recent order by seq`;'],
    ['body without its table', 'export const q = sql`select body from agent_summary_details where message_id = ${id}`;'],
    ['body without its table, the table aliased', 'export const q = sql`select body, agent_id from agent_summary_details d where d.message_id = ${id}`;'],
    ['body inside a function', 'export const q = sql`select br_message_text(body) from agent_summary_details d where d.message_id = ${id}`;'],
    ['body in a subquery in the select list', 'export const q = sql`select m.id, (select body from agent_summary_details x where x.message_id = m.id) as detail from messages m`;'],
    ['body in a CTE', 'export const q = sql`with d as (select message_id, body from agent_summary_details) select m.id, d.body from messages m join d on d.message_id = m.id`;'],
    ['body in a lateral join', 'export const q = sql`select m.id, d.body from messages m left join lateral (select body from agent_summary_details where message_id = m.id) d on true`;'],
    ['body after join … using', 'export const q = sql`select m.id, body from messages m join agent_summary_details using (tenant_id, message_id)`;'],
    ['body on its own line', 'export const q = sql`select\n  body\nfrom\n  agent_summary_details`;'],
    ['body only in where', source + 'export const q = sql`select m.id from ${channelMessageSource} where s.body like ${p}`;'],
    ['a quoted column', source + 'export const q = sql`select s."body" from ${channelMessageSource}`;'],
    ['upper case', 'export const q = sql`SELECT S.BODY FROM AGENT_SUMMARY_DETAILS S`;'],
    ['the whole row through row_to_json', source + 'export const q = sql`select row_to_json(s) from ${channelMessageSource}`;'],
    ['a typed tag', source + 'export const q = sql<{ b: string }>`select s.body as b from ${channelMessageSource}`;'],
    ['a column list in a let', source + 'let cols = sql`s.body`;\nexport const q = sql`select ${cols} from ${channelMessageSource}`;'],
    ['the fragment imported under another name', "import { channelMessageSource as messageSource } from './chat.ts';\nexport const q = sql`select s.body from ${messageSource}`;"],
    ['a comma join', 'export const q = sql`select s.body from messages m, agent_summary_details s where s.message_id = m.id`;'],
    ['the table with its schema', 'export const q = sql`select s.body from public.agent_summary_details s where s.message_id = ${id}`;'],
    ['the table name in quotes', 'export const q = sql`select s.body from "agent_summary_details" s`;'],
    ['a quoted alias', 'export const q = sql`select "d".body from agent_summary_details "d" where "d".message_id = ${id}`;'],
    ['a quoted alias, body unquoted after it', 'export const q = sql`select d.body from agent_summary_details "d"`;'],
    ['a query inside sql.join', 'export const q = sql`select 1 ${sql.join([sql`union all select s.body from agent_summary_details s`])}`;'],
    ['a query behind &&', 'export const q = sql`select 1 ${flag && sql`union all select s.body from agent_summary_details s`}`;'],
    ['a column part behind &&', source + 'export const q = sql`select m.id ${wide && sql`, s.body`} from ${channelMessageSource}`;'],
    ['a query handed to a helper', 'const part = sql`select s.body from agent_summary_details s`;\nexport const q = run(part);'],
    ['from only', 'export const q = sql`select s.body from only agent_summary_details s`;'],
    ['select * over a join after a subquery', 'export const q = sql`select * from (select id from messages) m join agent_summary_details s on s.message_id = m.id`;'],
    ['update … returning *', 'export const q = sql`update agent_summary_details set task_id = ${t} where message_id = ${id} returning *`;'],
    ['delete … returning body', 'export const q = sql`delete from agent_summary_details where message_id = ${id} returning body`;'],
    ['insert … returning body', 'export const q = sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body) values (${a}, ${b}, ${c}, ${d}) returning body`;'],
    ['an insert that also reads the table', 'export const q = sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body) select tenant_id, ${m}, agent_id, body from agent_summary_details where message_id = ${id}`;'],
    ['a way the rule does not know', 'export const q = sql`select to_jsonb(agent_summary_details) from agent_summary_details where message_id = ${id}`;'],
    ['the table name before body, the from part unknown', 'export const q = sql`select agent_summary_details.body from ${source()}`;'],
    ['the table as a value in a select list', 'export const q = sql`select m.id, agent_summary_details from messages m join agent_summary_details on agent_summary_details.message_id = m.id`;'],
    ['a query builder', "export const q = db.selectFrom('agent_summary_details').selectAll();"],
    ['a string query', 'export const q = pool.query(`select body from agent_summary_details where message_id = $1`, [id]);'],
    ['messageColumns over a source handed in', "import { channelMessageSource, messageColumns } from './chat.ts';\nexport const f = (from) => sql`select ${messageColumns} from ${from} where m.id = ${1}`;"],
    ['a source picked by ?:', source + 'const from = wide ? channelMessageSource : sql`messages m`;\nexport const q = sql`select s.body from ${from}`;'],
    ['a source of this file picked by ?:', 'const from = wide ? sql`messages m left join agent_summary_details s on s.message_id = m.id` : sql`messages m`;\nexport const q = sql`select s.body from ${from}`;'],
    ['a source in an object property', 'const parts = { from: sql`messages m left join agent_summary_details s on s.message_id = m.id` };\nexport const q = sql`select s.body from ${parts.from}`;'],
    ['a const that holds the imported source', source + 'const from = channelMessageSource;\nexport const q = sql`select s.body from ${from}`;'],
    ['the source cast with as', source + 'export const q = sql`select s.body from ${channelMessageSource as Source}`;'],
    ['the source with !', source + 'export const q = sql`select s.body from ${channelMessageSource!}`;'],
    ['the source inside sql.join', source + 'export const q = sql`select s.body from ${sql.join([channelMessageSource])}`;'],
    ['body over a source from a call', 'export const q = sql`select s.body from ${source()} where m.id = ${id}`;'],
    ['a star after the table name', 'export const q = sql`select s.agent_id from agent_summary_details* s`;'],
    ['an alias declared in quotes', 'export const q = sql`select s.body from agent_summary_details as "s"`;'],
    // Each way of reaching the table on its own, with no body in sight for the check above to catch.
    ['select * over the source cast with as', source + 'export const q = sql`select * from ${channelMessageSource as Source} where m.id = ${id}`;'],
    ['select * over a const that holds the imported source', source + 'const from = channelMessageSource;\nexport const q = sql`select * from ${from}`;'],
    ['select * over the fragment imported under another name', "import { channelMessageSource as messageSource } from './chat.ts';\nexport const q = sql`select * from ${messageSource}`;"],
    ['the whole query in parentheses', "import { messageColumns } from './chat.ts';\nexport const f = (from) => sql`(select ${messageColumns} from ${from})`;"],
    ['body in a scalar subquery only', 'export const f = (from) => sql`select (select s.body from ${from} limit 1) as b`;'],
    ['body in insert … (select …)', 'export const f = (from) => sql`insert into audit_notes (note) (select s.body from ${from})`;'],
    ['body in exists (… where s.body …)', 'export const f = (from) => sql`select exists(select 1 from ${from} where s.body <> ${1}) as hit`;'],
    ['messageColumns imported under another name', "import { messageColumns as mc } from './chat.ts';\nexport const f = (from) => sql`select ${mc} from ${from}`;"],
    ['messageColumns in parentheses over messages alone', "import { messageColumns } from './chat.ts';\nexport const q = sql`(select ${messageColumns} from messages m)`;"],
    ['body with a fragment the rule cannot read in the from list', 'export const f = (extraJoin) => sql`select m.body from messages m ${extraJoin} where m.id = ${1}`;'],
    ['messageColumns over messages alone', "import { messageColumns } from './chat.ts';\nexport const q = sql`select ${messageColumns} from messages m`;"],
    ['body over a source from a call joined in parentheses', 'export const q = sql`select m.body from messages m join (${source()}) x on true`;'],
    ['messageColumns, then a from list from a call', "import { messageColumns } from './chat.ts';\nexport const q = sql`select ${messageColumns} ${tail()}`;"],
    ['s.body, then a from list handed in', 'export const f = (tail) => sql`select s.body ${tail}`;'],
    ['s.body, then a from list from a function of this file that joins the table by its keys',
      'const tail = (id) => sql`from messages m left join agent_summary_details s on s.message_id = m.id where m.id = ${id}`;\n'
      + 'export const q = sql`select s.body ${tail(1)}`;'],
    ['a select list from a call over the registered source', source + 'export const q = sql`${head()} from ${channelMessageSource} where m.id = ${1}`;'],
  ];
  for (const [name, code] of blocked) {
    test('blocked: ' + name, async () => {
      expect(await problems('apps/api/src/x.ts', code)).toEqual([expect.stringContaining(details)]);
    });
  }

  test('blocked: an allow line without a reason', async () => {
    for (const comment of ['// br-allow-summary-details:', '// br-allow-summary-details:   ', '/* br-allow-summary-details: ok */']) {
      expect(await problems('apps/api/src/x.ts', source + comment + '\nexport const q = sql`select s.body from ${channelMessageSource}`;'), comment)
        .toEqual([expect.stringContaining('後面要寫理由')]);
    }
  });

  const passed = [
    ['the general line and who wrote it', source + 'export const q = sql`select m.id, m.body, coalesce(s.agent_id, m.via_agent_id) as via_agent_id from ${channelMessageSource} where m.id = ${id}`;'],
    ['the same through a column list', source + 'const columns = sql`m.id, m.body, coalesce(s.agent_id, m.via_agent_id) as via_agent_id, null::text as agent_summary_body`;\n'
      + 'export const q = sql`select * from (select ${columns}, m.seq from ${channelMessageSource} where m.channel_id = ${c}\n  ${topic ? sql`and m.topic = ${topic}` : sql``} order by m.seq desc limit 20) recent order by seq`;'],
    ['messages alone', 'export const q = sql`select m.id, m.body, m.via_agent_id, null::text as agent_summary_body from messages m where m.id = any(${ids}::text[])`;'],
    ['an allow line with its reason', source + '// br-allow-summary-details: 回給這位讀者自己，經 agents.redact\nexport const q = sql`select s.body from ${channelMessageSource}`;'],
    ['writing a detail', 'export const q = sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body, task_id) values (${t}, ${m}, ${a}, ${b}, ${k})`;'],
    ['counting', source + 'export const q = sql`select count(*) from ${channelMessageSource} where m.channel_id = ${c}`;'],
    ['a column list alone', 'export const messageColumns = sql`m.id, s.body as agent_summary_body`;'],
    ['keys and m.body', source + 'export const q = sql`select m.body, m.id, s.agent_id, s.task_id from ${channelMessageSource} where m.id = ${id}`;'],
    ['exists by key', 'export const q = sql`select m.id from messages m where exists (select 1 from agent_summary_details s where s.message_id = m.id)`;'],
    ['the table name for its key columns', 'export const q = sql`select agent_summary_details.agent_id from agent_summary_details where agent_summary_details.message_id = ${id}`;'],
    ['writing a detail, nothing on conflict', 'export const q = sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body, task_id) values (${t}, ${m}, ${a}, ${b}, ${k}) on conflict do nothing`;'],
    ['select * over a subquery that takes keys only', source + 'export const q = sql`select * from (select m.id, s.agent_id from ${channelMessageSource}) r`;'],
    ['an allow line over a string query', "// br-allow-summary-details: 只給讀的人自己看，經 agents.redact\nexport const q = db.selectFrom('agent_summary_details').selectAll();"],
    ['m.* next to the table', 'export const q = sql`select m.*, s.agent_id from messages m join agent_summary_details s on s.message_id = m.id`;'],
    ['select * over another table, then a union that takes keys', 'export const q = sql`select * from messages m where m.id = ${id} union all select s.message_id from agent_summary_details s`;'],
    ['a body column of another table, written with its table', 'export const q = sql`select m.body from messages m where m.id = ${id}`;'],
    ['m.body with a parameter in a join condition', 'export const q = sql`select m.body from messages m join channel_members c on c.channel_id = m.channel_id and c.user_id = ${userId}`;'],
    ['m.body over a subquery with a parameter', 'export const q = sql`select m.body from (select * from messages where channel_id = ${id}) m`;'],
    ['m.body with an in list parameter in a join condition', 'export const q = sql`select m.body from messages m join channels c on c.id = m.channel_id and c.kind in (${kinds})`;'],
    ['m.body with a lateral join and parameters', 'export const q = sql`select m.body from messages m left join lateral (select 1 from reads r where r.message_id = m.id and r.at > ${since} and r.user_id = any(${ids})) x on true`;'],
    ['a fragment used twice', 'const from = sql`agent_tasks t join handoffs h on h.id = t.handoff_id`;\nexport const q = sql`with below as (select t.id from ${from}) select t.id, h.body from ${from} join below on below.id = t.id`;'],
    ['a column list with its own subquery, defined alone', 'export const columns = sql`m.id, s.body as agent_summary_body, (select count(*) from message_mentions mm where mm.message_id = m.id) as n`;'],
    ['no body, then a from list from a call', 'export const q = sql`select m.id ${tail()}`;'],
    ['a column list with a part handed in, defined alone', "import { messageColumns } from './chat.ts';\nexport const columns = sql`${messageColumns}, ${more()}`;"],
    ['updating with a parameter from the table by its keys', 'export const q = sql`update agent_tasks t set note = ${note} from agent_summary_details s where s.message_id = t.message_id`;'],
    ['no body over a source from a call','export const q = sql`select m.id, m.topic from ${source()} where m.id = ${id}`;'],
  ];
  for (const [name, code] of passed) {
    test('passes: ' + name, async () => {
      expect(await problems('apps/api/src/x.ts', code)).toEqual([]);
    });
  }

  test('passes: tests and other apps', async () => {
    const code = source + 'export const q = sql`select s.body from ${channelMessageSource}`;';
    for (const file of ['apps/api/src/x.test.ts', 'apps/api/test/x.integration.ts', 'apps/bridge/src/x.ts']) expect(await problems(file, code), file).toEqual([]);
  });

  test('the fragments the rule knows by name are the ones in chat.ts', async () => {
    const { readFile } = await import('node:fs/promises');
    const chat = await readFile(new URL('../apps/api/src/chat.ts', import.meta.url), 'utf8');
    const fragment = (name) => (chat.match(new RegExp('const ' + name + ' = sql`([^`]*)`'))?.[1] ?? '').replace(/\s+/g, ' ').trim();
    expect(fragment('channelMessageSource')).toBe(summaryFragments.channelMessageSource);
    expect(fragment('messageColumns')).toContain(summaryFragments.messageColumns);
  });

  test('the real orchestration.ts is blocked again if the Agent context reads the details', async () => {
    const { readFile } = await import('node:fs/promises');
    const root = fileURLToPath(new URL('..', import.meta.url));
    const real = await readFile(root + 'apps/api/src/orchestration.ts', 'utf8');
    const rule6 = async (code) => (await eslint.lintText(code, { filePath: 'apps/api/src/orchestration.ts' }))[0].messages
      .filter((message) => message.ruleId === 'br/summary-details').map((message) => message.message);
    expect(await rule6(real)).toEqual([]);
    const reverted = real.replace('via_agent_id, null::text as agent_summary_body`', 'via_agent_id, s.body as agent_summary_body`');
    expect(reverted).not.toBe(real);
    // Both context queries that read the column list (by message ids, and a channel's latest).
    expect(await rule6(reverted)).toEqual([expect.stringContaining(details), expect.stringContaining(details)]);
  }, typedTimeout);
});

describe('rule 7: work given words of a local run is decided on with both local marks', () => {
  const filesOnly = 'localTouchedRefusal 只看 local_touched';
  const markOnly = '只看 local_touched 決定';
  const columnOnly = '用字串欄位名 local_touched 篩選';
  // A snippet that does not parse shows up here too, so a passing case cannot pass unread.
  const marks = async (file, code) => (await eslint.lintText(code, { filePath: file }))[0].messages
    .filter((message) => message.ruleId === 'br/local-marks' || message.fatal).map((message) => message.message);
  // [name, code, how many reports, which message]
  const blocked = [
    ['the files-only refusal asked for a channel', "if (localTouchedRefusal(task, { kind: 'channel' })) return { outcome: 'denied' };", 1, filesOnly],
    ['the files-only refusal kept as a yes or no', "const local = localTouchedRefusal(task, { kind: 'channel' }) !== null;", 1, filesOnly],
    ['the files-only refusal imported', "import { localTouchedRefusal } from './local-scope.ts';", 1, filesOnly],
    ['the files-only refusal imported under another name', "import { localTouchedRefusal as refuse } from './local-scope.ts';", 1, filesOnly],
    ['the files-only refusal through a namespace import', "import * as scope from './local-scope.ts';\nif (scope.localTouchedRefusal(task, target)) return;", 1, filesOnly],
    ['the files-only refusal by a written name', "import * as scope from './local-scope.ts';\nconst refused = scope['localTouchedRefusal'](task, target);", 1, filesOnly],
    ['an early return on local_touched after reading the marks again',
      'const marks = (await read(tx, task.id)).rows.at(0);\nObject.assign(task, marks);\nif (task.local_touched) return undefined;', 1, markOnly],
    ['a refusal on local_touched and another mark', "if (task.local_touched || task.limited_touched) throw new Refused('local_only');", 1, markOnly],
    ['local_touched written as a string key', "if (task['local_touched']) return null;", 1, markOnly],
    ['local_touched kept in a name, then a ?: decides',
      'const local = task.local_touched ?? false;\nconst speech = channelId && !local ? await approved(channelId, body) : null;', 1, markOnly],
    ['local_touched taken out of the task, then an if posts', 'const { local_touched: used } = task;\nif (!used) await post(channelId, body);', 1, markOnly],
    ['local_touched taken out with a default', 'const { local_touched = false } = task;\nwhile (!local_touched) await post(channelId, body);', 1, markOnly],
    ['a name for a name', 'const local = task.local_touched;\nconst quiet = local;\nif (quiet) return;', 1, markOnly],
    ['a predicate', 'const ownOnly = (task) => task.local_touched === true;', 1, markOnly],
    ['a returned answer', "export function asks(task) { return !task.local_touched && task.origin === 'person'; }", 1, markOnly],
    ['local_touched handed to a call', 'await askOthers(task.local_touched, body);', 1, markOnly],
    ['an optional read in a ?: test', "const role = task?.local_touched ? undefined : 'ask';", 1, markOnly],
    ['an if that posts, next to one that records the mark',
      'async function mark(row) { row.local_touched = true; }\nif (task.local_touched) await post(channelId, body);', 1, markOnly],
    ['an early return on one object in a function that marks another',
      'function markChild(task, child) { if (task.local_touched) return; child.local_touched = true; }', 1, markOnly],
    ['an early return with a value in a function that marks the same object',
      'function markRow(row) { if (row.local_touched) return false; row.local_touched = true; return true; }', 1, markOnly],
    ['an if that records the mark and also posts',
      'async function mark(row) { row.local_touched = true; }\nif (input.local_touched) { await mark(row); await post(channelId, body); }', 1, markOnly],
    ['a short circuit on its own line', 'task.local_touched || await post(channelId, body);', 1, markOnly],
    ['a negated short circuit on its own line', '!task.local_touched && await post(channelId, body);', 1, markOnly],
    ['an && short circuit on its own line', 'task.local_touched && await post(channelId, body);', 1, markOnly],
    ['a switch on the mark', 'switch (task.local_touched) {\n  case false: await post(channelId, body); break;\n  default: return;\n}', 1, markOnly],
    ['a case on the mark', 'switch (true) {\n  case task.local_touched: return;\n  default: await post(channelId, body);\n}', 1, markOnly],
    ['the mark put in a name declared before', 'let local;\nlocal = task.local_touched;\nif (!local) await post(channelId, body);', 1, markOnly],
    ['the mark or-assigned to a name', 'let local = false;\nlocal ||= task.local_touched;\nif (!local) await post(channelId, body);', 1, markOnly],
    ['the mark put in a field of another name', 'state.quiet = task.local_touched;\nif (!state.quiet) await post(channelId, body);', 1, markOnly],
    ['the mark kept in a let name', 'let local = task.local_touched ?? false;\nif (!local || task.local_notes_read) return;', 1, markOnly],
    ['the mark put in an array', 'const [local] = [task.local_touched];\nif (!local) await post(channelId, body);', 1, markOnly],
    ['local_touched written as a template key', 'if (!task[`local_touched`]) await post(channelId, body);', 1, markOnly],
    ['local_touched next to local_notes_read of another object', 'if (task.local_touched || other.local_notes_read) return;', 1, markOnly],
    ['the two marks taken out of two objects',
      'const { local_touched } = task;\nconst { local_notes_read } = other;\nif (local_touched || local_notes_read) return;', 1, markOnly],
    ['local_notes_read left out on purpose', "if (task.local_touched && !task.local_notes_read) throw new Refused('local_only');", 1, markOnly],
    ['both marks needed at once', 'if (task.local_touched && task.local_notes_read) return;', 1, markOnly],
    ['local_touched compared with false', 'if (task.local_touched === false || task.local_notes_read === false) await post(channelId, body);', 1, markOnly],
    ['a name four names away', 'const a = task.local_touched;\nconst b = a;\nconst c = b;\nconst d = c;\nif (d || task.local_notes_read) return;', 1, markOnly],
    ['an exported name', 'export const local = task.local_touched;', 1, markOnly],
    ['an early return in a writer that posts before it marks',
      'async function markLocalTouched(tx, row) {\n  if (row.local_touched) return;\n  await post(channelId, body);\n  await sql`update agent_tasks set local_touched = true where id = ${row.id}`.execute(tx);\n  row.local_touched = true;\n}', 1, markOnly],
    ['an early return in a writer not named mark',
      'async function saveLocal(tx, row) {\n  if (row.local_touched) return;\n  await sql`update agent_tasks set local_touched = true where id = ${row.id}`.execute(tx);\n  row.local_touched = true;\n}', 1, markOnly],
    ['a column named in a where', "const open = await db.selectFrom('agent_tasks').select('id').where('local_touched', '=', false).execute();", 1, columnOnly],
    ['a column with its table in a where', "const open = await db.selectFrom('agent_tasks as t').select('t.id').where('t.local_touched', '=', false).execute();", 1, columnOnly],
    ['a column in backquotes', "const open = await db.selectFrom('agent_tasks').select('id').where(`local_touched`, '=', false).execute();", 1, columnOnly],
    ['a column in an expression', "const open = await db.selectFrom('agent_tasks').select('id').where((eb) => eb('local_touched', '=', false)).execute();", 1, columnOnly],
    ['the two columns in two wheres',
      "const open = await db.selectFrom('agent_tasks').select('id').where('local_touched', '=', false).where('local_notes_read', '=', false).execute();", 1, columnOnly],
    ['a column in a function next to one naming the other column',
      "const open = (eb) => eb('local_touched', '=', false);\nconst given = (eb) => eb('local_notes_read', '=', false);\nawait db.selectFrom('agent_tasks').where((eb) => eb.and([open(eb), given(eb)])).execute();", 1, columnOnly],
  ];
  for (const [name, code, count, message] of blocked) {
    test('blocked: ' + name, async () => {
      expect(await marks('apps/api/src/x.ts', code)).toEqual(Array(count).fill(expect.stringContaining(message)));
    });
  }

  test('blocked: the message says which local-scope.ts question to ask', async () => {
    const [column] = await marks('apps/api/src/x.ts', "await db.selectFrom('agent_tasks').where('local_touched', '=', false).execute();");
    expect(column).toContain("eb('local_notes_read', '=', true)");
    const [refusal] = await marks('apps/api/src/x.ts', "if (localTouchedRefusal(task, { kind: 'channel' })) return;");
    expect(refusal).toContain("localChannelRefusal(task, 'words')");
    expect(refusal).toContain('localHandoffRefusal(task, agent)');
    const [decision] = await marks('apps/api/src/x.ts', 'if (task.local_touched) return;');
    expect(decision).toContain('touchedLocal(task)');
  });

  const passed = [
    ['both marks in one condition', "if (task.local_touched || task.local_notes_read) throw new Refused('local_only');"],
    ['both marks, one kept in a name', 'const local = task.local_touched ?? false;\nif (local || task.local_notes_read) return;'],
    ['both marks taken out together', 'const { local_touched, local_notes_read } = task;\nif (local_touched || local_notes_read) return;'],
    ['the local-scope.ts questions', "if (touchedLocal(task)) return undefined;\nconst refused = localChannelRefusal(task, 'words');\nconst handed = localHandoffRefusal(task, agent);"],
    ['a fixed status line', "if (!channelId || localChannelRefusal(task, 'status')) return;"],
    ['a card question of local-scope.ts', "if (localCardLimit(task)) throw new Refused('local_only');"],
    ['the marks carried to a sub-task', 'const inherit = { localTouched: (parent?.local_touched ?? false) || words.local, localNotesRead: parent.local_notes_read ?? false };'],
    ['the marks carried to a step', 'await step(tx, locked, { party: agent, local: task.local_touched, limited: task.limited_touched, localNotes: task.local_notes_read });'],
    ['the mark set again from a card', 'task.local_touched = (task.local_touched ?? false) || card.local;'],
    ['the mark as a value in a SQL statement', 'await sql`insert into memories (limited) values (${(task.limited_touched ?? false) || (task.local_touched ?? false)})`.execute(tx);'],
    ['recording the mark the Bridge reports',
      'async function markLocalTouched(tx, row) {\n  if (row.local_touched) return;\n  await sql`update agent_tasks set local_touched = true where id = ${row.id}`.execute(tx);\n  row.local_touched = true;\n}\n'
      + 'const localTouched = parsed.local_touched;\nif (localTouched) await markLocalTouched(tx, row);\nif (input.local_touched) await markLocalTouched(tx, row);'],
    ['setting the mark in a branch', 'if (input.local_touched) row.local_touched = true;'],
    ['types and object keys', "interface Row { local_touched?: boolean }\ntype Marks = Pick<Row, 'local_touched'>;\nconst row = { local_touched: true };"],
    ['other names', 'if (task.limited_touched || task.local_notes_read || card.local) return;'],
    ['both marks on their own line', '!task.local_touched && !task.local_notes_read && await post(channelId, body);'],
    ['a switch on both marks', 'switch (task.local_touched || task.local_notes_read) {\n  case false: await post(channelId, body); break;\n  default: return;\n}'],
    ['both marks read with ?. and a string key', "if (task?.local_touched || task['local_notes_read']) return;"],
    ['both marks compared with true', 'if (task.local_touched === true || task.local_notes_read === true) return;'],
    ['both marks taken out of one parameter', 'function quiet({ local_touched, local_notes_read }) { return !(local_touched || local_notes_read); }'],
    ['a name three names away', 'const a = task.local_touched;\nconst b = a;\nconst c = b;\nif (c || task.local_notes_read) return;'],
    ['both columns in one expression',
      "const open = await db.selectFrom('agent_tasks').select('id').where((eb) => eb.or([eb('local_touched', '=', true), eb('t.local_notes_read', '=', true)])).execute();"],
    ['the columns read in a select list', "const row = await db.selectFrom('agent_tasks').select(['id', 'local_touched']).returning('local_touched').executeTakeFirst();"],
    ['other strings', "const id = await db.selectFrom('agent_tasks').select('id').where('local_touched_at', '<', since).where('kind', '=', 'local touched').execute();"],
    ['a writer that marks after a writer call', 'async function mark(row) { row.local_touched = true; }\n'
      + 'async function markBoth(tx, row) {\n  if (row.local_touched) return;\n  await mark(row);\n  row.local_touched = true;\n}'],
  ];
  for (const [name, code] of passed) {
    test('passes: ' + name, async () => {
      expect(await marks('apps/api/src/x.ts', code)).toEqual([]);
    });
  }

  test('passes: local-scope.ts itself, tests and other apps', async () => {
    const code = "function localTouchedRefusal(task, target) { if (!task.local_touched) return null; return 'channel'; }\n"
      + 'if (task.local_touched) return;';
    for (const file of ['apps/api/src/local-scope.ts', 'apps/api/src/x.test.ts', 'apps/api/test/x.integration.ts', 'apps/bridge/src/x.ts', 'apps/web/src/x.ts']) {
      expect(await marks(file, code), file).toEqual([]);
    }
  });

  test('the real API files pass, and fail again with the files-only checks put back', async () => {
    const { readFile } = await import('node:fs/promises');
    const root = fileURLToPath(new URL('..', import.meta.url));
    const files = ['orchestration.ts', 'orchestration-routes.ts', 'dispatch-bridge.ts', 'dispatch-tasks.ts', 'memory-routes.ts', 'kb-routes.ts', 'dm.ts'];
    const real = Object.fromEntries(await Promise.all(files.map(async (file) => [file, await readFile(root + 'apps/api/src/' + file, 'utf8')])));
    for (const file of files) expect(await marks('apps/api/src/' + file, real[file]), file).toEqual([]);
    const channel = real['orchestration.ts'].replaceAll("localChannelRefusal(task, 'status')", "localTouchedRefusal(task, { kind: 'channel' })");
    expect(await marks('apps/api/src/orchestration.ts', channel)).toEqual(Array(3).fill(expect.stringContaining(filesOnly)));
    // The card made (localCardLimit) and the words written on a card (touchedLocal), each put back to local_touched alone.
    const card = real['dispatch-bridge.ts'].replaceAll('localCardLimit(task)', 'task.local_touched').replaceAll('touchedLocal(task)', 'task.local_touched');
    expect(await marks('apps/api/src/dispatch-bridge.ts', card)).toEqual(Array(2).fill(expect.stringContaining(markOnly)));
    // The writer that ends early when the task is marked already: a post put before the mark is reported.
    const early = real['orchestration-routes.ts'].replace('  if (row.local_touched) return;\n', '  if (row.local_touched) return;\n  await notify(row);\n');
    expect(early).not.toBe(real['orchestration-routes.ts']);
    expect(await marks('apps/api/src/orchestration-routes.ts', early)).toEqual([expect.stringContaining(markOnly)]);
  }, typedTimeout);
});

describe("rule 8: one lock order in a transaction, the agent's sync row last", () => {
  const messages = async (file, code) => (await eslint.lintText(code, { filePath: file }))[0].messages
    .filter((m) => m.ruleId === 'br/agent-lock-last' || m.ruleId === 'br/agent-lock-home' || m.fatal).map((m) => m.message);
  const file = 'apps/api/src/x.ts';
  const inRun = (body, before = '') => before + 'await run(session, async (tx) => {\n' + body + '\n});\n';
  /** The start of the message for `step` after `lock`. */
  const after = (step, lock) => expect.stringContaining(step + ' 排在 ' + lock + '（第 ');
  const inside = (name, ...steps) => name + '()（裡面有：' + steps.join('、') + '）';
  const push = "await sync.pushInTransaction(tx, tenantId, { type: 'agent', id });";
  const audit = 'await audit.record(tx, entry);';
  const pushed = 'pushInTransaction()', recorded = 'audit.record()';
  const auditAfterPush = after(recorded, pushed);

  const steps = [
    ['the membership lock', 'await lockMembership(tx, tenantId);', 'lockMembership()'],
    ['the membership lock written in SQL',
      "await sql`select pg_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);", '成員鎖（tenant-membership:）'],
    ['an audit record', audit, recorded],
    ['an insert into agents', 'await sql`insert into agents (id) values (${id})`.execute(tx);', '寫入 agents'],
    ['an update of agents', 'await sql`update agents set name = ${name} where id = ${id}`.execute(tx);', '寫入 agents'],
    ['a delete from agent_grants', 'await sql`delete from agent_grants where agent_id = ${id}`.execute(tx);', '寫入 agent_grants'],
    ['an insert into agent_exclusions in capitals, with the schema and quotes',
      'await sql`INSERT INTO public."agent_exclusions" (agent_id) values (${id})`.execute(tx);', '寫入 agent_exclusions'],
    ['a merge into agent_grants', 'await sql`merge into agent_grants g using given on g.agent_id = given.id when matched then delete`.execute(tx);', '寫入 agent_grants'],
    ['an update with a comment before the table', 'await sql`update /* one */ only agents set name = ${name}`.execute(tx);', '寫入 agents'],
    ['a write in a with', 'await sql`with gone as (delete from agent_grants where agent_id = ${id} returning 1) select count(*) from gone`.execute(tx);', '寫入 agent_grants'],
    ['a write with its table in a fragment', 'const target = sql`agents set name = ${name}`;\nawait sql`update ${target} where id = ${id}`.execute(tx);', '寫入 agents'],
    ['a write by the query builder', "await tx.updateTable('agents').set({ name }).execute();", '寫入 agents'],
    ['a write by the query builder with an alias', "await tx.deleteFrom('agent_exclusions as e').where('e.agent_id', '=', id).execute();", '寫入 agent_exclusions'],
    ['an insert by the query builder', "await tx.insertInto('agents').values({ id, name }).execute();", '寫入 agents'],
    ['a replace by the query builder', "await tx.replaceInto('agent_grants').values({ agent_id: id }).execute();", '寫入 agent_grants'],
    ['a merge by the query builder',
      "await tx.mergeInto('agent_exclusions as e').using('given', 'given.agent_id', 'e.agent_id').whenMatched().thenDelete().execute();", '寫入 agent_exclusions'],
    ['a method that locks the members', 'if (await changes.soleCore(tx, session)) return;', inside('soleCore', 'lockMembership()')],
    ['a method that records a scope request', 'await changes.requestAgentScope(tx, session, id, from, to);', inside('requestAgentScope', recorded)],
    ['a method that records a position request', 'await changes.requestAgentPromotion(tx, session, id, from, to);', inside('requestAgentPromotion', recorded)],
    ['a method that changes the scope', 'await changes.applyAgentScope(tx, session, id, to);', inside('applyAgentScope', '寫入 agents', recorded)],
    ['a method that changes the position', 'await changes.applyAgentPosition(tx, session, id, from, to);', inside('applyAgentPosition', '寫入 agents', recorded)],
  ];
  for (const [name, code, step] of steps) {
    test('blocked after a push: ' + name, async () => {
      expect(await messages(file, inRun(push + '\n' + code))).toEqual([after(step, pushed)]);
    });
    test('passes before a push: ' + name, async () => {
      expect(await messages(file, inRun(code + '\n' + push))).toEqual([]);
    });
  }

  const locks = [
    ['pushOrUnavailable', "await pushOrUnavailable(tx, tenantId, { type: 'agent', id });", 'pushOrUnavailable()'],
    ['markPending of an agent', "await sync.markPending(tx, tenantId, [{ type: 'agent', id }]);", 'markPending()'],
    ['markAllPending of an agent among others', "await sync.markAllPending(tx, tenantId, [{ type: 'channel', id: home }, { type: 'agent', id }]);", 'markAllPending()'],
    ['a method that locks the mark first', 'await sync.lockAgentMark(tx, tenantId, id);', 'lockAgentMark()'],
    ['the same method of a renamed sync', 'const marks = access.sync;\nawait marks.lockAgentMark(tx, tenantId, id);', 'lockAgentMark()'],
    ['a method that changes the scope and marks', 'await changes.applyAgentScope(tx, session, id, to);', 'applyAgentScope()'],
    ['a method that changes the position and marks', 'await changes.applyAgentPosition(tx, session, id, from, to);', 'applyAgentPosition()'],
    ['objects kept in a const', "const objects: AuthzObject[] = [{ type: 'agent' as const, id }];\nawait sync.markPending(tx, tenantId, objects);", 'markPending()'],
    ['one object kept in a const', "const object = { type: 'agent' as const, id };\nawait sync.markPending(tx, tenantId, [object]);", 'markPending()'],
    ['objects added to a list', "const objects: AuthzObject[] = [];\nif (team) objects.push({ type: 'agent', id });\nawait sync.markPending(tx, tenantId, objects);", 'markPending()'],
    ['objects added to the front of a list', "const objects: AuthzObject[] = [];\nif (team) objects.unshift({ type: 'agent', id });\nawait sync.markPending(tx, tenantId, objects);", 'markPending()'],
    ['objects of a filtered list', "const objects = [{ type: 'agent', id }, home].filter((object) => object.id !== skip);\nawait sync.markPending(tx, tenantId, objects);", 'markPending()'],
    ['objects given to a name later', "let objects: AuthzObject[] = [];\nif (team) objects = [{ type: 'agent', id }];\nawait sync.markPending(tx, tenantId, objects);", 'markPending()'],
    ['objects made by a map', "await sync.markAllPending(tx, tenantId, [...channels, ...ids.map((id) => ({ type: 'agent' as const, id }))]);", 'markAllPending()'],
    ['objects made by a function of the file', "const objectsOf = (id) => { return [{ type: 'agent', id }]; };\nawait sync.markPending(tx, tenantId, objectsOf(id));", 'markPending()'],
    ['a type picked by ?:', "await sync.markPending(tx, tenantId, [{ type: team ? 'agent' : 'group', id }]);", 'markPending()'],
    ['a type kept in a const', "const kind = 'agent';\nawait sync.markPending(tx, tenantId, [{ type: kind, id }]);", 'markPending()'],
    ['each object of a list', "for (const object of [{ type: 'agent', id }]) await sync.markPending(tx, tenantId, [object]);", 'markPending()'],
    ['an object whose type is written out at a parameter', "const mark = async (tx, object: { type: 'agent'; id: string }) => { await sync.markPending(tx, tenantId, [object]); };\nawait mark(tx, row);", 'mark()'],
    ['an object that is the default of a parameter', "const mark = async (tx, object = { type: 'agent', id }) => { await sync.markPending(tx, tenantId, [object]); };\nawait mark(tx);", 'mark()'],
    ['an object that is the default of a name taken apart from an object', "const { object = { type: 'agent', id } } = input;\nawait sync.markPending(tx, tenantId, [object]);", 'markPending()'],
    ['a copy of an object by the rest of it', "const object = { type: 'agent', id };\nconst { ...copy } = object;\nawait sync.markPending(tx, tenantId, [copy]);", 'markPending()'],
    ['one object with as, satisfies and ! after it, in no list',
      "await sync.markPending(tx, tenantId, (({ type: 'agent', id } as AuthzObject) satisfies AuthzObject)!);", 'markPending()'],
    ['objects of a list that goes through flat, concat, slice, sort, toSorted and reverse',
      "const objects = [[{ type: 'agent', id }]].flat().concat(home).slice(0, 5).sort(byId).toSorted(byId).reverse();\nawait sync.markPending(tx, tenantId, objects);", 'markPending()'],
    ['objects made by a flatMap', "await sync.markPending(tx, tenantId, ids.flatMap((id) => [{ type: 'agent' as const, id }]));", 'markPending()'],
    ['an object picked by ?:, ??, || and &&',
      "const object = team ? found ?? (other || (last && { type: 'agent', id })) : home;\nawait sync.markPending(tx, tenantId, [object]);", 'markPending()'],
    ['an object spread into another', "const object = { type: 'agent' as const, id };\nawait sync.markPending(tx, tenantId, [{ ...object, name }]);", 'markPending()'],
    ['an object whose type is written out at a const', "const object: { type: 'agent'; id: string } = row;\nawait sync.markPending(tx, tenantId, [object]);", 'markPending()'],
    ['an object whose type is written out at a let', "let object: { type: 'agent'; id: string } = row;\nawait sync.markPending(tx, tenantId, [object]);", 'markPending()'],
    ['an object whose type is written out at the parameter of a callback',
      "rows.forEach(async (object: { type: 'agent'; id: string }) => { await sync.markPending(tx, tenantId, [object]); });", 'markPending()'],
    ['an object that a function returns, its type written out at the parameter',
      "const same = (object: { type: 'agent'; id: string }) => object;\nawait sync.markPending(tx, tenantId, [same(row)]);", 'markPending()'],
    ['a push under another name', "const send = sync.pushInTransaction.bind(sync);\nawait send(tx, tenantId, { type: 'agent', id });", pushed],
    ['a push taken out of sync', "const { pushInTransaction: send } = sync;\nawait send(tx, tenantId, { type: 'agent', id });", pushed],
    ['a push by a string key', "await sync['pushInTransaction'](tx, tenantId, { type: 'agent', id });", pushed],
    ['a push through call', "await sync.pushInTransaction.call(sync, tx, tenantId, { type: 'agent', id });", pushed],
    ['a push in a helper of the file', 'const send = async (tx) => {\nif (!team) return;\n' + push + '\n};\nawait send(tx);', 'send()'],
    ['a push two helpers away', 'async function first(tx) { ' + push + ' }\nasync function second(tx) { await first(tx); }\nawait second(tx);', 'second()'],
    ['a push in a helper kept in an object', 'const helpers = { async send(tx) { ' + push + ' } };\nawait helpers.send(tx);', 'send()'],
    ['a push in an if', 'if (team) ' + push, pushed],
    ['a push in an else', 'if (!team) { await save(tx); } else { ' + push + ' }', pushed],
    ['a push after &&', "team && await sync.pushInTransaction(tx, tenantId, { type: 'agent', id });", pushed],
    ['a push in a ?:', "const done = team ? await sync.pushInTransaction(tx, tenantId, { type: 'agent', id }) : null;", pushed],
    ['a push in a switch', "switch (kind) {\ncase 'team': " + push + " break;\ndefault: await save(tx);\n}", pushed],
    ['a push in a loop', 'for (const id of ids) { ' + push + ' }', pushed],
    ['a push before a break', 'while (await more(tx)) {\nif (team) { ' + push + ' break; }\n}', pushed],
    ['a push before a break to a label', 'found: {\nif (team) { ' + push + ' break found; }\nreturn;\n}', pushed],
    ['a push in a try whose catch throws', 'try { ' + push + " } catch (error) { if (error instanceof ApiError) throw new ApiError('UNAVAILABLE'); throw error; }", pushed],
    ['a push in a try whose catch goes on', 'try { ' + push + ' await save(tx); } catch { await save(tx); }', pushed],
    ['a push in a callback of a map', 'await Promise.all(ids.map(async (id) => { ' + push + ' }));', pushed],
    ['a push in a callback that uses the same tx', 'await asApp(tx, async () => { ' + push + ' });', pushed],
    ['a push in a callback in a callback', 'await asApp(tx, async () => { await asUser(tx, async () => { ' + push + ' }); });', pushed],
    ['a push in a function called where it is written', 'await (async () => { ' + push + ' })();', pushed],
  ];
  for (const [name, code, lock] of locks) {
    test('blocked: audit after ' + name, async () => {
      expect(await messages(file, inRun(code + '\n' + audit))).toEqual([after(recorded, lock)]);
    });
    test('passes: audit before ' + name, async () => {
      expect(await messages(file, inRun(audit + '\n' + code))).toEqual([]);
    });
  }

  /** An audit and then a push in the callback of an array method. */
  const nextItem = (method) => inRun('await ids.' + method + '(async (id) => {\n' + audit + '\n' + push + '\n});');
  const blocked = [
    ['the membership lock imported under another name',
      inRun(push + '\nawait holdMembers(tx, tenantId);', "import { lockMembership as holdMembers } from './members.ts';\n"), [after('lockMembership()', pushed)]],
    ['the membership lock written in SQL in capitals',
      inRun(push + "\nawait sql`SELECT PG_ADVISORY_XACT_LOCK(HASHTEXTEXTENDED(${'tenant-membership:' + tenantId}, 0))`.execute(tx);"),
      [after('成員鎖（tenant-membership:）', pushed)]],
    ['audit under another name', inRun(push + '\nawait log.record(tx, entry);', 'const log = audit;\n'), [auditAfterPush]],
    ['audit as a typed parameter', 'async function save(tx: DbTransaction, log: Audit) {\n' + push + '\nawait log.record(tx, entry);\n}', [auditAfterPush]],
    ['record taken out of audit', inRun(push + '\nawait record(tx, entry);', 'const { record } = audit;\n'), [auditAfterPush]],
    ['audit made with new Audit under another name', inRun(push + '\nawait log.record(tx, entry);', 'const log = new Audit(db);\n'), [auditAfterPush]],
    ['audit as a typed variable with another name', inRun(push + '\nawait log.record(tx, entry);', 'let log: Audit = journal();\n'), [auditAfterPush]],
    ['a write kept in a const and run after the push',
      inRun('const rename = sql`update agents set name = ${name}`;\n' + push + '\nawait rename.execute(tx);'), [after('寫入 agents', pushed)]],
    ['a write kept in a const and given to a call after the push',
      inRun('const rename = sql`update agents set name = ${name}`;\n' + push + '\nawait save(tx, rename);'), [after('寫入 agents', pushed)]],
    ['a write picked for a const by ?:, ??, || and &&',
      inRun('const rename = team ? found ?? (other || (last && sql`update agents set name = ${name}`)) : skip;\n' + push + '\nawait rename.execute(tx);'),
      [after('寫入 agents', pushed)]],
    ['one of two writes picked by ?:',
      inRun(push + '\nawait (first ? sql`insert into agents (id) values (${id})` : sql`delete from agent_grants where agent_id = ${id}`).execute(tx);'),
      [after('寫入 agents', pushed), after('寫入 agent_grants', pushed)]],
    ['every step after the push, each on its own', inRun(push + '\nawait lockMembership(tx, tenantId);\n' + audit),
      [after('lockMembership()', pushed), auditAfterPush]],
    ['audit in a helper of the file', inRun(push + '\nawait note(tx);', 'async function note(tx) { ' + audit + ' }\n'), [after(inside('note', recorded), pushed)]],
    ['audit in a helper called by the name of a const that binds another name of it',
      inRun(push + '\nawait later(tx);', 'async function note(tx) { ' + audit + ' }\nconst first = note;\nconst later = first.bind(null);\n'),
      [after(inside('note', recorded), pushed)]],
    ['audit in a callback given by its name', inRun(push + '\nawait asApp(tx, note);', 'async function note() { ' + audit + ' }\n'),
      [after(inside('note', recorded), pushed)]],
    ['audit in a private method',
      'class Changes {\n  private async note(tx) { await this.audit.record(tx, entry); }\n  async save(tx) {\n'
      + "    await this.sync.pushInTransaction(tx, tenantId, { type: 'agent', id });\n    await this.note(tx);\n  }\n}", [after(inside('note', recorded), pushed)]],
    ['audit in a # method',
      'class Changes {\n  async #note(tx) { await this.audit.record(tx, entry); }\n  async save(tx) {\n'
      + "    await this.sync.pushInTransaction(tx, tenantId, { type: 'agent', id });\n    await this.#note(tx);\n  }\n}", [after(inside('#note', recorded), pushed)]],
    ['a push and audit that share a switch case by falling through',
      inRun("switch (kind) {\ncase 'team': " + push + "\ncase 'personal': " + audit + ' break;\n}'), [auditAfterPush]],
    ['audit at the start of the next round of a for of', inRun('for (const id of ids) {\n' + audit + '\n' + push + '\n}'), [auditAfterPush]],
    ['audit at the start of the next round of a for in', inRun('for (const id in marks) {\n' + audit + '\n' + push + '\n}'), [auditAfterPush]],
    ['audit in the next round after a continue', inRun('for (const id of ids) {\nif (team) { ' + push + ' continue; }\n' + audit + '\n}'), [auditAfterPush]],
    ['audit in the next round of a while', inRun('while (await more(tx)) {\n' + audit + '\n' + push + '\n}'), [auditAfterPush]],
    ['audit in the next round of a do while', inRun('do {\n' + audit + '\n' + push + '\n} while (await more(tx));'), [auditAfterPush]],
    ['audit in the update of a for', inRun('for (let left = 2; left > 0; left -= await audit.record(tx, entry)) {\n' + push + '\n}'), [auditAfterPush]],
    ['audit in the callback for the next item', inRun('await Promise.all(ids.map(async (id) => {\n' + audit + '\n' + push + '\n}));'), [auditAfterPush]],
    ['audit in the callback of flatMap for the next item', nextItem('flatMap'), [auditAfterPush]],
    ['audit in the callback of forEach for the next item', nextItem('forEach'), [auditAfterPush]],
    ['audit in the callback of filter for the next item', nextItem('filter'), [auditAfterPush]],
    ['audit in the callback of find for the next item', nextItem('find'), [auditAfterPush]],
    ['audit in the callback of some for the next item', nextItem('some'), [auditAfterPush]],
    ['audit in the callback of every for the next item', nextItem('every'), [auditAfterPush]],
    ['audit in the callback of reduce for the next item', nextItem('reduce'), [auditAfterPush]],
    ['audit in the catch of a push', inRun('try { ' + push + ' } catch { ' + audit + ' }'), [auditAfterPush]],
    ['audit in the finally of a push', inRun('try { ' + push + ' return; } finally { ' + audit + ' }'), [auditAfterPush]],
    ['audit in a then of a push', inRun("await sync.pushInTransaction(tx, tenantId, { type: 'agent', id }).then(() => audit.record(tx, entry));"), [auditAfterPush]],
    ['audit in a callback after the push', inRun(push + '\nawait asApp(tx, () => audit.record(tx, entry));'), [auditAfterPush]],
    ['audit in one of two callbacks of a call that is given the same tx',
      inRun(push + '\nawait go(tx, async (tx) => { await read(tx); }, async () => { ' + audit + ' });'), [auditAfterPush]],
    ['audit after a push in a function written in the default of a parameter',
      'async function save(tx, work = async () => {\n' + push + '\n' + audit + '\n}) { await work(); }', [auditAfterPush]],
    ['audit in the returned value', inRun(push + '\nreturn { id, entry: await audit.record(tx, entry) };'), [auditAfterPush]],
    ['a transaction opened on db', 'await db.transaction().execute(async (tx) => {\n' + push + '\n' + audit + '\n});', [auditAfterPush]],
    ['a transaction whose callback has a name', 'const save = async (tx) => {\n' + push + '\n' + audit + '\n};\nawait withSession(db, session, save);', [auditAfterPush]],
    ['audit on db after the push', inRun(push + '\nawait audit.record(db, entry);'), [auditAfterPush]],
    ['audit in an if on the opposite condition', inRun('if (team) ' + push + '\nif (!team) ' + audit), [auditAfterPush]],
    ['a write with the sql tag under another name', inRun(push + '\nawait query`update agents set name = ${name}`.execute(tx);', 'const query = sql;\n'), [after('寫入 agents', pushed)]],
    ['a write in SQL text with an escape that JavaScript cannot read',
      inRun(push + "\nawait sql`update agents set name = '\\x' where id = ${id}`.execute(tx);"), [after('寫入 agents', pushed)]],
    ['audit after a callback whose transaction has another name and no type',
      'async function save() {\nawait withCoreWrite(session, async (trx) => { ' + push + ' });\nawait audit.record(db, entry);\n}', [auditAfterPush]],
    ['audit after a callback whose tx has a default',
      'async function save() {\nawait withCoreWrite(session, async (tx = other) => { ' + push + ' });\nawait audit.record(db, entry);\n}', [auditAfterPush]],
    ['audit after a callback whose tx is taken apart from an object',
      'async function save() {\nawait withCoreWrite(session, async ({ tx }) => { ' + push + ' });\nawait audit.record(db, entry);\n}', [auditAfterPush]],
  ];
  for (const [name, code, expected] of blocked) {
    test('blocked: ' + name, async () => {
      expect(await messages(file, code)).toEqual(expected);
    });
  }

  // The writers of apps/api/src/agents.ts, shortened: every place that pushes an agent from its own transaction.
  // EXPECT stands for the line that asks for the mark: expectAgentMark (checked at the first mark or push), or a method
  // that locks the sync row right there.
  const helpers = 'async function replaceGrants(tx, session, id, grants) {\n'
    + '  await sql`delete from agent_grants where agent_id = ${id}`.execute(tx);\n'
    + '  for (const grant of grants) await sql`insert into agent_grants (agent_id, subject_id) values (${id}, ${grant.id})`.execute(tx);\n}\n'
    + 'async function replaceExclusions(tx, session, id, entries) {\n  await sql`delete from agent_exclusions where agent_id = ${id}`.execute(tx);\n}\n'
    + 'const pushOrUnavailable = async (tx, tenantId, object) => {\n  try {\n    await sync.pushInTransaction(tx, tenantId, object);\n'
    + "  } catch (error) {\n    if (error instanceof AuthzUnavailable) throw new ApiError('UNAVAILABLE');\n    throw error;\n  }\n};\n"
    + 'const decide = async (tx, session, row) => {\n  await sql`update agent_d1_reviews set status = ${row.status} where id = ${row.id}`.execute(tx);\n  ' + audit + '\n};\n'
    + 'const notifyAgentCore = async (tx, session, name) => { await changes.notifyCoreChange(tx, session, [], name); };\n';
  const early = 'lockAgentMark()';
  const pushAgent = "await pushOrUnavailable(tx, session.tenantId, { type: 'agent', id });";
  const applied = after(inside('applyAgentPosition', '寫入 agents', recorded), early);
  const writers = [
    ['create', "const create = () => run(session, async (tx) => {\n  if (toCore) await lockMembership(tx, session.tenantId);\n"
      + "  if (promotion) sole = await changes.soleCore(tx, session);\n  if (team) {\n    await sync.require(tx, session, 'manage_team_agents');\n    EXPECT\n  }\n"
      + '  await sql`insert into agents (id, tenant_id) values (${id}, ${session.tenantId})`.execute(tx);\n'
      + '  if (team) {\n    await replaceGrants(tx, session, id, grants);\n    if (input.excluded) await replaceExclusions(tx, session, id, input.excluded);\n  }\n'
      + '  if (position !== start) await changes.requestAgentPromotion(tx, session, id, start, position);\n  ' + audit + '\n'
      + '  if (toCore) await notifyAgentCore(tx, session, input.name);\n  if (team) ' + pushAgent + '\n  return detail(tx, session, id);\n});\n'
      + 'const created = team ? await marked(session.tenantId, id, create) : await create();',
    [after('寫入 agents', early), after(inside('replaceGrants', '寫入 agent_grants'), early), after(inside('replaceExclusions', '寫入 agent_exclusions'), early),
      after(inside('requestAgentPromotion', recorded), early), after(recorded, early)]],
    ['scope', 'const result = await marked(session.tenantId, id, () => run(session, async (tx) => {\n  if (await changes.soleCore(tx, session)) {\n    EXPECT\n'
      + '    await changes.applyAgentScope(tx, session, id, to, true);\n    ' + pushAgent + '\n    return { agent: await detail(tx, session, id) };\n  }\n'
      + '  return { change: await changes.requestAgentScope(tx, session, id, from, to) };\n}));',
    [after(inside('applyAgentScope', '寫入 agents', recorded), early)]],
    ['use-list', 'const update = () => run(session, async (tx) => {\n  if (regrant) EXPECT\n  const changes = Object.entries(input).filter(([, value]) => value !== undefined);\n'
      + '  if (changes.length > 0) {\n    await sql`update agents set ${sql.join(changes.map(([column, value]) => sql`${sql.ref(column)} = ${value}`))} where id = ${id}`.execute(tx);\n    '
      + audit + '\n  }\n  if (regrant) {\n    if (grants) await replaceGrants(tx, session, id, grants);\n    ' + audit
      + '\n    if (notice) await tierChanges.notifyOtherCores(tx, session, notice);\n    ' + pushAgent + '\n  }\n  return detail(tx, session, id);\n});',
    [after('寫入 agents', early), after(recorded, early), after(inside('replaceGrants', '寫入 agent_grants'), early), after(recorded, early)]],
    ['position', "const result = await marked(session.tenantId, id, () => run(session, async (tx) => {\n  if (position === 'core') await lockMembership(tx, session.tenantId);\n"
      + '  if (lower) {\n    EXPECT\n    await changes.applyAgentPosition(tx, session, id, before, position);\n    ' + pushAgent + '\n    return { agent };\n  }\n'
      + "  if (position === 'core') {\n    EXPECT\n    await changes.applyAgentPosition(tx, session, id, before, position);\n    await notifyAgentCore(tx, session, row.name);\n    "
      + pushAgent + '\n    return { agent };\n  }\n  if (await changes.soleCore(tx, session)) {\n    EXPECT\n'
      + '    await changes.applyAgentPosition(tx, session, id, before, position, session.userId, true);\n    ' + pushAgent + '\n    return { agent };\n  }\n'
      + '  return { change: await changes.requestAgentPromotion(tx, session, id, before, position) };\n}));', [applied, applied, applied]],
    ['review', 'const review = await marked(session.tenantId, id, () => run(session, async (tx) => {\n  EXPECT\n  let regrant = false;\n'
      + "  if (row.kind === 'approve_grant') {\n    await sql`delete from agent_grants where agent_id = ${id}`.execute(tx);\n"
      + '    await sql`insert into agent_grants (agent_id) values (${id})`.execute(tx);\n    regrant = true;\n  }\n'
      + '  await decide(tx, session, row);\n  if (regrant) ' + pushAgent + '\n  return toReview(row);\n}));',
    [after('寫入 agent_grants', early), after('寫入 agent_grants', early), after(inside('decide', recorded), early)]],
  ];
  for (const [name, code, expected] of writers) {
    test('passes: ' + name + ' with the push last', async () => {
      expect(await messages(file, helpers + code.replaceAll('EXPECT', 'sync.expectAgentMark(tx, session.tenantId, id);'))).toEqual([]);
    });
    test('blocked: ' + name + ' with the sync row locked before its writes', async () => {
      expect(await messages(file, helpers + code.replaceAll('EXPECT', 'await sync.lockAgentMark(tx, session.tenantId, id);'))).toEqual(expected);
    });
  }

  /** A push in a callback of `call`, whose transaction parameter is `param`, then audit outside it. */
  const ownTransaction = (call, param = 'trx') =>
    'async function save() {\nawait ' + call + 'async (' + param + ') => { ' + push + ' });\nawait audit.record(db, entry);\n}';
  const passed = [
    ['a push in one branch and audit in the other', inRun('if (team) { ' + push + ' } else { ' + audit + ' }')],
    ['a push in one case and audit in another', inRun("switch (kind) {\ncase 'team': " + push + " break;\ncase 'personal': " + audit + ' break;\n}')],
    ['a push in one side of ?: and audit in the other',
      inRun("await (team ? sync.pushInTransaction(tx, tenantId, { type: 'agent', id }) : audit.record(tx, entry));")],
    ['a branch that pushes and returns, audit after it', inRun('if (team) {\n' + push + '\nreturn;\n}\n' + audit)],
    ['a branch that pushes and throws, audit after it', inRun("if (team) {\n" + push + "\nthrow new ApiError('CONFLICT');\n}\n" + audit)],
    ['a loop that pushes and returns', inRun('for (const id of ids) {\nif (team) { ' + push + ' return; }\n' + audit + '\n}')],
    ['a loop that pushes and breaks', inRun('for (const id of ids) {\n' + audit + '\nif (team) { ' + push + ' break; }\n}')],
    ['a loop of audits, then the push', inRun('for (const id of ids) { ' + audit + ' }\n' + push)],
    ['a then with one function for each outcome',
      inRun("await save(tx).then(() => sync.pushInTransaction(tx, tenantId, { type: 'agent', id }), () => audit.record(tx, entry));")],
    ['a push and audit in two transactions', inRun(push) + inRun(audit)],
    ['a push at the end of one transaction for each item', 'async function all() {\nfor (const id of ids) ' + inRun(audit + '\n' + push) + '}'],
    ['a push in one transaction, audit in the next, in one function',
      'async function save() {\nawait withSession(db, session, async (tx) => { ' + push + ' });\nawait db.transaction().execute(async (tx) => { ' + audit + ' });\n'
      + 'await withCoreWrite(session, async (tx) => { ' + push + ' });\nawait audit.record(db, entry);\n}'],
    ['a push in withSession, then audit', ownTransaction('withSession(db, session, ')],
    ['a push in withSystemTenant, then audit', ownTransaction('withSystemTenant(db, tenantId, ')],
    ['a push in withSessionReadOnly, then audit', ownTransaction('withSessionReadOnly(db, session, ')],
    ['a push in withKb, then audit', ownTransaction('withKb(db, session, ')],
    ['a push in withKbSync, then audit', ownTransaction('withKbSync(db, session, ')],
    ['a push in asRecipient, then audit', ownTransaction('asRecipient(db, session, ')],
    ['a push in run with two arguments, then audit', ownTransaction('run(session, ')],
    ['a push in execute in one chain after transaction(), then audit', ownTransaction("db.transaction().setIsolationLevel('serializable').execute(")],
    ['a push in a callback whose parameter is typed Transaction, then audit', ownTransaction('withCoreWrite(session, ', 'trx: Transaction')],
    ['a push in a callback whose parameter is typed DbTransaction, then audit', ownTransaction('withCoreWrite(session, ', 'trx: DbTransaction')],
    ['a function written after the push and not called', inRun(push + '\nconst later = async () => { ' + audit + ' };\nreturn later;')],
    ['a group marked, then audit', inRun("await sync.markPending(tx, tenantId, [{ type: 'group', id }]);\n" + audit)],
    ['a channel, a tenant and a document marked, then audit',
      inRun("const objects = [{ type: 'channel', id }, { type: 'tenant', id: tenantId }, { type: 'kb_doc', id: doc }];\nawait sync.markAllPending(tx, tenantId, objects);\n" + audit)],
    ['the agent flushed or marked in its own transaction, then audit',
      inRun("await sync.markPendingCommitted(tenantId, { type: 'agent', id });\nawait sync.flush(tenantId, [{ type: 'agent', id }]);\n" + audit)],
    ['the mark asked for, then audit', inRun('sync.expectAgentMark(tx, tenantId, id);\n' + audit)],
    ['reads of the three tables after the push',
      inRun(push + '\nawait sql`select a.id from agents a join agent_grants g on g.agent_id = a.id where a.id = ${id} for update of a`.execute(tx);')],
    ['writes to other tables after the push',
      inRun(push + "\nawait sql`update agent_tasks set status = ${status} where agent_id in (select id from agents)`.execute(tx);\nawait tx.insertInto('agent_notes').values({ id }).execute();")],
    ['another lock after the push', inRun(push + "\nawait sql`select pg_advisory_xact_lock(hashtextextended(${'channel:' + id}, 0))`.execute(tx);")],
    ['record of something else after the push', inRun(push + '\nawait usage.record(tx, entry);')],
    ['record of an object named audit that is made from another class', inRun(push + '\n' + audit, 'const audit = new Journal();\n')],
    ['the words in other strings', inRun(push + "\nlog('update agents');\nawait save(tx, 'insert into agent_grants');")],
    // Not read: the types come from the database, and a function of another file is not followed.
    ['objects read from the database, then audit',
      inRun('const rows = (await sql`select object_type, object_id from marks`.execute(tx)).rows;\nconst objects: AuthzObject[] = rows.map((row) => ({ type: row.object_type, id: row.object_id }));\n'
        + 'await sync.markPending(tx, tenantId, objects);\n' + audit)],
    ['a function of another file after the push', inRun(push + '\nawait recordChange(tx, entry);', "import { recordChange } from './changes.ts';\n")],
  ];
  for (const [name, code] of passed) {
    test('passes: ' + name, async () => {
      expect(await messages(file, code)).toEqual([]);
    });
  }

  // Forms the comment above the rule lists as not seen, and two it leaves out of the forms it knows: an object handed over by
  // yield, and one made by a function called through call. Two more are in the table above: objects read from the database,
  // and a function of another file.
  const agentObjects = "[{ type: 'agent', id }]";
  /** A mark of a list that `add` puts an agent into, then audit. */
  const markList = (add) => inRun('const objects: AuthzObject[] = [];\n' + add + '\nawait sync.markPending(tx, tenantId, objects);\n' + audit);
  const eachOther = 'async function first(tx, team) {\nif (team) await second(tx);\n' + audit + '\n}\nasync function second(tx) { await first(tx, false); }\n';
  const unseen = [
    ['audit after a push outside any function', push + '\n' + audit],
    ['a write in a plain string', inRun(push + "\nawait client.query('update agents set name = $1', [name]);")],
    ['a write in a string kept in a const', inRun(push + "\nconst rename = 'update agents set name = $1';\nawait client.query(rename, [name]);")],
    ['a write made with sql.raw', inRun(push + "\nawait sql.raw('delete from agent_grants').execute(tx);")],
    ['a write made with CompiledQuery.raw', inRun(push + "\nawait tx.executeQuery(CompiledQuery.raw('update agents set name = null'));")],
    ['a write whose fragment comes from a function call',
      inRun(push + '\nawait sql`update ${target()} where id = ${id}`.execute(tx);', 'const target = () => sql`agents set name = ${name}`;\n')],
    ['a write whose fragment is imported', inRun(push + '\nawait sql`update ${target} where id = ${id}`.execute(tx);', "import { target } from './names.ts';\n")],
    ['a write kept in a let before the push', inRun('let rename = sql`update agents set name = ${name}`;\n' + push + '\nawait rename.execute(tx);')],
    ['a write whose fragment is kept in a let',
      inRun('let target = sql`agents set name = ${name}`;\n' + push + '\nawait sql`update ${target} where id = ${id}`.execute(tx);')],
    ['a write whose fragment is a parameter',
      'async function save(tx, target) {\n' + push + '\nawait sql`update ${target} where id = ${id}`.execute(tx);\n}\nawait save(tx, sql`agents set name = ${name}`);'],
    ['a write whose fragment is kept in a property',
      inRun('const parts = { target: sql`agents set name = ${name}` };\n' + push + '\nawait sql`update ${parts.target} where id = ${id}`.execute(tx);')],
    ['a write kept in a property before the push',
      inRun('const queries = { rename: sql`update agents set name = ${name}` };\n' + push + '\nawait queries.rename.execute(tx);')],
    ['a write kept in a const and run from a list after the push',
      inRun('const rename = sql`update agents set name = ${name}`;\n' + push + '\nfor (const query of [rename]) await query.execute(tx);')],
    ['a write kept in a list before the push',
      inRun('const queries = [sql`update agents set name = ${name}`];\n' + push + '\nfor (const query of queries) await query.execute(tx);')],
    ['a write kept in a const and picked by ?: after the push',
      inRun('const rename = sql`update agents set name = ${name}`;\n' + push + '\nawait (team ? rename : other).execute(tx);')],
    ['a write with $castTo called on it, kept in a const before the push',
      inRun('const rename = sql`update agents set name = ${name}`.$castTo<Row>();\n' + push + '\nawait rename.execute(tx);')],
    ['a write by the query builder kept in a const before the push',
      inRun("const rename = tx.updateTable('agents').set({ name });\n" + push + '\nawait rename.execute();')],
    ['a write to a table named by a const string', inRun(push + "\nconst table = 'agents';\nawait tx.updateTable(table).set({ name }).execute();")],
    ['a write to a table named by sql.table', inRun(push + "\nawait sql`delete from ${sql.table('agents')} where id = ${id}`.execute(tx);")],
    ['a write to a list of tables by the query builder', inRun(push + "\nawait tx.deleteFrom(['agents', 'notes']).using('notes').execute();")],
    ['a truncate', inRun(push + '\nawait sql`truncate agent_grants`.execute(tx);')],
    ['a write made by a SQL function', inRun(push + '\nawait sql`select rename_agent(${id}, ${name})`.execute(tx);')],
    ['the membership lock in a plain string',
      inRun(push + "\nawait client.query(\"select pg_advisory_xact_lock(hashtextextended('tenant-membership:' || $1, 0))\", [tenantId]);")],
    ['the membership lock in SQL with its key put together before',
      inRun(push + "\nconst key = 'tenant-membership:' + tenantId;\nawait sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx);")],
    ['the membership lock taken by pg_try_advisory_xact_lock',
      inRun(push + "\nawait sql`select pg_try_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);")],
    ['the membership lock taken by pg_advisory_xact_lock_shared',
      inRun(push + "\nawait sql`select pg_advisory_xact_lock_shared(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);")],
    ['an audit record written in SQL', inRun(push + '\nawait sql`insert into audit_records (id) values (${id})`.execute(tx);')],
    ['audit as a parameter without a type', 'async function save(tx, log) {\n' + push + '\nawait log.record(tx, entry);\n}'],
    ['audit in a class property with another name, typed Audit',
      'class Changes {\n  private readonly log: Audit;\n  async save(tx) {\n' + push + '\nawait this.log.record(tx, entry);\n  }\n}'],
    ['audit in a constructor parameter property with another name, typed Audit',
      'class Changes {\n  constructor(private readonly log: Audit) {}\n  async save(tx) {\n' + push + '\nawait this.log.record(tx, entry);\n  }\n}'],
    ['audit as a parameter with another name, typed Audit | undefined',
      'async function save(tx: DbTransaction, log: Audit | undefined) {\n' + push + '\nawait log?.record(tx, entry);\n}'],
    ['audit taken apart from a parameter typed with Audit',
      'async function save(tx: DbTransaction, { log }: { log: Audit }) {\n' + push + '\nawait log.record(tx, entry);\n}'],
    ['audit taken apart from a list typed with Audit',
      'async function save(tx: DbTransaction, [log]: Audit[]) {\n' + push + '\nawait log.record(tx, entry);\n}'],
    ['audit as the name of an import that has another name in its file',
      inRun(push + '\n' + audit, "import { journal as audit } from './journal.ts';\n")],
    ['audit in a const with another name, given the result of a call', inRun(push + '\nawait log.record(tx, entry);', 'const log = createAudit(db);\n')],
    ['audit after a lock by a method of an object named sync that is made with new',
      inRun('await sync.lockAgentMark(tx, tenantId, id);\n' + audit, 'const sync = new AuthzSync(db);\n')],
    ['audit in a let with another name', inRun(push + '\nawait log.record(tx, entry);', 'let log = audit;\n')],
    ['audit in a const that picks it by ?:', inRun(push + '\nawait log.record(tx, entry);', 'const log = team ? audit : other;\n')],
    ['record taken out of audit two levels deep', inRun(push + '\nawait record(tx, entry);', 'const { audit: { record } } = services;\n')],
    ['record taken out of audit with a default', inRun(push + '\nawait record(tx, entry);', 'const { record = skip } = audit;\n')],
    ['lockMembership as a default import with another name', inRun(push + '\nawait holdMembers(tx, tenantId);', "import holdMembers from './members.ts';\n")],
    ['lockMembership as a parameter with another name', 'async function save(tx, holdMembers) {\n' + push + '\nawait holdMembers(tx, tenantId);\n}'],
    ['audit after a push that is a parameter with another name',
      'async function save(tx, send) {\n' + "await send(tx, tenantId, { type: 'agent', id });\n" + audit + '\n}'],
    ['audit after a lock method of sync as a parameter with another name',
      'async function save(tx, marks) {\nawait marks.lockAgentMark(tx, tenantId, id);\n' + audit + '\n}'],
    ['audit after a push by a method picked by a variable',
      inRun("const method = 'pushInTransaction';\nawait sync[method](tx, tenantId, { type: 'agent', id });\n" + audit)],
    ['a write with the sql tag as a parameter with another name',
      'async function save(tx, query) {\n' + push + '\nawait query`update agents set name = ${name}`.execute(tx);\n}'],
    ['audit after a mark of objects reached through a property',
      inRun('const work = { objects: ' + agentObjects + ' };\nawait sync.markPending(tx, tenantId, work.objects);\n' + audit)],
    ['audit after a mark of objects taken apart from another object',
      inRun('const work = { objects: ' + agentObjects + ' };\nconst { objects } = work;\nawait sync.markPending(tx, tenantId, objects);\n' + audit)],
    ['audit after a mark of an object taken apart from an object whose type is written out',
      inRun("const { object }: { object: { type: 'agent'; id: string } } = row;\nawait sync.markPending(tx, tenantId, [object]);\n" + audit)],
    ['audit after a mark of an object taken apart from a list whose type is written out',
      inRun("const [object]: { type: 'agent'; id: string }[] = rows;\nawait sync.markPending(tx, tenantId, [object]);\n" + audit)],
    ['audit after a mark in a callback of forEach',
      inRun(agentObjects + '.forEach(async (object) => { await sync.markPending(tx, tenantId, [object]); });\n' + audit)],
    ['audit after a mark in a callback of map',
      inRun('await Promise.all(' + agentObjects + '.map((object) => sync.markPending(tx, tenantId, [object])));\n' + audit)],
    ['audit after a mark of objects that a map returns as it got them',
      inRun('await sync.markPending(tx, tenantId, ' + agentObjects + '.map((object) => object));\n' + audit)],
    ['audit after a mark of an object that a function returns as it got it',
      inRun("await sync.markPending(tx, tenantId, [same({ type: 'agent', id })]);\n" + audit, 'const same = (object) => object;\n')],
    ['audit after a mark of an object that a function with another default returns as it got it',
      inRun("await sync.markPending(tx, tenantId, [same({ type: 'agent', id })]);\n" + audit, 'const same = (object = null) => object;\n')],
    ['audit after a mark of objects that a function of the file hands over with yield',
      inRun('await sync.markPending(tx, tenantId, [...make()]);\n' + audit, "function* make() { yield { type: 'agent', id }; }\n")],
    ['audit after a mark of an object made by a function called through call',
      inRun('await sync.markPending(tx, tenantId, [make.call(null)]);\n' + audit, "const make = () => ({ type: 'agent', id });\n")],
    ['audit after a mark of objects that a function returns in another list',
      inRun('await sync.markPending(tx, tenantId, withHome(' + agentObjects + '));\n' + audit, 'const withHome = (list) => [...list, home];\n')],
    ['audit after a mark of an object that a function spreads into the one it returns',
      inRun("await sync.markPending(tx, tenantId, [named({ type: 'agent', id })]);\n" + audit, 'const named = (object) => ({ ...object, name });\n')],
    ['audit after a mark of objects added with push after a !', markList("objects!.push({ type: 'agent', id });")],
    ['audit after a mark of objects added with push after a cast', markList("(objects as AuthzObject[]).push({ type: 'agent', id });")],
    ['audit after a mark of objects added with splice', markList("objects.splice(0, 0, { type: 'agent', id });")],
    ['audit after a mark of objects added at an index', markList("objects[0] = { type: 'agent', id };")],
    ['audit after a mark of objects added by another name of the list', markList("const list = objects;\nlist.push({ type: 'agent', id });")],
    ['audit after a mark of objects in a Set',
      inRun("const objects = new Set<AuthzObject>();\nobjects.add({ type: 'agent', id });\nawait sync.markPending(tx, tenantId, [...objects]);\n" + audit)],
    ['audit after a mark of objects in a Map',
      inRun("const objects = new Map<string, AuthzObject>();\nobjects.set(id, { type: 'agent', id });\nawait sync.markPending(tx, tenantId, [...objects.values()]);\n" + audit)],
    ['audit after a mark of each object by its index',
      inRun('const objects = ' + agentObjects + ';\nfor (let i = 0; i < objects.length; i++) await sync.markPending(tx, tenantId, [objects[i]]);\n' + audit)],
    ['audit after a mark of an object found in a list',
      inRun('const objects = ' + agentObjects + ';\nawait sync.markPending(tx, tenantId, [objects.find((object) => object.id === id)]);\n' + audit)],
    ['audit after a mark of objects made by Array.from',
      inRun("await sync.markPending(tx, tenantId, Array.from(ids, (id) => ({ type: 'agent', id })));\n" + audit)],
    ['audit after a mark of objects that pass through Promise.all',
      inRun("await sync.markPending(tx, tenantId, await Promise.all(ids.map(async (id) => ({ type: 'agent', id }))));\n" + audit)],
    ['audit after a mark of an object made by Object.assign',
      inRun("await sync.markPending(tx, tenantId, [Object.assign({ type: 'agent' }, row)]);\n" + audit)],
    ['audit after a mark of an object whose type is written in a cast',
      inRun("await sync.markPending(tx, tenantId, [row as { type: 'agent'; id: string }]);\n" + audit)],
    ['audit after a mark of an object after a cast in angle brackets',
      inRun("await sync.markPending(tx, tenantId, [<AuthzObject>{ type: 'agent', id }]);\n" + audit)],
    ['audit after a mark of an object that is given its type later',
      inRun("const object = { id };\nobject.type = 'agent';\nawait sync.markPending(tx, tenantId, [object]);\n" + audit)],
    ['audit after a mark in a function whose rest parameter has the type written out',
      inRun("await mark(tx, { type: 'agent', id });\n" + audit,
        "async function mark(tx: DbTransaction, ...objects: { type: 'agent'; id: string }[]) { await sync.markPending(tx, tenantId, objects); }\n")],
    ['audit after a mark of objects whose type is written as what a function returns',
      inRun('await sync.markPending(tx, tenantId, objectsOf(rows));\n' + audit, "const objectsOf = (rows): { type: 'agent'; id: string }[] => rows;\n")],
    ['audit after a mark in a function whose parameter has a type alias',
      inRun("await mark(tx, { type: 'agent', id });\n" + audit, "type AgentObject = { type: 'agent'; id: string };\n"
        + 'async function mark(tx: DbTransaction, object: AgentObject) { await sync.markPending(tx, tenantId, [object]); }\n')],
    ['audit after a mark in a function whose parameter is AuthzObject[]',
      inRun('await mark(tx, ' + agentObjects + ');\n' + audit,
        'async function mark(tx: DbTransaction, objects: AuthzObject[]) { await sync.markPending(tx, tenantId, objects); }\n')],
    ['audit after a mark in a function that is given the type',
      inRun("await mark(tx, 'agent');\n" + audit, "async function mark(tx: DbTransaction, type: 'agent') { await sync.markPending(tx, tenantId, [{ type, id }]); }\n")],
    ['audit after a mark whose type is in a let', inRun("let kind = 'agent';\nawait sync.markPending(tx, tenantId, [{ type: kind, id }]);\n" + audit)],
    ['audit after a mark whose type is in a property',
      inRun("const kinds = { team: 'agent' };\nawait sync.markPending(tx, tenantId, [{ type: kinds.team, id }]);\n" + audit)],
    ['audit after a mark whose type is an imported constant',
      inRun('await sync.markPending(tx, tenantId, [{ type: kind, id }]);\n' + audit, "import { kind } from './kinds.ts';\n")],
    ['audit after a mark whose type is in a const that holds a ?:',
      inRun("const kind = team ? 'agent' : 'group';\nawait sync.markPending(tx, tenantId, [{ type: kind, id }]);\n" + audit)],
    ['audit after a mark whose type is in a const given another const',
      inRun("const kind = 'agent';\nconst type = kind;\nawait sync.markPending(tx, tenantId, [{ type, id }]);\n" + audit)],
    ['audit after a mark whose type is given with ??', inRun("await sync.markPending(tx, tenantId, [{ type: kind ?? 'agent', id }]);\n" + audit)],
    ['audit after br_authz_mark_pending in SQL', inRun("await sql`select br_authz_mark_pending(${tenantId}, 'agent', ${id})`.execute(tx);\n" + audit)],
    ['audit after a lock of authz_sync in SQL',
      inRun("await sql`select version from authz_sync where object_type = 'agent' and object_id = ${id} for update`.execute(tx);\n" + audit)],
    ['audit in a function taken apart from an object',
      inRun(push + '\nawait note(tx);', 'const helpers = { async note(tx) { ' + audit + ' } };\nconst { note } = helpers;\n')],
    ['audit in a method of an object inside another object',
      inRun(push + '\nawait helpers.notes.note(tx);', 'const helpers = { notes: { async note(tx) { ' + audit + ' } } };\n')],
    ['audit in a method of an object under another name',
      inRun(push + '\nawait notes.note(tx);', 'const helpers = { async note(tx) { ' + audit + ' } };\nconst notes = helpers;\n')],
    ['audit in the constructor of a class of the file',
      inRun(push + '\nnew Job(tx);', 'class Job { constructor(tx) { audit.record(tx, entry); } }\n')],
    ['audit in a function picked by ?: where it is called', inRun(push + '\nawait (team ? note : skip)(tx);', 'async function note(tx) { ' + audit + ' }\n')],
    ['audit in the default of a parameter',
      inRun(push + '\nawait note(tx);', 'async function note(tx, done = audit.record(tx, entry)) { await done; }\n')],
    ['audit after a push in the default of a parameter',
      inRun('await note(tx);', "async function note(tx, done = sync.pushInTransaction(tx, tenantId, { type: 'agent', id })) { " + audit + ' }\n')],
    ['audit in a static method called by its class name', inRun(push + '\nawait Notes.note(tx);', 'class Notes { static async note(tx) { ' + audit + ' } }\n')],
    ['audit in a method of an object made with new',
      inRun(push + '\nconst notes = new Notes();\nawait notes.note(tx);', 'class Notes { async note(tx) { ' + audit + ' } }\n')],
    ['audit in a function kept in a let', inRun(push + '\nawait note(tx);', 'let note = async (tx) => { ' + audit + ' };\n')],
    ['audit in a function that a call returns to a const', inRun(push + '\nawait note(tx);', 'const note = memo(async (tx) => { ' + audit + ' });\n')],
    ['audit in a function with overloads',
      inRun(push + '\nawait note(tx);', 'function note(tx: DbTransaction): Promise<void>;\nfunction note(tx: DbTransaction, more: string): Promise<void>;\n'
        + 'async function note(tx: DbTransaction, more?: string) { ' + audit + ' }\n')],
    ['audit in a function given to a property of this in the constructor',
      'class Changes {\n  constructor() { this.note = async (tx) => { ' + audit + ' }; }\n  async save(tx) {\n' + push + '\nawait this.note(tx);\n  }\n}'],
    ['audit in a method of a parent class',
      'class Base { async note(tx) { ' + audit + ' } }\nclass Changes extends Base {\n  async save(tx) {\n' + push + '\nawait this.note(tx);\n  }\n}'],
    ['audit in a method called by another name of this',
      'class Changes {\n  async note(tx) { ' + audit + ' }\n  async save(tx) {\nconst self = this;\n' + push + '\nawait self.note(tx);\n  }\n}'],
    ['audit in a method that an object literal calls through this',
      'const helpers = {\n  async note(tx) { ' + audit + ' },\n  async save(tx) {\n' + push + '\nawait this.note(tx);\n  },\n};'],
    ['audit in a method picked by a variable', inRun(push + '\nawait helpers[name](tx);', 'const helpers = { async note(tx) { ' + audit + ' } };\n')],
    ['audit in a callback inside an array', inRun(push + '\nawait asApp(tx, [async () => { ' + audit + ' }]);')],
    ['audit in a callback picked by ?:', inRun(push + '\nawait asApp(tx, team ? note : skip);', 'async function note() { ' + audit + ' }\n')],
    ['audit in a function given to new by its name', inRun(push + '\nnew Job(note);', 'async function note() { ' + audit + ' }\n')],
    ['audit after a push in a callback whose call gets its tx in an object',
      inRun('await asApp({ tx }, async (tx) => { ' + push + ' });\n' + audit)],
    ['audit after a push in a callback whose call gets its tx as a property',
      inRun('await asApp(work.tx, async (tx) => { ' + push + ' });\n' + audit)],
    ['audit after a push in a callback whose call gets its tx in a cast',
      inRun('await asApp(tx as Db, async (tx) => { ' + push + ' });\n' + audit)],
    ['audit in the other callback of a call that has a callback with a plain tx',
      inRun(push + '\nawait go(async (tx) => { await read(tx); }, async () => { ' + audit + ' });')],
    ['audit after a push in the other callback of a call that has a callback with a plain tx',
      inRun('await go(async (tx) => { await read(tx); }, async () => { ' + push + ' });\n' + audit)],
    ['audit in a helper whose callback gets a transaction of its own',
      inRun(push + '\nawait saveAll(async (tx) => { await save(tx); });', 'async function saveAll(work) { ' + audit + ' await withSession(db, session, work); }\n')],
    ['audit in the callback of Array.from for the next item',
      inRun('await Promise.all(Array.from(ids, async (id) => {\n' + audit + '\n' + push + '\n}));')],
    ['audit in a function that calls itself first, then audits and pushes',
      inRun('await walk(tx, 3);', 'async function walk(tx, left) {\nif (left > 0) await walk(tx, left - 1);\n' + audit + '\n' + push + '\n}\n')],
    ['audit in a function that pushes and then calls itself',
      inRun('await walk(tx, true);', 'async function walk(tx, team) {\nif (team) {\n' + push + '\nawait walk(tx, false);\nreturn;\n}\n' + audit + '\n}\n')],
    ['audit in one of two functions that call each other, called after a push', inRun(push + '\nawait second(tx);', eachOther)],
    ['audit in one of two functions that call each other, called after a push through another function',
      inRun(push + '\nawait third(tx);', eachOther + 'async function third(tx) { await second(tx); }\n')],
    ['audit in a callback inside an object', inRun(push + '\nawait asApp(tx, { run: async () => { ' + audit + ' } });')],
    ['audit in the callback of a helper that pushes first',
      inRun('await pushFirst(tx, async () => { ' + audit + ' });', 'async function pushFirst(tx, work) { ' + push + ' await work(); }\n')],
    ['a notice after the push', inRun(push + '\nawait notify(tx, notice);')],
    ['the membership lock after a lock of the agent row',
      inRun('await sql`select id from agents where id = ${id} for update`.execute(tx);\nawait lockMembership(tx, tenantId);')],
    ['br_authz_agent_lock split over two strings', "const lock = 'br_authz_' + 'agent_lock';"],
    ['br_authz_agent_lock in a constant of another file', inRun('await sql`select ${sql.raw(lock)}(${tenantId}, ${id})`.execute(tx);', "import { lock } from './names.ts';\n")],
    ['br_authz_agent_lock in a regular expression', 'const lock = /br_authz_agent_lock/;'],
    ['br_authz_agent_lock as a property name', inRun('await database.br_authz_agent_lock(tenantId, id);')],
  ];
  for (const [name, code] of unseen) {
    test('not reported: ' + name, async () => {
      expect(await messages(file, code)).toEqual([]);
    });
  }

  test('blocked: the message gives the order, the line of the lock and where to move the step', async () => {
    const [message] = await messages(file, inRun(push + '\n' + audit));
    expect(message).toContain('audit.record() 排在 pushInTransaction()（第 2 行');
    expect(message).toContain('Agent 列／成員鎖 → 產品資料（agents、agent_grants、agent_exclusions）→ audit 和通知 → Agent 同步列最後');
    expect(message).toContain('請把這一步搬到 pushInTransaction() 前面，或把 pushInTransaction() 搬到交易最後');
    expect(message).toContain('sync.expectAgentMark(tx, tenantId, agentId)');
  });

  const lockSql = 'await sql`select br_authz_agent_lock(${tenantId}, ${id})`.execute(tx);';
  const lockInCapitals = 'await sql`SELECT BR_AUTHZ_AGENT_LOCK(${tenantId}, ${id})`.execute(tx);';
  const elsewhere = expect.stringContaining('br_authz_agent_lock 只寫在 apps/api/src/authz-sync.ts');
  for (const [name, code] of [
    ['in a template', inRun(lockSql)],
    ['in a string', "await pool.query('select br_authz_agent_lock($1, $2)', [tenantId, id]);"],
    ['as a name put into SQL', "const lock = 'br_authz_agent_lock';"],
    ['in capitals', inRun(lockInCapitals)],
    ['with a character written as an escape', inRun('await sql`select br_authz\\u005fagent_lock(${tenantId}, ${id})`.execute(tx);')],
    ['next to an escape that JavaScript cannot read', inRun("await sql`select '\\x', br_authz_agent_lock(${tenantId}, ${id})`.execute(tx);")],
  ]) {
    test('blocked: the SQL function that locks the sync row, outside authz-sync.ts, ' + name, async () => {
      expect(await messages(file, code)).toEqual([elsewhere]);
    });
  }

  test('authz-sync.ts may lock the sync row, last like everywhere else', async () => {
    expect(await messages('apps/api/src/authz-sync.ts', inRun(audit + '\n' + lockSql))).toEqual([]);
    for (const lock of [lockSql, lockInCapitals]) {
      expect(await messages('apps/api/src/authz-sync.ts', inRun(lock + '\n' + audit))).toEqual([after(recorded, 'br_authz_agent_lock')]);
    }
  });

  test('not reported: a plain string in authz-sync.ts that locks the sync row, then audit', async () => {
    const plain = "await client.query('select br_authz_agent_lock($1, $2)', [tenantId, id]);";
    expect(await messages('apps/api/src/authz-sync.ts', inRun(plain + '\n' + audit))).toEqual([]);
  });

  test('passes: a comment that names the SQL function, tests and other apps', async () => {
    expect(await messages(file, '// br_authz_agent_lock is called by authz-sync.ts\nexport {};\n')).toEqual([]);
    for (const other of ['apps/api/src/x.test.ts', 'apps/api/test/x.integration.ts', 'apps/bridge/src/x.ts', 'apps/web/src/x.ts']) {
      expect(await messages(other, inRun(push + '\n' + lockSql + '\n' + audit)), other).toEqual([]);
    }
  });

  const source = async (name) => {
    const { readFile } = await import('node:fs/promises');
    return readFile(fileURLToPath(new URL('../apps/api/src/' + name, import.meta.url)), 'utf8');
  };
  /** The methods of the classes in `code`: whether the first parameter is tx, and the text with the methods it calls through this. */
  const methodsOf = (code) => {
    const { ast } = tseslint.parser.parseForESLint(code, { range: true });
    const methods = new Map(ast.body.map((statement) => statement.declaration ?? statement).filter((node) => node.type === 'ClassDeclaration')
      .flatMap((node) => node.body.body).filter((node) => node.type === 'MethodDefinition').map((node) => [node.key.name, node]));
    const textOf = (name, seen = new Set()) => {
      if (seen.has(name) || !methods.has(name)) return '';
      seen.add(name);
      const own = code.slice(...methods.get(name).range);
      return own + [...own.matchAll(/\bthis\.(\w+)\(/g)].map((call) => textOf(call[1], seen)).join('\n');
    };
    return [...methods].map(([name, node]) => ({ name, inCallersTransaction: node.value.params[0]?.name === 'tx', text: textOf(name) }));
  };

  test('the authz-sync.ts methods that take tx first and have br_authz_agent_lock in their text or in a method they call through this', async () => {
    const lockers = methodsOf(await source('authz-sync.ts')).filter((method) => method.inCallersTransaction && method.text.includes('br_authz_agent_lock'));
    expect(lockers.map((method) => method.name)).toEqual(['markPending', 'markAllPending', 'checkExpectedMark', 'pushInTransaction']);
  });

  test('agentChangeHelpers says what the members.ts methods that agents.ts calls do', async () => {
    const called = new Set([...(await source('agents.ts')).matchAll(/\b(?:changes|tierChanges)\.(\w+)\(/g)].map((call) => call[1]));
    const found = methodsOf(await source('members.ts')).filter((method) => called.has(method.name)).map(({ name, text }) => {
      const tables = [...new Set([...text.toLowerCase().matchAll(agentWrite)].map((match) => match[1]))];
      return [name, {
        steps: [/\blockMembership\(/.test(text) && 'lockMembership()', tables.length > 0 && '寫入 ' + tables.join('、'),
          /\baudit\.record\(/.test(text) && recorded].filter(Boolean),
        marks: /\bsync\.markPending\(/.test(text) && /\btype: 'agent'/.test(text),
      }];
    }).filter(([, does]) => does.steps.length > 0 || does.marks);
    expect(Object.fromEntries(found)).toEqual(agentChangeHelpers);
  });

  test('the real API files pass, and agents.ts fails with the sync row locked early', async () => {
    const files = ['agents.ts', 'members.ts', 'authz-sync.ts', 'd1-migration.ts', 'auth.ts', 'refs.ts', 'kb.ts', 'chat.ts', 'access-requests.ts', 'org-unit-routes.ts'];
    for (const name of files) expect(await messages('apps/api/src/' + name, await source(name)), name).toEqual([]);
    const agents = await source('agents.ts');
    // The seven writers with the sync row locked where the mark is asked for: every write and audit record after it.
    const locked = agents.replaceAll(/(?<!await )sync\.expectAgentMark\(/g, 'await sync.lockAgentMark(');
    expect(locked.split('await sync.lockAgentMark(')).toHaveLength(8);
    expect(await messages('apps/api/src/agents.ts', locked)).toEqual(Array(21).fill(expect.stringContaining(' 排在 lockAgentMark()（第 ')));
    // The review's push put before the decision it records.
    const decided = '      await decide(tx, session, row, decision, remedy ?? null, null);\n';
    const pushes = "      if (regrant) await pushOrUnavailable(tx, session.tenantId, { type: 'agent', id: row.agent_id });\n";
    expect(agents).toContain(decided + pushes);
    expect(await messages('apps/api/src/agents.ts', agents.replace(decided + pushes, pushes + decided)))
      .toEqual([after(inside('decide', recorded), 'pushOrUnavailable()')]);
  }, typedTimeout);
});
