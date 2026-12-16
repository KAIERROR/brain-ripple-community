import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

const tables = /^(public\.)?(member|invitation)(\s+as\s+\w+)?$/;
const joins = new Set(['innerJoin', 'leftJoin', 'rightJoin', 'fullJoin']);
const kysely = new Set(['selectFrom', 'updateTable', 'insertInto', 'deleteFrom', ...joins]);
// The calls whose arguments are a condition or a written value.
const binding = new Set(['where', 'whereRef', 'on', 'onRef', 'values']);
const name = String.raw`(public\.)?"?(member|invitation)"?(?![\w"])`;
// FROM, JOIN, UPDATE, INSERT INTO, or a comma join (from a, member m).
const inSql = new RegExp(String.raw`\b(from|join|update|into)\s+${name}|\bfrom\s+[^;()]*?,\s*${name}`, 'i');
// "organizationId" compared (either side) or, in an insert into member or invitation, a column written.
const sqlBinds = new RegExp(String.raw`"organizationId"\s*(=|in\b)|=\s*(\w+\.)?"organizationId"|\binto\s+${name}\s*\([^)]*"organizationId"`, 'i');
const withoutComments = (text) => text.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');

/** The template's own text, without nested sql`` fragments (each is checked on its own) and without comments. */
function ownText(node) {
  const text = ts.isNoSubstitutionTemplateLiteral(node.template) ? node.template.text
    : [node.template.head.text, ...node.template.templateSpans.map((span) => span.literal.text)].join(' ');
  return withoutComments(text);
}

/** True when a subtree names organizationId as a column ('organizationId', 'm.organizationId', { organizationId }). */
function namesCompany(node) {
  let found = false;
  const visit = (child) => {
    if (found) return;
    if (ts.isStringLiteralLike(child) && /(^|\.)organizationId$/.test(child.text)) found = true;
    else if ((ts.isPropertyAssignment(child) || ts.isShorthandPropertyAssignment(child)) && child.name.getText().replace(/['"]/g, '') === 'organizationId') found = true;
    else if (ts.isTaggedTemplateExpression(child) && sqlBinds.test(ownText(child))) found = true;
    else ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/** Every query of member or invitation in one source text: { line, text, scoped }. */
export function memberQueries(source, fileName = 'file.ts') {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found = [];
  const at = (node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && kysely.has(node.expression.name.text)
      && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && tables.test(node.arguments[0].text)) {
      // A join's own condition, then every where/on/values call of the chain above it.
      let scoped = joins.has(node.expression.name.text) && node.arguments.slice(1).some(namesCompany);
      let top = node;
      while (ts.isPropertyAccessExpression(top.parent) && ts.isCallExpression(top.parent.parent) && top.parent.parent.expression === top.parent) {
        top = top.parent.parent;
        if (binding.has(top.expression.name.text) && top.arguments.some(namesCompany)) scoped = true;
      }
      found.push({ line: at(node), text: node.getText(file).split('\n')[0].trim().slice(0, 100), scoped });
    }
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'sql.raw' && /\b(member|invitation)\b/.test(node.getText(file))) {
      found.push({ line: at(node), text: node.getText(file).split('\n')[0].trim().slice(0, 100), scoped: false });
    }
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText(file).endsWith('sql')) {
      const own = ownText(node);
      if (inSql.test(own)) found.push({ line: at(node), text: own.trim().split('\n')[0].slice(0, 100), scoped: sqlBinds.test(own) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('member and invitation queries bind the company (security E-3)', () => {
  const dir = fileURLToPath(new URL('../apps/api/src/', import.meta.url));
  const files = readdirSync(dir, { recursive: true }).filter((name) => /\.ts$/.test(name) && !/\.test\.ts$/.test(name));
  const queries = files.flatMap((name) => memberQueries(readFileSync(dir + name, 'utf8'), name).map((query) => ({ file: name, ...query })));

  test('every query in apps/api/src binds "organizationId"', () => {
    const unscoped = queries.filter((query) => !query.scoped).map((query) => `apps/api/src/${query.file}:${query.line} ${query.text}`);
    expect(unscoped, `member and invitation have no row level security: every query must bind the company in a condition
or a written value. Add .where('organizationId', '=', session.tenantId) (or "organizationId" = \${tenantId} in sql\`\`;
a join: on m."organizationId" = <table>.tenant_id; an insert: values({ organizationId, ... })). Selecting the column
or naming it in a comment does not count.`)
      .toEqual([]);
    // The finder still sees the code: 13 queries on main a1755d17 (security E-3). Fewer means it stopped finding them.
    expect(queries.length).toBeGreaterThanOrEqual(13);
  });

  test('the finder flags what it should and passes what it should', () => {
    const flagged = (code) => memberQueries(code).map((query) => query.scoped);
    expect(flagged("await tx.selectFrom('member').select('id').where('userId', '=', id).execute();")).toEqual([false]);
    expect(flagged("await tx.updateTable('invitation').set({ status }).where('id', '=', id).execute();")).toEqual([false]);
    expect(flagged("await tx.insertInto('member').values({ id, userId, role }).execute();")).toEqual([false]);
    expect(flagged("await tx.selectFrom('agents').innerJoin('member as m', 'm.userId', 'agents.owner_id').selectAll().execute();")).toEqual([false]);
    expect(flagged('await sql`select 1 from "member" m where m."userId" = ${id}`.execute(tx);')).toEqual([false]);
    expect(flagged('await sql`update invitation set status = ${s} where id = ${id}`.execute(tx);')).toEqual([false]);
    expect(flagged("await tx.selectFrom('member').select('organizationId').where('userId', '=', id).execute();")).toEqual([false]);
    expect(flagged('await sql`select "organizationId" from member where "userId" = ${id}`.execute(tx);')).toEqual([false]);
    expect(flagged("await tx.selectFrom('member') // organizationId comes later\n  .select('id').where('userId', '=', id).execute();")).toEqual([false]);
    expect(flagged('await sql`select 1 from member -- "organizationId" = later\n where "userId" = ${id}`.execute(tx);')).toEqual([false]);
    expect(flagged("await tx.updateTable('member').set({ organizationId: t }).where('id', '=', id).execute();")).toEqual([false]);
    expect(flagged('await sql`select 1 from public.member where "userId" = ${id}`.execute(tx);')).toEqual([false]);
    expect(flagged('await sql`select 1 from agents a, member m where m."userId" = a.owner_id`.execute(tx);')).toEqual([false]);
    expect(flagged('await sql`select 1 from public."member" where "userId" = ${id}`.execute(tx);')).toEqual([false]);
    expect(flagged("await tx.selectFrom('public.member').select('id').where('userId', '=', id).execute();")).toEqual([false]);
    expect(flagged("await sql.raw('select 1 from member where \"organizationId\" = ' + t).execute(tx);")).toEqual([false]);

    expect(flagged("await tx.selectFrom('member').select('id').where('userId', '=', id).where('organizationId', '=', t).execute();")).toEqual([true]);
    expect(flagged("await tx.insertInto('member').values({ id, organizationId: t, userId, role }).execute();")).toEqual([true]);
    expect(flagged("await tx.insertInto('member').values({ id, organizationId, userId }).execute();")).toEqual([true]);
    expect(flagged("await tx.insertInto('member').values({ id: f(a, (b)), organizationId: t }).execute();")).toEqual([true]);
    expect(flagged("await tx.selectFrom('agents').innerJoin('member as m', 'm.organizationId', 'agents.tenant_id').selectAll().execute();")).toEqual([true]);
    expect(flagged("await tx.selectFrom('agents').innerJoin('member as m', (j) => j.onRef('m.organizationId', '=', 'agents.tenant_id')).selectAll().execute();")).toEqual([true]);
    expect(flagged('await sql`select 1 from member_tiers t join "member" m on m."organizationId" = t.tenant_id`.execute(tx);')).toEqual([true]);
    expect(flagged('await sql`select 1 from invitation where id = ${id} and "organizationId" = ${t}`.execute(tx);')).toEqual([true]);
    expect(flagged('await sql`insert into "member" (id, "organizationId", "userId") values (${a}, ${t}, ${u})`.execute(tx);')).toEqual([true]);
    // Other tables whose names start the same are not member or invitation.
    expect(flagged("await tx.selectFrom('member_tiers').selectAll().execute();")).toEqual([]);
    expect(flagged('await sql`select * from member_tiers where user_id = ${id}`.execute(tx);')).toEqual([]);
  });
});
