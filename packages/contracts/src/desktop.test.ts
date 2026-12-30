import { describe, expect, test } from 'vitest';

import { approvalDecision, approvalRecord, computerUseGrant, computerUseGrantList, decisionCardAnswer } from './a2a.ts';
import { bridgeEvent, bridgePair, eventsResponse, heartbeatRequest, heartbeatResponse } from './bridge.ts';
import { tierChangeConfirm } from './members.ts';
import {
  appExtensionToggle, appMcpCommands, maxMcpTools, mcpPrepared,
  asksEachTime, goesWithoutAsking, authorizedFolder, bridgeStdinCua, bridgeStdinIdentity, computerUseActive, computerUseSettingsFile, computerUseSettingsFileMessage,
  computerUseSettingsPayload, desktopKeyMismatchLine, desktopKeyRepair, desktopKeyRepairEvent, computerUseRequest, computerUseSet, computerUseUpdate, desktopConfirm, desktopKey, desktopProofFields,
  desktopProofMessage, humanClickRefusal, touchIdConfirm, desktopCommands, desktopError, extensionToggle, folderAdd, folderAddInput, folderLogEntry, folderPickInput, folderRevoke,
  localExtensions, localMcpServer, vaultItemName, workLimits,
} from './desktop.ts';

const at = '2026-12-05T08:00:00.000Z';

describe('desktop settings contract', () => {
  test('a new folder defaults to read only, public, 幕僚 only; secret never lands in a folder', () => {
    expect(folderAdd.parse({ path: '/Users/me/報告' })).toEqual({ path: '/Users/me/報告', access: 'read', max_data_level: 'public', agents: 'staff' });
    expect(folderAdd.safeParse({ path: '/Users/me/報告', max_data_level: 'secret' }).success).toBe(false);
    expect(authorizedFolder.parse({
      id: 'fld_abcd', path: '/Users/me/報告', name: '報告', access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal',
      synced_cloud: true, status: 'ok', last_used: null, created_at: at,
    }).synced_cloud).toBe(true);
  });

  test('revoke takes one folder or all of them; the log keeps names only and says what happened', () => {
    expect(folderRevoke.parse({ id: 'fld_abcd' })).toEqual({ id: 'fld_abcd', all: false, confirm: false });
    expect(folderRevoke.parse({ all: true, confirm: true })).toMatchObject({ all: true });
    expect(folderRevoke.safeParse({}).success).toBe(false);
    expect(folderRevoke.safeParse({ id: 'fld_abcd', all: true }).success).toBe(false);
    const revoked = { revoked: 1, stopped_task_ids: [] };
    for (const answer of [revoked, { ...revoked, not_noted: true }]) expect(desktopCommands.folder_revoke.output.parse(answer)).toEqual(answer);
    for (const code of ['not_noted', 'mcp_running']) expect(desktopError.parse(code)).toBe(code);
    expect(folderLogEntry.parse({
      at, folder_id: 'fld_abcd', agent_name: '幕僚', task_id: 'tsk_1', action: 'overwrite', file: '週報.md', warning: 'level_above_folder', reason: null,
    }).action).toBe('overwrite');
    expect(folderLogEntry.safeParse({ at, folder_id: 'fld_abcd', agent_name: '幕僚', task_id: null, action: 'read', file: 'a', warning: null, reason: null, text: '內容' }).success).toBe(true);
    expect(Object.keys(folderLogEntry.parse({ at, folder_id: 'fld_abcd', agent_name: '幕僚', task_id: null, action: 'read', file: 'a', warning: null, reason: null, text: '內容' }))).not.toContain('text');
  });

  test('a folder that a task may still use says what was taken away; an answer without it stays valid', () => {
    const list = desktopCommands.folders_list.output;
    expect(list.parse({ items: [] })).toEqual({ items: [] });
    const one = { id: 'fld_abcd', name: '報告', change: 'revoked' };
    const all = { ...one, outer_name: '專案', inner_granted: true, since: at, restart_needed: true, not_ended_cleanly: true, authorized_again: true };
    expect(list.parse({ items: [], stopping: [one, all] }).stopping).toEqual([one, all]);
    expect(list.safeParse({ items: [], stopping: [{ id: 'fld_abcd', name: '報告' }] }).success).toBe(false);
    // Where the folder is stays out of it.
    expect(list.parse({ items: [], stopping: [{ ...one, path: '/Users/me/報告' }] }).stopping).toEqual([one]);
    expect(desktopCommands.folder_update.input.parse({ id: 'fld_abcd', access: 'read' })).toEqual({ id: 'fld_abcd', access: 'read' });
    expect(desktopCommands.folder_update.input.parse({ id: 'fld_abcd', access: 'read', confirm: true }).confirm).toBe(true);
    for (const code of ['still_stopping', 'still_stopping_not_noted']) expect(desktopError.parse(code)).toBe(code);
  });

  test('MCP servers show the target and whether headers exist, never header values; CLAUDE.md has no id', () => {
    const server = localMcpServer.parse({
      id: 'mcp_notion', name: 'notion', transport: 'http', target: 'https://mcp.notion.com/mcp', has_headers: true, enabled: false,
      status: 'tools_changed', tools: ['search'], headers: { Authorization: 'Bearer x' },
    });
    expect(server).not.toHaveProperty('headers');
    const list = { claude_md: { found: false, path: '', chars: 0, enabled: false }, skills: [], mcp_servers: [{ ...server, changed: true }] };
    expect(localExtensions.parse(list)).toEqual(list);
    const why = { reason: 'agent_can_change', part: 'variable', name: 'NOTES_DIR', folder: '/Users/me/work', earlier: false };
    const before = { reason: 'agent_could_change', part: 'program', name: '', folder: '/Users/me/work' };
    for (const not_started of [why, before, { reason: 'used_before' }, { reason: 'downloads_could_change', name: '~/.npm' },
      { reason: 'lists_unreadable' }, { reason: 'cannot_check' }]) {
      expect(localMcpServer.parse({ ...server, status: 'error', not_started })).toMatchObject({ not_started });
    }
    expect(localMcpServer.parse({ ...server, not_started: { ...why, value: 'Bearer x' } }).not_started).toEqual(why);
    expect(localExtensions.parse({ ...list, keys_left: ['notion'] }).keys_left).toEqual(['notion']);
    expect(localExtensions.safeParse({ ...list, keys_left: [{ id: 'mcp_notion' }] }).success).toBe(false);
    expect(localExtensions.parse({ ...list, mcp_blocked: ['notes'] }).mcp_blocked).toEqual(['notes']);
    expect(localExtensions.safeParse({ ...list, mcp_blocked: [{ name: 'notes', argv: [] }] }).success).toBe(false);
    expect(extensionToggle.safeParse({ kind: 'claude_md', enabled: true }).success).toBe(true);
    expect(extensionToggle.safeParse({ kind: 'claude_md', id: 'skl_abcd', enabled: true }).success).toBe(false);
    expect(extensionToggle.safeParse({ kind: 'mcp_server', enabled: true }).success).toBe(false);
    const hash = 'a'.repeat(64);
    expect(extensionToggle.safeParse({ kind: 'claude_md', enabled: true, hash }).success).toBe(false);
    const fromApp = (input: object) => appExtensionToggle.safeParse(input).success;
    expect([{ kind: 'claude_md', enabled: true, hash }, { kind: 'skill', id: 'skill_abcd', enabled: true, hash }, { kind: 'claude_md', enabled: false },
      { kind: 'mcp_server', id: 'mcp_abcd', enabled: false }].map(fromApp)).toEqual([true, true, true, true]);
    expect([{ kind: 'claude_md', enabled: true }, { kind: 'skill', id: 'skill_abcd', enabled: true }, { kind: 'claude_md', enabled: true, hash: 'a' },
      { kind: 'claude_md', enabled: false, hash }, { kind: 'mcp_server', id: 'mcp_abcd', enabled: true, hash },
      { kind: 'claude_md', id: 'skill_abcd', enabled: true, hash }].map(fromApp)).toEqual([false, false, false, false, false, false]);
  });

  test('an MCP server is turned off with extension_set and on only with the four steps of mcp_change', () => {
    const server = { kind: 'mcp_server', id: 'mcp_notion' };
    for (const toggle of [extensionToggle, appExtensionToggle]) {
      expect(toggle.safeParse({ ...server, enabled: false }).success).toBe(true);
      expect(toggle.safeParse({ ...server, enabled: true }).success).toBe(false);
    }
    expect(appExtensionToggle.safeParse({ ...server, enabled: true, hash: 'a'.repeat(64) }).success).toBe(false);
    const who = { tenant_id: 'tnt_1', user_id: 'usr_1' };
    const change = { id: 'mcp_notion', change_id: 'mcc_1', issued_at: at, ...who };
    const { mcp_change_ask, mcp_change_sign, mcp_change_done, mcp_off_sent } = desktopCommands;
    expect(mcp_change_ask.input.safeParse({ id: 'mcp_notion', ...who }).success).toBe(true);
    expect(mcp_change_sign.input.safeParse(change).success).toBe(true);
    expect(mcp_change_done.input.safeParse({ id: 'mcp_notion' }).success).toBe(true);
    expect(mcp_off_sent.input.safeParse({ server_key: '0'.repeat(32) }).success).toBe(true);
    // What is signed or turned on is what the App remembers: the page cannot say it, nor leave out who is signed in.
    expect(mcp_change_ask.input.safeParse({ id: 'mcp_notion' }).success).toBe(false);
    for (const said of [{ fingerprint: 'a'.repeat(64) }, { tools: [] }, { server: {} }]) {
      expect(mcp_change_ask.input.safeParse({ id: 'mcp_notion', ...who, ...said }).success).toBe(false);
      expect(mcp_change_sign.input.safeParse({ ...change, ...said }).success).toBe(false);
      expect(mcp_change_done.input.safeParse({ id: 'mcp_notion', ...said }).success).toBe(false);
    }
    expect(desktopCommands).not.toHaveProperty('mcp_accept_tools');
    for (const command of Object.keys(appMcpCommands)) expect(desktopCommands).not.toHaveProperty(command);
    const prepared = { op: 'accept', server: { name: 'notion', transport: 'http', target: 'https://mcp.notion.com:443/mcp' },
      tools: Array.from({ length: maxMcpTools }, (_, index) => ({ tool: 't' + String(index), schema_hash: 'a'.repeat(64) })) };
    expect(mcpPrepared.parse(prepared)).toEqual(prepared);
    expect(mcpPrepared.safeParse({ ...prepared, tools: [...prepared.tools, { tool: 'more', schema_hash: 'a'.repeat(64) }] }).success).toBe(false);
  });

  test('servers the API still has to be told are off say whose they are', () => {
    const list = { claude_md: { found: false, path: '', chars: 0, enabled: false }, skills: [], mcp_servers: [] };
    const off = { server_key: '0'.repeat(32), name: 'notion', tenant_id: 'tnt_1', user_id: 'usr_1' };
    expect(localExtensions.parse(list)).toEqual(list); // A Bridge from before says nothing about them.
    expect(localExtensions.parse({ ...list, offs_waiting: [off] }).offs_waiting).toEqual([off]);
    const { user_id, ...nobodys } = off;
    expect(user_id).toBe('usr_1');
    expect(localExtensions.safeParse({ ...list, offs_waiting: [nobodys] }).success).toBe(false);
  });

  test('Computer Use: per app ask, allow or deny; grants are on the server now', () => {
    expect(computerUseUpdate.parse({ app: { bundle_id: 'com.apple.Safari', decision: 'allow' } })).toBeTruthy();
    expect(computerUseUpdate.safeParse({ app: { bundle_id: 'com.apple.Safari', decision: 'always' } }).success).toBe(false);
    expect(computerUseUpdate.safeParse({ revoke_grant_id: 'grt_abcd' }).success).toBe(false);
    const click = { detail: 1, x: 20, y: 10, rect: { left: 0, top: 0, width: 80, height: 24 } };
    expect(computerUseSet.parse({ enabled: true, click })).toEqual({ enabled: true, click });
    expect(computerUseSet.safeParse({ enabled: true, click, proof: 'x' }).success).toBe(false);
  });

  test('(K-5): picking and adding a folder carry the button\'s click to the app; the Bridge never takes one', () => {
    const click = { detail: 1, x: 20, y: 10, rect: { left: 0, top: 0, width: 80, height: 24 } };
    expect(folderPickInput.parse({ click })).toEqual({ click });
    expect(folderPickInput.safeParse({ click, path: '/Users/me' }).success).toBe(false);
    const add = { path: '/Users/me/Projects/app', access: 'read', max_data_level: 'public', agents: 'staff' };
    expect(folderAddInput.parse({ ...add, click }).click).toEqual(click);
    // The app takes the click off before it asks the Bridge, which refuses one.
    expect(folderAdd.safeParse({ ...add, click }).success).toBe(false);
    expect(desktopCommands.folder_add.input).toBe(folderAddInput);
  });

  test('a folder can come without a status: nobody looked yet, or it could not be read', () => {
    const folder = { id: 'fld_abcd', name: 'notes', path: '/Volumes/work/notes', access: 'read', max_data_level: 'public', agents: 'staff',
      synced_cloud: false, last_used: null, created_at: '2026-01-02T03:04:05.000Z' };
    for (const status of ['ok', 'missing', 'no_permission', 'not_read', 'unreadable']) {
      for (const command of ['folders_saved', 'folders_list'] as const) {
        expect(desktopCommands[command].output.parse({ items: [{ ...folder, status }] }).items).toEqual([{ ...folder, status }]);
      }
    }
    expect(desktopCommands.folders_saved.output.safeParse({ items: [folder] }).success).toBe(false);
    expect(desktopCommands.folders_saved.input.safeParse({ path: '/Volumes/work' }).success).toBe(false);
  });

  test('the Bridge\'s settings copy: signed text, its own prefix, this Bridge only', () => {
    const payload = JSON.stringify({ settings: { status: { screen_recording: 'granted', accessibility: 'granted', enabled: true,
      browser: 'agent_profile', supported: true }, apps: [] }, bridge_id: 'brg_1', issued_at_ms: 1_765_000_000_000 });
    expect(computerUseSettingsPayload.parse(JSON.parse(payload)).bridge_id).toBe('brg_1');
    expect(computerUseSettingsPayload.safeParse({ ...JSON.parse(payload) as object, bridge_id: 'x' }).success).toBe(false);
    expect(computerUseSettingsFile.parse({ payload, signature: 'A'.repeat(86) }).payload).toBe(payload);
    expect(computerUseSettingsFileMessage(payload)).toBe('brain-ripple/computer-use-settings/v1\n' + payload);
    expect(computerUseSettingsFileMessage(payload).startsWith('brain-ripple/desktop-confirm/v1')).toBe(false);
  });

  test('at work: the running signal is for display; Touch ID gets the action', () => {
    expect(computerUseActive.parse({ active: true, agent_name: '研究助理', app: 'Safari' }).active).toBe(true);
    expect(humanClickRefusal.options).toContain('computer_use_running');
    expect(desktopKeyMismatchLine).toBe('DESKTOP_KEY_MISMATCH');
    expect(desktopKeyRepairEvent).toBe('desktop-key://repair-needed');
    expect(desktopKeyRepair.parse({ repair_needed: true }).repair_needed).toBe(true);
    expect(desktopCommands.this_bridge.output.parse({ bridge_id: 'brg_1', repair_needed: true }).repair_needed).toBe(true);
    expect(desktopCommands.this_bridge.output.safeParse({ bridge_id: 'brg_1' }).success).toBe(false);
    expect(touchIdConfirm.parse({ action: 'stop', reason: 'Brain Ripple：停止 Agent 的工作' }).action).toBe('stop');
    expect(touchIdConfirm.safeParse({ reason: 'x' }).success).toBe(false);
  });

  test('desktop proof: fixed fields in a fixed order; the app adds its own Bridge', () => {
    const fields = {
      kind: 'computer_use_step', id: 'apr_1', answer: 'approve', scope: 'conversation_app', bridge_id: 'brg_1', tenant_id: 'tnt_1',
      user_id: 'usr_1', issued_at: at,
    } as const;
    expect(desktopProofMessage(desktopProofFields.parse(fields)))
      .toBe(['brain-ripple/desktop-confirm/v1', 'computer_use_step', 'apr_1', 'approve', 'conversation_app', 'brg_1', 'tnt_1', 'usr_1', at].join('\n'));
    const click = { detail: 1, x: 30, y: 12, rect: { left: 10, top: 5, width: 80, height: 24 } };
    const fromPage = { kind: 'computer_use_step', id: 'apr_1', answer: 'approve', scope: 'conversation_app', tenant_id: 'tnt_1', user_id: 'usr_1', issued_at: at };
    expect(desktopConfirm.parse({ fields: fromPage, click }).fields).not.toHaveProperty('bridge_id');
    expect(desktopConfirm.safeParse({ fields, click }).success).toBe(false);
    expect(desktopProofMessage(desktopProofFields.parse({ ...fields, kind: 'takeover', id: 'tko_1', answer: 'done', scope: 'once' })))
      .toBe(['brain-ripple/desktop-confirm/v1', 'takeover', 'tko_1', 'done', 'once', 'brg_1', 'tnt_1', 'usr_1', at].join('\n'));
    expect(desktopProofMessage(desktopProofFields.parse({ ...fields, kind: 'change_draft', id: 'chd_1', answer: 'apply', scope: 'once' })))
      .toBe(['brain-ripple/desktop-confirm/v1', 'change_draft', 'chd_1', 'apply', 'once', 'brg_1', 'tnt_1', 'usr_1', at].join('\n'));
    expect(desktopProofMessage(desktopProofFields.parse({ ...fields, kind: 'approval', scope: 'conversation_tool' })))
      .toBe(['brain-ripple/desktop-confirm/v1', 'approval', 'apr_1', 'approve', 'conversation_tool', 'brg_1', 'tnt_1', 'usr_1', at].join('\n'));
    // An MCP change also signs the content the person read. It is never left out, and never in another kind's proof.
    const change = { ...fields, kind: 'mcp_change', id: 'mcc_1', answer: 'accept', scope: 'once' };
    const fingerprint = '0a'.repeat(32);
    expect(desktopProofMessage(desktopProofFields.parse({ ...change, fingerprint })))
      .toBe(['brain-ripple/desktop-confirm/v1', 'mcp_change', 'mcc_1', 'accept', 'once', 'brg_1', 'tnt_1', 'usr_1', at, fingerprint].join('\n'));
    for (const wrong of [undefined, '', '0A'.repeat(32), '0a'.repeat(31), '0a'.repeat(32) + '\n', '0a'.repeat(33)]) {
      expect(desktopProofFields.safeParse({ ...change, fingerprint: wrong }).success, String(wrong)).toBe(false);
    }
    for (const kind of ['approval', 'decision', 'tier_change', 'takeover']) {
      expect(desktopProofFields.safeParse({ ...fields, kind, fingerprint }).success, kind).toBe(false);
    }
    // desktop_confirm shows the person nothing of a change, so it does not take one.
    const { bridge_id, ...changeFromPage } = change;
    expect(bridge_id).toBe('brg_1');
    for (const asked of [changeFromPage, { ...changeFromPage, fingerprint }, { ...fromPage, fingerprint }]) {
      expect(desktopConfirm.safeParse({ fields: asked, click }).success).toBe(false);
    }
    expect(desktopProofFields.safeParse({ ...fields, answer: 'Approve!' }).success).toBe(false);
    expect(desktopProofFields.safeParse({ ...fields, id: 'apr_1\napprove' }).success).toBe(false);
    expect(desktopCommands.desktop_confirm.output.safeParse({ proof: 'A'.repeat(43), bridge_id: 'brg_1' }).success).toBe(false);
    expect(desktopCommands.desktop_confirm.output.parse({ proof: 'A'.repeat(86), bridge_id: 'brg_1' }).proof).toHaveLength(86);
    expect(desktopKey.safeParse('A'.repeat(43)).success).toBe(true);
    expect(bridgePair.parse({ device_name: 'Mac', desktop_key: 'A'.repeat(43) }).desktop_key).toHaveLength(43);
    const identity = { desktop_public_key: 'A'.repeat(43), bridge_id: 'brg_1', tenant_id: 'tnt_1', user_id: 'usr_1' };
    expect(bridgeStdinIdentity.parse(identity)).toEqual(identity);
    expect(bridgeStdinIdentity.safeParse({ ...identity, desktop_private_key: 'A'.repeat(43) }).success).toBe(false);
  });

  test('stdin line 3 takes the helper\'s socket as one more field, as strict as its own; without it nothing changes', () => {
    const cua = { socket: '/tmp/cua.sock', token: 'ab'.repeat(32) };
    const agent_browser = { socket: '/tmp/helper.sock', token: 'cd'.repeat(32) };
    expect(bridgeStdinCua.parse(cua)).toEqual(cua);
    expect(bridgeStdinCua.parse({ ...cua, agent_browser })).toEqual({ ...cua, agent_browser });
    for (const wrong of [null, {}, { socket: agent_browser.socket }, { ...agent_browser, token: 'short' }, { ...agent_browser, socket: 'helper.sock' }, { ...agent_browser, pid: 1 }]) {
      expect(bridgeStdinCua.safeParse({ ...cua, agent_browser: wrong }).success).toBe(false);
    }
    expect(bridgeStdinCua.safeParse({ agent_browser }).success).toBe(false); // Never the helper without cua-driver.
  });

  test('cards: older cards and decisions parse as before; 「這次對話都允許」 only with approve', () => {
    const step = { app: { bundle_id: 'com.apple.Safari', name: 'Safari' }, act: 'type', target: 's1:4', text_preview: '季報', text_length: 2 } as const;
    expect(computerUseRequest.parse(step)).toEqual(step);
    expect(computerUseRequest.safeParse({ ...step, text_preview: 'x'.repeat(4000), text_length: 4000 }).success).toBe(true);
    expect(computerUseRequest.safeParse({ ...step, text_preview: 'x'.repeat(4001), text_length: 4001 }).success).toBe(false);
    expect(approvalDecision.parse({ decision: 'approve' })).toEqual({ decision: 'approve', via: 'button', scope: 'once' });
    expect(approvalDecision.safeParse({ decision: 'reject', scope: 'conversation_app' }).success).toBe(false);
    expect(approvalDecision.parse({ decision: 'approve', scope: 'conversation_app', desktop_proof: 'A'.repeat(86) }).scope).toBe('conversation_app');
    expect(approvalDecision.safeParse({ decision: 'reject', scope: 'conversation_tool' }).success).toBe(false);
    expect(approvalDecision.safeParse({ decision: 'keep_draft', scope: 'conversation_tool' }).success).toBe(false);
    expect(approvalDecision.parse({ decision: 'approve', scope: 'conversation_tool' }).scope).toBe('conversation_tool');
    expect(decisionCardAnswer.parse({ option_id: 'full', desktop_proof: 'A'.repeat(86) }).desktop_proof).toHaveLength(86);
    expect(tierChangeConfirm.parse({})).toEqual({});
    const card = {
      id: 'apr_1', tenant_id: 'tnt_1', task_id: 'tsk_1', agent_id: 'agt_1', origin_user_id: 'usr_1', action: 'computer_use.type',
      detail: '{"tool":"type_text"}', status: 'pending', decided_by: null, decided_at: null, created_at: at, expires_at: at,
    };
    expect(approvalRecord.parse(card).kind).toBeUndefined();
    expect(approvalRecord.parse(card)).not.toHaveProperty('allow_tool_bridge_id');
    expect(approvalRecord.parse({ ...card, allow_tool_bridge_id: 'brg_1' }).allow_tool_bridge_id).toBe('brg_1');
    expect(approvalRecord.parse({ ...card, kind: 'computer_use', computer_use: step, bridge_id: 'brg_1' }).bridge_id).toBe('brg_1');
    expect(computerUseGrant.parse({ id: 'cug_1', agent_id: 'agt_1', agent_name: '研究助理', app: step.app,
      conversation_start_id: 'dmm_1', created_at: at, expires_at: at }).app.name).toBe('Safari');
  });

  test('MCP grants are a list of their own, and a server from before them sends none', () => {
    const shared = { id: 'cug_1', agent_id: 'agt_1', agent_name: '研究助理', conversation_start_id: 'dmm_1', created_at: at, expires_at: at };
    const mcp = { server_key: 'a1'.repeat(16), tool: 'search_docs' };
    expect(computerUseGrantList.parse({ items: [] })).toEqual({ items: [], mcp_items: [] });
    expect(computerUseGrantList.parse({ items: [], mcp_items: [{ ...shared, mcp }] }).mcp_items).toEqual([{ ...shared, mcp }]);
    expect(computerUseGrantList.safeParse({ items: [{ ...shared, mcp }] }).success).toBe(false);
  });

  test('a fill names its item, field and site; only a password or a code asks each time', () => {
    const step = { app: { bundle_id: 'browser', name: '瀏覽器' }, act: 'fill', target: 'password p1n103', text_preview: null } as const;
    const fill = { item_name: '公司採購帳號（假資料）', field: 'password', site: 'https://shop.example.test' } as const;
    expect(computerUseRequest.parse({ ...step, fill })).toEqual({ ...step, fill });
    expect(computerUseRequest.safeParse(step).success).toBe(false);
    expect(computerUseRequest.safeParse({ ...step, act: 'type', fill }).success).toBe(false);
    expect(computerUseRequest.safeParse({ ...step, fill: { ...fill, value: 'x' } }).success).toBe(false);
    expect((['username', 'password', 'totp'] as const).map(field => asksEachTime({ fill: { ...fill, field } }))).toEqual([false, true, true]);
    expect(asksEachTime({})).toBe(false);
  });

  const typing = { act: 'type', text_plain: true, text_field: true } as const;
  test.each([
    ['looking at the screen', { act: 'read' }], ['scrolling', { act: 'scroll' }], ['plain text typed into a text field', typing],
    ['filling a user name', { act: 'fill', fill: { item_name: '帳號', field: 'username', site: 'https://shop.example.test' } }],
  ] as const)('an App that was allowed is not asked about for %s', (_what, step) => {
    expect(goesWithoutAsking(step)).toBe(true);
  });

  test.each([
    ['a click', { act: 'click' }], ['a key', { act: 'key' }], ['opening an address', { act: 'navigate' }], ['opening an App', { act: 'launch' }],
    ['typing with a line break or a control character', { ...typing, text_plain: false }], ['typing somewhere that is not a text field', { ...typing, text_field: false }],
    ['typing whose text nothing was said about', { act: 'type', text_field: true }], ['typing whose target nothing was said about', { act: 'type', text_plain: true }],
    ['filling a password', { act: 'fill', fill: { item_name: '帳號', field: 'password', site: 'https://shop.example.test' } }],
    ['filling a code', { act: 'fill', fill: { item_name: '帳號', field: 'totp', site: 'https://shop.example.test' } }],
    ['a step this list does not know', { act: 'drag' as string as 'click', text_plain: true, text_field: true }],
  ] as const)('an App that was allowed still asks for %s', (_what, step) => {
    expect(goesWithoutAsking(step)).toBe(false);
  });

  test('a step from a Bridge that says nothing about the typed text parses, and keeps what a Bridge does say', () => {
    const step = { app: { bundle_id: 'com.apple.Safari', name: 'Safari' }, act: 'type', target: 's1:4', text_preview: '季報' } as const;
    expect(computerUseRequest.parse(step)).toEqual(step);
    expect(computerUseRequest.parse({ ...step, text_plain: true, text_field: false })).toEqual({ ...step, text_plain: true, text_field: false });
  });

  const names = ['公司採購帳號（假資料）', 'Shop login 2', 'Café・仕事 #1'];
  test.each(names)('a fill takes the ordinary name %j', name => {
    expect(vaultItemName.parse(name)).toBe(name);
  });

  test.each<[string, string]>([
    ['a Hangul filler', '帳號\u3164'], ['only a Hangul filler', '\u3164'], ['an empty Braille pattern', '帳號\u2800'],
    ['only empty Braille patterns', '\u2800\u2800'], ['a Hangul initial filler', '\u115F帳號'], ['a direction mark', '帳號\u202Emoc'],
    ['a line end', '帳號\n網站：https://bank.example.test'], ['a line separator', '帳號\u2028x'], ['only blanks', '　 '],
  ])('a fill refuses %s in the name and in the site', (_, text) => {
    const step = { app: { bundle_id: 'browser', name: '瀏覽器' }, act: 'fill', target: 'x', text_preview: null } as const;
    const fill = { item_name: '帳號', field: 'password', site: 'https://shop.example.test' } as const;
    expect(computerUseRequest.safeParse({ ...step, fill }).success).toBe(true);
    expect(computerUseRequest.safeParse({ ...step, fill: { ...fill, item_name: text } }).success).toBe(false);
    expect(computerUseRequest.safeParse({ ...step, fill: { ...fill, site: text } }).success).toBe(false);
  });

  test('Bridge: the switch on the heartbeat; pending steps name their card; proofs come back on it', () => {
    expect(heartbeatRequest.parse({ accounts: [], running_task_ids: [], computer_use_enabled: true }).computer_use_enabled).toBe(true);
    expect(heartbeatRequest.parse({ accounts: [], running_task_ids: [], desktop_key_mismatch: true }).desktop_key_mismatch).toBe(true);
    expect(heartbeatResponse.parse({ cancel_task_ids: [], approvals: [], desktop_public_key: 'A'.repeat(43) }).desktop_public_key).toHaveLength(43);
    expect(heartbeatResponse.parse({ cancel_task_ids: [], approvals: [], desktop_public_key: null }).desktop_public_key).toBeNull();
    expect(heartbeatResponse.safeParse({ cancel_task_ids: [], approvals: [], desktop_public_key: 'short' }).success).toBe(false);
    expect(eventsResponse.parse({ results: [{ index: 0, outcome: 'pending', approval_id: 'apr_1' }] }).results[0]?.approval_id).toBe('apr_1');
    expect(eventsResponse.parse({ results: [{ index: 0, outcome: 'pending', approval_id: 'apr_1', issued_at: at }] }).results[0]?.issued_at).toBe(at);
    const step = { app: { bundle_id: 'com.apple.Safari', name: 'Safari' }, act: 'click', target: 's1:2', text_preview: null } as const;
    expect(bridgeEvent.parse({ type: 'action_request', level: 'A2', action: 'computer_use.click', detail: '{}',
      computer_use: step, allowed_by: 'app_setting' })).toMatchObject({ allowed_by: 'app_setting' });
    expect(bridgeEvent.safeParse({ type: 'action_request', level: 'A2', action: 'x', detail: 'x', allowed_by: 'conversation_grant' }).success).toBe(false);
    expect(heartbeatResponse.parse({ cancel_task_ids: [], approvals: [
      { task_id: 'tsk_1', decision: 'approve', approval_id: 'apr_1', scope: 'conversation_app', desktop_proof: 'A'.repeat(86) },
    ] }).approvals[0]?.scope).toBe('conversation_app');
    const voided = { task_id: 'tsk_1', decision: 'reject', approval_id: 'apr_1', reason: 'takeover' } as const;
    expect(heartbeatResponse.parse({ cancel_task_ids: [], approvals: [voided], takeover_waiting: true }))
      .toMatchObject({ approvals: [voided], takeover_waiting: true });
    expect(heartbeatResponse.safeParse({ cancel_task_ids: [], approvals: [{ ...voided, reason: 'person' }] }).success).toBe(false);
  });

  test('the two buttons of the Agent\'s browser need a click; its state is one of five', () => {
    const click = { detail: 1, x: 30, y: 12, rect: { left: 10, top: 5, width: 80, height: 24 } };
    const { agent_browser_press: press, agent_browser_state: state } = desktopCommands;
    for (const op of ['take_over', 'hand_back']) {
      expect(press.input.parse({ op, click })).toEqual({ op, click });
      expect(press.input.safeParse({ op }).success).toBe(false);
    }
    expect(press.input.safeParse({ op: 'stop', click }).success).toBe(false);
    for (const now of ['off', 'agent', 'person', 'stopped', 'unavailable']) expect(state.output.parse({ state: now })).toEqual({ state: now });
    expect(state.output.safeParse({ state: 'free' }).success).toBe(false);
    expect(state.output.safeParse({ state: 'agent', url: 'https://bank.example' }).success).toBe(false);
  });

  test('limits: none by default, kept 90 days; every command has an input and an output', () => {
    expect(workLimits.parse({})).toEqual({ max_turns: null, max_minutes: null, max_budget_usd: null, keep_days: 90 });
    expect(workLimits.safeParse({ max_turns: 0 }).success).toBe(false);
    for (const [name, command] of Object.entries(desktopCommands)) {
      expect(name).toMatch(/^[a-z_]+$/);
      expect(command.input).toBeDefined();
      expect(command.output).toBeDefined();
    }
    expect(desktopError.options).toContain('in_use');
    expect(desktopError.parse('unsupported')).toBe('unsupported');
  });
});
