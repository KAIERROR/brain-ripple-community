import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { policy } from './license-policy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const allowlistPath = join(root, 'scripts/license-allowlist.json');
const allowlist = existsSync(allowlistPath)
  ? JSON.parse(readFileSync(allowlistPath, 'utf8')) : {};

function collect(scope) {
  const output = execFileSync('pnpm', [
    '-r', '--include-workspace-root', 'licenses', 'list', '--json', `--${scope}`,
  ], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return Object.entries(JSON.parse(output)).flatMap(([group, packages]) =>
    packages.flatMap(pkg => {
      if (!pkg.name || !pkg.versions?.length) throw new Error('Invalid pnpm license entry');
      return pkg.versions.map(version => ({
        scope, name: pkg.name, version, license: pkg.license ?? group,
      }));
    }));
}

function enterpriseDirectories(path = root) {
  const matches = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isDirectory() || ['.git', 'node_modules'].includes(entry.name)) continue;
    const child = join(path, entry.name);
    if (/^(ee|enterprise)$/i.test(entry.name)) matches.push(relative(root, child));
    else matches.push(...enterpriseDirectories(child));
  }
  return matches.sort();
}

function cell(value) {
  return value.replace(/[\r\n]+/g, ' ').replaceAll('|', '\\|');
}

try {
  const entries = [...collect('prod'), ...collect('dev')];
  if (!entries.length) throw new Error('No installed dependencies found. Run pnpm install first.');
  const directories = enterpriseDirectories();
  const violations = directories.map(path => `BLOCK enterprise directory: ${path}/`);
  const report = [
    '# Third-party licenses', '',
    '| Scope | Package | Version | License | Result |',
    '| --- | --- | --- | --- | --- |',
  ];

  for (const { scope, name, version, license } of entries.sort((a, b) =>
    a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name) ||
    a.version.localeCompare(b.version) || a.license.localeCompare(b.license))) {
    let result = policy(license);
    if (result === 'MISSING') {
      const key = `${name}@${version}`;
      const reason = Object.hasOwn(allowlist, key) ? allowlist[key] : null;
      if (typeof reason === 'string' && reason.trim()) result = `EXEMPT: ${reason.trim()}`;
    }
    const message = `${name}@${version} (${scope}): ${license || 'missing'}`;
    if (result === 'BLOCK' || result === 'MISSING') violations.push(`BLOCK ${message}`);
    if (result === 'WARN') console.warn(`WARN ${message}`);
    report.push(`| ${[scope, name, version, license || 'missing', result].map(cell).join(' | ')} |`);
  }

  report.push('', '## Enterprise directories', '',
    ...(directories.length ? directories.map(path => `- ${path}/`) : ['None.']),
    '');
  writeFileSync(join(root, 'THIRD_PARTY_LICENSES.md'), report.join('\n'));
  for (const violation of violations) console.error(violation);
  console.log(`License scan: ${entries.length} entries, ${violations.length} violations. THIRD_PARTY_LICENSES.md`);
  if (violations.length) process.exitCode = 1;
} catch (error) {
  console.error(`License scan failed: ${error.message}`);
  process.exitCode = 1;
}
