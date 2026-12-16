import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { fallbackStickyMs } from '@brain-ripple/contracts/bridge';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claudeEngine, claudeFailure } from '../src/claude.ts';
import { codexCovers, codexEngine, codexFailure, codexFallbackReason } from '../src/codex.ts';
import { executeWithEngines, fallbackFailure, timeLimitFailure, tooLongText } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import { slowCli } from './slow-cli.ts';

type Task = Parameters<LocalEngine['run']>[0]['task'];
type Tools = Parameters<LocalEngine['run']>[0]['tools'];
type Run = Parameters<LocalEngine['run']>[0];

const task = (agent: Partial<Task['agent']> = {}, extra: Partial<Task> = {}): Task => ({
  task_id: 'tsk_1',
  agent: { id: 'agt_pm', name: '產品經理', system_prompt: '你是產品經理。', model: { engine: 'claude', model: 'claude-opus-5-5' }, ...agent },
  prompt: '整理需求', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'], ...extra,
});
function tools(extra: Partial<Tools> = {}) {
  const events: BridgeEvent[] = [];
  return {
    events,
    value: {
      signal: new AbortController().signal,
      emit: (list: BridgeEvent[]) => { events.push(...list); return Promise.resolve({ results: [] }); },
      requestAction: () => Promise.resolve(true),
      ...extra,
    } satisfies Tools,
  };
}
const switches = (events: BridgeEvent[]) => events.filter(event => event.type === 'engine_changed');

/** A stand-in engine that records every run and answers with what `outcome` says for that model. `covers` null =
 *  the engine says nothing about coverage. */
function fake(id: 'claude' | 'codex', outcome: (run: Run) => Promise<{ text: string; model: string }>, runs: Run[] = [],
  covers: LocalEngine['covers'] | null = () => true, account: 'personal' | 'company' = 'personal'): LocalEngine {
  return {
    id,
    detect: () => Promise.resolve({ engine: id, account, models: [id === 'claude' ? 'sonnet' : 'gpt-5.6-sol'] }),
    run: (run) => { runs.push(run); return outcome(run); },
    ...(covers && { covers }),
  };
}
const answer = (run: Run) => Promise.resolve({ text: run.model + ' 完成', model: run.model });

let dir = '';
let fakeClaude = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-s6p26-'));
  fakeClaude = join(dir, 'claude');
  await writeFile(fakeClaude, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.400 (Claude Code)"; exit 0; fi\n'
    + 'echo \'{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}\'\n');
  await chmod(fakeClaude, 0o755);
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** A stand-in `codex` that records its arguments and prints `lines` (JSONL) then exits with `code`. */
async function fakeCodex(name: string, lines: string[], code = 1) {
  const file = join(dir, name);
  const args = join(dir, name + '.args');
  await writeFile(file, '#!/bin/sh\n'
    + 'if [ "$1" = "--version" ]; then echo "codex-cli 0.171.0"; exit 0; fi\n'
    + 'if [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\n'
    + 'printf "%s\\n" "$@" > \'' + args + '\'\ncat >/dev/null\n'
    + lines.map(line => 'cat <<\'EOF\'\n' + line + '\nEOF\n').join('')
    + 'exit ' + String(code) + '\n');
  await chmod(file, 0o755);
  return { bin: file, args: () => readFile(args, 'utf8') };
}

// Codex CLI failure lines as Codex 0.171 prints them (wording from its error types; ids and times are made up).
const codexOutputs = {
  quota: { type: 'turn.failed', error: { message: 'You\'ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again at 3:05 PM.' } },
  rate_limit: { type: 'error', message: 'exceeded retry limit, last status: 429 Too Many Requests, request id: req_fake' },
  overloaded: { type: 'error', message: 'unexpected status 529 Site Overloaded: {"error":{"type":"overloaded_error"}}' },
  server_error: { type: 'error', message: 'exceeded retry limit, last status: 503 Service Unavailable, request id: req_fake' },
  auth: { type: 'error', message: 'unexpected status 401 Unauthorized: Your access token could not be refreshed. Please log out and sign in again.' },
  policy: { type: 'turn.failed', error: { message: 'Invalid prompt: your prompt was flagged as potentially violating our usage policy.' } },
} as const;

describe('Codex CLI failures (fake CLI output): which ones switch to the fallback model', () => {
  const cases = [
    ['quota', 'quota', 'waiting_quota'], ['rate_limit', 'rate_limit', 'waiting_quota'],
    ['overloaded', 'overloaded', 'waiting_quota'], ['server_error', 'server_error', 'failed'],
  ] as const;
  for (const [output, reason] of cases) {
    it(`${output}: the step runs again on the fallback, and the switch says why`, async () => {
      const codex = await fakeCodex('codex-' + output, [JSON.stringify(codexOutputs[output])]);
      const runs: Run[] = [];
      const t = tools();
      const result = await executeWithEngines([codexEngine(codex.bin, slowCli), fake('claude', answer, runs)])(
        task({ model: { engine: 'codex', model: 'gpt-5.6-sol' }, fallback_models: [{ engine: 'claude', model: 'claude-sonnet-5-5' }] }), t.value);
      expect(result).toMatchObject({ status: 'succeeded', engine: 'claude', model_used: 'claude-sonnet-5-5' });
      expect(runs).toHaveLength(1);
      expect(switches(t.events)).toEqual([
        { type: 'engine_changed', engine: 'codex', account: 'personal', model: 'gpt-5.6-sol' },
        { type: 'engine_changed', engine: 'claude', account: 'personal', model: 'claude-sonnet-5-5',
          fallback: { reason, from: { engine: 'codex', model: 'gpt-5.6-sol' }, recent: false } },
      ]);
    });
  }
  for (const [output, , status] of cases) {
    it(`${output}: with no fallback left the step ends as before (${status})`, async () => {
      const codex = await fakeCodex('codex-alone-' + output, [JSON.stringify(codexOutputs[output])]);
      const result = await executeWithEngines([codexEngine(codex.bin, slowCli)])(
        task({ model: { engine: 'codex', model: '' }, fallback_models: [{ engine: 'claude', model: '' }] }), tools().value);
      expect(result).toMatchObject({ status, engine: 'codex', error_kind: status === 'waiting_quota' ? 'quota' : 'other' });
    });
  }
  for (const [output, , status] of cases) {
    it(`${output}: an agent without fallback models ends exactly as before (${status})`, async () => {
      const codex = await fakeCodex('codex-legacy-' + output, [JSON.stringify(codexOutputs[output])]);
      const t = tools();
      const result = await executeWithEngines([codexEngine(codex.bin, slowCli)])(task({ model: { engine: 'codex', model: '' } }), t.value);
      expect(result).toMatchObject({ status, engine: 'codex', error_kind: status === 'waiting_quota' ? 'quota' : 'other' });
      expect(switches(t.events).every(event => event.fallback === undefined)).toBe(true);
    });
  }

  // Review S-Codex: only Codex's own status line counts, never words somewhere in the text.
  const notStatusLines = [
    ['a refusal that mentions rate limits', 'Request refused by the safety system; too many violations may trigger rate limiting'],
    ['a line number', 'error at line 502 of tool output'],
    ['a length limit', 'input must be at most 500 characters'],
    ['a file name', 'could not open quota-summary.xlsx'],
    ['a prompt quoting a status', 'the user asked about HTTP 429 errors'],
    ['a status line quoted inside other text', 'tool output: "unexpected status 503 from my server"'],
    ['a usage-limit sentence quoted inside other text', 'notes.txt says You\'ve hit your usage limit'],
  ] as const;
  for (const [name, message] of notStatusLines) {
    it(`${name} is no reason to switch`, async () => {
      const codex = await fakeCodex('codex-text', [JSON.stringify({ type: 'turn.failed', error: { message } })]);
      const runs: Run[] = [];
      await executeWithEngines([codexEngine(codex.bin, slowCli), fake('claude', answer, runs)])(
        task({ model: { engine: 'codex', model: '' }, fallback_models: [{ engine: 'claude', model: '' }] }), tools().value);
      expect(runs).toHaveLength(0);
      expect(codexFallbackReason(message)).toBeUndefined();
    });
  }
  it('a sandbox block is always blocked, never a switch, even next to a status-like line', async () => {
    const said = 'sandbox_apply: Operation not permitted (os error 1) writing quota.md';
    expect(codexFailure(said, 'unexpected status 503 Service Unavailable')).toMatchObject({ kind: 'blocked', fallback: undefined });
    const codex = await fakeCodex('codex-sandbox', [JSON.stringify({ type: 'turn.failed', error: { message: said } })]);
    const runs: Run[] = [];
    const result = await executeWithEngines([codexEngine(codex.bin, slowCli), fake('claude', answer, runs)])(
      task({ model: { engine: 'codex', model: '' }, fallback_models: [{ engine: 'claude', model: '' }] }), tools().value);
    expect(result).toMatchObject({ status: 'failed', error_kind: 'blocked' });
    expect(runs).toHaveLength(0);
  });
  it('status lines (fixtures in Codex 0.171 wording; real failures not checked)', () => {
    expect(codexFallbackReason('You\'ve hit your usage limit. Upgrade to Pro, or try again at 3:05 PM.')).toBe('quota');
    expect(codexFallbackReason('Quota exceeded. Check your plan and billing details.')).toBe('quota');
    expect(codexFallbackReason('exceeded retry limit, last status: 429 Too Many Requests')).toBe('rate_limit');
    expect(codexFallbackReason('unexpected status 529 Site Overloaded: {}')).toBe('overloaded');
    expect(codexFallbackReason('We\'re currently experiencing high demand, which may cause temporary errors.')).toBe('overloaded');
    expect(codexFallbackReason('unexpected status 502 Bad Gateway')).toBe('server_error');
    expect(codexFallbackReason('exceeded retry limit, last status: 503 Service Unavailable')).toBe('server_error');
    expect(codexFallbackReason('unexpected status 401 Unauthorized')).toBeUndefined();
    expect(codexFallbackReason('unexpected status 400 Bad Request: 429 in body')).toBeUndefined();
  });

  it('a failed sign-in does not switch: the step fails as before and the person signs in again', async () => {
    const codex = await fakeCodex('codex-auth', [JSON.stringify(codexOutputs.auth)]);
    const runs: Run[] = [];
    const t = tools();
    const result = await executeWithEngines([codexEngine(codex.bin, slowCli), fake('claude', answer, runs)])(
      task({ model: { engine: 'codex', model: '' }, fallback_models: [{ engine: 'claude', model: '' }] }), t.value);
    expect(result).toMatchObject({ status: 'failed', engine: 'codex', error_kind: 'auth' });
    expect(runs).toHaveLength(0);
    expect(switches(t.events)).toHaveLength(1);
  });

  it('a policy refusal does not switch: another model is never a way around it', async () => {
    const codex = await fakeCodex('codex-policy', [JSON.stringify(codexOutputs.policy)]);
    const runs: Run[] = [];
    const result = await executeWithEngines([codexEngine(codex.bin, slowCli), fake('claude', answer, runs)])(
      task({ model: { engine: 'codex', model: '' }, fallback_models: [{ engine: 'claude', model: '' }] }), tools().value);
    expect(result).toMatchObject({ status: 'failed', engine: 'codex', error_kind: 'other' });
    expect(runs).toHaveLength(0);
  });

  it('passes the reasoning effort to Codex, and nothing without one', async () => {
    const ok = [JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '好了' } }), JSON.stringify({ type: 'turn.completed' })];
    const high = await fakeCodex('codex-effort', ok, 0);
    await expect(executeWithEngines([codexEngine(high.bin, slowCli)])(
      task({ model: { engine: 'codex', model: '' }, reasoning_effort: 'high' }), tools().value)).resolves.toMatchObject({ status: 'succeeded' });
    expect((await high.args()).split('\n')).toContain('model_reasoning_effort="high"');
    const plain = await fakeCodex('codex-no-effort', ok, 0);
    await executeWithEngines([codexEngine(plain.bin, slowCli)])(task({ model: { engine: 'codex', model: '' }, reasoning_effort: null }), tools().value);
    expect(await plain.args()).not.toContain('model_reasoning_effort');
  });
});

describe('Claude SDK failures (fake SDK messages): which ones switch to the fallback model', () => {
  function fakeQuery(messages: unknown[], seen: { options?: Record<string, unknown> } = {}) {
    return (({ options }: { options: Record<string, unknown> }) => {
      seen.options = options;
      return (async function* () {
        for (const message of messages) {
          await Promise.resolve();
          yield message as SDKMessage;
        }
      })();
    }) as unknown as Parameters<typeof claudeEngine>[1];
  }
  const engineOptions = { ...slowCli, sandbox: () => Promise.resolve({ available: true, reason: '' }), log: () => undefined };
  const apiError = (status: number) => ({ type: 'result', subtype: 'success', is_error: true, api_error_status: status,
    result: 'API Error: ' + String(status), usage: { input_tokens: 0, output_tokens: 0 }, num_turns: 1, total_cost_usd: 0 });
  const outputs = {
    quota: [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000 } }, apiError(429)],
    rate_limit: [apiError(429)],
    overloaded: [{ type: 'assistant', error: 'overloaded', message: { content: [] } }, apiError(529)],
    server_error: [apiError(500)],
    auth: [{ type: 'assistant', error: 'authentication_failed', message: { content: [] } }, apiError(401)],
    policy: [{ type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'claude-opus-5-5', content: 'refused' },
      { type: 'result', subtype: 'success', is_error: false, result: '', usage: { input_tokens: 0, output_tokens: 0 }, num_turns: 1, total_cost_usd: 0 }],
  } as const;

  for (const reason of ['quota', 'rate_limit', 'overloaded', 'server_error'] as const) {
    it(`${reason}: the same task runs on the fallback model`, async () => {
      const runs: Run[] = [];
      const t = tools();
      const result = await executeWithEngines([
        claudeEngine(fakeClaude, fakeQuery([...outputs[reason]]), engineOptions), fake('codex', answer, runs),
      ])(task({ fallback_models: [{ engine: 'codex', model: 'gpt-5.6-sol' }] }), t.value);
      expect(result).toMatchObject({ status: 'succeeded', engine: 'codex', model_used: 'gpt-5.6-sol' });
      expect(switches(t.events).at(-1)).toMatchObject({ fallback: { reason, from: { engine: 'claude', model: 'claude-opus-5-5' } } });
    });
  }
  for (const reason of ['auth', 'policy'] as const) {
    it(`${reason}: no switch`, async () => {
      const runs: Run[] = [];
      const result = await executeWithEngines([
        claudeEngine(fakeClaude, fakeQuery([...outputs[reason]]), engineOptions), fake('codex', answer, runs),
      ])(task({ fallback_models: [{ engine: 'codex', model: '' }] }), tools().value);
      expect(result).toMatchObject({ status: 'failed', engine: 'claude', error_kind: reason === 'auth' ? 'auth' : 'other' });
      expect(runs).toHaveLength(0);
    });
  }

  it('an API error turn is never taken as the answer (its text is the error)', () => {
    expect(claudeFailure(apiError(529) as unknown as SDKMessage)).toMatchObject({ kind: 'other', fallback: 'overloaded' });
    expect(claudeFailure(apiError(401) as unknown as SDKMessage)).toMatchObject({ kind: 'auth', fallback: undefined });
    expect(claudeFailure(apiError(400) as unknown as SDKMessage)).toMatchObject({ kind: 'other', fallback: undefined });
  });

  it('passes the reasoning effort to the SDK, and none without one; never the SDK\'s own fallback model', async () => {
    const done = [{ type: 'result', subtype: 'success', is_error: false, result: '完成', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1, total_cost_usd: 0 }];
    const seen: { options?: Record<string, unknown> } = {};
    await executeWithEngines([claudeEngine(fakeClaude, fakeQuery(done, seen), engineOptions)])(task({ reasoning_effort: 'low' }), tools().value);
    expect(seen.options).toMatchObject({ effort: 'low', model: 'claude-opus-5-5' });
    expect(seen.options).not.toHaveProperty('fallbackModel');
    const plain: { options?: Record<string, unknown> } = {};
    await executeWithEngines([claudeEngine(fakeClaude, fakeQuery(done, plain), engineOptions)])(task(), tools().value);
    expect(plain.options).not.toHaveProperty('effort');
  });
});

describe('fallback order, same limits, engine coverage', () => {
  const quota = () => Promise.reject(fallbackFailure('quota', 'usage limit reached'));

  it('tries the fallbacks in order, on the same engine too, with the same task, tools and effort', async () => {
    const runs: Run[] = [];
    const t = tools();
    const claude = fake('claude', run => run.model === 'claude-sonnet-5-5' ? answer(run) : quota(), runs);
    const claimed = task({ reasoning_effort: 'medium', fallback_models: [
      { engine: 'claude', model: 'claude-haiku-5-5' }, { engine: 'claude', model: 'claude-sonnet-5-5' }] },
    { action_level: 'A2', data_level: 'confidential', allowed_accounts: ['personal'] });
    const claude2 = { ...claude, run: (run: Run) => run.model === 'claude-haiku-5-5' ? Promise.reject(fallbackFailure('overloaded', '529 overloaded')) : claude.run(run) };
    const result = await executeWithEngines([claude2])(claimed, t.value);
    expect(result).toMatchObject({ status: 'succeeded', model_used: 'claude-sonnet-5-5' });
    expect(runs.map(run => run.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    // Every attempt gets the very same task (action limit, data level, accounts) and tools; nothing is widened.
    for (const run of runs) {
      expect(run.task).toBe(claimed);
      expect(run.tools).toBe(runs[0]?.tools);
      expect(run.tools).toMatchObject({ emit: t.value.emit, signal: t.value.signal });
      expect(run.effort).toBe('medium');
    }
    expect(switches(t.events).map(event => [event.model, event.fallback?.reason])).toEqual([
      ['claude-opus-5-5', undefined], ['claude-haiku-5-5', 'quota'], ['claude-sonnet-5-5', 'overloaded'],
    ]);
  });

  it('never moves to an engine that cannot offer the step\'s tools: knowledge, Drive, repo, A3, level raises', async () => {
    const kb = {} as NonNullable<Tools['kb']>;
    const cases: [Partial<Task>, Partial<Tools>][] = [
      [{}, { kb }],
      [{}, { drive: {} as NonNullable<Tools['drive']> }],
      [{}, { repo: {} as NonNullable<Tools['repo']> }],
      [{ action_level: 'A3' }, {}],
      [{ action_level: 'A1' }, { requestLevelRaise: () => Promise.resolve(null) }],
    ];
    for (const [extra, offered] of cases) {
      const runs: Run[] = [];
      const t = tools(offered);
      const result = await executeWithEngines([fake('claude', quota), fake('codex', answer, runs, codexCovers)])(
        task({ fallback_models: [{ engine: 'codex', model: '' }] }, extra), t.value);
      expect(runs).toHaveLength(0);
      expect(result).toMatchObject({ status: 'waiting_quota', engine: 'claude' });
      expect(switches(t.events).map(event => event.engine)).toEqual(['claude']);
    }
    // A plain A1 step without those tools may move.
    const runs: Run[] = [];
    await executeWithEngines([fake('claude', quota), fake('codex', answer, runs, codexCovers)])(
      task({ fallback_models: [{ engine: 'codex', model: '' }] }), tools().value);
    expect(runs).toHaveLength(1);
  });

  it('a fallback on the main engine needs no coverage check (same engine, same tools)', async () => {
    const runs: Run[] = [];
    const codex = fake('codex', run => run.model === 'gpt-5.6-mini' ? answer(run) : quota(), runs, () => false);
    const result = await executeWithEngines([codex])(
      task({ model: { engine: 'codex', model: 'gpt-5.6-sol' }, fallback_models: [{ engine: 'codex', model: 'gpt-5.6-mini' }] }), tools().value);
    expect(result).toMatchObject({ status: 'succeeded', model_used: 'gpt-5.6-mini' });
  });
});

describe('going back to the main model', () => {
  it('new work within 30 minutes starts on the fallback; after that the main model is tried first again', async () => {
    let clock = 1_000_000;
    let mainDown = true;
    const runs: Run[] = [];
    const claude = fake('claude', run => run.model === 'claude-opus-5-5' && mainDown ? Promise.reject(fallbackFailure('quota', 'usage limit reached')) : answer(run), runs);
    const execute = executeWithEngines([claude], new Map(), undefined, { now: () => clock });
    const agent = { fallback_models: [{ engine: 'claude' as const, model: 'claude-sonnet-5-5' }] };

    await execute(task(agent), tools().value);
    expect(runs.map(run => run.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);

    clock += fallbackStickyMs - 60_000;
    runs.length = 0;
    const second = tools();
    await expect(execute(task(agent), second.value)).resolves.toMatchObject({ model_used: 'claude-sonnet-5-5' });
    expect(runs.map(run => run.model)).toEqual(['claude-sonnet-5-5']);
    expect(switches(second.events)).toEqual([{ type: 'engine_changed', engine: 'claude', account: 'personal', model: 'claude-sonnet-5-5',
      fallback: { reason: 'quota', from: { engine: 'claude', model: 'claude-opus-5-5' }, recent: true } }]);

    clock += 120_000;
    mainDown = false;
    runs.length = 0;
    const third = tools();
    await expect(execute(task(agent), third.value)).resolves.toMatchObject({ model_used: 'claude-opus-5-5' });
    expect(runs.map(run => run.model)).toEqual(['claude-opus-5-5']);
    expect(switches(third.events).every(event => event.fallback === undefined)).toBe(true);

    clock += 60_000;
    runs.length = 0;
    await execute(task(agent), tools().value);
    expect(runs.map(run => run.model)).toEqual(['claude-opus-5-5']);
  });

  it('within the 30 minutes the main model is still tried last when the fallback fails too', async () => {
    let clock = 0;
    const runs: Run[] = [];
    const claude = fake('claude', run => run.model === 'claude-opus-5-5' && clock > 0 ? answer(run) : Promise.reject(fallbackFailure('quota', 'usage limit reached')), runs);
    const execute = executeWithEngines([claude], new Map(), undefined, { now: () => clock });
    const agent = { fallback_models: [{ engine: 'claude' as const, model: 'claude-sonnet-5-5' }] };
    await expect(execute(task(agent), tools().value)).resolves.toMatchObject({ status: 'waiting_quota' });
    clock = 60_000;
    runs.length = 0;
    await expect(execute(task(agent), tools().value)).resolves.toMatchObject({ status: 'succeeded', model_used: 'claude-opus-5-5' });
    expect(runs.map(run => run.model)).toEqual(['claude-sonnet-5-5', 'claude-opus-5-5']);
  });
});

describe('run-time limit with fallback models (review of #281 merge)', () => {
  it('a run stopped at its time limit never switches model, and the next task still starts on the main model', async () => {
    let timeLimit = true;
    const runs: Run[] = [];
    const claude = fake('claude', run => run.model === 'claude-opus-5-5' && timeLimit ? Promise.reject(timeLimitFailure(5)) : answer(run), runs);
    const execute = executeWithEngines([claude], new Map(), undefined, { now: () => 1_000_000 });
    const agent = { fallback_models: [{ engine: 'claude' as const, model: 'claude-sonnet-5-5' }] };

    const first = tools();
    await expect(execute(task(agent), first.value)).resolves.toMatchObject({ status: 'failed', error_kind: 'other', text: tooLongText });
    expect(runs.map(run => run.model)).toEqual(['claude-opus-5-5']);
    expect(switches(first.events).filter(event => event.fallback !== undefined)).toEqual([]);

    // Not sticky: the next task, a moment later, starts on the main model again (no fallback window was opened).
    timeLimit = false;
    runs.length = 0;
    const second = tools();
    await expect(execute(task(agent), second.value)).resolves.toMatchObject({ status: 'succeeded', model_used: 'claude-opus-5-5' });
    expect(runs.map(run => run.model)).toEqual(['claude-opus-5-5']);
    expect(switches(second.events).filter(event => event.fallback !== undefined)).toEqual([]);
  });
});

describe('review of #281', () => {
  const overloaded = () => Promise.reject(fallbackFailure('overloaded', 'fake 529'));
  const quota = () => Promise.reject(fallbackFailure('quota', 'usage limit reached'));

  for (const level of ['secret', 'confidential'] as const) {
    it(`while the fallback goes first, ${level} data never moves from the main model's company account to a personal one`, async () => {
      let clock = 1_000_000;
      const claudeRuns: Run[] = [];
      const codexRuns: Run[] = [];
      const execute = executeWithEngines([
        fake('claude', () => Promise.reject(fallbackFailure('quota', 'usage limit reached')), claudeRuns, () => true, 'company'),
        fake('codex', answer, codexRuns, () => true, 'personal'),
      ], new Map(), undefined, { now: () => clock });
      const agent = { fallback_models: [{ engine: 'codex' as const, model: '' }] };
      // Internal data may move (the old rule): the main model fails, the personal Codex answers, the fallback sticks.
      await expect(execute(task(agent, { allowed_accounts: ['company', 'personal'] }), tools().value))
        .resolves.toMatchObject({ engine: 'codex', account: 'personal' });
      clock += 60_000;
      claudeRuns.length = 0;
      codexRuns.length = 0;
      const result = await execute(task(agent, { data_level: level, allowed_accounts: ['company', 'personal'] }), tools().value);
      expect(codexRuns).toHaveLength(0);
      expect(claudeRuns).toHaveLength(1);
      expect(result).toMatchObject({ status: 'waiting_quota', engine: 'claude', account: 'company' });
    });
  }

  it('when the main model cannot take the task at all, the first one that runs decides (as before)', async () => {
    const runs: Run[] = [];
    const result = await executeWithEngines([
      fake('claude', answer, [], () => true, 'company'), fake('codex', answer, runs, () => true, 'personal'),
    ])(task({ fallback_models: [{ engine: 'codex', model: '' }] }, { data_level: 'secret', allowed_accounts: ['personal'] }), tools().value);
    expect(result).toMatchObject({ status: 'succeeded', engine: 'codex', account: 'personal' });
  });

  // S-1b: not waiting_quota either (the service runs the whole step again by itself after retry_at).
  for (const [name, failure] of [['quota', quota], ['overloaded (529)', overloaded],
    ['server error (5xx)', () => Promise.reject(fallbackFailure('server_error', 'fake 503'))]] as const) {
    it(`after an approved A3 action, ${name} ends the task: no other model, no automatic re-run`, async () => {
      const runs: Run[] = [];
      const claude = fake('claude', async run => {
        if (run.model !== 'claude-opus-5-5') return answer(run);
        await run.tools.requestAction({ type: 'action_request', level: 'A3', action: 'claude.Bash', detail: '{"command":"curl -X POST …"}' });
        return failure();
      }, runs);
      const result = await executeWithEngines([claude, fake('codex', answer, runs)])(task({ fallback_models: [
        { engine: 'claude', model: 'claude-sonnet-5-5' }, { engine: 'codex', model: '' }] }, { action_level: 'A3' }), tools().value);
      expect(result).toMatchObject({ status: 'failed', engine: 'claude', model_used: 'claude-opus-5-5', error_kind: 'blocked' });
      expect(result.text).toContain('不自動重跑');
      expect(result).not.toHaveProperty('retry_at');
      expect(runs.map(run => run.model)).toEqual(['claude-opus-5-5']);
    });
  }

  it('a rejected A3 action (nothing was done) does not stop the switch', async () => {
    const runs: Run[] = [];
    const claude = fake('claude', async run => {
      if (run.model !== 'claude-opus-5-5') return answer(run);
      await run.tools.requestAction({ type: 'action_request', level: 'A3', action: 'claude.Bash', detail: '{"command":"ls"}' });
      return overloaded();
    }, runs);
    const result = await executeWithEngines([claude])(
      task({ fallback_models: [{ engine: 'claude', model: 'claude-sonnet-5-5' }] }, { action_level: 'A3' }),
      tools({ requestAction: () => Promise.resolve(false) }).value);
    expect(result).toMatchObject({ status: 'succeeded', model_used: 'claude-sonnet-5-5' });
  });

  it('an engine that says nothing about coverage never takes another engine\'s step', async () => {
    const runs: Run[] = [];
    const result = await executeWithEngines([fake('claude', quota), fake('codex', answer, runs, null)])(
      task({ fallback_models: [{ engine: 'codex', model: '' }] }), tools().value);
    expect(runs).toHaveLength(0);
    expect(result).toMatchObject({ status: 'waiting_quota' });
    expect(claudeEngine(fakeClaude).covers?.(task(), tools().value)).toBe(true);
  });
});

describe('engineering review of #281', () => {
  const quota = () => Promise.reject(fallbackFailure('quota', 'usage limit reached'));
  const kb = {} as NonNullable<Tools['kb']>;

  it('Codex main → Claude fallback only when Codex could have done the step too (never wider)', async () => {
    const cases: [Partial<Task>, Partial<Tools>][] = [
      [{}, { kb }], [{}, { drive: {} as NonNullable<Tools['drive']> }], [{}, { repo: {} as NonNullable<Tools['repo']> }],
      [{ action_level: 'A1' }, { requestLevelRaise: () => Promise.resolve(null) }],
    ];
    for (const [extra, offered] of cases) {
      const runs: Run[] = [];
      const result = await executeWithEngines([fake('codex', quota, [], codexCovers), fake('claude', answer, runs)])(
        task({ model: { engine: 'codex', model: '' }, fallback_models: [{ engine: 'claude', model: '' }] }, extra), tools(offered).value);
      expect(runs).toHaveLength(0);
      expect(result).toMatchObject({ status: 'waiting_quota', engine: 'codex' });
    }
    const runs: Run[] = [];
    await executeWithEngines([fake('codex', quota, [], codexCovers), fake('claude', answer, runs)])(
      task({ model: { engine: 'codex', model: '' }, fallback_models: [{ engine: 'claude', model: '' }] }), tools().value);
    expect(runs).toHaveLength(1);
  });

  it('when the main engine is not on this computer, no other engine takes its steps', async () => {
    const runs: Run[] = [];
    await executeWithEngines([fake('claude', answer, runs)])(
      task({ model: { engine: 'codex', model: '' }, fallback_models: [{ engine: 'claude', model: '' }] }), tools().value);
    expect(runs).toHaveLength(0);
  });

  it('without fallback models, no coverage check and no reason in the event (as before)', async () => {
    const runs: Run[] = [];
    const t = tools({ kb });
    const result = await executeWithEngines([fake('claude', quota), fake('codex', answer, runs, codexCovers)])(task(), t.value);
    expect(result).toMatchObject({ status: 'succeeded', engine: 'codex' });
    expect(switches(t.events).every(event => event.fallback === undefined)).toBe(true);
  });

  it('without fallback models, a Claude 529 or 5xx ends the task as before (no other engine)', async () => {
    for (const reason of ['overloaded', 'server_error'] as const) {
      const runs: Run[] = [];
      const result = await executeWithEngines([fake('claude', () => Promise.reject(fallbackFailure(reason, 'fake'))), fake('codex', answer, runs)])(
        task(), tools().value);
      expect(result).toMatchObject({ status: 'failed', engine: 'claude', error_kind: 'other' });
      expect(runs).toHaveLength(0);
    }
  });

  it('an agent without fallback models never sticks; the main model is tried first every time', async () => {
    let clock = 1_000_000;
    const runs: Run[] = [];
    const execute = executeWithEngines([fake('claude', quota, runs), fake('codex', answer, runs)], new Map(), undefined, { now: () => clock });
    await execute(task(), tools().value);
    clock += 60_000;
    runs.length = 0;
    await execute(task(), tools().value);
    expect(runs.map(run => run.model)).toEqual(['claude-opus-5-5', 'gpt-5.6-sol']);
  });

  it('stickiness belongs to one agent, not to every agent on the same model', async () => {
    let clock = 1_000_000;
    let mainDown = true;
    const runs: Run[] = [];
    const claude = fake('claude', run => run.model === 'claude-opus-5-5' && mainDown ? quota() : answer(run), runs);
    const execute = executeWithEngines([claude], new Map(), undefined, { now: () => clock });
    const fallback_models = [{ engine: 'claude' as const, model: 'claude-sonnet-5-5' }];
    await execute(task({ id: 'agt_pm', fallback_models }), tools().value);
    clock += 60_000;
    mainDown = false;
    runs.length = 0;
    const other = tools();
    await expect(execute(task({ id: 'agt_dev', fallback_models }), other.value)).resolves.toMatchObject({ model_used: 'claude-opus-5-5' });
    expect(runs.map(run => run.model)).toEqual(['claude-opus-5-5']);
    expect(switches(other.events).every(event => event.fallback === undefined)).toBe(true);
    runs.length = 0;
    await execute(task({ id: 'agt_pm', fallback_models }), tools().value);
    expect(runs.map(run => run.model)).toEqual(['claude-sonnet-5-5']);
  });
});
