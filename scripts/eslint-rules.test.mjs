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
import { s6p36, summaryFragments } from './eslint-rules.mjs';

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

  test('a fixed wait is blocked in the browser tests', async () => {
    for (const code of [
      'await page.waitForTimeout(500);',
      'await alice.waitForTimeout(1_500);',
      'await pages[0].waitForTimeout(ms);',
      'await lena.page.waitForTimeout(2000);',
      'await frame?.waitForTimeout(100);',
    ]) {
      for (const file of ['apps/web/e2e/x.spec.ts', 'apps/web/e2e/x.ts', 'apps/web/e2e/x.setup.ts']) {
        expect(await problems(file, code), file + ' ' + code).toEqual([expect.stringContaining('e2e 不要用固定時間等待')]);
      }
    }
    expect(await problems('apps/web/e2e/x.spec.ts', 'await page.waitForTimeout(500);'))
      .toEqual([expect.stringContaining('pageSettled')]);
  });

  test('waiting for a state, a settled page or the clock of a rule passes, and only the browser tests are checked', async () => {
    for (const [file, code] of [
      ['apps/web/e2e/x.spec.ts', "await expect(page.getByRole('button', { name: '停止' })).toBeVisible();"],
      ['apps/web/e2e/x.spec.ts', 'await expect.poll(() => sent).toHaveLength(1);'],
      ['apps/web/e2e/x.spec.ts', "await page.waitForResponse(response => response.url().endsWith('/api/me'));"],
      ['apps/web/e2e/x.spec.ts', 'await pageSettled(page); expect(sent).toEqual([]);'],
      ['apps/web/e2e/x.spec.ts', 'await clockPasses(page, 500);'],
      ['apps/web/e2e/x.spec.ts', 'test.setTimeout(60_000);'],
      ['apps/web/e2e/x.spec.ts', "await page.waitForFunction(() => document.title === '首頁');"],
      ['apps/web/src/x.ts', 'await page.waitForTimeout(500);'],
      ['scripts/x.mjs', 'await page.waitForTimeout(500);'],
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
