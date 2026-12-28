import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  checkSkillMd, composeAgentInstructions, instructionLength, skillRefusalMessage,
} from '@brain-ripple/contracts/skill-check';
import type { SkillContent, SkillRefusal } from '@brain-ripple/contracts/skill-check';
import {
  skillCreate, skillInstall, skillList, skillMaxChars, skillRecord, skillRestore, skillVersionList,
} from '@brain-ripple/contracts/skills';
import type { Audit } from './audit-port.ts';
import { refusePromptWhileComputerUse } from './computer-use-guard.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import type { RateLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;

/** A skill refusal: 400 { error: { code: <skillRefusal>, message } } (app.ts onError). */
export class SkillRefused extends Error {
  readonly refusal: SkillRefusal;

  constructor(refusal: SkillRefusal, message = skillRefusalMessage(refusal)) {
    super(message);
    this.refusal = refusal;
  }
}

interface SkillRow {
  id: string; tenant_id: string; owner_id: string; name: string; description: string; body: string; version: number;
  created_at: Date; updated_at: Date;
}
interface VersionRow { version: number; name: string; description: string; body: string; created_at: Date }
interface OwnAgentRow { id: string; name: string; kind: 'staff' | 'personal'; system_prompt: string }

const iso = (value: Date | string) => new Date(value).toISOString();
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Lengths and hashes for audit metadata. Never the text itself. */
const fingerprint = (skill: SkillContent) => ({
  name_length: skill.name.length, description_length: skill.description.length,
  body_length: skill.body.length, body_sha256: sha256(skill.body),
});

// ---- Reading and limits --------------------------------------------------------------

/** Skills installed on an Agent, oldest installation first. RLS returns rows only to the Agent's owner. */
export async function installedSkills(tx: DbTransaction, session: DbSession, agentId: string) {
  return (await sql<{ id: string; name: string; version: number; body: string }>`select s.id, s.name, s.version, s.body
    from agent_skills i join skills s on s.tenant_id = i.tenant_id and s.id = i.skill_id
    where i.tenant_id = ${session.tenantId} and i.agent_id = ${agentId} and s.owner_id = ${session.userId}
    order by i.installed_at, s.id`.execute(tx)).rows;
}

/**
 * The instructions a task on this Agent runs with: the system prompt, then the owner's installed skills in one
 * delimited section. Team Agents never carry skills. Skills are read as the session user, who must be the owner
 * (幕僚 and personal Agents serve their owner only); for anyone else none are found.
 */
export async function agentInstructions(
  tx: DbTransaction, session: DbSession, agent: { id: string; kind: string; owner_id: string; system_prompt: string },
) {
  if (agent.kind === 'team' || agent.owner_id !== session.userId) return agent.system_prompt;
  return composeAgentInstructions(agent.system_prompt, await installedSkills(tx, session, agent.id));
}

/**
 * Refuses (combined_too_long) when the Agent's instructions would pass the limit. `replace` swaps one installed
 * skill's body (update/restore); `add` counts a skill being installed; `systemPrompt` a new prompt (agent edit).
 */
export async function assertInstructionsFit(
  tx: DbTransaction, session: DbSession, agent: { id: string; name: string; system_prompt: string },
  change: { replace?: { skillId: string; body: string }; add?: string; systemPrompt?: string } = {},
) {
  const bodies = (await installedSkills(tx, session, agent.id))
    .map((skill) => skill.id === change.replace?.skillId ? change.replace.body : skill.body);
  if (change.add !== undefined) bodies.push(change.add);
  const total = instructionLength(change.systemPrompt ?? agent.system_prompt, bodies);
  if (total > skillMaxChars) {
    throw new SkillRefused('combined_too_long', skillRefusalMessage('combined_too_long', 'Agent「' + agent.name
      + '」的系統提示加上技能共 ' + total.toLocaleString('en-US') + ' 字'));
  }
  return total;
}

async function lockSkill(tx: DbTransaction, session: DbSession, skillId: string) {
  const row = (await sql<SkillRow>`select * from skills where tenant_id = ${session.tenantId} and id = ${skillId}
    and owner_id = ${session.userId} for update`.execute(tx)).rows.at(0);
  if (!row) throw new ApiError('NOT_FOUND');
  return row;
}

async function lockInstalledAgents(tx: DbTransaction, session: DbSession, skillId: string) {
  return (await sql<OwnAgentRow>`select a.id, a.name, a.kind, a.system_prompt from agents a
    join agent_skills i on i.tenant_id = a.tenant_id and i.agent_id = a.id
    where i.tenant_id = ${session.tenantId} and i.skill_id = ${skillId} order by a.id for update of a`.execute(tx)).rows;
}

async function installedAgentIds(tx: DbTransaction, session: DbSession, skillIds: readonly string[]) {
  const byId = new Map<string, string[]>(skillIds.map((id) => [id, []]));
  if (skillIds.length === 0) return byId;
  const rows = (await sql<{ skill_id: string; agent_id: string }>`select skill_id, agent_id from agent_skills
    where tenant_id = ${session.tenantId} and skill_id in (${sql.join(skillIds)}) order by installed_at, agent_id`.execute(tx)).rows;
  for (const row of rows) byId.get(row.skill_id)?.push(row.agent_id);
  return byId;
}

const refuseForInstalled = async (tx: DbTransaction, session: DbSession, skillId: string) =>
  refusePromptWhileComputerUse(tx, session, (await installedAgentIds(tx, session, [skillId])).get(skillId) ?? []);

const toRecord = (row: SkillRow, agents: string[]) => skillRecord.parse({
  id: row.id, owner_id: row.owner_id, name: row.name, description: row.description, body: row.body,
  version: row.version, installed_agent_ids: agents, created_at: iso(row.created_at), updated_at: iso(row.updated_at),
});

async function readRecord(tx: DbTransaction, session: DbSession, skillId: string) {
  const row = (await sql<SkillRow>`select * from skills where tenant_id = ${session.tenantId} and id = ${skillId}
    and owner_id = ${session.userId}`.execute(tx)).rows.at(0);
  if (!row) throw new ApiError('NOT_FOUND');
  return toRecord(row, (await installedAgentIds(tx, session, [skillId])).get(skillId) ?? []);
}

/** name_taken: another of the caller's skills already has this name (case-insensitive). */
async function assertNameFree(tx: DbTransaction, session: DbSession, name: string, exceptId?: string) {
  const taken = (await sql`select 1 from skills where tenant_id = ${session.tenantId} and owner_id = ${session.userId}
    and lower(name) = lower(${name}) ${exceptId ? sql`and id <> ${exceptId}` : sql``}`.execute(tx)).rows.length > 0;
  if (taken) throw new SkillRefused('name_taken');
}

// ---- Routes --------------------------------------------------------------------------

export interface SkillRouteOptions { limiter: RateLimiter }

export function skillRoutes(db: Db, audit: Audit, { limiter }: SkillRouteOptions) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  // A concurrent create or rename can still hit the unique name index: report it as name_taken.
  const run = async <T>(session: DbSession, operation: (tx: DbTransaction) => Promise<T>) => {
    try {
      return await withSession(db, session, operation);
    } catch (error) {
      if ((error as { code?: string; constraint?: string }).constraint === 'skills_owner_name') throw new SkillRefused('name_taken');
      throw error;
    }
  };
  const param = (value: string | undefined) => {
    if (!value) throw new ApiError('NOT_FOUND');
    return value;
  };
  const takeSlot = (session: DbSession) => {
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  const parse = async <T>(request: Request, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) => {
    const result = schema.safeParse(await readBody(request));
    if (!result.success) throw new ApiError('BAD_REQUEST');
    return result.data;
  };
  /** skillCreate → checked content, or a refusal. An over-long skill_md is too_long, not a bare 400. */
  const readSkill = async (request: Request): Promise<SkillContent> => {
    const body = await readBody(request);
    const input = skillCreate.safeParse(body);
    if (!input.success) {
      const text = (body as { skill_md?: unknown } | null)?.skill_md;
      if (typeof text === 'string' && text.length > skillMaxChars) throw new SkillRefused('too_long');
      throw new ApiError('BAD_REQUEST');
    }
    const checked = checkSkillMd(input.data.skill_md);
    if (!checked.ok) throw new SkillRefused(checked.refusal, checked.message);
    return checked.skill;
  };
  const addVersion = async (tx: DbTransaction, session: DbSession, skillId: string, version: number, skill: SkillContent) => {
    await sql`insert into skill_versions (tenant_id, skill_id, version, name, description, body, created_by)
      values (${session.tenantId}, ${skillId}, ${version}, ${skill.name}, ${skill.description}, ${skill.body}, ${session.userId})`.execute(tx);
  };
  /** New version with this content; every Agent carrying the skill must still fit. */
  const writeVersion = async (tx: DbTransaction, session: DbSession, row: SkillRow, skill: SkillContent) => {
    await assertNameFree(tx, session, skill.name, row.id);
    for (const agent of await lockInstalledAgents(tx, session, row.id)) {
      await assertInstructionsFit(tx, session, agent, { replace: { skillId: row.id, body: skill.body } });
    }
    const version = row.version + 1;
    await sql`update skills set name = ${skill.name}, description = ${skill.description}, body = ${skill.body},
      version = ${version}, updated_at = now() where tenant_id = ${session.tenantId} and id = ${row.id}`.execute(tx);
    await addVersion(tx, session, row.id, version, skill);
    return version;
  };

  routes.get('/skills', async (c) => {
    const session = c.get('session');
    const items = await run(session, async (tx) => {
      const rows = (await sql<SkillRow>`select * from skills where tenant_id = ${session.tenantId}
        and owner_id = ${session.userId} order by lower(name), id`.execute(tx)).rows;
      const agents = await installedAgentIds(tx, session, rows.map((row) => row.id));
      return rows.map((row) => toRecord(row, agents.get(row.id) ?? []));
    });
    return c.json(skillList.parse({ items }));
  });

  routes.post('/skills', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const skill = await readSkill(c.req.raw);
    const id = 'skl_' + randomUUID();
    const created = await run(session, async (tx) => {
      await assertNameFree(tx, session, skill.name);
      await sql`insert into skills (id, tenant_id, owner_id, name, description, body)
        values (${id}, ${session.tenantId}, ${session.userId}, ${skill.name}, ${skill.description}, ${skill.body})`.execute(tx);
      await addVersion(tx, session, id, 1, skill);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'skill.created', objectId: id,
        metadata: { version: 1, ...fingerprint(skill) },
      });
      return readRecord(tx, session, id);
    });
    return c.json(created, 201);
  });

  routes.get('/skills/:id', async (c) => {
    const session = c.get('session');
    return c.json(await run(session, (tx) => readRecord(tx, session, param(c.req.param('id')))));
  });

  routes.put('/skills/:id', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const skillId = param(c.req.param('id'));
    const skill = await readSkill(c.req.raw);
    return c.json(await run(session, async (tx) => {
      const row = await lockSkill(tx, session, skillId);
      await refuseForInstalled(tx, session, skillId);
      const version = await writeVersion(tx, session, row, skill);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'skill.updated', objectId: skillId,
        metadata: { version, previous_version: row.version, ...fingerprint(skill) },
      });
      return readRecord(tx, session, skillId);
    }));
  });

  routes.delete('/skills/:id', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const skillId = param(c.req.param('id'));
    await run(session, async (tx) => {
      const row = await lockSkill(tx, session, skillId);
      await refuseForInstalled(tx, session, skillId);
      const removed = (await sql<{ agent_id: string }>`delete from agent_skills where tenant_id = ${session.tenantId}
        and skill_id = ${skillId} returning agent_id`.execute(tx)).rows.map((entry) => entry.agent_id);
      await sql`delete from skills where tenant_id = ${session.tenantId} and id = ${skillId}`.execute(tx);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'skill.deleted', objectId: skillId,
        metadata: { version: row.version, uninstalled_agent_ids: removed, ...fingerprint(row) },
      });
    });
    return c.body(null, 204);
  });

  routes.get('/skills/:id/versions', async (c) => {
    const session = c.get('session');
    const skillId = param(c.req.param('id'));
    return c.json(await run(session, async (tx) => {
      await readRecord(tx, session, skillId);
      const rows = (await sql<VersionRow>`select version, name, description, body, created_at from skill_versions
        where tenant_id = ${session.tenantId} and skill_id = ${skillId} order by version desc`.execute(tx)).rows;
      return skillVersionList.parse({ items: rows.map((row) => ({
        version: row.version, length: row.body.length, sha256: sha256(row.body), created_at: iso(row.created_at),
      })) });
    }));
  });

  routes.post('/skills/:id/restore', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const skillId = param(c.req.param('id'));
    const { version } = await parse(c.req.raw, skillRestore);
    return c.json(await run(session, async (tx) => {
      const row = await lockSkill(tx, session, skillId);
      const old = (await sql<VersionRow>`select version, name, description, body, created_at from skill_versions
        where tenant_id = ${session.tenantId} and skill_id = ${skillId} and version = ${version}`.execute(tx)).rows.at(0);
      if (!old) throw new ApiError('NOT_FOUND');
      const skill = { name: old.name, description: old.description, body: old.body };
      await refuseForInstalled(tx, session, skillId);
      const next = await writeVersion(tx, session, row, skill);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'skill.restored', objectId: skillId,
        metadata: { version: next, restored_from: old.version, previous_version: row.version, ...fingerprint(skill) },
      });
      return readRecord(tx, session, skillId);
    }));
  });

  // PUT skillInstall: the full set of Agents to carry this skill. Any id that is not the caller's own 幕僚 or
  // personal Agent → 404 and nothing changes (one transaction).
  routes.put('/skills/:id/agents', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const skillId = param(c.req.param('id'));
    const wanted = [...new Set((await parse(c.req.raw, skillInstall)).agent_ids)].sort();
    return c.json(await run(session, async (tx) => {
      const row = await lockSkill(tx, session, skillId);
      const agents = wanted.length === 0 ? [] : (await sql<OwnAgentRow>`select id, name, kind, system_prompt from agents
        where tenant_id = ${session.tenantId} and id in (${sql.join(wanted)}) and owner_id = ${session.userId}
          and kind in ('staff', 'personal') order by id for update`.execute(tx)).rows;
      if (agents.length !== wanted.length) throw new ApiError('NOT_FOUND');
      const current = new Set((await installedAgentIds(tx, session, [skillId])).get(skillId) ?? []);
      const added = agents.filter((agent) => !current.has(agent.id));
      const removed = [...current].filter((id) => !wanted.includes(id));
      await refusePromptWhileComputerUse(tx, session, [...added.map((agent) => agent.id), ...removed]);
      for (const agentId of removed) {
        const kind = (await sql<{ kind: 'staff' | 'personal' }>`select kind from agents where tenant_id = ${session.tenantId}
          and id = ${agentId}`.execute(tx)).rows.at(0)?.kind;
        await sql`delete from agent_skills where tenant_id = ${session.tenantId} and agent_id = ${agentId}
          and skill_id = ${skillId}`.execute(tx);
        await audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: 'skill.uninstalled', objectId: skillId,
          metadata: { version: row.version, agent_id: agentId, ...(kind ? { agent_kind: kind } : {}), ...fingerprint(row) },
        });
      }
      for (const agent of added) {
        const total = await assertInstructionsFit(tx, session, agent, { add: row.body });
        await sql`insert into agent_skills (tenant_id, agent_id, skill_id, installed_by)
          values (${session.tenantId}, ${agent.id}, ${skillId}, ${session.userId})`.execute(tx);
        await audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: 'skill.installed', objectId: skillId,
          metadata: { version: row.version, agent_id: agent.id, agent_kind: agent.kind, instructions_length: total, ...fingerprint(row) },
        });
      }
      return readRecord(tx, session, skillId);
    }));
  });

  return routes;
}

