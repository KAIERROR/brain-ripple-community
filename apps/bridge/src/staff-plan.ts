import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, HookCallback, Options } from '@anthropic-ai/claude-agent-sdk';
import type { BridgeExecution } from '@brain-ripple/bridge-mock/transport';
import type { BridgeFeature } from '@brain-ripple/contracts/bridge';
import { staffPlanBridgeTimeoutMs, staffPlanMaxBudgetUsd, staffPlanMaxTurns } from '@brain-ripple/contracts/policy';
import { cutForSending, cutText } from '@brain-ripple/contracts/text';

import type { ApiKeyStore } from './api-key.ts';
import { claudeFailure, claudeModelDefault, foreignMcpServers } from './claude.ts';
import { anthropicTeamId, inspectClaude, signedBy } from './claude-exec.ts';
import type { Version } from './claude-exec.ts';
import { classifyEngine, EngineFailure, engineEnv, failureMessages } from './engine.ts';
import type { Account, LocalEngine } from './engine.ts';

/** One plan run: the service's prompt in, the model's raw text out. Claude in the product, a scripted stand-in in CI. */
export interface StaffPlanEngine {
  run: (input: { model: string; cwd: string; systemPrompt: string; prompt: string; signal: AbortSignal }) =>
    Promise<{ text: string; model: string; tokens: number }>;
}

/** What this Bridge announces in its heartbeat, only when Claude is usable here: staff_plan_v1 when it can run a plan, and
 *  change_drafts_v1, as only Claude gets those tools (codexCovers). */
export function bridgeFeatures(accounts: readonly Account[], staffPlan: StaffPlanEngine | undefined): BridgeFeature[] {
  if (!accounts.some(account => account.engine === 'claude')) return [];
  return [...(staffPlan ? ['staff_plan_v1' as const] : []), 'change_drafts_v1'];
}

const noTools = '幕僚任務不開任何工具。';
/** Second and third line behind `tools: []`: anything that still asks to use a tool is refused. */
const denyEveryTool: CanUseTool = () => Promise.resolve({ behavior: 'deny', message: noTools, interrupt: true });
const denyHook: HookCallback = (input) => Promise.resolve(input.hook_event_name === 'PreToolUse'
  ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: noTools } }
  : {});

/**
 * The SDK options of a plan run: no tools, no MCP server (strictMcpConfig keeps the owner's claude.ai connectors
 * out too), no settings files, no auto memory, no session kept, one turn, a small budget. Never claudeTools().
 */
export function staffPlanOptions(input: {
  executable?: string; apiKeyHelper?: string; model: string; cwd: string; systemPrompt: string;
}, abortController: AbortController): Options {
  return {
    ...(input.executable && { pathToClaudeCodeExecutable: input.executable }),
    // Flag settings: only the helper command, never the key itself (as claudeOptions).
    ...(input.apiKeyHelper && { settings: { apiKeyHelper: input.apiKeyHelper } }),
    model: input.model || claudeModelDefault,
    cwd: input.cwd,
    additionalDirectories: [],
    env: { ...engineEnv(), CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
    settingSources: [],
    tools: [],
    strictMcpConfig: true,
    allowedTools: [],
    permissionMode: 'default',
    canUseTool: denyEveryTool,
    hooks: { PreToolUse: [{ hooks: [denyHook], onFailure: 'block', timeout: 60 }] },
    abortController,
    maxTurns: staffPlanMaxTurns,
    maxBudgetUsd: staffPlanMaxBudgetUsd,
    persistSession: false,
    systemPrompt: input.systemPrompt,
  };
}

/** The product's plan engine: the user's own `claude` (sign-in or their API key), through staffPlanOptions only. */
export function claudeStaffPlan(bin = 'claude', run: typeof query = query, options: {
  apiKey?: ApiKeyStore; requiredVersion?: Version; detectTimeoutMs?: number;
  requireSignature?: boolean;
  /** Tests: the signature check (default: codesign). */
  signed?: (path: string) => Promise<boolean>;
} = {}): StaffPlanEngine {
  const signed = options.signed ?? ((path: string) => signedBy(path, anthropicTeamId));
  return {
    async run({ model, cwd, systemPrompt, prompt, signal }) {
      const install = await inspectClaude(bin, options.requiredVersion, {
        ...(options.detectTimeoutMs && { detectTimeoutMs: options.detectTimeoutMs }),
        allowed: options.requireSignature ? signed : undefined,
      });
      if (install.status !== 'ok') throw new EngineFailure(install.status === 'outdated' ? 'unsupported' : 'missing', 'Claude Code not usable');
      signal.throwIfAborted();
      const abortController = new AbortController();
      const abort = () => { abortController.abort(); };
      signal.addEventListener('abort', abort, { once: true });
      const sdkOptions = staffPlanOptions({
        executable: install.path, model, cwd, systemPrompt, ...(options.apiKey && { apiKeyHelper: options.apiKey.helper() }),
      }, abortController);
      let text = '';
      let used = model || claudeModelDefault;
      let tokens = 0;
      let failure: EngineFailure | undefined;
      try {
        for await (const message of run({ prompt, options: sdkOptions })) {
          if (message.type === 'system' && message.subtype === 'init') {
            used = message.model;
            const foreign = foreignMcpServers(message.mcp_servers, []);
            if (foreign.length > 0) {
              failure = new EngineFailure('other', cutText('Claude loaded MCP servers outside a plan task: ' + foreign.join(', '), 500));
              abortController.abort();
              break;
            }
          }
          failure ??= claudeFailure(message);
          if (message.type === 'result' && message.subtype === 'success' && !message.is_error) {
            text = message.result;
            tokens += message.usage.input_tokens + message.usage.output_tokens;
          }
        }
      } catch (problem) {
        signal.throwIfAborted();
        throw failure ?? problem;
      } finally {
        signal.removeEventListener('abort', abort);
      }
      signal.throwIfAborted();
      if (failure) throw failure;
      if (!text) throw new Error('Claude did not complete.');
      return { text, model: used, tokens };
    },
  };
}

/**
 * Runs a claimed plan task (executeWithEngines hands it over before anything else, GitHub reads included). The
 * prompt is the task's prompt only: history, attachments, context and GitHub are never read here, whatever the claim
 * carried. A plan is never retried, never waits for a quota and never moves to Codex: any failure ends it, and the
 * service falls back to its rules (it never re-queues a plan task either).
 */
export function staffPlanExecution(engines: readonly LocalEngine[], staffPlan: StaffPlanEngine | undefined,
  options: { timeoutMs?: number } = {}): BridgeExecution {
  return async (task, tools) => {
    const claude = engines.find(engine => engine.id === 'claude');
    const account = claude && staffPlan ? await claude.detect() : null;
    tools.signal.throwIfAborted();
    const base = { engine: 'claude' as const, account: account?.account ?? task.allowed_accounts[0] ?? 'personal', model_used: '' };
    if (!staffPlan || !account) return { status: 'failed', text: failureMessages.missing, summary: '', error_kind: 'missing', ...base };
    if (!task.allowed_accounts.includes(account.account)) {
      return { status: 'failed', text: failureMessages.blocked, summary: '', error_kind: 'blocked', ...base };
    }
    const model = task.agent.model.engine === 'claude' && task.agent.model.model ? task.agent.model.model : account.models[0] ?? claudeModelDefault;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? staffPlanBridgeTimeoutMs);
    const signal = AbortSignal.any([tools.signal, timeout]);
    const cwd = await mkdtemp(join(tmpdir(), 'brain-ripple-staff-'));
    try {
      const result = await staffPlan.run({ model, cwd, systemPrompt: task.agent.system_prompt, prompt: task.prompt, signal });
      tools.signal.throwIfAborted();
      await tools.emit([{ type: 'usage', tokens: result.tokens }]);
      return { status: 'succeeded', text: cutForSending(result.text.trim(), 20000), summary: '', ...base, model_used: result.model.slice(0, 64) };
    } catch (problem) {
      tools.signal.throwIfAborted();
      const error_kind = timeout.aborted ? 'other' : classifyEngine(problem);
      console.warn('[bridge] ' + task.task_id + ': plan failed (' + error_kind + ')'
        + (problem instanceof EngineFailure ? ': ' + cutText(problem.message, 300) : ''));
      return { status: 'failed', text: failureMessages[error_kind], summary: '', error_kind, ...base, model_used: model.slice(0, 64) };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };
}
