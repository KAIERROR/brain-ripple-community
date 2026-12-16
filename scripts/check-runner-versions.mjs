// WO-39/WO-42 version lock: apps/bridge pins exact versions, and the Claude Agent SDK version matches its
// license exemption. Upgrading needs both changed on purpose.
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('apps/bridge/package.json', 'utf8'));
const allow = JSON.parse(readFileSync('scripts/license-allowlist.json', 'utf8'));
const problems = [];
for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
  if (!version.startsWith('workspace:') && !/^\d+\.\d+\.\d+$/.test(version)) problems.push(`${name}@${version} is not an exact version`);
}
const sdk = pkg.dependencies['@anthropic-ai/claude-agent-sdk'];
if (!sdk) problems.push('@anthropic-ai/claude-agent-sdk is missing');
else if (!allow[`@anthropic-ai/claude-agent-sdk@${sdk}`]) problems.push(`@anthropic-ai/claude-agent-sdk@${sdk} has no license exemption`);
for (const name of ['@anthropic-ai/sdk', '@modelcontextprotocol/sdk', 'zod']) if (!pkg.dependencies[name]) problems.push(`${name} (SDK peer) is missing`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`Runner versions pinned: claude-agent-sdk ${sdk}.`);
