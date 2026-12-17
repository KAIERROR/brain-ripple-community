import { accountSummary, engineId } from '@brain-ripple/contracts/agents';
import type { z } from 'zod';

import type { bridgeTask, completeRequest } from '@brain-ripple/contracts/bridge';

export type AccountSummary = z.infer<typeof accountSummary>;
export type BridgeTask = z.infer<typeof bridgeTask>;
export type ErrorKind = NonNullable<z.infer<typeof completeRequest>['error_kind']>;

export const defaultAccounts = ['claude:personal:sonnet,opus', 'codex:personal:gpt-5'];

// "--accounts claude:personal:sonnet,opus codex:personal:gpt-5" → account summaries.
export function parseAccounts(specs: readonly string[]): AccountSummary[] {
  return specs.map(spec => {
    const [engine, account, models = '', ...rest] = spec.split(':');
    if (rest.length || !engine || !account) {
      throw new Error(`Bad account "${spec}". Use engine:account:model1,model2 (e.g. claude:personal:sonnet,opus).`);
    }
    return accountSummary.parse({
      engine: engineId.parse(engine), account, models: models.split(',').map(model => model.trim()).filter(Boolean),
    });
  });
}

export interface Script {
  fail: ErrorKind | null;
  approvalA3: boolean;
  slow: boolean;
  handoffTo: string | null;
  kbQuery: string | null;
  repoRead: { repo: string; path: string } | null;
  driveQuery: string | null;
  raiseTo: 'A0' | 'A1' | 'A2' | 'A3' | null;
  decide: 'stay' | 'cancel' | null;
  memorySave: string | null;
  memorySearch: string | null;
}

export function parseScript(prompt: string): Script {
  const repoRead = /\[repo:(\S+)\s+([^\]]+)\]/.exec(prompt);
  const raise = /\[放寬(?::(A[0-3]))?\]/.exec(prompt);
  return {
    fail: (/\[失敗:(quota|auth|missing|unsupported|blocked|other)\]/.exec(prompt)?.[1] as ErrorKind | undefined) ?? null,
    approvalA3: prompt.includes('[A3]'),
    slow: prompt.includes('[慢]'),
    handoffTo: /\[交接\s+(agt_[A-Za-z0-9_-]{1,64})\]/.exec(prompt)?.[1] ?? null,
    kbQuery: /\[知識:([^\]]{1,200})\]/.exec(prompt)?.[1]?.trim() ?? null,
    repoRead: repoRead?.[1] && repoRead[2] ? { repo: repoRead[1], path: repoRead[2].trim() } : null,
    driveQuery: /\[Drive:([^\]]{1,100})\]/.exec(prompt)?.[1]?.trim() ?? null,
    raiseTo: raise ? (raise[1] ?? 'A2') as Script['raiseTo'] : null,
    decide: prompt.includes('[決定:逾時取消]') ? 'cancel' : prompt.includes('[決定]') ? 'stay' : null,
    memorySave: /\[記住:([^\]]{1,500})\]/.exec(prompt)?.[1]?.trim() ?? null,
    memorySearch: /\[回想:([^\]]{1,100})\]/.exec(prompt)?.[1]?.trim() ?? null,
  };
}

export type AccountChoice =
  | { ok: true; engine: AccountSummary['engine']; account: AccountSummary['account']; model: string; fallback: boolean }
  | { ok: false; reason: string };

// Only accounts whose kind the service allows for this data level. Empty allowed list → never run.
// Preferred engine and model when available; otherwise the first allowed account's first model.
export function chooseAccount(task: Pick<BridgeTask, 'allowed_accounts' | 'agent'>, accounts: readonly AccountSummary[]): AccountChoice {
  if (task.allowed_accounts.length === 0) {
    return { ok: false, reason: '這個工作的資料等級不允許任何 AI 帳號處理，假 Bridge 不執行。' };
  }
  const usable = accounts.filter(item => task.allowed_accounts.includes(item.account) && item.models.length > 0);
  if (usable.length === 0) {
    return { ok: false, reason: `這台 Bridge 沒有允許的帳號（允許：${task.allowed_accounts.join(', ')}），不執行。` };
  }
  const want = task.agent.model;
  const preferred = usable.find(item => item.engine === want.engine && (want.model === '' || item.models.includes(want.model)));
  if (preferred) {
    return { ok: true, engine: preferred.engine, account: preferred.account, model: want.model || (preferred.models[0] ?? ''), fallback: false };
  }
  const first = usable[0];
  if (!first) return { ok: false, reason: 'no usable account' };
  return { ok: true, engine: first.engine, account: first.account, model: first.models[0] ?? '', fallback: true };
}

export type StaffPlanReply = { kind: 'text'; text: string } | { kind: 'silent' };

const planTarget = /\[提案:(agt_[A-Za-z0-9_-]{1,64}):([^\]]{1,2000})\]/g;

export function staffPlanReply(prompt: string): StaffPlanReply {
  if (prompt.includes('[提案逾時]')) return { kind: 'silent' };
  if (prompt.includes('[提案壞格式]')) return { kind: 'text', text: '假幕僚：這不是 JSON，{targets: 少了引號' };
  const targets = [...prompt.matchAll(planTarget)].map(match => ({ agentId: match[1], instructions: match[2]?.trim() }));
  const outsider = /\[提案非候選:(agt_[A-Za-z0-9_-]{1,64})\]/.exec(prompt)?.[1];
  if (outsider) targets.push({ agentId: outsider, instructions: '假幕僚：交給候選以外的 Agent。' });
  if (targets.length === 0) return { kind: 'text', text: '假幕僚：這則請求沒有提案標記，不提案。' };
  const extra = prompt.includes('[提案多欄位]') ? { owner: 'usr_fake_owner', tools: ['Bash'] } : {};
  return { kind: 'text', text: JSON.stringify({ targets, summary: '假幕僚提案。', ...extra }) };
}
