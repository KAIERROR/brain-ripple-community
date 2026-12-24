import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { parseScript, staffPlanReply } from '@brain-ripple/bridge-mock/scenario';
import { staffPlanProposal } from '@brain-ripple/contracts/a2a';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { staffPlanMaxBudgetUsd } from '@brain-ripple/contracts/policy';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claudeEngine } from '../src/claude.ts';
import { executeWithEngines, failureMessages } from '../src/engine.ts';
import type { Account, LocalEngine } from '../src/engine.ts';
import { fakeStaffPlan } from '../src/fake.ts';
import { bridgeFeatures, claudeStaffPlan, staffPlanExecution } from '../src/staff-plan.ts';
import { slowCli } from './slow-cli.ts';

type Task = Parameters<LocalEngine['run']>[0]['task'];
const planTask = (extra: Partial<Task> = {}): Task => ({
  task_id: 'tsk_plan', agent: { name: '幕僚', system_prompt: '你是幕僚，只回 JSON 提案。', model: { engine: 'claude', model: '' } },
  prompt: '請求：幫我整理這週的活動企劃，交給適合的同事 [提案:agt_writer:寫活動企劃初稿]', context: [], action_level: 'A0',
  data_level: 'internal', allowed_accounts: ['personal'], stream: false, staff_plan: true, ...extra,
});
const plainTask = (extra: Partial<Task> = {}): Task => ({
  task_id: 'tsk_1', agent: { name: '寫稿小幫手', system_prompt: '你是寫稿小幫手。', model: { engine: 'claude', model: '' } },
  prompt: '寫活動企劃初稿', context: [{ ref: 'msg_1', text: '背景' }], action_level: 'A0', data_level: 'internal',
  allowed_accounts: ['personal'], ...extra,
});
function tools() {
  const events: BridgeEvent[] = [];
  const actions: BridgeEvent[] = [];
  const abort = new AbortController();
  return {
    events, actions, abort,
    value: {
      signal: abort.signal,
      emit: (list: BridgeEvent[]) => { events.push(...list); return Promise.resolve({ results: [] }); },
      requestAction: (event: BridgeEvent) => { actions.push(event); return Promise.resolve(true); },
    },
  };
}
interface Seen { options?: Options; prompt?: unknown; calls: number }
function fakeQuery(seen: Seen, messages: unknown[] = [
  { type: 'result', subtype: 'success', is_error: false, result: '{"targets":[{"agentId":"agt_writer","instructions":"寫初稿"}]}',
    usage: { input_tokens: 30, output_tokens: 12 } },
]) {
  return (({ prompt, options }: { prompt: unknown; options: Options }) => {
    seen.options = options;
    seen.prompt = prompt;
    seen.calls += 1;
    return (async function* () {
      await Promise.resolve();
      for (const message of messages) yield message as SDKMessage;
    })();
  }) as unknown as Parameters<typeof claudeStaffPlan>[1];
}
const personal: Account = { engine: 'claude', account: 'personal', models: ['sonnet'] };
/** An engine the plan run may only ask for its account: running it is the bug these tests look for. */
function claudeStub(account: Account | null = personal) {
  const ran: string[] = [];
  const engine: LocalEngine = {
    id: account?.engine === 'codex' ? 'codex' : 'claude',
    detect: () => Promise.resolve(account),
    run: ({ task }) => { ran.push(task.task_id); return Promise.resolve({ text: '一般執行', model: 'sonnet' }); },
    covers: () => true,
  };
  return { engine, ran };
}

let dir = '';
let bin = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-staff-plan-'));
  bin = join(dir, 'claude');
  await writeFile(bin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.400 (Claude Code)"; exit 0; fi\n'
    + 'echo \'{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}\'\n');
  await chmod(bin, 0o755);
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe('plan run options', () => {
  // A server bug that sends a plan task with a higher limit must not give the plan run tools either.
  it('plan task SDK options: no tools, no MCP, no settings, no memory, one turn, small budget', async () => {
    const seen: Seen = { calls: 0 };
    const { engine, ran } = claudeStub();
    const box = tools();
    const result = await staffPlanExecution([engine], claudeStaffPlan(bin, fakeQuery(seen), slowCli))(
      planTask({ action_level: 'A3', context: [{ ref: 'msg_9', text: '假機密併購案' }] }), box.value);
    expect(result).toMatchObject({ status: 'succeeded', engine: 'claude', account: 'personal', summary: '' });
    expect(ran).toEqual([]);
    const options: Options = seen.options ?? {};
    expect(options.tools).toEqual([]);
    expect(options.allowedTools).toEqual([]);
    expect(options).not.toHaveProperty('mcpServers');
    expect(options.strictMcpConfig).toBe(true);
    expect(options.settingSources).toEqual([]);
    expect(options.additionalDirectories).toEqual([]);
    expect(options.persistSession).toBe(false);
    expect(options.maxTurns).toBe(1);
    expect(options.maxBudgetUsd).toBe(staffPlanMaxBudgetUsd);
    expect(options.permissionMode).toBe('default');
    expect(options.env?.['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
    expect(options).not.toHaveProperty('sandbox');
    expect(options).not.toHaveProperty('resume');
    expect(options.systemPrompt).toBe('你是幕僚，只回 JSON 提案。');
    // Only the service's prompt: never the context the claim carried.
    expect(seen.prompt).toBe(planTask().prompt);
    expect(JSON.stringify(seen.prompt)).not.toContain('假機密併購案');
    // Every permission is refused, by both the callback and the hook.
    const canUseTool = options.canUseTool as unknown as (name: string, input: unknown, extra: unknown) => Promise<{ behavior: string }>;
    expect((await canUseTool('Bash', { command: 'ls' }, {})).behavior).toBe('deny');
    const hooks = options.hooks as unknown as { PreToolUse: { hooks: ((input: unknown) => Promise<unknown>)[] }[] };
    const hook = hooks.PreToolUse[0]?.hooks[0];
    expect(await hook?.({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }))
      .toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    // Only usage, then the complete: no text, text_delta, step, action_request or handoff_request.
    expect(box.events).toEqual([{ type: 'usage', tokens: 42 }]);
    expect(box.actions).toEqual([]);
    expect(staffPlanProposal.safeParse(JSON.parse(result.text)).success).toBe(true);
  });

  it('with trusted executables only, a plan run never starts an unsigned claude', async () => {
    const seen: Seen = { calls: 0 };
    const checked: string[] = [];
    const ran = join(dir, 'ran');
    const unsigned = join(dir, 'unsigned-claude');
    await writeFile(unsigned, `#!/bin/sh\ntouch '${ran}'\necho "2.1.400 (Claude Code)"\n`);
    await chmod(unsigned, 0o755);
    const run = (signed: boolean) => staffPlanExecution([claudeStub().engine], claudeStaffPlan(unsigned, fakeQuery(seen), {
      ...slowCli, requireSignature: true, signed: path => { checked.push(path); return Promise.resolve(signed); },
    }))(planTask(), tools().value);
    expect(await run(false)).toMatchObject({ status: 'failed', error_kind: 'missing' });
    expect(checked).toHaveLength(1);
    expect(seen.calls).toBe(0);
    // Not even for --version.
    await expect(access(ran)).rejects.toThrow();
    expect(await run(true)).toMatchObject({ status: 'succeeded' });
    expect(seen.calls).toBe(1);
  });

  it("the plan run's working folder is a new empty one, removed afterwards", async () => {
    const seen: Seen = { calls: 0 };
    await staffPlanExecution([claudeStub().engine], claudeStaffPlan(bin, fakeQuery(seen), slowCli))(planTask(), tools().value);
    const cwd = String(seen.options?.cwd);
    expect(cwd.startsWith(join(tmpdir(), 'brain-ripple-staff-'))).toBe(true);
    await expect(access(cwd)).rejects.toThrow();
  });

  it('any MCP server Claude loaded anyway stops the plan run', async () => {
    const seen: Seen = { calls: 0 };
    const result = await staffPlanExecution([claudeStub().engine], claudeStaffPlan(bin, fakeQuery(seen, [
      { type: 'system', subtype: 'init', model: 'claude-sonnet', mcp_servers: [{ name: 'claude.ai Gmail', status: 'connected' }] },
      { type: 'result', subtype: 'success', is_error: false, result: '{}', usage: { input_tokens: 1, output_tokens: 1 } },
    ]), slowCli))(planTask(), tools().value);
    expect(result).toMatchObject({ status: 'failed', error_kind: 'other', text: failureMessages.other });
  });
});

describe('dispatch in executeWithEngines', () => {
  it('a plan task goes to the plan run only, never to the engine chain', async () => {
    const { engine, ran } = claudeStub();
    const planned: string[] = [];
    const execute = executeWithEngines([engine], new Map(), undefined, {
      staffPlan: (task) => {
        planned.push(task.task_id);
        return Promise.resolve({ status: 'succeeded', text: '{}', summary: '', engine: 'claude', account: 'personal', model_used: 'sonnet' });
      },
    });
    await execute(planTask({ github: [{ source_id: 'src_gh1', uri: 'https://github.com/example/kb-test/issues/1', title: '假議題' }] }), tools().value);
    expect(planned).toEqual(['tsk_plan']);
    expect(ran).toEqual([]);
  });

  it('a Bridge with no plan run refuses a plan task instead of running it with tools', async () => {
    const { engine, ran } = claudeStub();
    const result = await executeWithEngines([engine])(planTask(), tools().value);
    expect(result).toMatchObject({ status: 'failed', error_kind: 'unsupported' });
    expect(ran).toEqual([]);
  });

  it('an old bridgeTask without staff_plan still runs through claudeOptions, unchanged', async () => {
    const plain: Seen = { calls: 0 };
    const withPlan: Seen = { calls: 0 };
    const planRuns: string[] = [];
    const options = { ...slowCli, sandbox: () => Promise.resolve({ available: true, reason: '' }), log: () => undefined };
    const claude = (seen: Seen) => claudeEngine(bin, fakeQuery(seen), options);
    const before = await executeWithEngines([claude(plain)])(plainTask(), tools().value);
    const after = await executeWithEngines([claude(withPlan)], new Map(), undefined, {
      staffPlan: (task) => { planRuns.push(task.task_id); return Promise.reject(new Error('not a plan task')); },
    })(plainTask(), tools().value);
    expect(planRuns).toEqual([]);
    expect(after).toEqual(before);
    // The same claudeOptions: the plan run's own settings never leak into an ordinary task.
    const shape = (seen: Seen) => JSON.parse(JSON.stringify(seen.options, (key, value: unknown) =>
      key === 'cwd' || key === 'abortController' ? undefined : value)) as Record<string, unknown>;
    expect(shape(withPlan)).toEqual(shape(plain));
    expect(withPlan.options?.maxBudgetUsd).not.toBe(staffPlanMaxBudgetUsd);
  });
});

describe('accounts, failures and features', () => {
  it('a Bridge announces staff_plan_v1 only with Claude and a plan run', () => {
    expect(bridgeFeatures([personal], fakeStaffPlan())).toContain('staff_plan_v1');
    expect(bridgeFeatures([{ engine: 'codex', account: 'personal', models: ['gpt-5'] }], fakeStaffPlan())).toEqual([]);
    expect(bridgeFeatures([personal], undefined)).not.toContain('staff_plan_v1');
    expect(bridgeFeatures([], fakeStaffPlan())).toEqual([]);
  });

  it('a Bridge announces the change-draft tools only where Claude can run them', () => {
    expect(bridgeFeatures([personal], undefined)).toEqual(['change_drafts_v1']);
    expect(bridgeFeatures([{ engine: 'codex', account: 'personal', models: ['gpt-5'] }, personal], undefined)).toEqual(['change_drafts_v1']);
    expect(bridgeFeatures([{ engine: 'codex', account: 'personal', models: ['gpt-5'] }], undefined)).toEqual([]);
  });

  it('a Claude account the data level does not allow never runs the plan', async () => {
    const seen: Seen = { calls: 0 };
    const result = await staffPlanExecution([claudeStub({ engine: 'claude', account: 'personal', models: ['sonnet'] }).engine],
      claudeStaffPlan(bin, fakeQuery(seen), slowCli))(planTask({ allowed_accounts: ['company'] }), tools().value);
    expect(result).toMatchObject({ status: 'failed', error_kind: 'blocked' });
    expect(seen.calls).toBe(0);
  });

  it('a Codex-only Bridge fails a plan task as missing and runs nothing', async () => {
    const { engine, ran } = claudeStub({ engine: 'codex', account: 'personal', models: ['gpt-5'] });
    const result = await staffPlanExecution([engine], fakeStaffPlan())(planTask(), tools().value);
    expect(result).toMatchObject({ status: 'failed', error_kind: 'missing' });
    expect(ran).toEqual([]);
  });

  it('an engine failure ends the plan (never waiting for a quota)', async () => {
    const seen: Seen = { calls: 0 };
    const result = await staffPlanExecution([claudeStub().engine], claudeStaffPlan(bin, fakeQuery(seen, [
      { type: 'assistant', error: 'rate_limit', message: { content: [] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['429'], usage: { input_tokens: 0, output_tokens: 0 } },
    ]), slowCli))(planTask(), tools().value);
    expect(result.status).toBe('failed');
    expect(result.status).not.toBe('waiting_quota');
  });

  it('a plan with no answer stops at its time limit', async () => {
    const box = tools();
    const result = await staffPlanExecution([claudeStub().engine], fakeStaffPlan(), { timeoutMs: 50 })(
      planTask({ prompt: '請求：整理活動 [提案逾時]' }), box.value);
    expect(result).toMatchObject({ status: 'failed', error_kind: 'other' });
    expect(box.events).toEqual([]);
  });
});

describe('scripted plan answers (fake engine, bridge-mock)', () => {
  it('[提案:<agentId>:<交辦>] answers a proposal the contract accepts', () => {
    const reply = staffPlanReply('[提案:agt_writer:寫初稿] [提案:agt_marketing:排宣傳]');
    expect(reply.kind).toBe('text');
    const parsed = staffPlanProposal.parse(JSON.parse(reply.kind === 'text' ? reply.text : ''));
    expect(parsed.targets).toEqual([
      { agentId: 'agt_writer', instructions: '寫初稿' }, { agentId: 'agt_marketing', instructions: '排宣傳' },
    ]);
  });

  it('[提案多欄位] adds owner and tools, which the contract drops', () => {
    const reply = staffPlanReply('[提案:agt_writer:寫初稿] [提案多欄位]');
    const raw = JSON.parse(reply.kind === 'text' ? reply.text : '{}') as Record<string, unknown>;
    expect(raw).toHaveProperty('owner');
    expect(raw).toHaveProperty('tools');
    expect(staffPlanProposal.parse(raw)).not.toHaveProperty('owner');
  });

  it('[提案非候選], [提案壞格式] and [提案逾時] answer an outsider, no JSON, and nothing', () => {
    const outsider = staffPlanReply('[提案非候選:agt_stranger]');
    expect(JSON.parse(outsider.kind === 'text' ? outsider.text : '{}')).toMatchObject({ targets: [{ agentId: 'agt_stranger' }] });
    const broken = staffPlanReply('[提案壞格式]');
    expect(() => { JSON.parse(broken.kind === 'text' ? broken.text : ''); }).toThrow();
    expect(staffPlanReply('[提案逾時]')).toEqual({ kind: 'silent' });
    // The plan markers are not any ordinary script's.
    expect(parseScript('[提案:agt_writer:寫初稿]')).toMatchObject({ fail: null, handoffTo: null, approvalA3: false });
  });
});
