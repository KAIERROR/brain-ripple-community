// 設定 ›「這台 Mac」: the FAKE desktop answers every command in the contract's shapes and reaches the refusals the
// screens show; an ordinary browser gets only 「請在桌面 App 設定」.
import { computerUseUnsupportedText, desktopCommands, desktopOnlyText, folderRefusalText, folderTrashReason, localExtensions, mcpCodeText } from '@brain-ripple/contracts/desktop';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';

import { DesktopFailure } from './desktop-api.ts';
import { ExtensionLists, extensionProblem } from './extensions.tsx';
import type { McpActions } from './extensions.tsx';
import { AddFolder, FolderLog } from './folders.tsx';
import { createMockGrants } from './grants-api.ts';
import { mockMe } from './mcp-switch.ts';
import { createMockDesktop } from './mock-desktop.ts';
import { MacPermissions } from './computer-use.tsx';
import { serverPageComputerUseText, ThisMacSettings } from './this-mac.tsx';
import { saveProblem } from './work-limits.tsx';

const failure = async (work: Promise<unknown>) => {
  const problem: unknown = await work.then(() => undefined, (error: unknown) => error);
  expect(problem).toBeInstanceOf(DesktopFailure);
  return (problem as DesktopFailure).code;
};

const idle: McpActions = { busy: false, turnOn: () => undefined, turnOff: () => undefined, sendAgain: () => undefined };
const click = { detail: 1, x: 20, y: 10, rect: { left: 0, top: 0, width: 80, height: 24 } };

describe('FAKE desktop (mock-desktop.ts)', () => {
  test('folder picks cycle through ordinary, synced, home and credentials; refused ones cannot be added', async () => {
    const desktop = createMockDesktop();
    const picks = [];
    for (let round = 0; round < 4; round += 1) picks.push((await desktop.call('folder_pick', { click })).picked);
    expect(picks.map(pick => pick?.refusal ?? null)).toEqual([null, null, 'home', 'credentials']);
    expect(picks[1]?.synced_cloud).toBe(true);
    expect(await failure(desktop.call('folder_add', { path: picks[2]?.path ?? '', access: 'read', max_data_level: 'public', agents: 'staff', click }))).toBe('refused');

    const added = await desktop.call('folder_add', { path: picks[0]?.path ?? '', access: 'read_write', max_data_level: 'internal', agents: 'staff', click });
    expect(desktopCommands.folder_add.output.parse(added).access).toBe('read_write');
    expect((await desktop.call('folders_list', {})).items).toHaveLength(2);
    // The same folder again is already added.
    expect((await desktop.call('folder_pick', { click })).picked?.refusal).toBe('already_added');
  });

  test('the read and write log has a read and a blocked entry, and none that warns about a data level', async () => {
    const { items } = await createMockDesktop().call('folder_log', { limit: 100 });
    expect(items.map(item => item.action)).toEqual(['read', 'blocked']);
    expect(items.filter(item => item.warning === 'level_above_folder')).toEqual([]);
  });

  test('picking and adding a folder needs the person\'s click (K-5; FAKE here: detail ≥ 1)', async () => {
    const desktop = createMockDesktop();
    expect(await failure(desktop.call('folder_pick', {}))).toBe('no_click');
    expect(await failure(desktop.call('folder_pick', { click: { ...click, detail: 0 } }))).toBe('not_human');
    const picked = (await desktop.call('folder_pick', { click })).picked;
    const add = { path: picked?.path ?? '', access: 'read' as const, max_data_level: 'public' as const, agents: 'staff' as const };
    expect(await failure(desktop.call('folder_add', add))).toBe('no_click');
    expect(await failure(desktop.call('folder_add', { ...add, click: { ...click, detail: 0 } }))).toBe('not_human');
    expect((await desktop.call('folder_add', { ...add, click })).path).toBe(picked?.path);
    // Removing a folder needs no click (3b2 (3)).
    expect((await desktop.call('folder_revoke', { all: true, confirm: true })).revoked).toBe(2);
  });

  test('revoking a folder a task is using asks first, then stops the task', async () => {
    const desktop = createMockDesktop();
    expect(await failure(desktop.call('folder_revoke', { id: 'fld_mock_clients', confirm: false }))).toBe('in_use');
    const result = await desktop.call('folder_revoke', { id: 'fld_mock_clients', confirm: true });
    expect(result).toEqual({ revoked: 1, stopped_task_ids: ['tsk_mock_running'] });
    expect((await desktop.call('folders_list', {})).items).toEqual([]);
    expect(await failure(desktop.call('folder_revoke', { id: 'fld_mock_clients', confirm: true }))).toBe('not_found');
  });

  test('Computer Use stays off until both macOS permissions are on; fixed apps cannot be opened', async () => {
    const desktop = createMockDesktop();
    expect(await failure(desktop.call('computer_use_set', { enabled: true, click }))).toBe('no_permission');
    await desktop.call('open_system_settings', { pane: 'accessibility' });
    expect(await failure(desktop.call('computer_use_set', { enabled: true }))).toBe('no_click');
    expect(await failure(desktop.call('computer_use_set', { enabled: true, click: { ...click, detail: 0 } }))).toBe('not_human');
    expect((await desktop.call('computer_use_get', {})).status.enabled).toBe(false);
    expect((await desktop.call('computer_use_set', { enabled: true, click })).status.enabled).toBe(true);
    expect((await desktop.call('computer_use_set', { enabled: false })).status.enabled).toBe(false);
    expect(await failure(desktop.call('computer_use_set', { app: { bundle_id: 'com.apple.Passwords', decision: 'allow' }, click }))).toBe('refused');
    expect(await failure(desktop.call('computer_use_set', { revoke_grant_id: 'grt_mock_safari' } as never))).toBe('invalid');
  });

  test('a build without Computer Use shows no permission section and opens no settings pane', async () => {
    const desktop = createMockDesktop();
    const settings = await desktop.call('computer_use_get', {});
    const supported = renderToStaticMarkup(<MacPermissions settings={settings} onOpen={() => undefined} />);
    expect(supported).toContain('macOS 權限');
    expect(supported).toContain('打開系統設定');
    const release = { ...settings, status: { ...settings.status, screen_recording: 'not_granted' as const, supported: false } };
    const html = renderToStaticMarkup(<MacPermissions settings={release} onOpen={() => undefined} />);
    expect(html).toContain(computerUseUnsupportedText);
    expect(html).not.toContain('macOS 權限');
    expect(html).not.toContain('打開系統設定');
    // The app refuses too: Rust may_open_settings (computer_use.rs test), not this mock.
  });

  test('「這次對話都允許」 grants come from the server list (FAKE here) and 收回 removes them there', async () => {
    const grants = createMockGrants();
    expect((await grants.list()).map(grant => grant.id)).toEqual(['cug_mock_safari', 'cug_mock_mcp']);
    await grants.revoke('cug_mock_safari');
    expect((await grants.list()).map(grant => grant.id)).toEqual(['cug_mock_mcp']);
    await expect(grants.revoke('cug_mock_safari')).rejects.toThrow('已經失效');
  });

  test('commands: nothing running, paired as brg_mock, a proof only for a real click', async () => {
    const desktop = createMockDesktop();
    expect(await desktop.call('computer_use_active', {})).toEqual({ active: false, agent_name: null, app: null });
    expect((await desktop.call('this_bridge', {})).bridge_id).toBe('brg_mock');
    expect((await desktop.call('desktop_key_new', {})).desktop_key).toHaveLength(43);
    const fields = { kind: 'approval', id: 'apr_1', answer: 'approve', scope: 'once', tenant_id: 'tnt_1', user_id: 'usr_1', issued_at: new Date().toISOString() } as const;
    const rect = { left: 0, top: 0, width: 10, height: 10 };
    expect((await desktop.call('desktop_confirm', { fields, click: { detail: 1, x: 5, y: 5, rect } })).proof).toHaveLength(86);
    expect(await failure(desktop.call('desktop_confirm', { fields, click: { detail: 0, x: 5, y: 5, rect } }))).toBe('not_human');
  });

  test('skills, CLAUDE.md and MCP are switched one by one; a changed MCP tool list needs confirming', async () => {
    const desktop = createMockDesktop();
    const listed = await desktop.call('extensions_list', {});
    expect(listed.claude_md.enabled).toBe(false);
    expect((await desktop.call('extension_set', { kind: 'claude_md', enabled: true })).claude_md.enabled).toBe(true);
    const files = { id: 'mcp_mock_files' };
    expect(listed.mcp_servers.find(server => server.id === files.id)?.status).toBe('tools_changed');
    expect((await desktop.call('mcp_change_ask', { ...files, ...mockMe })).tools.map(one => one.tool)).toEqual(['read_file', 'write_file', 'delete_file']);
    expect(await failure(desktop.call('mcp_change_done', files))).toBe('refused');
    await desktop.call('mcp_change_sign', { ...files, change_id: 'mcc_1', issued_at: new Date().toISOString(), ...mockMe });
    const accepted = await desktop.call('mcp_change_done', files);
    expect(accepted.mcp_servers.find(server => server.id === files.id)?.status).toBe('ok');
    const off = await desktop.call('extension_set', { kind: 'mcp_server', ...files, enabled: false });
    expect(off.offs_waiting?.map(one => one.name)).toEqual(['local-files']);
    expect(await failure(desktop.call('mcp_change_ask', { ...files, ...mockMe }))).toBe('off_waiting');
    expect((await desktop.call('mcp_off_sent', { server_key: off.offs_waiting?.[0]?.server_key ?? '' })).offs_waiting).toBeUndefined();
    expect(await failure(desktop.call('extension_set', { kind: 'mcp_server', ...files, enabled: true }))).toBe('invalid');
    expect(await failure(desktop.call('extension_set', { kind: 'skill', id: 'lsk_nope', enabled: true }))).toBe('not_found');
  });

  test('work limits start unlimited and keep 90 days; input outside the contract is refused', async () => {
    const desktop = createMockDesktop();
    const limits = await desktop.call('work_limits_get', {});
    expect(limits).toMatchObject({ max_turns: null, max_minutes: null, max_budget_usd: null, keep_days: 90 });
    expect((await desktop.call('work_limits_set', { ...limits, max_turns: 40 })).max_turns).toBe(40);
    expect(await failure(desktop.call('work_limits_set', { ...limits, keep_days: 0 }))).toBe('invalid');
  });

  test('a save the person turned down in the app says nothing was saved', () => {
    expect(saveProblem(new DesktopFailure('refused'))).toBe('沒有儲存，設定維持原樣。');
    expect(saveProblem(new DesktopFailure('computer_use_running'))).toContain('Agent 正在操作這台 Mac');
    expect(saveProblem(new DesktopFailure('invalid'))).toBe('設定內容不正確。');
  });
});

describe('screens', () => {
  const keyChangeNote = '如果換過 Claude 設定裡的金鑰，要關掉再打開，才會用新的。';
  async function mcpRow(enabled: boolean, hasHeaders: boolean) {
    const desktop = createMockDesktop();
    const listed = await desktop.call('extensions_list', {});
    const [server] = listed.mcp_servers;
    if (!server) throw new Error('no server');
    const found = { ...listed, mcp_servers: [{ ...server, enabled, has_headers: hasHeaders,
      key_names: hasHeaders ? ['FAKE_TOKEN'] : [], status: enabled ? 'ok' as const : 'off' as const }] };
    return renderToStaticMarkup(<ExtensionLists mcp={idle} found={found} desktop={desktop} apply={() => Promise.resolve()} />);
  }

  test('an enabled MCP row with a configured key explains how to pick up a replacement', async () => {
    expect(await mcpRow(true, true)).toContain(keyChangeNote);
  });

  test('a disabled MCP row with a configured key leaves out the replacement note', async () => {
    expect(await mcpRow(false, true)).not.toContain(keyChangeNote);
  });

  test('an enabled MCP row with no configured key leaves out the replacement note', async () => {
    expect(await mcpRow(true, false)).not.toContain(keyChangeNote);
  });

  test('an MCP server whose settings changed must be turned on again; keys still in the keychain are named', async () => {
    const desktop = createMockDesktop();
    const listed = await desktop.call('extensions_list', {});
    const [first] = listed.mcp_servers;
    if (!first) throw new Error('no server');
    const screen = (found: typeof listed) =>
      renderToStaticMarkup(<ExtensionLists mcp={idle} found={found} desktop={desktop} apply={() => Promise.resolve()} />);
    const calm = screen({ ...listed, mcp_servers: [first] });
    expect(calm).toContain('未啟用');
    expect(calm).not.toContain('設定改過');
    expect(calm).not.toContain('金鑰沒有刪掉');
    expect(screen({ ...listed, mcp_servers: [{ ...first, changed: true }] })).toContain('設定改過，要重新打開');
    // Off since an update of the App: its settings did not change, so the page does not say that they did.
    for (const changed of [false, true]) {
      const old = screen({ ...listed, mcp_servers: [{ ...first, changed, reopen: true }] });
      expect(old).toContain('App 更新了，請看過它的工具再打開');
      expect(old).not.toContain('設定改過');
    }
    // Turning it on again was tried and did not work: that is what the person needs to know.
    expect(screen({ ...listed, mcp_servers: [{ ...first, changed: true, status: 'error' }] })).toContain('連不上');
    expect(screen({ ...listed, keys_left: ['old-crm', 'notes'] })).toContain('金鑰沒有刪掉：old-crm、notes。');
  });

  test('an MCP server whose command has code in it is named with what to do, also when it is the only one', async () => {
    const desktop = createMockDesktop();
    const listed = await desktop.call('extensions_list', {});
    const screen = (found: typeof listed) =>
      renderToStaticMarkup(<ExtensionLists mcp={idle} found={found} desktop={desktop} apply={() => Promise.resolve()} />);
    const none = '你的 Claude 設定裡沒有擴充工具。';
    expect(screen(listed)).not.toContain('這台 Mac 不會啟動');
    expect(screen({ ...listed, mcp_servers: [] })).toContain(none);
    for (const mcp_servers of [listed.mcp_servers, []]) {
      const page = screen({ ...listed, mcp_servers, mcp_blocked: ['crm-fake', 'notes'] });
      for (const name of ['crm-fake', 'notes']) for (const line of mcpCodeText.settings(name)) expect(page).toContain(line);
      expect(page).not.toContain(none);
    }
  });

  test('MCP: turning on and off says what it does, an off the server has not got is named, one question at a time', async () => {
    const desktop = createMockDesktop();
    const listed = await desktop.call('extensions_list', {});
    const screen = (found: typeof listed, mcp = idle) =>
      renderToStaticMarkup(<ExtensionLists mcp={mcp} found={found} desktop={desktop} apply={() => Promise.resolve()} />);
    expect(screen(listed)).toContain('關掉一個 MCP，你的每一台 Mac 都會停。');
    expect(screen(listed)).not.toContain('伺服器還沒停用');
    const waiting = { ...listed, offs_waiting: ['crm-fake', 'notes'].map(name => ({ server_key: 'a1'.repeat(16), name, ...mockMe })) };
    expect(screen(waiting)).toContain('這台 Mac 已關掉，伺服器還沒停用：crm-fake、notes。');
    expect(screen(waiting)).toContain('>再試一次</button>');
    const disabled = (html: string) => html.match(/<(?:button|input)[^>]*disabled=""[^>]*>/g) ?? [];
    expect(disabled(screen(listed))).toEqual([]);
    // While a server is being turned on no other can be; one that is on can still be turned off.
    const busy = disabled(screen(listed, { ...idle, busy: true }));
    expect(busy.filter(one => one.startsWith('<input'))).toEqual([expect.stringContaining('啟用 notion')]);
    expect(busy.filter(one => one.startsWith('<button'))).toHaveLength(1);
  });

  test('CLAUDE.md and skills the Bridge does not read yet are not called missing', async () => {
    const desktop = createMockDesktop();
    const listed = await desktop.call('extensions_list', {});
    const lists = (path: string) => renderToStaticMarkup(<ExtensionLists mcp={idle} desktop={desktop} apply={() => Promise.resolve()}
      found={{ ...listed, claude_md: { found: false, path, chars: 0, enabled: false }, skills: [] }} />);
    expect(lists('').match(/這個版本還不支援/g)).toHaveLength(2);
    expect(lists('')).not.toContain('沒有找到');
    expect(lists('~/.claude/CLAUDE.md')).toContain('沒有找到 ~/.claude/CLAUDE.md。');
  });

  test('a Bridge that looked for CLAUDE.md and skills and found none says so', async () => {
    const desktop = createMockDesktop();
    const listed = await desktop.call('extensions_list', {});
    const html = renderToStaticMarkup(<ExtensionLists mcp={idle} desktop={desktop} apply={() => Promise.resolve()}
      found={{ ...listed, claude_md: { found: false, path: '', chars: 0, enabled: false, changed: false }, skills: [] }} />);
    expect(html).toContain('沒有找到 ~/.claude/CLAUDE.md。');
    expect(html).toContain('~/.claude/skills 裡沒有擴充工具。');
    expect(html).not.toContain('這個版本還不支援');
  });

  test('a CLAUDE.md or skill that changed or cannot be used says why', () => {
    const desktop = createMockDesktop();
    const path = '~/.claude/CLAUDE.md';
    const skill = { id: 'skill_fake1', name: '週報', description: '假資料', path: '~/.claude/skills/weekly/SKILL.md' };
    const screen = (state: { enabled: boolean; changed?: boolean; refused?: string }) => {
      const html = renderToStaticMarkup(<ExtensionLists mcp={idle} desktop={desktop} apply={() => Promise.resolve()}
        found={localExtensions.parse({ claude_md: { found: true, path, chars: 10, ...state }, skills: [{ ...skill, ...state }], mcp_servers: [] })} />);
      return {
        changed: html.match(/檔案改過，要重新打開/g)?.length ?? 0,
        refused: html.match(/現在不能打開：檔案太大。/g)?.length ?? 0,
        disabled: html.match(/disabled=""/g)?.length ?? 0,
      };
    };
    expect(screen({ enabled: false, changed: false })).toEqual({ changed: 0, refused: 0, disabled: 0 });
    expect(screen({ enabled: false, changed: true })).toEqual({ changed: 2, refused: 0, disabled: 0 });
    expect(screen({ enabled: false, changed: true, refused: '檔案太大。' })).toEqual({ changed: 2, refused: 2, disabled: 2 });
    // One that is on can always be turned off.
    expect(screen({ enabled: true, refused: '檔案太大。' })).toEqual({ changed: 0, refused: 0, disabled: 0 });
  });

  test('a no in the macOS question says that nothing changed', () => {
    expect(extensionProblem(new DesktopFailure('refused'))).toBe('沒有更改，設定維持原樣。');
    expect(extensionProblem(new DesktopFailure('no_permission'))).toContain('讀不到你的 Claude 設定檔');
    expect(extensionProblem(new DesktopFailure('unsupported'))).toBe('這個版本還不支援。');
    expect(extensionProblem(new DesktopFailure('computer_use_running'))).toContain('Agent 正在操作這台 Mac');
    for (const [code, text] of [['off_waiting', '還沒有收到上次的關掉'], ['too_many_tools', '工具太多'], ['not_paired', '還沒有配對'],
      ['other_account', '另一個帳號']] as const) {
      expect(extensionProblem(new DesktopFailure(code))).toContain(text);
    }
  });

  test('an ordinary browser only says to use the desktop app', () => {
    const html = renderToStaticMarkup(<ThisMacSettings />);
    expect(html).toContain(desktopOnlyText);
    expect(html).not.toContain('<button');
  });

  test('a server page inside the desktop app keeps all four tabs', () => {
    const desktop = createMockDesktop();
    const grants = createMockGrants();
    const server = renderToStaticMarkup(<ThisMacSettings desktop={desktop} grants={grants} serverPage />);
    for (const label of ['授權資料夾', '讓 AI 操作電腦', '擴充工具（進階）', '長時間工作']) expect(server).toContain(`>${label}</button>`);
  });

  test('on a server page the Computer Use tab keeps the grant list and leaves out the settings', () => {
    const desktop = createMockDesktop();
    const grants = createMockGrants();
    const server = renderToStaticMarkup(<ThisMacSettings desktop={desktop} grants={grants} serverPage firstTab="computer" />);
    expect(server).toContain('<h4>「這次對話都允許」</h4>');
    expect(server).not.toContain('<h3>讓 AI 操作電腦和瀏覽器</h3>');

    const own = renderToStaticMarkup(<ThisMacSettings desktop={desktop} grants={grants} serverPage={false} firstTab="computer" />);
    expect(own).toContain('<h4>「這次對話都允許」</h4>');
    expect(own).toContain('<h3>讓 AI 操作電腦和瀏覽器</h3>');
  });

  test('on a server page the Computer Use tab says that its settings cannot be changed there', () => {
    const desktop = createMockDesktop();
    const grants = createMockGrants();
    expect(renderToStaticMarkup(<ThisMacSettings desktop={desktop} grants={grants} serverPage firstTab="computer" />)).toContain(serverPageComputerUseText);
    expect(renderToStaticMarkup(<ThisMacSettings desktop={desktop} grants={grants} serverPage={false} firstTab="computer" />)).not.toContain(serverPageComputerUseText);
  });

  test('a refused folder says why and offers no grant', () => {
    const html = renderToStaticMarkup(<AddFolder picked={{ path: '/Users/me', synced_cloud: false, refusal: 'home' }} onAdd={() => Promise.resolve()} onCancel={() => undefined} />);
    expect(html).toContain(folderRefusalText.home);
    expect(html).not.toContain('授權</button>');
  });

  test('a synced folder warns that written files upload; the default is read-only, public, staff only', () => {
    const html = renderToStaticMarkup(<AddFolder picked={{ path: '/Users/me/iCloud/會議', synced_cloud: true, refusal: null }} onAdd={() => Promise.resolve()} onCancel={() => undefined} />);
    expect(html).toContain('會上傳到雲端。機密以上的東西不要放進這個資料夾。');
    expect(html).toMatch(/<input type="radio" name="access" checked=""\/>唯讀/);
    expect(html).toMatch(/<input type="radio" name="agents" checked=""\/>只給幕僚/);
  });

  test('the data level of a folder is a label: the form says that nothing is stopped and nobody is reminded', () => {
    const html = renderToStaticMarkup(<AddFolder picked={{ path: '/Users/me/專案', synced_cloud: false, refusal: null }} onAdd={() => Promise.resolve()} onCancel={() => undefined} />);
    expect(html).toContain('<label>資料等級<select>');
    expect(html).toContain('給這個資料夾標一個資料等級。目前只是標示：更高等級的內容寫進來，不會擋，也不會提醒；Agent 讀裡面的檔案時，也不會看這個等級。極機密的東西不要放進授權資料夾。');
    expect(html).not.toContain('會提醒並記錄');
  });

  test('the log shows blocked attempts with the reason', () => {
    const html = renderToStaticMarkup(<FolderLog folder={undefined} onClose={() => undefined} items={[
      { at: '2026-12-05T01:00:00.000Z', folder_id: 'fld_x', agent_name: '研究助理', task_id: 'tsk_x', action: 'blocked', file: '../.ssh/id_ed25519', warning: null, reason: '登入資料的位置，一律不能讀寫' },
    ]} />);
    expect(html).toContain('擋下');
    expect(html).toContain('登入資料的位置，一律不能讀寫');
  });

  test('ruling: only file tools keep old versions; 「已移到垃圾桶」 only for a file that really went there', () => {
    const form = renderToStaticMarkup(<AddFolder picked={{ path: '/Users/me/專案', synced_cloud: false, refusal: null }} onAdd={() => Promise.resolve()} onCancel={() => undefined} />);
    expect(form).toContain('檔案工具覆寫會留舊版 7 天；用指令改或刪的檔案不會留，執行前會先問你');
    expect(form).not.toContain('刪除會移到垃圾桶');
    const entry = { at: '2026-12-05T01:00:00.000Z', folder_id: 'fld_x', agent_name: '我的幕僚', task_id: 'tsk_x', action: 'delete' as const, warning: null };
    const trashed = renderToStaticMarkup(<FolderLog folder={undefined} onClose={() => undefined} items={[
      { ...entry, file: '舊稿.md', reason: folderTrashReason },
    ]} />);
    expect(trashed).toContain('刪除（已移到垃圾桶）');
    expect(trashed).not.toContain(folderTrashReason);
    // A delete by a command (or any delete without the Trash) never claims the Trash.
    const byCommand = renderToStaticMarkup(<FolderLog folder={undefined} onClose={() => undefined} items={[
      { ...entry, file: '草稿.md', reason: null },
      { ...entry, file: '筆記.md', reason: '用指令刪除' },
    ]} />);
    expect(byCommand).toContain('刪除');
    expect(byCommand).not.toContain('垃圾桶');
  });
});
