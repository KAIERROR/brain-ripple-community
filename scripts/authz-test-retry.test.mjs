import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

const builders = new Set(['createApp', 'createAuthenticated', 'createAuthenticatedApp']);
const propertyName = (property) => property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
  ? property.name.text : undefined;

/** The problems in one test file's source, with line numbers. */
export function retryProblems(fileName, source) {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const problems = [];
  const at = (node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const visit = (node) => {
    // Review: an alias (import { AuthzSync as S }) or a subclass needs the class itself; only type imports are fine.
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /authz-sync\.ts$/.test(node.moduleSpecifier.text)
      && !node.importClause?.isTypeOnly && node.importClause?.namedBindings && ts.isNamespaceImport(node.importClause.namedBindings)) {
      problems.push(`${fileName}:${String(at(node))} imports authz-sync.ts as a namespace: use TestAuthzSync (test/fga-test.ts); `
        + 'import type { AuthzSync } for types');
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /authz-sync\.ts$/.test(node.moduleSpecifier.text)
      && !node.importClause?.isTypeOnly && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const element of node.importClause.namedBindings.elements) {
        if ((element.propertyName ?? element.name).text === 'AuthzSync' && !element.isTypeOnly) {
          problems.push(`${fileName}:${String(at(element))} imports the AuthzSync class: use TestAuthzSync (test/fga-test.ts); `
            + 'import type { AuthzSync } for types');
        }
      }
    }
    if (ts.isNewExpression(node) && node.expression.getText(file) === 'AuthzSync') {
      problems.push(`${fileName}:${String(at(node))} new AuthzSync: use new TestAuthzSync (test/fga-test.ts), which retries pending pushes`);
    }
    if (ts.isCallExpression(node) && builders.has(node.expression.getText(file))) {
      for (const argument of node.arguments) {
        if (!ts.isObjectLiteralExpression(argument)) continue;
        const names = new Map(argument.properties.map((property) => [propertyName(property), property]));
        const authz = names.get('authz');
        const real = authz && !(ts.isPropertyAssignment(authz) && authz.initializer.getText(file) === 'memoryAuthz()');
        if (real && !names.has('authzSync') && !names.has('agentAccess')) {
          problems.push(`${fileName}:${String(at(authz))} ${node.expression.getText(file)} with authz but no authzSync: `
            + 'pass authzSync: new TestAuthzSync(db, service) so pending pushes are retried');
        }
      }
    }
    if (ts.isPropertyAssignment(node) && propertyName(node) === 'off' && ts.isObjectLiteralExpression(node.parent)) {
      const reason = ts.isStringLiteralLike(node.initializer) ? node.initializer.text.trim() : '';
      if (reason.length < 10) {
        problems.push(`${fileName}:${String(at(node))} retry off without a reason: write why (at least 10 characters) in off: '…'`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return problems;
}

describe('integration tests with a real OpenFGA retry pending pushes', () => {
  const dir = fileURLToPath(new URL('../apps/api/test/', import.meta.url));
  const files = readdirSync(dir).filter((name) => /\.ts$/.test(name) && !['fga-test.ts', 'run-parallel.ts'].includes(name))
    .map((name) => ({ name, source: readFileSync(dir + name, 'utf8') }))
    .filter(({ source }) => source.includes('OPENFGA_TEST_URL'));

  test('there are such files to check', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  test.each(files.map(({ name }) => name))('%s builds its sync with TestAuthzSync and says why when the retry is off', (name) => {
    const { source } = files.find((file) => file.name === name);
    expect(retryProblems(name, source)).toEqual([]);
  });

  test('the check flags what it should and passes what it should', () => {
    const flagged = (source) => retryProblems('x.ts', source).length;
    expect(flagged('const sync = new AuthzSync(db, fga);')).toBe(1);
    expect(flagged("import { AuthzSync as Sync } from '../src/authz-sync.ts'; const s = new Sync(db, fga);")).toBe(1);
    expect(flagged("import { AuthzSync } from '../src/authz-sync.ts'; class Mine extends AuthzSync {}")).toBe(1);
    expect(flagged("import * as sync from '../src/authz-sync.ts'; const s = new sync.AuthzSync(db, fga);")).toBe(1);
    expect(flagged("import type * as sync from '../src/authz-sync.ts';")).toBe(0);
    expect(flagged("import type { AuthzSync } from '../src/authz-sync.ts';")).toBe(0);
    expect(flagged("import { type AuthzSync, type PendingWaitOptions } from '../src/authz-sync.ts';")).toBe(0);
    expect(flagged('const app = createAuthenticatedApp(db, config, audit, { authz: service });')).toBe(1);
    expect(flagged('createApp(db, resolve, audit, { authz: openFgaAuthz(options), rateLimits });')).toBe(1);
    expect(flagged("new TestAuthzSync(db, fga, log, { retry: { off: '' } });")).toBe(1);
    expect(flagged("new TestAuthzSync(db, fga, log, { retry: { off: 'because' } });")).toBe(1);
    expect(flagged('const keep = { off: reason };')).toBe(1);
    expect(flagged('const sync = new TestAuthzSync(db, fga);')).toBe(0);
    expect(flagged('createAuthenticatedApp(db, config, audit, { authzSync, notice });')).toBe(0);
    expect(flagged('createAuthenticatedApp(db, config, audit, { authz: memoryAuthz() });')).toBe(0);
    expect(flagged("new TestAuthzSync(db, fga, log, { retry: { off: 'tests the pending state itself' } });")).toBe(0);
  });
});
