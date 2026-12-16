import { z } from 'zod';

import { AgentId, InputAgentId, UserId } from './ids.ts';

const timestamp = z.iso.datetime({ offset: true });

export const SkillId = z.string().regex(/^skl_[A-Za-z0-9_-]{1,64}$/);
export type SkillId = z.infer<typeof SkillId>;

/** Same as the agent system prompt (agents.ts). The prompt with every installed skill must also fit. */
export const skillMaxChars = 20000;
export const skillName = z.string().trim().regex(/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u);
export const skillImportWarning = '技能內容會成為你的 Agent 的指示，請只匯入信任的來源。';

// POST skillApiPaths.list skillCreate → 201 skillRecord; PUT skillApiPaths.skill(id) skillCreate → 200 (new version).
// Refusals: 400 with one of skillRefusal (message: skillRefusalMessages).
export const skillCreate = z.strictObject({
  /** The whole SKILL.md text, frontmatter included. */
  skill_md: z.string().min(1).max(skillMaxChars + 2000),
});
export const skillRefusal = z.enum([
  'no_frontmatter', // missing `---` block, or no name / description
  'has_files', // mentions bundled scripts, executables or other files (scripts/, allowed-tools, etc.)
  'too_long', // body over skillMaxChars
  'combined_too_long', // installing would push an agent's prompt with skills over skillMaxChars
  'name_taken', // the person already has a skill with that name
]);
export const skillRefusalMessages: Record<z.infer<typeof skillRefusal>, string> = {
  no_frontmatter: 'SKILL.md 開頭要有 name 和 description。',
  has_files: '只收純說明的技能；附帶程式、可執行檔或其他檔案的技能不能安裝。',
  too_long: `技能正文超過 ${String(skillMaxChars)} 字。`,
  combined_too_long: `裝上這個技能後，Agent 的指示會超過 ${String(skillMaxChars)} 字。`,
  name_taken: '你已經有同名的技能。',
};

export const skillRecord = z.object({
  id: SkillId,
  owner_id: UserId,
  name: z.string(),
  description: z.string().max(1024),
  body: z.string().max(skillMaxChars),
  version: z.number().int().positive(),
  /** Agents (all owned by the caller) that have this skill installed. */
  installed_agent_ids: AgentId.array(),
  created_at: timestamp,
  updated_at: timestamp,
});
export type Skill = z.infer<typeof skillRecord>;
export const skillList = z.object({ items: skillRecord.array() });
export const skillVersion = z.object({
  version: z.number().int().positive(),
  length: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  created_at: timestamp,
});
export const skillVersionList = z.object({ items: skillVersion.array() });
/** PUT skillApiPaths.install(id): the full set of agents to have this skill (adds and removes). */
export const skillInstall = z.strictObject({ agent_ids: InputAgentId.array().max(50) });
/** POST skillApiPaths.restore(id): copy an old version as the new latest version. */
export const skillRestore = z.strictObject({ version: z.int().positive() });

export const skillApiPaths = {
  list: '/api/skills', // GET → skillList (mine only); POST skillCreate → 201 skillRecord
  skill: (skillId: string) => `/api/skills/${skillId}`, // GET → skillRecord; PUT skillCreate → skillRecord; DELETE → 204
  versions: (skillId: string) => `/api/skills/${skillId}/versions`, // GET → skillVersionList
  restore: (skillId: string) => `/api/skills/${skillId}/restore`, // POST skillRestore → skillRecord
  install: (skillId: string) => `/api/skills/${skillId}/agents`, // PUT skillInstall → skillRecord (404 for any agent not mine)
} as const;

/** Splits SKILL.md into frontmatter fields and body; `null` without a `---` block holding name and description. */
export function parseSkillMd(text: string): { name: string; description: string; body: string } | null {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return null;
  const fields = new Map<string, string>();
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const field = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (field?.[1]) fields.set(field[1].toLowerCase(), (field[2] ?? '').trim().replace(/^(['"])(.*)\1$/, '$2'));
  }
  const name = fields.get('name') ?? '';
  const description = fields.get('description') ?? '';
  if (!skillName.safeParse(name).success || !description) return null;
  return { name, description: description.slice(0, 1024), body: (match[2] ?? '').trim() };
}
