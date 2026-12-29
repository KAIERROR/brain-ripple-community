import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { useLevel } from '@brain-ripple/contracts/policy';
import { defaultTierLabels, tierAtLeast } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import type { D1ReviewRemedy } from '@brain-ripple/contracts/agents';
import type { UseLevel } from '@brain-ripple/contracts/policy';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { d1Level, d1Rule, legacyLevel, legacyMapping } from './d1.ts';
import type { D1Agent, D1Exclusion, D1Grant, D1People, D1Rule, ReviewKind } from './d1.ts';
import { withSession } from './db.ts';
import { coreMemberIds, isWorkspaceAdmin, staffNoticePlain } from './members.ts';
import { tierNames } from './tier-names.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';

type Db = ReturnType<typeof openDb>;

interface Snapshot {
  owner_id: string | null; kind: string; position: Tier | null; channel_scope_id: string | null;
  open_to_outer: boolean; guest_ask: boolean; grants: D1Grant[]; excluded: D1Exclusion[];
}

export interface D1ReviewItem {
  kind: ReviewKind | 'widened'; subject: D1Grant['subject']; subject_id: string; level: UseLevel; old_level: UseLevel | null;
  rule: D1Rule | null; tier: Tier | null; group_key: string | null;
}
/** A review row as stored (what the plan reads back). */
export interface D1Decided {
  id: string; agent_id: string; kind: ReviewKind | 'widened'; subject: D1Grant['subject']; subject_id: string; level: UseLevel;
  status: 'pending' | 'confirmed' | 'dropped'; remedy: D1ReviewRemedy | null; decided_by: string | null;
}
export type D1UnsignedReason = 'pending' | 'remedy_ineffective' | 'remedy_conflict' | 'needs_second_core'
  | 'needs_workspace_admin';
export interface D1Unsigned { agent_id: string; subject_id: string; level: UseLevel; reason: D1UnsignedReason }
export interface D1AgentReport {
  id: string; name: string; position: Tier; planned_position: Tier; channel_scope_id: string | null; narrow: boolean;
  kept: D1Grant[]; dropped: D1Grant[]; review: D1ReviewItem[]; excluded_added: string[]; unsigned: D1Unsigned[];
  promoted_by: string | null;
  sole_core: boolean;
}
export interface D1MigrationReport {
  tenantId: string; applied: boolean; skipped: string[]; agents: D1AgentReport[]; unsigned: D1Unsigned[];
  /** The run is made by the only core member of the workspace (counted in the transaction). */
  soleCore: boolean;
}

/** --apply refused: widened rows are not signed (the report lists them). Nothing was changed. */
export class D1NotSigned extends Error {
  readonly report: D1MigrationReport;
  constructor(report: D1MigrationReport) {
    super('D1 migration not applied: ' + String(report.unsigned.length) + ' widened item(s) are not signed.');
    this.report = report;
  }
}

const rank = (level: UseLevel | null) => level === null ? -1 : useLevel.options.indexOf(level);

async function people(tx: DbTransaction, tenantId: string, snapshots: readonly Snapshot[], decided: readonly D1Decided[]): Promise<D1People> {
  const tiers = new Map((await sql<{ user_id: string; tier: Tier }>`select user_id, tier from br_authz_tiers_for_core()`.execute(tx))
    .rows.map((row) => [row.user_id, row.tier]));
  const channels = new Set(snapshots.flatMap((snapshot) => [...snapshot.grants, ...snapshot.excluded]
    .flatMap((entry) => entry.subject === 'channel' ? [entry.subject_id] : [])));
  for (const row of decided) if (row.remedy?.kind === 'channel_scope') channels.add(row.remedy.channel_id);
  const channelMembers = new Map<string, Set<string>>();
  for (const id of channels) {
    channelMembers.set(id, new Set((await sql<{ user_id: string }>`select user_id from br_authz_channel_members_for_admin(${id})`
      .execute(tx)).rows.map((row) => row.user_id)));
  }
  const groups = new Set(snapshots.flatMap((snapshot) => [...snapshot.grants, ...snapshot.excluded]
    .flatMap((entry) => entry.subject === 'group' ? [entry.subject_id] : [])));
  const groupMembers = new Map<string, Set<string>>();
  for (const id of groups) {
    groupMembers.set(id, new Set((await sql<{ user_id: string }>`select user_id from group_members
      where tenant_id = ${tenantId} and group_id = ${id}`.execute(tx)).rows.map((row) => row.user_id)));
  }
  return { tiers, channelMembers, groupMembers };
}

function plan(who: D1People, id: string, name: string, snapshot: Snapshot, decided: readonly D1Decided[], applier: string,
  soleCore: boolean, workspaceAdmin: boolean): D1AgentReport {
  const legacy = { team: true, ownerId: snapshot.owner_id, openToOuter: snapshot.open_to_outer, guestAsk: snapshot.guest_ask,
    grants: snapshot.grants, excluded: snapshot.excluded };
  const mapping = legacyMapping(who, legacy);
  const dropped = decided.filter((row) => row.status === 'dropped' && row.kind === 'widened' && row.remedy);
  const conflicted = new Set<string>();
  // Remedies that set the same thing must agree; when they do not, none of them counts (the rows reopen).
  const single = <T>(rows: readonly D1Decided[], value: (row: D1Decided) => T | null) => {
    const values = new Set(rows.map(value).filter((entry) => entry !== null));
    if (values.size > 1) for (const row of rows) if (value(row) !== null) conflicted.add(row.id);
    return values.size === 1 ? [...values][0] ?? null : null;
  };
  const positionRows = dropped.filter((row) => row.remedy?.kind === 'position');
  const position = single(positionRows, (row) => row.remedy?.kind === 'position' ? row.remedy.position : null) ?? mapping.position;
  const scopeRows = [...dropped.filter((row) => row.remedy?.kind === 'channel_scope'),
    ...decided.filter((row) => row.kind === 'channel_grant' && row.status === 'confirmed')];
  const scope = single(scopeRows, (row) => row.remedy?.kind === 'channel_scope' ? row.remedy.channel_id
    : row.kind === 'channel_grant' ? row.subject_id : null);
  const excludedAdded = dropped.filter((row) => row.remedy?.kind === 'exclude' && row.subject === 'user').map((row) => row.subject_id);
  const confirmedAssign = decided.filter((row) => row.kind === 'approve_grant' && row.status === 'confirmed'
    && (row.subject === 'user' || row.subject === 'group'));
  const grants: D1Grant[] = [
    ...mapping.grants.filter((grant) => !confirmedAssign.some((row) => row.subject === grant.subject && row.subject_id === grant.subject_id)),
    ...confirmedAssign.map((row) => ({ subject: row.subject, subject_id: row.subject_id, level: 'assign' as const })),
  ];
  const after: D1Agent = {
    team: true, position, channelScopeId: scope, guestAsk: snapshot.guest_ask, grants,
    excluded: [...snapshot.excluded, ...excludedAdded.map((userId) => ({ subject: 'user' as const, subject_id: userId }))],
  };
  const everyone = [...who.tiers.keys()].sort();
  // 「名單很窄」: the old model gave the agent to fewer than half of the workspace.
  const narrow = everyone.filter((userId) => legacyLevel(who, legacy, userId) !== null).length * 2 < everyone.length;
  const individual = (level: UseLevel) => narrow || (tierAtLeast(position, 'inner') && level !== 'ask');
  const review: D1ReviewItem[] = mapping.review.map((item) => ({
    kind: item.kind, subject: item.subject, subject_id: item.subject_id, level: item.level, old_level: null,
    rule: null, tier: null, group_key: null,
  }));
  const unsigned: D1Unsigned[] = [];
  const promoter = position !== mapping.position && tierAtLeast(position, mapping.position)
    ? positionRows.find((row) => !conflicted.has(row.id))?.decided_by ?? null : null;
  for (const userId of everyone) {
    const before = legacyLevel(who, legacy, userId);
    const now = d1Level(who, after, userId);
    if (now === null || rank(now) <= rank(before)) continue;
    const rule = d1Rule(who, after, userId);
    const tier = who.tiers.get(userId) ?? null;
    review.push({ kind: 'widened', subject: 'user', subject_id: userId, level: now, old_level: before, rule, tier,
      group_key: individual(now) || !rule || !tier ? null : rule + ':' + tier });
    const row = decided.find((entry) => entry.kind === 'widened' && entry.subject === 'user' && entry.subject_id === userId);
    if (row?.status === 'confirmed' && row.level === now) continue;
    unsigned.push({ agent_id: id, subject_id: userId, level: now,
      reason: row && conflicted.has(row.id) ? 'remedy_conflict' : row?.status === 'dropped' ? 'remedy_ineffective' : 'pending' });
  }
  if (position === 'core' && !workspaceAdmin) {
    unsigned.push({ agent_id: id, subject_id: applier, level: 'approve', reason: 'needs_workspace_admin' });
  }
  if (promoter === applier && !soleCore && position !== 'core') {
    unsigned.push({ agent_id: id, subject_id: applier, level: 'approve', reason: 'needs_second_core' });
  }
  return {
    id, name, position, planned_position: mapping.position, channel_scope_id: scope, narrow, kept: grants, dropped: mapping.dropped,
    review, excluded_added: excludedAdded, unsigned, promoted_by: promoter, sole_core: promoter !== null && soleCore,
  };
}

const decidedColumns = sql`id, agent_id, kind, subject, subject_id, level, status, remedy, decided_by`;

/**
 * Plans the migration of the tenant's company agents without a position (all, or `only`). `override` replaces stored
 * decisions in memory (the review routes check a remedy before saving it).
 */
export async function planD1(tx: DbTransaction, session: DbSession, only?: readonly string[],
  override: readonly D1Decided[] = []) {
  const { tenantId } = session;
  const tier = (await sql<{ tier: Tier | null }>`select br_tier() as tier`.execute(tx)).rows.at(0);
  if (tier?.tier !== 'core') throw new Error('The D1 migration runs as a core member (--as).');
  const agents = (await sql<{ id: string; name: string }>`select id, name from agents
    where tenant_id = ${tenantId} and kind = 'team' ${only ? sql`and id = any(${[...only]}::text[])` : sql``}
    order by id`.execute(tx)).rows;
  const snapshots: { id: string; name: string; snapshot: Snapshot }[] = [];
  for (const agent of agents) {
    const snapshot = (await sql<{ snapshot: Snapshot | null }>`select br_authz_agent_for_admin(${agent.id}) as snapshot`.execute(tx))
      .rows.at(0)?.snapshot;
    if (snapshot) snapshots.push({ ...agent, snapshot });
  }
  const todo = snapshots.filter((entry) => entry.snapshot.position === null);
  const ids = todo.map((entry) => entry.id);
  const stored = ids.length === 0 ? [] : (await sql<D1Decided>`select ${decidedColumns} from d1_review
    where tenant_id = ${tenantId} and agent_id = any(${ids}::text[])`.execute(tx)).rows;
  const decided = [...stored.filter((row) => !override.some((entry) => entry.id === row.id)), ...override];
  const who = await people(tx, tenantId, todo.map((entry) => entry.snapshot), decided);
  // Only the core members right now; a second one brings the second-person rule back at once.
  const cores = (await sql<{ user_id: string }>`select user_id from br_core_tier_tenure()`.execute(tx)).rows;
  const soleCore = cores.length === 1 && cores[0]?.user_id === session.userId;
  const admin = await isWorkspaceAdmin(tx);
  const planned = todo.map((entry) => plan(who, entry.id, entry.name, entry.snapshot,
    decided.filter((row) => row.agent_id === entry.id), session.userId, soleCore, admin));
  return {
    soleCore,
    skipped: snapshots.filter((entry) => entry.snapshot.position !== null).map((entry) => entry.id),
    agents: planned, unsigned: planned.flatMap((agent) => agent.unsigned),
  };
}

/** Writes the review rows of a plan: new items pending; decided widened rows that no longer cover it reopen. */
async function writeReviewRows(tx: DbTransaction, tenantId: string, agents: readonly D1AgentReport[]) {
  for (const agent of agents) {
    for (const item of agent.review) {
      const id = 'rvw_' + randomUUID().replaceAll('-', '');
      if (item.kind !== 'widened') {
        await sql`insert into d1_review (id, tenant_id, agent_id, kind, subject, subject_id, level, old_level)
          values (${id}, ${tenantId}, ${agent.id}, ${item.kind}, ${item.subject}, ${item.subject_id}, ${item.level}, null)
          on conflict (tenant_id, agent_id, kind, subject, subject_id) do nothing`.execute(tx);
        continue;
      }
      const reopen = agent.unsigned.some((entry) => entry.subject_id === item.subject_id && entry.reason !== 'needs_second_core'
        && entry.reason !== 'needs_workspace_admin');
      await sql`insert into d1_review (id, tenant_id, agent_id, kind, subject, subject_id, level, old_level, rule, tier, group_key)
        values (${id}, ${tenantId}, ${agent.id}, 'widened', 'user', ${item.subject_id}, ${item.level}, ${item.old_level},
          ${item.rule}, ${item.tier}, ${item.group_key})
        on conflict (tenant_id, agent_id, kind, subject, subject_id) do update set level = excluded.level,
          old_level = excluded.old_level, rule = excluded.rule, tier = excluded.tier, group_key = excluded.group_key,
          status = 'pending', decided_at = null, decided_by = null, remedy = null, batch_id = null
        where d1_review.status = 'pending' or ${reopen}`.execute(tx);
    }
  }
}

/**
 * Plans (and with `apply`, runs) the migration for one tenant as `session` (a core member). `sync` is needed only
 * to apply. Writes the review rows in both modes. Throws D1NotSigned when `apply` finds unsigned widened rows.
 */
export async function runD1Migration(db: Db, audit: Audit, sync: AuthzSync | null, session: DbSession, apply: boolean,
  only?: readonly string[]) {
  const { tenantId } = session;
  const planned = await withSession(db, session, async (tx) => {
    const result = await planD1(tx, session, only);
    await writeReviewRows(tx, tenantId, result.agents);
    return result;
  });
  const report: D1MigrationReport = { tenantId, applied: false, ...planned };
  if (!apply) return report;
  if (report.unsigned.length > 0) throw new D1NotSigned(report);
  if (!sync) throw new Error('Applying the D1 migration needs OpenFGA (OPENFGA_API_URL).');

  for (const agent of report.agents) {
    const object = { type: 'agent' as const, id: agent.id };
    // Steps 0–1: remedy exclusions, then the exclusions reach OpenFGA before any position does (fail closed).
    await withSession(db, session, async (tx) => {
      for (const userId of agent.excluded_added) {
        await sql`insert into agent_exclusions (tenant_id, agent_id, subject, subject_id)
          values (${tenantId}, ${agent.id}, 'user', ${userId}) on conflict do nothing`.execute(tx);
      }
      if (agent.excluded_added.length > 0) {
        await audit.record(tx, { tenantId, actorId: session.userId, action: 'agent.grants_changed', objectId: agent.id,
          metadata: { grant_count: null, excluded_count: agent.excluded_added.length } });
      }
      await sync.markPending(tx, tenantId, [object]);
    });
    if (!await sync.flush(tenantId, [object])) throw new Error('OpenFGA did not confirm ' + agent.id + ' (step 1); nothing changed.');
    await withSession(db, session, async (tx) => {
      // Re-check under lock: a second run (or a person) may have set the position meanwhile.
      const current = (await sql<{ position_tier: Tier | null }>`select position_tier from agents
        where tenant_id = ${tenantId} and id = ${agent.id} for update`.execute(tx)).rows.at(0);
      if (current?.position_tier !== null) return;
      if (agent.position === 'core') {
        await sql`select pg_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);
        if (!await isWorkspaceAdmin(tx)) {
          throw new Error(agent.id + ' gets the core position: only the workspace admin applies it; nothing changed.');
        }
      }
      if (agent.sole_core) {
        // Still the only core member, counted now under the membership lock (members.ts soleCore).
        await sql`select pg_advisory_xact_lock(hashtextextended(${'tenant-membership:' + tenantId}, 0))`.execute(tx);
        const cores = (await sql<{ user_id: string }>`select user_id from br_core_tier_tenure()`.execute(tx)).rows;
        if (cores.length !== 1 || cores[0]?.user_id !== session.userId) {
          throw new Error('A second core member exists now: ' + agent.id + ' needs another core member to apply; nothing changed.');
        }
      }
      // The use list keeps only the exceptions: dropped ask grants and everything under review leave it; a confirmed
      // approve_grant comes back as assign (agent.kept).
      for (const grant of [...agent.dropped, ...agent.review.filter((item) => item.kind !== 'widened')]) {
        await sql`delete from agent_grants where tenant_id = ${tenantId} and agent_id = ${agent.id}
          and subject = ${grant.subject} and subject_id = ${grant.subject_id}`.execute(tx);
      }
      for (const grant of agent.kept) {
        await sql`delete from agent_grants where tenant_id = ${tenantId} and agent_id = ${agent.id}
          and subject = ${grant.subject} and subject_id = ${grant.subject_id}`.execute(tx);
        await sql`insert into agent_grants (tenant_id, agent_id, subject, subject_id, level)
          values (${tenantId}, ${agent.id}, ${grant.subject}, ${grant.subject_id}, ${grant.level})`.execute(tx);
      }
      await sql`delete from agent_grants where tenant_id = ${tenantId} and agent_id = ${agent.id}
        and subject = 'role' and subject_id = 'member'`.execute(tx);
      await sql`update agents set position_tier = ${agent.position}, channel_scope_id = ${agent.channel_scope_id},
        updated_at = now() where tenant_id = ${tenantId} and id = ${agent.id}`.execute(tx);
      await audit.record(tx, { tenantId, actorId: session.userId, action: 'agent.position_changed', objectId: agent.id,
        metadata: { position_before: null, position_after: agent.position, ...(agent.sole_core ? { sole_core: true } : {}) } });
      if (agent.channel_scope_id) {
        await audit.record(tx, { tenantId, actorId: session.userId, action: 'agent.updated', objectId: agent.id,
          metadata: { fields: ['channel_scope_id'] } });
      }
      if (agent.position === 'core') {
        await staffNoticePlain(tx, tenantId, await coreMemberIds(tx),
          `主要管理員以 D1 遷移把公司 Agent「${agent.name}」的職位設為${(await tierNames(tx, tenantId)).core}，立即生效。`, session.userId);
      }
      await sync.markPending(tx, tenantId, [object]);
    });
    if (!await sync.flush(tenantId, [object])) throw new Error('OpenFGA did not confirm ' + agent.id + ' (step 5); it stays pending.');
  }
  await withSession(db, session, (tx) => audit.record(tx, {
    tenantId, actorId: session.userId, action: 'authz.d1_migrated', objectId: tenantId,
    metadata: {
      agent_count: report.agents.length,
      review_count: report.agents.reduce((sum, agent) => sum + agent.review.length, 0),
      dropped_count: report.agents.reduce((sum, agent) => sum + agent.dropped.length, 0),
      ...(report.agents.some((agent) => agent.sole_core) ? { sole_core: true } : {}),
    },
  }));
  return { ...report, applied: true };
}

// The report is read before any workspace renames its tiers, so it uses the default names.
const { core, inner, outer, guest } = defaultTierLabels;
const levelName: Record<UseLevel, string> = { ask: '詢問', assign: '交辦', approve: '核准' };
const reviewName: Record<D1ReviewItem['kind'], string> = {
  approve_grant: '核准授權（不自動轉換）', channel_grant: '頻道授權（可改成頻道專屬 Agent）',
  role_grant: `角色授權（${core}本來就能交辦）`, widened: '新模型變寬，需要簽核',
};
const ruleName: Record<D1Rule, string> = {
  approve_by_tier: `身分夠、${inner}以上 → 核准`, assign_by_tier: '身分夠 → 交辦', extra_assign: '例外交辦',
  outer_ask: `${outer}以上 → 詢問`, scope_ask: '頻道成員 → 詢問', guest_ask: `${guest}可詢問`, extra_ask: '例外詢問',
};
const reasonName: Record<D1UnsignedReason, string> = {
  pending: '還沒簽', remedy_ineffective: '「不同意」的處理方式已經不足以收回，需重新決定',
  remedy_conflict: '同一個 Agent 有互相衝突的處理方式，需重新決定',
  needs_second_core: `有人選了比預定更高的職位（等於升職位）：--apply 要由另一位${core}執行`,
  needs_workspace_admin: `職位是${core}：--apply 只能由主要管理員執行`,
};
const who = (entry: { subject: string; subject_id: string }) => `${entry.subject}:${entry.subject_id}`;

/** The report in Markdown (Traditional Chinese, ids only, no names of people). */
export function d1ReportMarkdown(report: D1MigrationReport) {
  const groups = new Map<string, { people: Set<string>; agents: Set<string> }>();
  for (const agent of report.agents) {
    for (const item of agent.review) {
      if (!item.group_key) continue;
      const group = groups.get(item.group_key) ?? { people: new Set<string>(), agents: new Set<string>() };
      group.people.add(item.subject_id);
      group.agents.add(agent.id);
      groups.set(item.group_key, group);
    }
  }
  const lines = [
    `- 工作空間：\`${report.tenantId}\``,
    `- 模式：${report.applied ? '已套用（--apply）' : '試跑（Agent 沒有改；簽核清單已寫入）'}`,
    `- 要遷移的公司 Agent：${String(report.agents.length)} 個；已經有職位、略過：${String(report.skipped.length)} 個`,
    `- 還沒簽的變寬項目：${String(report.unsigned.length)} 項${report.unsigned.length > 0 ? '（--apply 會拒絕執行）' : ''}`,
    '- 升級後、遷移前：公司 Agent 沒有職位，誰都不能用（失敗關閉），直到 --apply 完成。',
    ...(report.soleCore ? [`- 執行人是工作空間唯一的${core}：升職位不需要第二人，逐筆標 sole_core 並寫稽核。`] : []),
    `- 分組：規則 × 身分整批簽。逐列簽的有兩種：舊模型裡少於一半成員能用的 Agent（名單很窄）；職位是${core}或${inner}的 Agent 變寬成交辦或核准。`,
    '',
  ];
  if (groups.size > 0) {
    lines.push('### 整批簽核的組', '', '| 組 | 規則 | 受影響的人數 | Agent 數 |', '|---|---|---|---|');
    for (const [key, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      const rule = key.split(':')[0] as D1Rule;
      lines.push(`| \`${key}\` | ${ruleName[rule]} | ${String(group.people.size)} | ${String(group.agents.size)} |`);
    }
    lines.push('');
  }
  if (report.unsigned.length > 0) {
    lines.push('### 還沒簽的項目', '', '| Agent | 對象 | 新的層級 | 狀態 |', '|---|---|---|---|');
    for (const entry of report.unsigned) {
      lines.push(`| \`${entry.agent_id}\` | \`user:${entry.subject_id}\` | ${levelName[entry.level]} | ${reasonName[entry.reason]} |`);
    }
    lines.push('');
  }
  for (const agent of report.agents) {
    lines.push(`### ${agent.name}（\`${agent.id}\`）`, '', `- 職位：${agent.position}${agent.position === agent.planned_position ? '' : `（依處理方式；換算結果是 ${agent.planned_position}）`}`);
    if (agent.channel_scope_id) lines.push(`- 頻道專屬：\`${agent.channel_scope_id}\``);
    if (agent.sole_core) lines.push(`- 升職位由工作空間唯一的${core}直接套用（sole_core，已寫稽核）`);
    lines.push(`- 名單很窄（逐列簽）：${agent.narrow ? '是' : '否'}`);
    lines.push(`- 保留的例外：${agent.kept.length ? agent.kept.map((grant) => `${who(grant)} ${levelName[grant.level]}`).join('、') : '無'}`);
    lines.push(`- 刪除的詢問授權（${outer}以上本來就能詢問）：${agent.dropped.length ? agent.dropped.map(who).join('、') : '無'}`);
    if (agent.excluded_added.length) lines.push(`- 依「不同意」加入排除：${agent.excluded_added.map((id) => `user:${id}`).join('、')}`);
    if (agent.review.length === 0) {
      lines.push(`- 待${core}確認：無`, '');
      continue;
    }
    lines.push('', '| 待確認 | 對象 | 新的層級 | 原本 | 規則 | 簽核方式 |', '|---|---|---|---|---|---|');
    for (const item of agent.review) {
      lines.push(`| ${reviewName[item.kind]} | \`${who(item)}\` | ${levelName[item.level]} | ${item.old_level ? levelName[item.old_level] : '無'} | `
        + `${item.rule ? ruleName[item.rule] : '—'} | ${item.kind !== 'widened' ? '逐列' : item.group_key ? `整批 \`${item.group_key}\`` : '逐列'} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

