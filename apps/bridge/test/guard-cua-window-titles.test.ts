import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentBrowser, type HelperLink } from '../src/agent-browser.ts';
import { computerUseDone, type ComputerUseRun } from '../src/claude.ts';
import { ComputerUseHost, cuaToolPrefix, cuaTools, newCuaState } from '../src/computer-use.ts';

const agentPid = 900;
const fix = '這個工具的結果還帶著 Agent 瀏覽器的視窗標題：請在 computerUseDone 一起清掉。';

/** What each tool answers besides windows. A new tool needs a line here: look up in cua-driver what its result can
 * hold, and if a window title can sit in another place than below (`answer`), put one there too. */
const usual: Record<string, Record<string, unknown>> = {
  list_windows: { current_space_id: 1 },
  list_apps: { apps: [{ pid: 15, name: 'TextEdit' }] },
  get_guide: { topic: 'menus' },
  start_session: { session: 's' },
  end_session: { session: 's' },
  get_session: { session: 's' },
  check_permissions: { accessibility: true },
  get_screen_size: { width: 100, height: 100 },
  get_window_state: { snapshot_id: 's0000002a', pid: 15, window_id: 8, tree_markdown: '[1] AXButton' },
  click: { effect: 'confirmed' },
  double_click: { effect: 'confirmed' },
  right_click: { effect: 'confirmed' },
  type_text: { effect: 'confirmed' },
  set_value: { effect: 'confirmed' },
  press_key: { effect: 'confirmed' },
  hotkey: { effect: 'confirmed' },
  scroll: { effect: 'confirmed' },
  launch_app: { pid: 15 },
  browser_prepare: { target_id: 't1' },
  get_browser_state: { target_id: 't1', tabs: [] },
  browser_click: { effect: 'confirmed' },
  browser_type: { effect: 'confirmed' },
  browser_navigate: { effect: 'confirmed' },
};

const secretOf = (tool: string) => `FAKE-TITLE-${tool}-4821`;
/** The places cua-driver v0.73.1 puts window titles: rows of `windows`, and after an action `new_windows`,
 * `earlier_new_windows` and a 🪟 text, which names no pid. A title may hold line breaks and quotes. */
function answer(tool: string) {
  const title = `登入"\n\n第二行 ${secretOf(tool)}`;
  const row = { window_id: 7, pid: agentPid, app_name: 'Google Chrome', title };
  const data = {
    ...usual[tool], new_windows: [row], earlier_new_windows: [row],
    ...(tool === 'list_windows' && { windows: [row, { window_id: 8, pid: 15, app_name: 'TextEdit', title: '筆記' }] }),
  };
  const said = `✅ Done.\n\n🪟 Action opened new window(s): Google Chrome ("${title}").`;
  return { data, said };
}
/** The forms of tool_response seen from the real Claude Code (evidence/WO-71b/security/0ba27ee8/run2.out). */
const forms: Record<string, (tool: string) => unknown> = {
  'JSON string': tool => JSON.stringify(answer(tool).data),
  'text items': tool => [{ type: 'text', text: tool === 'list_windows' ? JSON.stringify(answer(tool).data) : answer(tool).said }],
  'image and text items': tool => [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
    { type: 'text', text: JSON.stringify(answer(tool).data) },
    { type: 'text', text: answer(tool).said },
  ],
};

type Pid = () => Promise<number | null>;
const running: Pid = () => Promise.resolve(agentPid);
function run(pid: Pid) {
  // The real AgentBrowser over a fake helper: it remembers pids and limits its own wait.
  const helper = { pid };
  const link = { onEvent: () => undefined, onClose: () => undefined, status: async () => ({ pid: await helper.pid() }) };
  const cu = {
    state: newCuaState(), host: new ComputerUseHost(), report: () => undefined, agentBrowser: new AgentBrowser(link as unknown as HelperLink),
  } as unknown as ComputerUseRun;
  /** What the model reads: the hook's replacement, or the result as it was. */
  const shown = async (tool: string, response: unknown) => {
    const out = await computerUseDone(cu)({
      hook_event_name: 'PostToolUse', tool_name: cuaToolPrefix + tool, tool_input: {}, tool_response: response, tool_use_id: 'tu',
    } as unknown as Parameters<ReturnType<typeof computerUseDone>>[0], 'tu', { signal: new AbortController().signal }) as
      { hookSpecificOutput?: { updatedMCPToolOutput?: unknown } };
    return JSON.stringify(out.hookSpecificOutput?.updatedMCPToolOutput ?? response);
  };
  return { cu, helper, shown };
}

afterEach(() => { vi.useRealTimers(); });

describe('guard: no Computer Use result shows an Agent browser window title', () => {
  it('every allowed tool is listed here', () => {
    expect(Object.keys(usual).sort(), '新工具：在這個檔的 usual 加一行，並查 cua-driver 的結果會不會帶視窗標題。').toEqual([...cuaTools].sort());
  });

  describe.each(Object.keys(forms))('%s', form => {
    const make = (tool: string) => forms[form]?.(tool);

    it.each([...cuaTools])('%s: while the browser runs', async tool => {
      expect(await run(running).shown(tool, make(tool)), fix).not.toContain(secretOf(tool));
    });

    it.each([...cuaTools])('%s: while the browser closes (the helper already says none)', async tool => {
      const { helper, shown } = run(running);
      await shown('list_windows', make('list_windows'));
      helper.pid = () => Promise.resolve(null);
      expect(await shown(tool, make(tool)), fix).not.toContain(secretOf(tool));
    });

    it.each([...cuaTools])('%s: when the helper fails or does not answer', async tool => {
      expect(await run(() => Promise.reject(new Error('gone'))).shown(tool, make(tool)), fix).not.toContain(secretOf(tool));
      // Claude Code passes the unfiltered result on when a hook runs out of time, so the hook must limit itself.
      vi.useFakeTimers();
      const late = run(() => new Promise(() => undefined)).shown(tool, make(tool));
      const first = Promise.race([late, new Promise<string>(resolve => { setTimeout(() => { resolve('hook 沒有自己限時：' + secretOf(tool)); }, 10_000); })]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await first, fix).not.toContain(secretOf(tool));
    });
  });

  it('the rest of a result still reaches the model, and the Bridge still learns who owns a window', async () => {
    for (const form of ['JSON string', 'text items']) {
      const { cu, shown } = run(running);
      const list = await shown('list_windows', forms[form]?.('list_windows'));
      expect(list, form).toContain('筆記');
      expect([...cu.state.windows], form).toEqual([[7, agentPid], [8, 15]]);
    }
    expect(await run(running).shown('click', forms['JSON string']?.('click'))).toContain('confirmed');
    expect(await run(running).shown('click', forms['text items']?.('click'))).toContain('✅ Done.');
  });
});
