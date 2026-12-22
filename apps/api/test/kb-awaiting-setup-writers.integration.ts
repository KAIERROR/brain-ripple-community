import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

/**
 * Only saveSpace ends a folder's waiting, and only the sync creates folders. The database refuses the rest when it runs;
 * this says so when it is written. It reads the SQL of the server and of the migrations: every UPDATE of kb_spaces has to
 * name its columns in plain words, and awaiting_setup is written only as the words `true` and `false`.
 * The same for whose folder it is (owner_id): saveSpace alone sets it, because it also marks the folder's documents again.
 */
interface Found { writes: string[]; refused: string[] }
const reasons = {
  clears: 'awaiting_setup is set outside saveSpace',
  expression: 'awaiting_setup is set to something other than the word false',
  columns: 'the columns of an update of kb_spaces cannot be read',
  creates: 'a folder is created outside the sync',
  born: 'a folder is created without the word true for awaiting_setup',
  piece: 'awaiting_setup is set by a piece of SQL without its table',
  owner: 'owner_id is set outside saveSpace; a new path that changes the owner must compute the held marks again in the same transaction',
  other: 'kb_spaces is written by something other than UPDATE and INSERT',
  composed: 'kb_spaces or awaiting_setup is put together or named outside a sql template',
  guard: 'the trigger that guards the first setting is changed or switched off',
} as const;

const table = String.raw`(?:only\s+)?(?:(?:public|"public")\.)?"?kb_spaces"?(?![\w"])`;
const plainSql = (text: string) => text.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
/** Splits at the commas that are not inside brackets or quotes. */
function parts(text: string) {
  const found = [''];
  let depth = 0;
  let quoted = false;
  for (const char of text) {
    if (char === '\'') quoted = !quoted;
    if (!quoted && char === '(') depth += 1;
    if (!quoted && char === ')') depth -= 1;
    if (char === ',' && depth === 0 && !quoted) found.push('');
    else found[found.length - 1] += char;
  }
  return found.map((part) => part.trim());
}

/** What one piece of SQL writes to kb_spaces. A value put in by the server reads as `$`. `where` is who writes it. */
function readSql(sqlText: string, where: string, allowed: { clears: boolean; creates: boolean; owner: boolean }, found: Found) {
  const text = plainSql(sqlText);
  const refuse = (reason: keyof typeof reasons) => found.refused.push(where + ': ' + reasons[reason]);
  const updates = [...text.matchAll(new RegExp(String.raw`\bupdate\s+${table}([\s\S]*?)(?=;|$)`, 'gi'))];
  for (const [, rest] of updates) {
    const set = /^\s*(?:(?:as\s+)?(?!set\b)\w+\s+)?set\b([\s\S]*?)(?:\b(?:from|where|returning)\b|$)/i.exec(rest);
    for (const assignment of set ? parts(set[1]) : ['']) {
      const [, column, value] = /^"?(\w+)"?\s*=\s*([\s\S]+)$/.exec(assignment) ?? [];
      if (!column) refuse('columns');
      else if (column.toLowerCase() === 'awaiting_setup') {
        // An update in a migration's function body or EXECUTE string runs on to the quote that ends it.
        if (!/^false$/i.test(value.replace(/\s*(?:\$\w*\$|')$/, ''))) refuse('expression');
        else if (allowed.clears) found.writes.push(where + ' clears');
        else refuse('clears');
      } else if (column.toLowerCase() === 'owner_id' && !allowed.owner) refuse('owner');
    }
  }
  const inserts = [...text.matchAll(new RegExp(String.raw`\binsert\s+into\s+${table}([\s\S]*?)(?=;|$)`, 'gi'))];
  for (const [, rest] of inserts) {
    const [, columns, values] = /^\s*\(([^()]*)\)\s*values\s*\(([^()]*)\)\s*$/i.exec(rest) ?? [];
    const at = columns ? parts(columns).findIndex((column) => /^"?awaiting_setup"?$/i.test(column)) : -1;
    if (at < 0 || !/^true$/i.test(parts(values)[at] ?? '')) refuse('born');
    else if (parts(columns).some((column) => /^"?owner_id"?$/i.test(column))) refuse('owner');
    else if (allowed.creates) found.writes.push(where + ' creates');
    else refuse('creates');
  }
  if (updates.length === 0 && /(?<![\w."])"?awaiting_setup"?\s*=/i.test(text)) refuse('piece');
  if (new RegExp(String.raw`\b(?:merge\s+into|copy|truncate(?:\s+table)?|delete\s+from)\s+${table}`, 'i').test(text)) refuse('other');
}

const named = /(?<!\w)(?:kb_spaces|awaiting_setup)(?!\w)/;
const onlySql = new Set(['raw', 'ref', 'table', 'id', 'lit', 'updateTable', 'insertInto', 'mergeInto', 'replaceInto', 'query']);

/** The text a constant expression gives, when the source alone says so. */
function constantText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return constantText(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return (constantText(node.left) ?? '\0') + (constantText(node.right) ?? '\0');
  }
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => (constantText(span.expression) ?? '\0') + span.literal.text).join('');
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join'
    && ts.isArrayLiteralExpression(node.expression.expression)) {
    const between = node.arguments.length > 0 ? constantText(node.arguments[0]) ?? '\0' : ',';
    return node.expression.expression.elements.map((element) => constantText(element) ?? '\0').join(between);
  }
  return undefined;
}

function functionAround(node: ts.Node, file: ts.SourceFile) {
  const around = ts.findAncestor(node, (at): at is ts.MethodDeclaration | ts.FunctionDeclaration =>
    (ts.isMethodDeclaration(at) || ts.isFunctionDeclaration(at)) && at.name !== undefined);
  return around?.name?.getText(file) ?? '(file)';
}

/** What the SQL in one file of the server writes to kb_spaces. */
function readServer(source: string, name: string): Found {
  const found: Found = { writes: [], refused: [] };
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    const where = name + ' ' + functionAround(node, file);
    const refuse = (reason: keyof typeof reasons) => found.refused.push(where + ': ' + reasons[reason]);
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText(file) === 'sql') {
      const { template } = node;
      const text = ts.isNoSubstitutionTemplateLiteral(template) ? template.text
        : template.head.text + template.templateSpans.map((span) => '$' + span.literal.text).join('');
      readSql(text, where, { clears: where === 'kb.ts saveSpace', creates: where === 'kb.ts indexCommit',
        owner: where === 'kb.ts saveSpace' }, found);
      if (!ts.isNoSubstitutionTemplateLiteral(template)) template.templateSpans.forEach((span) => { visit(span.expression); });
      return;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && onlySql.has(node.expression.name.text)
      && node.arguments.some((argument) => named.test(constantText(argument) ?? ''))) {
      refuse('composed');
      return;
    }
    const text = constantText(node);
    if (text !== undefined && named.test(text) && (!ts.isStringLiteralLike(node) || /\b(?:update|insert|merge|set)\b/i.test(text))) {
      refuse('composed');
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The same of one migration. A migration may change other columns of kb_spaces, and neither ends a folder's waiting nor
 *  touches the trigger that guards it. Text joined with || reads as one. */
function readMigration(source: string, name: string): Found {
  const found: Found = { writes: [], refused: [] };
  const text = plainSql(source).replace(/'\s*\|\|\s*'/g, '');
  readSql(text, name, { clears: false, creates: false, owner: false }, found);
  const refuse = (reason: keyof typeof reasons) => found.refused.push(name + ': ' + reasons[reason]);
  if (/\bformat\s*\([^;]*(?<!\w)(?:kb_spaces|awaiting_setup)(?!\w)/i.test(text)) refuse('composed');
  if (/\bsession_replication_role\b/i.test(text)
    || new RegExp(String.raw`\balter\s+table\s+${table}[^;]*\b(?:disable\s+trigger|(?:alter|drop)\s+(?:column\s+)?"?awaiting_setup)`, 'i').test(text)
    || /\b(?:drop|alter)\s+(?:trigger|function)\s+(?:if\s+exists\s+)?"?(?:br_)?kb_spaces_first_setup_guard/i.test(text)
    || /\bcreate\s+or\s+replace\s+(?:trigger|function)\s+"?(?:br_)?kb_spaces_first_setup_guard/i.test(text)) refuse('guard');
  return found;
}

/** A trigger of kb_spaces may set a column of the row it is given. Its function can be in another migration than the trigger. */
function readTriggers(migrations: { name: string; text: string }[]) {
  const files = migrations.map(({ name, text }) => ({ name, text: plainSql(text) }));
  const trigger = new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s[^;]*?\bon\s+${table}[^;]*?\bexecute\s+(?:function|procedure)\s+(?:"?public"?\.)?"?(\w+)`, 'gi');
  const functions = new Set(files.flatMap(({ text }) => [...text.matchAll(trigger)].map(([, run]) => run.toLowerCase())));
  const made = /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:"?public"?\.)?"?(\w+)"?\s*\([^;]*?\$(\w*)\$([\s\S]*?)\$\2\$/gi;
  const assigned = /(?:;|\b(?:begin|then|else|loop)\b)\s*new\."?owner_id"?\s*:?=|\binto\s+(?:strict\s+)?(?:[\w."]+\s*,\s*)*new\."?owner_id"?/i;
  const refused = files.flatMap(({ name, text }) => [...text.matchAll(made)]
    .filter(([, run, , body]) => functions.has(run.toLowerCase()) && assigned.test(body))
    .map(([, run]) => name + ' ' + run + ': ' + reasons.owner));
  return { functions, refused };
}

const filesOf = (folder: URL, ending: RegExp) => readdirSync(folder, { recursive: true, encoding: 'utf8' })
  .filter((name) => ending.test(name) && !name.endsWith('.test.ts')).sort().map((name) => ({ name, text: readFileSync(new URL(name, folder), 'utf8') }));

void test('only saveSpace clears awaiting_setup and only the sync creates folders', () => {
  const server = filesOf(new URL('../src/', import.meta.url), /\.ts$/).map(({ name, text }) => readServer(text, name));
  const migrations = filesOf(new URL('../migrations/', import.meta.url), /\.sql$/).map(({ name, text }) => readMigration(text, name));
  assert.ok(server.length > 50 && migrations.length > 100, 'it read them');
  const all = [...server, ...migrations];
  assert.deepEqual(all.flatMap(({ refused }) => refused), []);
  assert.deepEqual(all.flatMap(({ writes }) => writes).sort(), ['kb.ts indexCommit creates', 'kb.ts saveSpace clears']);
});

void test('only saveSpace sets whose folder it is', () => {
  const server = filesOf(new URL('../src/', import.meta.url), /\.ts$/);
  const migrations = filesOf(new URL('../migrations/', import.meta.url), /\.sql$/);
  const triggers = readTriggers(migrations);
  const refused = [...server.map(({ name, text }) => readServer(text, name)), ...migrations.map(({ name, text }) => readMigration(text, name)), triggers]
    .flatMap((found) => found.refused).filter((one) => one.endsWith(': ' + reasons.owner));
  assert.deepEqual(refused, []);

  // It reads the real ones: the same method under another name is refused, and the triggers there are now are found.
  const service = server.find(({ name }) => name === 'kb.ts')?.text ?? '';
  assert.deepEqual(readServer(service.replace('async saveSpace(', 'async otherPath('), 'kb.ts').refused.filter((one) => one.endsWith(': ' + reasons.owner)),
    ['kb.ts otherPath: ' + reasons.owner]);
  assert.ok(triggers.functions.has('br_kb_spaces_first_setup_guard'));

  // A trigger function in one migration, the trigger in another; and one of another table.
  const sets = (body: string) => ({ name: '998-function.sql', text: 'CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ' + body + ' RETURN NEW; END $$;' });
  const on = (name: string) => ({ name: '999-trigger.sql', text: 'CREATE TRIGGER t BEFORE UPDATE OF kind ON ' + name + ' FOR EACH ROW WHEN (NEW.kind = \'personal\') EXECUTE FUNCTION f();' });
  for (const body of ['NEW.owner_id := br_user();', 'IF NEW.owner_id IS NULL THEN new."owner_id" = \'a\'; END IF;', 'SELECT p.id INTO NEW.owner_id FROM people p;']) {
    assert.deepEqual(readTriggers([sets(body), on('kb_spaces')]).refused, ['998-function.sql f: ' + reasons.owner], body);
    assert.deepEqual(readTriggers([sets(body), on('data_tables')]).refused, [], body);
  }
  assert.deepEqual(readTriggers([sets('IF NEW.owner_id = OLD.owner_id THEN RETURN NEW; END IF; INSERT INTO seen VALUES (NEW.id, NEW.owner_id);'),
    on('kb_spaces')]).refused, [], 'reading it is fine');
});

void test('each other way of writing it is refused for its own reason', () => {
  const inServer = (body: string, method = 'other', file = 'kb.ts') =>
    readServer('class Service { async ' + method + '(tx) { ' + body + ' } }', file);
  const tick = (text: string) => 'await sql`' + text + '`.execute(tx);';
  const server: [string, keyof typeof reasons, Found][] = [
    ['another function', 'clears', inServer(tick('update kb_spaces set kind = ${kind}, awaiting_setup = false where id = ${id}'))],
    ['another file', 'clears', inServer(tick('update kb_spaces set awaiting_setup = false'), 'saveSpace', 'other.ts')],
    ['written another way', 'clears', inServer(tick('UPDATE ONLY public."kb_spaces" AS s\n SET "awaiting_setup"=FALSE'))],
    ['a value', 'expression', inServer(tick('update kb_spaces set awaiting_setup = ${done}'), 'saveSpace')],
    ['an expression', 'expression', inServer(tick('update kb_spaces set awaiting_setup = not awaiting_setup'), 'saveSpace')],
    ['a column put in', 'columns', inServer(tick('update kb_spaces set ${sql.ref(column)} = false'))],
    ['an assignment put in', 'columns', inServer(tick('update kb_spaces set kind = ${kind}, ${more}'))],
    ['several columns at once', 'columns', inServer(tick('update kb_spaces set (kind, awaiting_setup) = (${kind}, false)'))],
    ['a piece', 'piece', inServer('const more = sql`awaiting_setup = false`;')],
    ['a table put in', 'piece', inServer(tick('update ${sql.table(name)} set awaiting_setup = false'))],
    ['sql.raw', 'composed', inServer('await sql.raw(\'update kb_spaces set awaiting_setup = false\').execute(tx);')],
    ['sql.table', 'composed', inServer(tick('update ${sql.table(\'kb_spaces\')} set frozen_at = null'))],
    ['a name in two parts', 'composed', inServer('const column = \'awaiting\' + \'_setup\';')],
    ['a name in a list', 'composed', inServer('const column = [\'awaiting\', \'setup\'].join(\'_\');')],
    ['a name in a template', 'composed', inServer('const column = `${\'awaiting\'}_setup`;')],
    ['the query builder', 'composed', inServer('await tx.updateTable(\'kb_spaces\').set(values).execute();')],
    ['a folder of another function', 'creates', inServer(tick('insert into kb_spaces (id, awaiting_setup) values (${id}, true)'))],
    ['a folder already set up', 'born', inServer(tick('insert into kb_spaces (id, awaiting_setup) values (${id}, false)'), 'indexCommit')],
    ['a folder that does not say', 'born', inServer(tick('insert into kb_spaces (id, kind) values (${id}, ${kind})'), 'indexCommit')],
    ['an upsert', 'born', inServer(tick('insert into kb_spaces (id, awaiting_setup) values (${id}, true) on conflict (id) do nothing'), 'indexCommit')],
    ['an owner in another function', 'owner', inServer(tick('update kb_spaces set owner_id = ${owner}, updated_at = now() where id = ${id}'))],
    ['an owner in another file', 'owner', inServer(tick('update public.kb_spaces s set kind = \'personal\', "owner_id" = null'), 'saveSpace', 'other.ts')],
    ['a new folder that has an owner', 'owner', inServer(tick('insert into kb_spaces (id, owner_id, awaiting_setup) values (${id}, ${owner}, true)'), 'indexCommit')],
    ['a merge', 'other', inServer(tick('merge into kb_spaces s using x on x.id = s.id when matched then do nothing'))],
  ];
  const inMigration = (text: string) => readMigration(text, '999-new.sql');
  const migrations: [string, keyof typeof reasons, Found][] = [
    ['an update', 'clears', inMigration('UPDATE kb_spaces SET awaiting_setup = false WHERE folder = \'a\';')],
    ['an update in a function', 'clears', inMigration('CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ UPDATE kb_spaces s SET kind = \'tenant\', awaiting_setup = false $$;')],
    ['an update in joined text', 'clears', inMigration('DO $$ BEGIN EXECUTE \'UPDATE kb_\' || \'spaces SET awaiting_setup = false\'; END $$;')],
    ['an owner', 'owner', inMigration('UPDATE kb_spaces SET owner_id = NULL WHERE kind = \'personal\';')],
    ['an owner in a function', 'owner', inMigration('CREATE FUNCTION f(p text) RETURNS void LANGUAGE sql AS $$ UPDATE kb_spaces s SET kind = \'personal\', owner_id = p $$;')],
    ['an owner in joined text', 'owner', inMigration('DO $$ BEGIN EXECUTE \'UPDATE kb_\' || \'spaces SET owner_id = NULL\'; END $$;')],
    ['an expression', 'expression', inMigration('UPDATE kb_spaces SET awaiting_setup = (kind IS NULL);')],
    ['an insert', 'born', inMigration('INSERT INTO kb_spaces (id, kind) SELECT id, kind FROM old;')],
    ['format', 'composed', inMigration('SELECT format(\'UPDATE %I SET x = 1\', \'kb_spaces\');')],
    ['the trigger off', 'guard', inMigration('ALTER TABLE kb_spaces DISABLE TRIGGER ALL;')],
    ['the trigger gone', 'guard', inMigration('DROP TRIGGER kb_spaces_first_setup_guard ON kb_spaces;')],
    ['the trigger replaced', 'guard', inMigration('CREATE OR REPLACE FUNCTION br_kb_spaces_first_setup_guard() RETURNS trigger AS $$ $$;')],
    ['no triggers at all', 'guard', inMigration('SET session_replication_role = replica;')],
  ];
  for (const [name, reason, { writes, refused }] of [...server, ...migrations]) {
    assert.ok(refused.some((one) => one.endsWith(': ' + reasons[reason])), name + ': ' + JSON.stringify(refused));
    assert.deepEqual(writes, [], name);
  }

  // And what is fine.
  assert.deepEqual(inServer(tick('update kb_spaces set kind = ${kind}, awaiting_setup = false, updated_at = now() where id = ${id}'), 'saveSpace'),
    { writes: ['kb.ts saveSpace clears'], refused: [] });
  assert.deepEqual(inServer(tick('insert into kb_spaces (id, kind, awaiting_setup) values (${id}, \'tenant\', true)'), 'indexCommit'),
    { writes: ['kb.ts indexCommit creates'], refused: [] });
  for (const fine of [inServer(tick('update kb_spaces set classification = ${level} where not awaiting_setup')),
    inServer(tick('update kb_spaces set kind = \'personal\', owner_id = ${owner} where id = ${id}'), 'saveSpace'),
    inServer(tick('update kb_spaces set frozen_at = null where owner_id = ${owner}')),
    inServer(tick('select awaiting_setup from kb_spaces where id = ${id} for update')),
    inServer('if (error.constraint === \'kb_spaces_project_level\') return { awaiting_setup: row.awaiting_setup };'),
    inMigration('UPDATE kb_spaces SET frozen_at = NULL WHERE kind = \'personal\'; -- awaiting_setup = false'),
    inMigration('ALTER TABLE kb_spaces ADD COLUMN note text;')]) assert.deepEqual(fine, { writes: [], refused: [] });
});
