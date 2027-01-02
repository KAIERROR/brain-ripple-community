import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  claudeEngine, claudeOptions, claudeTools, decideTool, memoryToolHandlers, permissionGate, permissionHook, webSearchStepLabel,
} from '../src/claude.ts';
import { codexEngine, codexPrompt } from '../src/codex.ts';
import { agentInstructionsOf, webSearchOn, webSearchRule } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import {
  memoryOverlapMin, queryLengthMax, webSearchRefusalOf, webSearchRefusedLabel, webSearchRefusedText,
} from '../src/search-query.ts';
import { StepStates } from '../src/step-states.ts';
import { slowCli } from './slow-cli.ts';

type Task = Parameters<LocalEngine['run']>[0]['task'];
const task = (extra: Partial<Task> = {}): Task => ({
  task_id: 'tsk_1', agent: { name: '產品經理', system_prompt: '你是產品經理。', model: { engine: 'claude', model: '' } },
  prompt: '整理需求', context: [], action_level: 'A1', data_level: 'internal',
  allowed_accounts: ['personal', 'company'], ...extra,
});
const on = { external_services: { web_search: true } };
const off = { external_services: { web_search: false } };
const seen: BridgeEvent[] = [];
function tools() {
  const abort = new AbortController();
  return {
    signal: abort.signal,
    emit: (list: BridgeEvent[]) => { seen.push(...list); return Promise.resolve({ results: [] }); },
    requestAction: (event: BridgeEvent) => { seen.push(event); return Promise.resolve(true); },
  };
}

let dir = '';
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'bridge-websearch-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe('web search switch', () => {
  it('is on only when the switch is exactly true and the level is A1 or higher', () => {
    expect(webSearchOn(task(on))).toBe(true);
    expect(webSearchOn(task({ ...on, action_level: 'A3' }))).toBe(true);
    expect(webSearchOn(task({ ...on, action_level: 'A0' }))).toBe(false);
    expect(webSearchOn(task(off))).toBe(false);
    expect(webSearchOn(task())).toBe(false);
  });

  it('is never on for a secret or a local task, even with the switch on', () => {
    expect(webSearchOn(task({ ...on, data_level: 'confidential' }))).toBe(true);
    expect(webSearchOn(task({ ...on, data_level: 'secret' }))).toBe(false);
    expect(webSearchOn(task({ ...on, data_level: 'secret', action_level: 'A3' }))).toBe(false);
    expect(webSearchOn(task({ ...on, local: true }))).toBe(false);
    expect(webSearchOn(task({ ...on, local: false }))).toBe(true);
  });

  it('Claude: switch off or absent, no WebSearch at any level and the gate refuses it', async () => {
    for (const level of ['A0', 'A1', 'A2', 'A3'] as const) {
      for (const extra of [off, {}]) {
        const input = { model: '', cwd: dir, task: task({ ...extra, action_level: level }), tools: tools() };
        const options = await claudeOptions(input, new AbortController());
        expect(options.tools).not.toContain('WebSearch');
        expect((await decideTool(input, 'WebSearch', { query: '天氣' })).allow).toBe(false);
      }
    }
    expect(claudeTools('A3')).not.toContain('WebSearch');
  });

  it('Claude: switch on, WebSearch is listed from A1 and the gate allows it; A0 still has none', async () => {
    for (const level of ['A1', 'A2', 'A3'] as const) {
      const input = { model: '', cwd: dir, task: task({ ...on, action_level: level }), tools: tools() };
      const options = await claudeOptions(input, new AbortController());
      expect(options.tools).toContain('WebSearch');
      expect((await decideTool(input, 'WebSearch', { query: '天氣' })).allow).toBe(true);
    }
    const a0 = { model: '', cwd: dir, task: task({ ...on, action_level: 'A0' }), tools: tools() };
    expect((await claudeOptions(a0, new AbortController())).tools).toEqual([]);
    expect((await decideTool(a0, 'WebSearch', { query: '天氣' })).allow).toBe(false);
  });

  it('a run that can look people up gets no web search and no rule about it, even with the switch on', async () => {
    const drafting = task({ ...on, action_level: 'A3', change_drafts: true });
    expect(webSearchOn(drafting)).toBe(false);
    expect(agentInstructionsOf(drafting)).toBe('你是產品經理。');
    const input = { model: '', cwd: dir, task: drafting, tools: tools() };
    expect((await claudeOptions(input, new AbortController())).tools).not.toContain('WebSearch');
    expect((await decideTool(input, 'WebSearch', { query: '天氣' })).allow).toBe(false);
  });

  it('a run of a task that already looked people up sends nothing out either, without the claim', async () => {
    const before = task({ ...on, action_level: 'A3', people_looked_up: true });
    expect(webSearchOn(before)).toBe(false);
    const listed = (await claudeOptions({ model: '', cwd: dir, task: before, tools: tools() }, new AbortController())).tools;
    expect(listed).toContain('Bash');
    expect(listed).not.toContain('WebSearch');
    expect(listed).not.toContain('WebFetch');
  });

  it('a run that can look people up is given no WebFetch, even at A3', async () => {
    expect(claudeTools('A3', false, true)).not.toContain('WebFetch');
    const input = { model: '', cwd: dir, task: task({ action_level: 'A3', change_drafts: true }), tools: tools() };
    const listed = (await claudeOptions(input, new AbortController())).tools;
    expect(listed).toContain('Bash');
    expect(listed).not.toContain('WebFetch');
  });

  it('in a run that can look people up, a WebFetch step is refused and never asked for', async () => {
    const input = { model: '', cwd: dir, task: task({ action_level: 'A3', change_drafts: true }), tools: tools() };
    const before = seen.length;
    expect((await decideTool(input, 'WebFetch', { url: 'https://example.com/?q=假資料', prompt: '讀' })).allow).toBe(false);
    expect(seen.length).toBe(before);
    // The same step without the claim still goes to a card.
    const plain = { model: '', cwd: dir, task: task({ action_level: 'A3' }), tools: tools() };
    await decideTool(plain, 'WebFetch', { url: 'https://example.com/', prompt: '讀' });
    expect(seen.length).toBe(before + 1);
  });

  it('with search on, the Agent instructions carry the query rule; off, secret, local or A0: unchanged', async () => {
    expect(webSearchRule).toContain('不要放檔案內容、檔名、人名、客戶名');
    expect(agentInstructionsOf(task(on))).toBe('你是產品經理。\n\n' + webSearchRule);
    for (const t of [task(off), task(), task({ ...on, action_level: 'A0' }), task({ ...on, data_level: 'secret' }), task({ ...on, local: true })]) {
      expect(agentInstructionsOf(t)).toBe('你是產品經理。');
    }
    const memory = { tools: true, pinned: [{ id: 'mem_p1', body: '假資料：週報用條列' }] };
    const both = agentInstructionsOf(task({ ...on, memory }));
    expect(both).toContain('週報用條列');
    expect(both.endsWith('\n\n' + webSearchRule)).toBe(true);
    expect(agentInstructionsOf(task({ ...off, memory }))).not.toContain(webSearchRule);
    expect(agentInstructionsOf(task({ ...off, memory }))).toContain('週報用條列');
    // Both engines get it: Claude's systemPrompt and Codex's <agent_instructions> block.
    const input = { model: '', cwd: dir, task: task(on), tools: tools() };
    expect((await claudeOptions(input, new AbortController())).systemPrompt).toContain(webSearchRule);
    expect(codexPrompt({ task: task(on) }, [])).toContain(webSearchRule);
    expect(codexPrompt({ task: task(off) }, [])).not.toContain(webSearchRule);
  });

  it('Claude: the switch does not open WebFetch below A3', async () => {
    const input = { model: '', cwd: dir, task: task({ ...on, action_level: 'A2' }), tools: tools() };
    expect((await claudeOptions(input, new AbortController())).tools).not.toContain('WebFetch');
    expect((await decideTool(input, 'WebFetch', { url: 'https://example.com' })).allow).toBe(false);
  });

  async function codexArgs(name: string, t: Task, events = '') {
    const argsFile = join(dir, name + '-args.txt');
    const bin = join(dir, name);
    await writeFile(bin, '#!/bin/sh\n'
      + 'if [ "$1" = "--version" ]; then echo "codex-cli 0.171.0"; exit 0; fi\n'
      + 'if [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\n'
      + 'echo "$@" > ' + JSON.stringify(argsFile) + '\ncat >/dev/null\n' + events
      + 'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"好了"}}\'\n'
      + 'echo \'{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\'\n');
    await chmod(bin, 0o755);
    await codexEngine(bin, slowCli).run({ model: '', cwd: dir, task: t, tools: tools() });
    return (await readFile(argsFile, 'utf8')).trim();
  }

  it('Codex: switch off, absent or A0 runs with web search disabled', async () => {
    for (const [name, t] of [['off', task(off)], ['absent', task()], ['a0', task({ ...on, action_level: 'A0' })]] as const) {
      const args = await codexArgs('codex-' + name, t);
      expect(args).toContain('web_search="disabled"');
      expect(args).not.toMatch(/web_search="(live|cached)"/);
    }
  });

  it('Codex: switch on from A1 runs with cached web search, never live', async () => {
    for (const level of ['A1', 'A2'] as const) {
      const args = await codexArgs('codex-on-' + level, task({ ...on, action_level: level }));
      expect(args).toContain('web_search="cached"');
      expect(args).not.toContain('web_search="live"');
      expect(args).not.toContain('web_search="disabled"');
    }
  });

  it('Codex: a web search step names the service for the audit; other steps do not', async () => {
    seen.length = 0;
    await codexArgs('codex-steps', task(on),
      'echo \'{"type":"item.started","item":{"type":"web_search","query":"QUERY-天氣"}}\'\n'
      + 'echo \'{"type":"item.started","item":{"type":"file_change"}}\'\n');
    const steps = seen.filter((event) => event.type === 'step');
    expect(steps).toContainEqual({ type: 'step', label: '搜尋網頁（搜尋字會送到台灣以外）', external_service: 'web_search' });
    expect(steps).toContainEqual({ type: 'step', label: '修改檔案' });
    expect(JSON.stringify(seen)).not.toContain('QUERY-');
  });

  describe('web search query check', () => {
    const pinnedNote = '假資料：客戶陳大文住在台北市信義區松仁路一百號';
    const pinned = { tools: true, pinned: [{ id: 'mem_p2', body: pinnedNote }] };
    const searchInput = (extra: Partial<Task> = {}, memoryRead?: string[]) =>
      ({ model: '', cwd: dir, task: task({ ...on, ...extra }), tools: tools(), ...(memoryRead && { memoryRead }) });
    /** The reason the gate gives, or null when the search may go. */
    const refusal = async (query: unknown, extra: Partial<Task> = {}) => {
      const decision = await decideTool(searchInput(extra), 'WebSearch', query === undefined ? undefined : { query });
      return decision.allow ? null : decision.reason;
    };

    it('Claude: a query with an email address is refused', async () => {
      for (const query of ['wang.xiaoming@example.com 履歷', '王小明＠example．com']) {
        expect(await refusal(query)).toBe(webSearchRefusedText.email);
      }
    });

    it('Claude: a query with a phone number in a form the check knows is refused, full-width digits too', async () => {
      for (const query of ['0912-345-678 是誰', '0912345678', '+886 912 345 678', '(02) 2345-6789', '04-2234-5678',
        '+1 415 555 0100', '０９１２３４５６７８']) {
        expect(await refusal(query)).toBe(webSearchRefusedText.phone);
      }
    });

    it('Claude: a query with a Taiwan ID number is refused', async () => {
      for (const query of ['A123456789 查詢', '查詢A223456789', 'a123456789', 'AC01234567', 'A812345678', 'Ａ１２３４５６７８９']) {
        expect(await refusal(query)).toBe(webSearchRefusedText.national_id);
      }
    });

    it('Claude: a query with a key is refused by the audit package secret rules', async () => {
      // Fake shapes, built in pieces so no scanner takes them for real keys.
      for (const query of ['AKIA' + 'FAKEFAKEFAKE0000', 'ghp_' + 'a'.repeat(36) + ' 用法', 'sk-' + 'fake0'.repeat(5)]) {
        expect(await refusal(query)).toBe(webSearchRefusedText.secret);
      }
    });

    it('Claude: ordinary public keywords are allowed, each audited as used and never as refused', async () => {
      seen.length = 0;
      const queries = ['台北 天氣', 'TypeScript 6.0 release notes', '2026-12-22 台股 新聞', '台積電 2330 股價',
        'ISBN 9789571234567', 'bearer token 是什麼', '週報 範本 條列'];
      for (const query of queries) {
        expect(await refusal(query, { memory: { tools: true, pinned: [{ id: 'mem_p1', body: '假資料：週報用條列' }] } })).toBeNull();
      }
      expect(seen).toEqual(queries.map(() => ({ type: 'step', label: '搜尋網頁（搜尋字會送到台灣以外）', external_service: 'web_search' })));
    });

    it('Claude: an empty query is refused', async () => {
      for (const query of ['', '   ', 42, undefined]) expect(await refusal(query)).toBe(webSearchRefusedText.invalid);
    });

    it('Claude: a query of 400 characters is checked; a longer one is refused before any rule runs', async () => {
      const atLimit = 'TypeScript release notes '.repeat(20).slice(0, queryLengthMax);
      expect(queryLengthMax).toBe(400);
      expect(atLimit).toHaveLength(queryLengthMax);
      expect(await refusal(atLimit)).toBeNull();
      expect(await refusal(atLimit + 'a')).toBe(webSearchRefusedText.invalid);
      expect(webSearchRefusedText.invalid).toContain('longer than 400 characters');
      // Every rule runs on the NFKC form, so a query no rule looks at is never normalized.
      const normalize = vi.spyOn(String.prototype, 'normalize');
      try {
        expect(webSearchRefusalOf({ query: 'a'.repeat(20_000) }, [pinnedNote])).toBe('invalid');
        expect(webSearchRefusalOf({ query: atLimit + 'a' }, [])).toBe('invalid');
        expect(normalize).not.toHaveBeenCalled();
        // The spy sees plain(): a query within the limit is normalized.
        expect(webSearchRefusalOf({ query: 'abc' }, [])).toBeNull();
        expect(normalize).toHaveBeenCalled();
      } finally {
        normalize.mockRestore();
      }
    });

    it('Claude: a query hiding a phone number in a form the check knows, an email, an ID number or a memory note with zero-width characters is refused', async () => {
      // Format characters (\p{Cf}) are unseen; written as escapes so this file shows where they are.
      for (const query of ['09\u200b12345678', '0912\u00ad345\u200d678', '\ufeff0912-345-678']) {
        expect(await refusal(query)).toBe(webSearchRefusedText.phone);
      }
      // Unseen too, but not format characters (\p{Default_Ignorable_Code_Point}): the grapheme joiner U+034F, the
      // variation selector U+FE0F, and the Hangul fillers (NFKC turns U+3164 and U+FFA0 into U+1160).
      for (const query of ['0912\u034f345678', '09\ufe0f12-345-678', '0912\u3164345678', '0912\uffa0345\u1160678']) {
        expect(await refusal(query)).toBe(webSearchRefusedText.phone);
      }
      expect(await refusal('wang\u200b.xiaoming@\u2060example.com')).toBe(webSearchRefusedText.email);
      expect(await refusal('A\u200c123456789')).toBe(webSearchRefusedText.national_id);
      expect(await refusal('台北市\u200d信義區\u200b松仁路一', { memory: pinned })).toBe(webSearchRefusedText.memory);
      expect(await refusal('\u200b\u2060')).toBe(webSearchRefusedText.invalid);
      // Still a search: the same characters around public keywords change nothing.
      expect(await refusal('台北\u200b 天氣')).toBeNull();
    });

    it('Claude: a query copying 10 characters of a pinned memory note is refused; 9 are allowed', async () => {
      expect(Array.from('台北市信義區松仁路一')).toHaveLength(memoryOverlapMin);
      expect(await refusal('台北市信義區松仁路一', { memory: pinned })).toBe(webSearchRefusedText.memory);
      expect(await refusal('台北市信義區松仁路', { memory: pinned })).toBeNull();
      // Spaces and punctuation in between do not hide it.
      expect(await refusal('台北市 信義區，松仁路一百', { memory: pinned })).toBe(webSearchRefusedText.memory);
      // Without the note the same query may go.
      expect(await refusal('台北市信義區松仁路一')).toBeNull();
    });

    it('Claude: a query copying a note memory_search answered in this run is refused', async () => {
      const note = '假資料：供應商林小美的合約在十二月底到期';
      const store: Parameters<typeof memoryToolHandlers>[0] = {
        save: () => Promise.resolve({ outcome: 'saved' as const, id: 'mem_s9', status: 'pending' as const }),
        search: () => Promise.resolve({ outcome: 'found' as const,
          items: [{ id: 'mem_s1', body: note, data_level: 'internal' as const, written_by: 'agent' as const }] }),
      };
      const memoryRead: string[] = [];
      const input = searchInput({}, memoryRead);
      const query = { query: '供應商林小美的合約在 哪裡查' };
      expect((await decideTool(input, 'WebSearch', query)).allow).toBe(true);
      await memoryToolHandlers(store, undefined, memoryRead).search({ query: '林小美' });
      expect(memoryRead).toEqual([note]);
      expect(await decideTool(input, 'WebSearch', query)).toEqual({ allow: false, reason: webSearchRefusedText.memory, code: undefined });
    });

    it('Claude: a refused search is audited with a reason code only, never the query', async () => {
      const marked = { tools: true, pinned: [{ id: 'mem_p3', body: '假資料：QUERY客戶陳大文住在台北市信義區' }] };
      const cases = [['QUERY-wang@example.com', 'email'], ['QUERY 0912-345-678', 'phone'], ['QUERY A123456789', 'national_id'],
        ['QUERY ' + 'ghp_' + 'Q'.repeat(36), 'secret'], ['QUERY客戶陳大文住在台北市', 'memory']] as const;
      for (const [query, code] of cases) {
        seen.length = 0;
        const decision = await decideTool(searchInput({ memory: marked }), 'WebSearch', { query });
        expect(decision).toEqual({ allow: false, reason: webSearchRefusedText[code], code: undefined });
        expect(seen).toEqual([{ type: 'step', label: webSearchRefusedLabel, external_service: 'web_search', refused: code }]);
        const told = JSON.stringify(seen) + decision.reason;
        expect(told).not.toContain('QUERY');
        expect(told).not.toContain(query.slice(-6));
      }
    });

    const used = { type: 'step', label: webSearchStepLabel, external_service: 'web_search' } as const;
    const refusedStep = (refused: string) => ({ type: 'step', label: webSearchRefusedLabel, external_service: 'web_search', refused });
    /** The same step as a run sends it: with an id of its own. */
    const withId = <T extends object>(step: T) => ({ ...step, step_id: expect.stringMatching(/^stp_[0-9a-f]{16}$/) as unknown });
    const signal = new AbortController().signal;
    type MemoryStore = Parameters<typeof memoryToolHandlers>[0];
    /** One model call: a tool_use block, then the PreToolUse hook, like Claude Code. */
    interface Call { id: string; name: string; input: Record<string, unknown> }
    /**
     * A whole Claude run with a fake Claude Code: the gate is the PreToolUse hook the real options carry, and a memory
     * call the gate lets through runs on the memory server those options carry. Returns the steps that name a service,
     * every event the run sent, and what the memory tools answered.
     */
    const claudeRun = async (calls: readonly Call[], t: Task, memory?: MemoryStore) => {
      const claude = join(dir, 'claude');
      await writeFile(claude, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.400 (Claude Code)"; exit 0; fi\n'
        + 'echo \'{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}\'\n');
      await chmod(claude, 0o755);
      const answers: string[] = [];
      const cli = (({ options }: { options: Options }) => (async function* () {
        yield { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' };
        const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
        if (!hook) throw new Error('no PreToolUse hook');
        let client: Client | undefined;
        for (const call of calls) {
          yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: call.id, name: call.name, input: call.input }] } };
          const answer = await hook({ hook_event_name: 'PreToolUse', tool_name: call.name, tool_input: call.input, tool_use_id: call.id } as
            unknown as Parameters<NonNullable<typeof hook>>[0], call.id, { signal });
          const decision = (answer as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;
          if (decision !== 'allow' || !call.name.startsWith('mcp__memory__')) continue;
          const server = (options.mcpServers as unknown as Record<string, { instance: McpServer } | undefined> | undefined)?.['memory'];
          if (!server) throw new Error('no memory server');
          if (!client) {
            const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
            await server.instance.connect(serverSide);
            client = new Client({ name: 'web-search-test', version: '1.0.0' });
            await client.connect(clientSide);
          }
          const result = await client.callTool({ name: call.name.slice('mcp__memory__'.length), arguments: call.input });
          answers.push((result as { content: { text: string }[] }).content[0]?.text ?? '');
        }
        yield { type: 'result', subtype: 'success', result: '完成', usage: { input_tokens: 1, output_tokens: 1 } };
      })()) as unknown as Parameters<typeof claudeEngine>[1];
      seen.length = 0;
      const engine = claudeEngine(claude, cli,
        { ...slowCli, sandbox: () => Promise.resolve({ available: true, reason: '' }), log: () => undefined });
      await engine.run({ model: '', cwd: dir, task: t, tools: { ...tools(), ...(memory && { memory }) } });
      const events = [...seen];
      return { steps: events.filter((event) => event.type === 'step' && event.external_service !== undefined), events, answers };
    };
    const webSearch = (id: string, query: string): Call => ({ id, name: 'WebSearch', input: { query } });

    it('Claude run: a refused search leaves one refusal and no use; an allowed one leaves one use', async () => {
      const refused = await claudeRun([webSearch('tu_1', 'QUERY 0912-345-678')], task(on));
      expect(refused.steps).toEqual([withId(refusedStep('phone'))]);
      // Nothing the refused run sent carries the query (checked on this run's own events).
      expect(refused.events.length).toBeGreaterThan(0);
      expect(JSON.stringify(refused.events)).not.toContain('QUERY');
      expect(JSON.stringify(refused.events)).not.toContain('345-678');
      expect((await claudeRun([webSearch('tu_2', '台北 天氣')], task(on))).steps).toEqual([withId(used)]);
    });

    it('Claude run: a query copying a note memory_search answered earlier in the same run is refused', async () => {
      // A long unique run of text only this note has; no email, phone, ID or key, so only the memory rule can refuse it.
      const note = '假資料：倉庫代號北辰七號的盤點日是每月十五日';
      const store: MemoryStore = {
        save: () => Promise.resolve({ outcome: 'saved' as const, id: 'mem_s9', status: 'pending' as const }),
        search: () => Promise.resolve({ outcome: 'found' as const,
          items: [{ id: 'mem_s2', body: note, data_level: 'internal' as const, written_by: 'agent' as const }] }),
      };
      const t = task({ ...on, memory: { tools: true, pinned: [] } });
      const memorySearch: Call = { id: 'tu_m1', name: 'mcp__memory__memory_search', input: { query: '北辰七號' } };
      const copy = webSearch('tu_w1', '北辰七號的盤點日是每月 公告');
      // Without the memory_search answer the same query may go, so the refusal below comes from that answer.
      expect((await claudeRun([copy], t, store)).steps).toEqual([withId(used)]);
      const run = await claudeRun([memorySearch, copy], t, store);
      expect(run.answers).toHaveLength(1);
      expect(run.answers[0]).toContain('北辰七號');
      expect(run.steps).toEqual([withId(refusedStep('memory'))]);
    });

    it('Claude: the hook and canUseTool asking about one search send one record; another search sends its own', async () => {
      const input = searchInput();
      const hook = permissionHook(input);
      const gate = permissionGate(input);
      const ask = async (id: string, query: string) => {
        await hook({ hook_event_name: 'PreToolUse', tool_name: 'WebSearch', tool_input: { query }, tool_use_id: id } as unknown as
          Parameters<typeof hook>[0], id, { signal });
        await gate('WebSearch', { query }, { signal, toolUseID: id } as unknown as Parameters<typeof gate>[2]);
        await decideTool(input, 'WebSearch', { query }, undefined, id);
      };
      seen.length = 0;
      await ask('tu_a', '台北 天氣');
      await ask('tu_b', '0912-345-678');
      await ask('tu_c', '台北 天氣');
      expect(seen).toEqual([used, refusedStep('phone'), used]);
    });

    it('Claude: the hook and canUseTool asking about one search at the same time send one record', async () => {
      const input = searchInput();
      const hook = permissionHook(input);
      const gate = permissionGate(input);
      const both = (id: string, query: string) => Promise.all([
        hook({ hook_event_name: 'PreToolUse', tool_name: 'WebSearch', tool_input: { query }, tool_use_id: id } as unknown as
          Parameters<typeof hook>[0], id, { signal }),
        gate('WebSearch', { query }, { signal, toolUseID: id } as unknown as Parameters<typeof gate>[2]),
      ]);
      seen.length = 0;
      await Promise.all([both('tu_p1', '台北 天氣'), both('tu_p2', '0912-345-678')]);
      await both('tu_p1', '台北 天氣');
      expect(seen).toEqual([used, refusedStep('phone')]);
    });

    it('Claude: a search whose record fails to send is blocked, also for a question at the same time; the next question sends it', async () => {
      let fail = true;
      const sent: BridgeEvent[] = [];
      const input = { ...searchInput(), tools: { ...tools(), emit: (list: BridgeEvent[]) => {
        if (fail) return Promise.reject(new Error('send failed'));
        sent.push(...list);
        return Promise.resolve({ results: [] });
      } } };
      const hook = permissionHook(input);
      const gate = permissionGate(input);
      const query = { query: '台北 天氣' };
      const askHook = () => hook({ hook_event_name: 'PreToolUse', tool_name: 'WebSearch', tool_input: query, tool_use_id: 'tu_f1' } as
        unknown as Parameters<typeof hook>[0], 'tu_f1', { signal });
      const askGate = () => gate('WebSearch', query, { signal, toolUseID: 'tu_f1' } as unknown as Parameters<typeof gate>[2]);
      const first = await Promise.allSettled([askHook(), askGate()]);
      expect(first.map((result) => result.status)).toEqual(['rejected', 'rejected']);
      expect(sent).toEqual([]);
      fail = false;
      expect(await askGate()).toEqual({ behavior: 'allow', updatedInput: query });
      await askHook();
      expect(sent).toEqual([used]);
    });

    /** Both ways a run asks about one search: the hook and canUseTool, on an input with the steps of the run. */
    const askers = (emit: (list: BridgeEvent[]) => Promise<{ results: [] }>) => {
      const steps = new StepStates(emit, () => undefined);
      const input = { ...searchInput(), tools: { ...tools(), emit }, steps };
      const hook = permissionHook(input);
      const gate = permissionGate(input);
      return {
        steps,
        hook: (id: string, query: string) => hook({ hook_event_name: 'PreToolUse', tool_name: 'WebSearch', tool_input: { query }, tool_use_id: id } as
          unknown as Parameters<typeof hook>[0], id, { signal }),
        gate: (id: string, query: string) => gate('WebSearch', { query }, { signal, toolUseID: id } as unknown as Parameters<typeof gate>[2]),
      };
    };
    const onlySteps = (events: readonly BridgeEvent[]) => events.filter((event) => event.type === 'step');

    it('Claude, steps of the run: one search asked about by the hook, then by canUseTool, has one record', async () => {
      const sent: BridgeEvent[] = [];
      const ask = askers((list) => { sent.push(...list); return Promise.resolve({ results: [] }); });
      for (const [id, query] of [['tu_s1', '台北 天氣'], ['tu_s2', '0912-345-678'], ['tu_s3', '台北 天氣']] as const) {
        await ask.hook(id, query);
        await ask.gate(id, query);
      }
      await ask.steps.flush();
      expect(onlySteps(sent)).toEqual([withId(used), withId(refusedStep('phone')), withId(used)]);
    });

    it('Claude, steps of the run: one search asked about by both at the same time has one record', async () => {
      const sent: BridgeEvent[] = [];
      const ask = askers((list) => { sent.push(...list); return Promise.resolve({ results: [] }); });
      await Promise.all([ask.hook('tu_t1', '台北 天氣'), ask.gate('tu_t1', '台北 天氣'),
        ask.hook('tu_t2', '0912-345-678'), ask.gate('tu_t2', '0912-345-678')]);
      await ask.steps.flush();
      expect(onlySteps(sent)).toEqual([withId(used), withId(refusedStep('phone'))]);
    });

    it('Claude, steps of the run: a search goes only after its record was sent', async () => {
      const sent: BridgeEvent[] = [];
      const arrivals: (() => void)[] = [];
      const ask = askers((list) => new Promise((resolve) => {
        arrivals.push(() => { sent.push(...list); resolve({ results: [] }); });
      }));
      let answered = false;
      const answer = ask.gate('tu_u1', '台北 天氣').then((decision) => { answered = true; return decision; });
      await vi.waitFor(() => { expect(arrivals).toHaveLength(1); });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(answered).toBe(false);
      arrivals.shift()?.();
      expect(await answer).toEqual({ behavior: 'allow', updatedInput: { query: '台北 天氣' } });
      expect(sent).toEqual([withId(used)]);
    });

    it('Claude, steps of the run: a record that could not be sent blocks the search, and the next question sends it', async () => {
      let fail = true;
      const sent: BridgeEvent[] = [];
      const ask = askers((list) => {
        if (fail) return Promise.reject(new Error('send failed'));
        sent.push(...list);
        return Promise.resolve({ results: [] });
      });
      const first = await Promise.allSettled([ask.hook('tu_v1', '台北 天氣'), ask.gate('tu_v1', '台北 天氣'), ask.hook('tu_v2', '0912-345-678')]);
      expect(first.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
      await ask.steps.flush();
      expect(sent).toEqual([]);
      fail = false;
      await expect(ask.gate('tu_v1', '台北 天氣')).resolves.toEqual({ behavior: 'allow', updatedInput: { query: '台北 天氣' } });
      await ask.hook('tu_v1', '台北 天氣');
      await expect(ask.gate('tu_v2', '0912-345-678')).resolves.toMatchObject({ behavior: 'deny' });
      await ask.steps.flush();
      expect(onlySteps(sent)).toEqual([withId(used), withId(refusedStep('phone'))]);
    });

    it('Claude run: the only step of a search is the one its check sends, and a refused one ends as denied', async () => {
      const ofSearch = ({ events }: { events: BridgeEvent[] }) => events.filter((event) => event.type === 'step' || event.type === 'step_state');
      const refused = ofSearch(await claudeRun([webSearch('tu_x1', '0912-345-678')], task(on)));
      expect(refused).toEqual([withId(refusedStep('phone')), withId({ type: 'step_state', state: 'denied' })]);
      expect(new Set(refused.map((event) => event.step_id)).size).toBe(1);
      expect(ofSearch(await claudeRun([webSearch('tu_x2', '台北 天氣')], task(on)))).toEqual([withId(used)]);
    });

    it('Claude: a refused search does not end the run; a tool the task may not use still does', async () => {
      const gate = permissionGate(searchInput({ action_level: 'A2' }));
      const call = { signal: new AbortController().signal } as unknown as Parameters<typeof gate>[2];
      expect(await gate('WebSearch', { query: '0912-345-678' }, call))
        .toEqual({ behavior: 'deny', message: webSearchRefusedText.phone, interrupt: false });
      expect(await gate('WebSearch', { query: '台北 天氣' }, call)).toEqual({ behavior: 'allow', updatedInput: { query: '台北 天氣' } });
      expect(await gate('WebFetch', { url: 'https://example.com' }, call)).toMatchObject({ behavior: 'deny', interrupt: true });
    });

    it('Codex: a task with pinned memory gets no web search and no search rule', async () => {
      const t = task({ ...on, memory: pinned });
      const args = await codexArgs('codex-pinned', t);
      expect(args).toContain('web_search="disabled"');
      expect(args).not.toMatch(/web_search="(live|cached)"/);
      const prompt = codexPrompt({ task: t }, []);
      expect(prompt).not.toContain(webSearchRule);
      expect(prompt).toContain('松仁路一百號');
      // Claude keeps its search for the same task (the shared switch is unchanged); its gate checks the query.
      expect(webSearchOn(t)).toBe(true);
      const options = await claudeOptions({ model: '', cwd: dir, task: t, tools: tools() }, new AbortController());
      expect(options.tools).toContain('WebSearch');
      expect(options.systemPrompt).toContain(webSearchRule);
    });

    it('Codex: a task without pinned memory still gets web search and the search rule', async () => {
      const t = task({ ...on, memory: { tools: true, pinned: [] } });
      const args = await codexArgs('codex-no-pinned', t);
      expect(args).toContain('web_search="cached"');
      expect(args).not.toContain('web_search="disabled"');
      expect(codexPrompt({ task: t }, [])).toContain(webSearchRule);
    });

    it('the search rule says not to put memory content in a query', () => {
      expect(webSearchRule).toContain('也不要放你的記憶內容');
      expect(agentInstructionsOf(task({ ...on, memory: pinned })).endsWith(webSearchRule)).toBe(true);
    });
  });
});
