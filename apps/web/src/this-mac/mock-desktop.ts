import { desktopCommands } from '@brain-ripple/contracts/desktop';
import type { DesktopCommand, DesktopOutput } from '@brain-ripple/contracts/desktop';
import type { z } from 'zod';

import type { DesktopApi } from './desktop-api.ts';
import { DesktopFailure } from './desktop-api.ts';
import type { Stopping } from './folder-words.ts';
import { mockMe } from './mcp-switch.ts';

type Folder = z.infer<typeof desktopCommands.folder_add.output>;
type Extensions = z.infer<typeof desktopCommands.extensions_list.output>;
type ComputerUse = z.infer<typeof desktopCommands.computer_use_get.output>;
type LogEntry = z.infer<typeof desktopCommands.folder_log.output>['items'][number];

/** What `folders_list` says of earlier tasks when no button of this page can bring it about: the person may not use local
 *  work any more, or Brain Ripple did not end as it should. A test puts it on the window; the list is FAKE all the same. */
export type FakeLocalWork = Pick<DesktopOutput<'folders_list'>, 'stopping' | 'withdrawn' | 'given_back'>;
declare global {
  interface Window { __fakeLocalWork?: FakeLocalWork }
}
const fromBefore = (): FakeLocalWork => typeof window === 'undefined' ? {} : window.__fakeLocalWork ?? {};

export function createMockDesktop(now: () => Date = () => new Date()): DesktopApi {
  const stamp = () => now().toISOString();
  let counter = 0;
  const next = (prefix: string) => `${prefix}_mock${String(++counter).padStart(4, '0')}`;
  const home = '/Users/me';
  const folders: Folder[] = [{
    id: 'fld_mock_clients', path: home + '/Documents/客戶提案', name: '客戶提案（假資料）', access: 'read_write',
    max_data_level: 'internal', agents: 'staff', synced_cloud: false, status: 'ok',
    last_used: { agent_name: '我的幕僚', action: 'write', at: stamp() }, created_at: stamp(),
  }];
  const running = new Map([['fld_mock_clients', ['tsk_mock_running']]]);
  /** Folders whose (FAKE) task does not end when it is asked to: added with write access, they are in use at once. */
  const neverEnds = new Map<string, Pick<Stopping, 'restart_needed'>>([
    [home + '/Projects/報價', {}],
    [home + '/Library/Mobile Documents/com~apple~CloudDocs/會議紀錄', { restart_needed: true }],
  ]);
  /** By path, as the App has one for each path on the disk. */
  const stopping = new Map<string, Stopping>();
  const log: LogEntry[] = [
    { at: stamp(), folder_id: 'fld_mock_clients', agent_name: '我的幕僚', task_id: 'tsk_mock_1', action: 'read', file: '需求.md', warning: null, reason: null },
    { at: stamp(), folder_id: 'fld_mock_clients', agent_name: '我的幕僚', task_id: 'tsk_mock_1', action: 'overwrite', file: '報價.xlsx', warning: 'level_above_folder', reason: '寫入的內容是機密，資料夾標的是內部（已提醒並記錄）' },
    { at: stamp(), folder_id: 'fld_mock_clients', agent_name: '研究助理', task_id: 'tsk_mock_2', action: 'blocked', file: '../.ssh/id_ed25519', warning: null, reason: '登入資料的位置，一律不能讀寫' },
  ];
  const picks = [
    { path: home + '/Projects/報價', synced_cloud: false, refusal: null },
    { path: home + '/Library/Mobile Documents/com~apple~CloudDocs/會議紀錄', synced_cloud: true, refusal: null },
    { path: home, synced_cloud: false, refusal: 'home' as const },
    { path: home + '/.ssh', synced_cloud: false, refusal: 'credentials' as const },
  ];
  let pickIndex = 0;
  const extensions: Extensions = {
    claude_md: { found: true, path: home + '/.claude/CLAUDE.md', chars: 1840, enabled: false },
    skills: [
      { id: 'lsk_mock_weekly', name: 'weekly-report', description: '整理本週完成事項（假資料）', path: home + '/.claude/skills/weekly-report', enabled: true },
      { id: 'lsk_mock_review', name: 'code-review', description: '檢查程式變更（假資料）', path: home + '/.claude/skills/code-review', enabled: false },
    ],
    mcp_servers: [
      { id: 'mcp_mock_notion', name: 'notion', transport: 'http', target: 'https://mcp.notion.com/mcp', has_headers: true, enabled: false, status: 'off', tools: ['search', 'fetch'] },
      { id: 'mcp_mock_files', name: 'local-files', transport: 'stdio', target: 'npx local-files-mcp', has_headers: false, enabled: true, status: 'tools_changed', tools: ['read_file', 'write_file', 'delete_file'] },
    ],
  };
  const computerUse: ComputerUse = {
    status: { screen_recording: 'granted', accessibility: 'not_granted', enabled: false, browser: 'agent_profile', supported: true },
    apps: [
      { bundle_id: 'com.apple.Safari', name: 'Safari', decision: 'allow', fixed: null },
      { bundle_id: 'com.apple.mail', name: '郵件', decision: 'ask', fixed: null },
      { bundle_id: 'com.apple.Notes', name: '備忘錄', decision: 'deny', fixed: null },
      { bundle_id: 'com.belltech.brainripple', name: 'Brain Ripple', decision: 'deny', fixed: 'brain_ripple' },
      { bundle_id: 'com.apple.Passwords', name: '密碼', decision: 'deny', fixed: 'passwords' },
    ],
  };
  let agentBrowser: DesktopOutput<'agent_browser_state'>['state'] = 'off';
  let limits = desktopCommands.work_limits_get.output.parse({});

  const fail = (code: string) => Promise.reject(new DesktopFailure(code));
  /** The refusal for a person's click, or null when it counts: none → no_click, keyboard (detail 0) → not_human. */
  const clickRefusal = (click?: { detail: number }) => !click ? 'no_click' : click.detail < 1 ? 'not_human' : null;
  const fakeBase64url = (length: number) => 'FAKE'.padEnd(length, 'A');
  const copy = <T>(value: T): T => structuredClone(value);
  /** Servers the (FAKE) person accepted, and whether that was signed. The real App shows its own windows; this one says yes. */
  const asked = new Map<string, boolean>();
  const mcpOf = (id: string) => extensions.mcp_servers.find(item => item.id === id);
  const mcpKey = (id: string) => String(extensions.mcp_servers.findIndex(item => item.id === id)).repeat(32).slice(0, 32);
  const offsBut = (server_key: string) => (extensions.offs_waiting ?? []).filter(off => off.server_key !== server_key);
  const handlers: { [C in DesktopCommand]: (input: z.infer<(typeof desktopCommands)[C]['input']>) => Promise<DesktopOutput<C>> } = {
    folders_list: () => {
      const { stopping: before = [], ...right } = copy(fromBefore());
      const mine = [...stopping].map(([path, item]) => ({ ...item, ...(folders.some(folder => folder.path === path) && { authorized_again: true }) }));
      return Promise.resolve({ items: copy(folders), stopping: [...before, ...mine], ...right });
    },
    folder_pick: input => {
      const refused = clickRefusal(input.click);
      if (refused) return fail(refused);
      const picked = picks[pickIndex % picks.length] ?? null;
      pickIndex += 1;
      return Promise.resolve({ picked: picked && { ...picked, refusal: folders.some(folder => folder.path === picked.path) ? 'already_added' : picked.refusal } });
    },
    folder_add: input => {
      const refused = clickRefusal(input.click);
      if (refused) return fail(refused);
      const picked = picks.find(item => item.path === input.path);
      if (!picked || picked.refusal || folders.some(folder => folder.path === input.path)) return fail('refused');
      const folder: Folder = {
        id: next('fld'), path: input.path, name: input.path.split('/').pop() ?? input.path, access: input.access,
        max_data_level: input.max_data_level, agents: input.agents, synced_cloud: picked.synced_cloud, status: 'ok', last_used: null, created_at: stamp(),
      };
      folders.push(folder);
      if (folder.access === 'read_write' && neverEnds.has(folder.path)) running.set(folder.id, [next('tsk')]);
      return Promise.resolve(copy(folder));
    },
    folder_update: input => {
      const folder = folders.find(item => item.id === input.id);
      if (!folder) return fail('not_found');
      Object.assign(folder, {
        ...(input.access && { access: input.access }), ...(input.max_data_level && { max_data_level: input.max_data_level }),
        ...(input.agents && { agents: input.agents }),
      });
      return Promise.resolve(copy(folder));
    },
    folder_revoke: input => {
      const chosen = input.all ? [...folders] : folders.filter(folder => folder.id === input.id);
      if (!input.all && chosen.length === 0) return fail('not_found');
      const busy = chosen.flatMap(folder => running.get(folder.id) ?? []);
      if (busy.length > 0 && !input.confirm) return fail('in_use');
      let left = false;
      for (const folder of chosen) {
        const never = running.has(folder.id) ? neverEnds.get(folder.path) : undefined;
        if (never) {
          stopping.set(folder.path, { id: folder.id, name: folder.name, change: 'revoked', since: stamp(), ...never });
          left = true;
        }
        folders.splice(folders.indexOf(folder), 1);
        running.delete(folder.id);
      }
      if (left) return fail('still_stopping');
      return Promise.resolve({ revoked: chosen.length, stopped_task_ids: busy });
    },
    folder_log: input => Promise.resolve({ items: copy(log.filter(entry => !input.folder_id || entry.folder_id === input.folder_id).slice(0, input.limit)) }),
    extensions_list: () => Promise.resolve(copy(extensions)),
    extension_set: input => {
      if (input.kind === 'claude_md') extensions.claude_md.enabled = input.enabled;
      else {
        const list: { id: string; enabled: boolean }[] = input.kind === 'skill' ? extensions.skills : extensions.mcp_servers;
        const found = list.find(item => item.id === input.id);
        if (!found) return fail('not_found');
        if (input.kind === 'mcp_server' && found.enabled) {
          const server_key = mcpKey(found.id);
          extensions.offs_waiting = [...offsBut(server_key), { server_key, name: mcpOf(found.id)?.name ?? '', ...mockMe }];
          Object.assign(found, { status: 'off' });
          asked.delete(found.id);
        }
        found.enabled = input.enabled;
      }
      return Promise.resolve(copy(extensions));
    },
    mcp_change_ask: input => {
      const server = mcpOf(input.id);
      if (!server) return fail('not_found');
      if (input.tenant_id !== mockMe.tenant_id || input.user_id !== mockMe.user_id) return fail('other_account');
      if (offsBut('').some(off => off.server_key === mcpKey(server.id))) return fail('off_waiting');
      asked.set(server.id, false);
      return Promise.resolve({ op: 'accept' as const, server: { name: server.name, transport: server.transport, target: server.target },
        tools: server.tools.map((tool, index) => ({ tool, schema_hash: String(index % 10).repeat(64) })) });
    },
    mcp_change_sign: input => {
      if (!asked.has(input.id)) return fail('refused');
      asked.set(input.id, true);
      return Promise.resolve({ proof: fakeBase64url(86), bridge_id: 'brg_mock' });
    },
    mcp_change_done: input => {
      const server = mcpOf(input.id);
      if (!server || !asked.get(input.id)) return fail('refused');
      asked.delete(input.id);
      Object.assign(server, { enabled: true, status: 'ok' });
      return Promise.resolve(copy(extensions));
    },
    mcp_off_sent: input => {
      const left = offsBut(input.server_key);
      extensions.offs_waiting = left.length > 0 ? left : undefined;
      return Promise.resolve(copy(extensions));
    },
    computer_use_get: () => Promise.resolve(copy(computerUse)),
    computer_use_set: input => {
      const { status } = computerUse;
      const widens = input.enabled === true || input.browser === 'my_browser' || input.app?.decision === 'allow';
      const refused = widens ? clickRefusal(input.click) : null;
      if (refused) return fail(refused);
      if (input.enabled && (status.screen_recording !== 'granted' || status.accessibility !== 'granted')) return fail('no_permission');
      if (input.enabled !== undefined) status.enabled = input.enabled;
      if (input.browser) status.browser = input.browser;
      if (input.app) {
        const app = computerUse.apps.find(item => item.bundle_id === input.app?.bundle_id);
        if (!app) return fail('not_found');
        if (app.fixed) return fail('refused');
        app.decision = input.app.decision;
      }
      return Promise.resolve(copy(computerUse));
    },
    open_system_settings: input => {
      if (!computerUse.status.supported) return fail('unsupported');
      if (input.pane === 'accessibility') computerUse.status.accessibility = 'granted';
      else computerUse.status.screen_recording = 'granted';
      return Promise.resolve({ ok: true as const });
    },
    computer_use_active: () => Promise.resolve({ active: false, agent_name: null, app: null }),
    this_bridge: () => Promise.resolve({ bridge_id: 'brg_mock', repair_needed: false }),
    desktop_key_new: () => Promise.resolve({ desktop_key: fakeBase64url(43) }),
    desktop_confirm: input => input.click.detail >= 1
      ? Promise.resolve({ proof: fakeBase64url(86), bridge_id: 'brg_mock' })
      : fail('not_human'),
    work_limits_get: () => Promise.resolve(copy(limits)),
    agent_browser_state: () => Promise.resolve({ state: agentBrowser }),
    agent_browser_press: input => {
      const refused = clickRefusal(input.click);
      if (refused) return fail(refused);
      if (agentBrowser === 'off' || agentBrowser === 'unavailable') return fail('not_found');
      agentBrowser = input.op === 'take_over' ? 'person' : 'agent';
      return Promise.resolve({ state: agentBrowser });
    },
    work_limits_set: input => { limits = copy(input); return Promise.resolve(copy(limits)); },
  };

  return {
    async call(command, input) {
      const parsed = desktopCommands[command].input.safeParse(input);
      if (!parsed.success) throw new DesktopFailure('invalid');
      const handler = handlers[command] as (value: unknown) => Promise<DesktopOutput<typeof command>>;
      return desktopCommands[command].output.parse(await handler(parsed.data)) as DesktopOutput<typeof command>;
    },
  };
}

