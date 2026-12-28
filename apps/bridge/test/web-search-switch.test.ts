import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claudeOptions, claudeTools, decideTool } from '../src/claude.ts';
import { codexEngine, codexPrompt } from '../src/codex.ts';
import { agentInstructionsOf, webSearchOn, webSearchRule } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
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
    expect(steps).toContainEqual({ type: 'step', label: '搜尋網頁（境外）', external_service: 'web_search' });
    expect(steps).toContainEqual({ type: 'step', label: '修改檔案' });
    expect(JSON.stringify(seen)).not.toContain('QUERY-');
  });
});
