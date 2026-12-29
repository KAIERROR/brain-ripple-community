import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

// A step or text piece that is pushed is read by its asker without a question about the task's access: the push has to be
// sent by the transaction that asked. These are the places that may store one, and each hands it to the one push function.
const writers = ['dm.ts AgentDm.stream', 'dm.ts AgentDm.streamState', 'orchestration.ts Orchestrator.channelArchivedNote'];
const push = { name: 'pushStep', place: 'orchestration.ts Orchestrator.pushStep' };
const marks = { name: 'accessGranted', place: 'orchestration.ts Orchestrator.taskAccessChecks' };
const askedAndGranted = `if (!${marks.name}.get(tx)?.has(task.id)) return;`;
const clearGrant = `${marks.name}.get(tx)?.delete(task.id);`;
const grantResetProblem = 'the access check must clear the previous grant first';
const noticeKind = /\btask\.stream\b/;

const hole = '\u0000';
const withoutComments = (text) => text.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
const flat = (node) => node.getText().replace(/\s+/g, ' ');

/** The text of a string or a template (a value in it is a hole), or null for any other node. */
function textOf(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return ts.isTemplateExpression(node)
    ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(hole) : null;
}

/**
 * True when SQL text gives a row of task_events a seq. An insert whose column list is missing, cut off or has a value in it
 * counts too: what cannot be read is not passed.
 */
export function writesSeq(sql) {
  const text = withoutComments(sql);
  for (const { index, 0: found } of text.matchAll(/\binto\s+(?:"?public"?\.)?"?task_events\b"?/gi)) {
    const columns = /^\s*(?:as\s+\w+\s*)?\(([^()]*)\)/i.exec(text.slice(index + found.length))?.[1];
    if (columns === undefined || columns.includes(hole) || /\bseq\b/i.test(columns)) return true;
  }
  return /\bupdate\s+(?:only\s+)?(?:"?public"?\.)?"?task_events\b"?[^;]*?\bset\b[^;]*?\bseq\b"?\s*[,)=]/i.test(text);
}

/** The named function a node is in, with its class: 'AgentDm.stream', or 'top level'. */
function placeOf(node) {
  for (let up = node.parent; up; up = up.parent) {
    if (ts.isMethodDeclaration(up) || ts.isConstructorDeclaration(up) || ts.isGetAccessor(up) || ts.isSetAccessor(up)) {
      const own = ts.isConstructorDeclaration(up) ? 'constructor' : up.name.getText();
      return ts.isClassLike(up.parent) ? (up.parent.name?.text ?? 'class') + '.' + own : own;
    }
    if (ts.isFunctionDeclaration(up)) return up.name?.text ?? 'default';
    if ((ts.isArrowFunction(up) || ts.isFunctionExpression(up)) && (ts.isVariableDeclaration(up.parent)
      || ts.isPropertyDeclaration(up.parent) || ts.isPropertyAssignment(up.parent))) return up.parent.name.getText();
  }
  return 'top level';
}

/** A string that names the notice without sending one: a type, a comparison, or the list of kinds the socket reads. */
function onlyNames(node) {
  const up = node.parent;
  if (ts.isLiteralTypeNode(up) || ts.isCaseClause(up)) return true;
  if (ts.isBinaryExpression(up)) {
    return [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(up.operatorToken.kind);
  }
  return ts.isArrayLiteralExpression(up) && ts.isCallExpression(up.parent) && up.parent.expression.getText() === 'z.enum';
}

/** The statement a node is part of, and the one after it in the same block. */
function statementOf(node) {
  let at = node;
  while (at.parent && !ts.isBlock(at.parent) && !ts.isSourceFile(at.parent)) at = at.parent;
  const { statements } = at.parent;
  return { own: at, next: statements[statements.indexOf(at) + 1] };
}

const kyselyWrites = new Set(['insertInto', 'updateTable', 'mergeInto', 'replaceInto']);
const sqlNames = new Set(['sql.table', 'sql.id', 'sql.ref']);
const pushCall = new RegExp(String.raw`^await this(?:\.o)?\.${push.name}\(tx, session, .+, seq\);$`);

/** What one source text does with steps: { sends, writes, uses, pushes }, each entry with its place. */
export function stepSites(source, fileName) {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const sites = { sends: [], writes: [], uses: [], pushes: [] };
  const at = (node) => ({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, place: `${fileName} ${placeOf(node)}` });
  const visit = (node) => {
    const text = textOf(node);
    if (text !== null) {
      if (noticeKind.test(text) && !onlyNames(node)) sites.sends.push({ ...at(node), node });
      if (writesSeq(text)) {
        const { own, next } = statementOf(node);
        // The insert is a statement of its own, straight in the function, and the push is the one after it.
        const direct = ts.isExpressionStatement(own) && ts.isBlock(own.parent) && ts.isMethodDeclaration(own.parent.parent);
        sites.writes.push({ ...at(node), handsOver: direct && next !== undefined && pushCall.test(flat(next)) });
      }
      // The table named by a string in a call is a write this does not read further.
      if (/^(?:public\.)?task_events\b/.test(text) && ts.isCallExpression(node.parent)) {
        const called = node.parent.expression;
        if (sqlNames.has(called.getText()) || (ts.isPropertyAccessExpression(called) && kyselyWrites.has(called.name.text))) {
          sites.writes.push({ ...at(node), handsOver: false });
        }
      }
    }
    if (ts.isIdentifier(node) && node.text === marks.name) sites.uses.push({ ...at(node), node });
    if (ts.isMethodDeclaration(node) && node.name.getText() === push.name) {
      sites.pushes.push({ ...at(node), place: `${fileName} ${node.parent.name?.text ?? ''}.${push.name}`, node });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return sites;
}

/** What is wrong in a set of files, { name: source }. Empty: every push was asked about. */
export function problems(files) {
  const all = Object.entries(files).map(([name, source]) => stepSites(source, name));
  const [sends, writes, uses, pushes] = ['sends', 'writes', 'uses', 'pushes'].map((key) => all.flatMap((sites) => sites[key]));
  const found = [];
  const where = ({ place, line }) => `${place} (line ${String(line)})`;

  for (const one of sends) if (one.place !== push.place) found.push('sends the notice itself: ' + where(one));
  if (sends.filter((one) => one.place === push.place).length !== 1) found.push('the push function does not send one notice');

  for (const one of writes) {
    if (!writers.includes(one.place)) found.push('stores a step with a seq: ' + where(one));
    else if (!one.handsOver) found.push('does not hand its step to the push function next: ' + where(one));
  }
  for (const place of writers) {
    if (writes.filter((one) => one.place === place).length !== 1) found.push('does not store one step: ' + place);
  }

  if (pushes.length !== 1 || pushes[0].place !== push.place) found.push('there is not one push function: ' + pushes.map(where).join(', '));
  const [first, ...rest] = pushes[0]?.node.body?.statements ?? [];
  if (!first || flat(first) !== askedAndGranted || rest.length !== 1) found.push('the push function does not first look at what was granted');

  let clearedFirst = false;
  let recorded = 0;
  for (const one of uses) {
    const { own, next } = statementOf(one.node);
    const text = flat(own);
    if (one.place === push.place && text === askedAndGranted) continue;
    if (one.place === marks.place && text === clearGrant) {
      const block = own.parent;
      clearedFirst ||= ts.isBlock(block) && ts.isMethodDeclaration(block.parent) && block.statements[0] === own;
      continue;
    }
    if (one.place === marks.place && ts.isIfStatement(own) && text.startsWith(`if (granted) ${marks.name}.set(tx, `)
      && next !== undefined && flat(next) === 'return { granted, refusal: null };') {
      if (one.node.parent.name?.text === 'set') recorded += 1;
      continue;
    }
    if (one.place === 'orchestration.ts top level' && text === `const ${marks.name} = new WeakMap<DbTransaction, Set<string>>();`) continue;
    found.push('uses the record of what was granted: ' + where(one));
  }
  if (!clearedFirst) found.push(grantResetProblem);
  if (recorded !== 1) found.push('what was granted is not recorded in one place');
  return found;
}

describe('a step is pushed only by the transaction that asked about its task', () => {
  const dir = fileURLToPath(new URL('../apps/api/src/', import.meta.url));
  const names = readdirSync(dir, { recursive: true }).filter((name) => /\.ts$/.test(name) && !/\.test\.ts$/.test(name));
  const now = problems(Object.fromEntries(names.map((name) => [name, readFileSync(dir + name, 'utf8')])));

  test('one function sends the notice of a step, and every place that stores one with a seq hands it over', () => {
    expect(now, `a step or text piece reaches its asker's socket without a question about the task's access. Store it in one of
${writers.join(', ')}, and push it only with Orchestrator.${push.name}, which sends nothing
unless taskAccessChecks granted the task in the same transaction. A new place that stores one is added to this list once its
callers ask, or once it is meant to be stored only.`).toEqual([]);
  });

  test('no migration stores a step with a seq or sends its notice', () => {
    const migrations = fileURLToPath(new URL('../apps/api/migrations/', import.meta.url));
    const files = readdirSync(migrations).filter((name) => name.endsWith('.sql'));
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter((name) => {
      const text = readFileSync(migrations + name, 'utf8');
      return writesSeq(text) || noticeKind.test(withoutComments(text));
    })).toEqual([]);
  });

  // The smallest code with the shape of the real one, and one change of it at a time.
  const insert = (task) => `await sql\`insert into task_events (tenant_id, task_id, type, payload, seq)
      values (\${session.tenantId}, \${${task}}, 'step', \${body}, \${seq})\`.execute(tx);`;
  const good = {
    'chat.ts': "export type RealtimeKind = 'task.updated' | 'task.stream';",
    'realtime.ts': `const noticeSchema = z.object({ kind: z.enum(['task.updated', 'task.stream']) });
      function read(kind) { if (kind === 'task.stream') return 1; switch (kind) { case 'task.stream': return 2; } }`,
    'dm.ts': `export class AgentDm {
      async stream(tx, session, task, event) {
        ${insert('task.id')}
        await this.o.pushStep(tx, session, task, seq);
      }
      async streamState(tx, session, task, event) {
        ${insert('task.id')}
        await this.o.pushStep(tx, session, task, seq);
        return true;
      }
    }`,
    'orchestration.ts': `const accessGranted = new WeakMap<DbTransaction, Set<string>>();
    export class Orchestrator {
      async pushStep(tx, session, task, seq) {
        if (!accessGranted.get(tx)?.has(task.id)) return;
        await notify(tx, { kind: 'task.stream', conversation_id: task.id, seq });
      }
      private async channelArchivedNote(tx, session, taskId) {
        ${insert('taskId')}
        await this.pushStep(tx, session, { id: taskId, origin_user_id: session.userId }, seq);
      }
      async taskAccessChecks(tx, session, task) {
        accessGranted.get(tx)?.delete(task.id);
        if (!found) return denied;
        const granted = all ? { found } : null;
        if (granted) accessGranted.set(tx, (accessGranted.get(tx) ?? new Set<string>()).add(task.id));
        return { granted, refusal: null };
      }
      async engineChanged(tx) {
        await sql\`insert into task_events (tenant_id, task_id, type, payload) values (\${a}, \${b}, 'engine_changed', \${c})\`.execute(tx);
      }
    }`,
  };
  /** The problems after one change of one file, which has to be there. */
  const after = (name, from, to) => {
    expect(good[name]).toContain(from);
    return problems({ ...good, [name]: good[name].replace(from, () => to) });
  };
  const more = (code) => problems({ ...good, 'more.ts': code });

  test('the finder passes the shape of the real code', () => {
    expect(problems(good)).toEqual([]);
  });

  test('the finder requires the access check to clear the previous grant first', () => {
    const guard = 'if (!found) return denied;';
    expect(after('orchestration.ts', clearGrant, '')).toEqual([grantResetProblem]);
    expect(after('orchestration.ts', clearGrant + '\n        ' + guard, guard + '\n        ' + clearGrant))
      .toEqual([grantResetProblem]);
  });

  test('the finder flags one more notice', () => {
    const flagged = [expect.stringMatching(/^sends the notice itself: more\.ts /)];
    expect(more("async function other(tx) { await notify(tx, { scope: 'agent', kind: 'task.stream', seq }); }")).toEqual(flagged);
    expect(more("const other = async (o, tx) => { await o.notice(tx, session, 'task.stream', id); };")).toEqual(flagged);
    expect(more("const kind = 'task.stream';")).toEqual(flagged);
    expect(more("const kind = `task.stream`;")).toEqual(flagged);
    expect(more(`await sql\`select pg_notify('ch', '{"kind":"task.stream"}')\`.execute(tx);`)).toEqual(flagged);
    expect(after('dm.ts', 'await this.o.pushStep(tx, session, task, seq);\n        return true;',
      "await this.o.pushStep(tx, session, task, seq);\n        await notify(tx, { kind: 'task.stream', seq });\n        return true;"))
      .toEqual([expect.stringMatching(/^sends the notice itself: dm\.ts AgentDm\.streamState /)]);
  });

  test('the finder flags one more place that stores a step', () => {
    const flagged = [expect.stringMatching(/^stores a step with a seq: more\.ts /)];
    expect(more(`async function other(tx) { ${insert('id')} await o.pushStep(tx, session, task, seq); }`)).toEqual(flagged);
    expect(more('await sql`INSERT INTO public."task_events" ("tenant_id", "seq") values (${a}, ${b})`.execute(tx);')).toEqual(flagged);
    expect(more('await sql`insert into task_events select * from other`.execute(tx);')).toEqual(flagged);
    expect(more('await sql`insert into task_events (${columns}) values (${a})`.execute(tx);')).toEqual(flagged);
    expect(more("await pool.query('insert into task_events (tenant_id, seq) values ($1, $2)', [a, b]);")).toEqual(flagged);
    expect(more("await sql.raw('insert into task_events (tenant_id, ' + rest).execute(tx);")).toEqual(flagged);
    expect(more("await tx.insertInto('task_events').values({ seq }).execute();")).toEqual(flagged);
    expect(more("await sql`insert into ${sql.table('task_events')} (seq) values (1)`.execute(tx);")).toEqual(flagged);
    expect(more('await sql`update task_events set seq = ${seq} where id = ${id}`.execute(tx);')).toEqual(flagged);
    // Without a seq a row is on no page and in no push; reading one is no write.
    expect(more('await sql`insert into task_events (tenant_id, type) values (${a}, ${b})`.execute(tx);')).toEqual([]);
    expect(more('await sql`select seq from task_events where seq > ${after} order by seq`.execute(tx);')).toEqual([]);
    // The same name in another class or file is another place, and a second insert in a known one is one more.
    expect(more(`class AgentDm { async stream(tx) { ${insert('id')} await this.o.pushStep(tx, session, task, seq); } }`)).toEqual(flagged);
    expect(after('dm.ts', 'return true;', `${insert('id')} await this.o.pushStep(tx, session, task, seq);`))
      .toEqual(['does not store one step: dm.ts AgentDm.streamState']);
  });

  test('the finder flags a step that is not handed to the push function', () => {
    const flagged = [expect.stringMatching(/^does not hand its step to the push function next: /)];
    const call = 'await this.o.pushStep(tx, session, task, seq);';
    expect(after('dm.ts', call, '')).toEqual(flagged);
    expect(after('dm.ts', call, 'if (event.type) ' + call)).toEqual(flagged);
    expect(after('dm.ts', call, 'if (!event.type) return; ' + call)).toEqual(flagged);
    expect(after('dm.ts', call, '// ' + call)).toEqual(flagged);
  });

  test('the finder flags a push that does not look at what was granted, and one more record of it', () => {
    const blind = ['the push function does not first look at what was granted'];
    expect(after('orchestration.ts', askedAndGranted, '')).toEqual(blind);
    expect(after('orchestration.ts', askedAndGranted, askedAndGranted.replace('!', ''))).toContain(blind[0]);
    expect(after('orchestration.ts', askedAndGranted, askedAndGranted.replace(') return;', ' && task.id) return;'))).toContain(blind[0]);

    const used = [expect.stringMatching(/^uses the record of what was granted: orchestration\.ts /)];
    const record = 'accessGranted.set(tx, new Set([task.id]));';
    expect(after('orchestration.ts', 'async engineChanged(tx) {', 'async engineChanged(tx) { ' + record)).toEqual(used);
    expect(after('orchestration.ts', 'async engineChanged(tx) {', 'async engineChanged(tx) { const other = accessGranted;')).toEqual(used);
    expect(after('orchestration.ts', 'if (!found) return denied;', record + ' if (!found) return denied;')).toEqual(used);
    expect(after('orchestration.ts', 'if (granted) accessGranted', 'if (found) accessGranted'))
      .toContain('what was granted is not recorded in one place');
    expect(after('orchestration.ts', 'const accessGranted', 'export const accessGranted')).toEqual(used);
    expect(more("import { accessGranted } from './orchestration.ts';"))
      .toEqual([expect.stringMatching(/^uses the record of what was granted: more\.ts /)]);
  });
});
