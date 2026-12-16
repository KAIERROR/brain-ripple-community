
import { engineEnv } from './engine.ts';
import { cliDetectTimeoutMs, execPath, locateExecutable } from './exec.ts';

const capture = execPath;


/** Anthropic PBC's Apple Developer Team ID (codesign -dv on the official installer's `claude`). */
export const anthropicTeamId = 'Q6L2SF6YDW';

/** A Developer ID Application certificate of `team`, chained to Apple (not just any certificate naming the team). */
export const developerIdRequirement = (team: string) =>
  'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and ' +
  `certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${team}"`;

type Codesign = (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>;
const codesign: Codesign = (args) => capture('/usr/bin/codesign', [...args], { env: {}, timeout: 15000 });

const cdhashPin = /^[0-9a-f]{40,64}$/;

export async function signedBy(path: string, team: string, run: Codesign = codesign, cdhash?: string): Promise<boolean> {
  if (cdhash !== undefined && !cdhashPin.test(cdhash)) return false;
  const requirement = developerIdRequirement(team) + (cdhash === undefined ? '' : ` and cdhash H"${cdhash}"`);
  try {
    await run(['--verify', '--strict', '-R=' + requirement, path]);
    const { stderr } = await run(['-dv', path]);
    const flags = /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(stderr)?.[1] ?? '';
    return flags.split(',').includes('runtime') && stderr.includes('TeamIdentifier=' + team);
  } catch {
    return false;
  }
}

export const unsignedClaudePrompt =
  '內建 Bridge 只執行 Anthropic 簽章的 Claude Code。請用官方安裝程式重新安裝（https://claude.ai/install.sh），再重啟 Bridge。';

export { locateExecutable } from './exec.ts';

export type Version = readonly [number, number, number];

export function parseVersion(output: string): Version | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(output);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export const versionText = (version: Version) => version.join('.');

export function atLeast(version: Version, minimum: Version) {
  for (let index = 0; index < 3; index += 1) {
    if (version[index] !== minimum[index]) return (version[index] ?? 0) > (minimum[index] ?? 0);
  }
  return true;
}

export const requiredClaudeCode: Version = [2, 1, 329];

export type ClaudeInstall =
  | { status: 'missing' }
  | { status: 'outdated'; path: string; version: string; required: string }
  | { status: 'ok'; path: string; version: string };

export async function inspectClaude(
  bin = 'claude', required?: Version, { detectTimeoutMs = cliDetectTimeoutMs, allowed }: {
    detectTimeoutMs?: number; allowed?: ((path: string) => Promise<boolean>) | undefined;
  } = {},
): Promise<ClaudeInstall> {
  const path = await locateExecutable(bin);
  if (!path) return { status: 'missing' };
  if (allowed && !(await allowed(path))) return { status: 'missing' };
  try {
    const { stdout } = await capture(path, ['--version'], { env: engineEnv(), timeout: detectTimeoutMs });
    const version = parseVersion(stdout);
    if (!version) return { status: 'missing' };
    const minimum = required ?? requiredClaudeCode;
    return atLeast(version, minimum)
      ? { status: 'ok', path, version: versionText(version) }
      : { status: 'outdated', path, version: versionText(version), required: versionText(minimum) };
  } catch {
    return { status: 'missing' };
  }
}

export const updatePrompt = (install: Extract<ClaudeInstall, { status: 'outdated' }>) =>
  `Claude Code 版本太舊（${install.version}），需要 ${install.required} 以上。請在終端機執行 \`claude update\`，再重啟 Bridge。`;
