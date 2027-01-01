import { generateKeyPairSync, sign } from 'node:crypto';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { computerUseSettingsFileMessage } from '@brain-ripple/contracts/desktop';
import type { BridgeStdinIdentity } from '@brain-ripple/contracts/desktop';
import { approvalDetailMax } from '@brain-ripple/contracts/text';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claudeOptions, computerUseDone, computerUseFor, permissionGate, stepNotShownText, takenOverText } from '../src/claude.ts';
import type { ComputerUseRun } from '../src/claude.ts';
import { cuaProxyServer, type CuaTools } from '../src/cua-socket.ts';
import {
  agentBrowserProfile, appDecision, blockedUrl, brainRippleBundleId, ComputerUseHost, computerUseLine, computerUseOffered,
  cuaStep, forgetBefore, newCuaState, notTextReason, readComputerUseSettings, recordCuaResult,
} from '../src/computer-use.ts';
import type { ComputerUseSettings, CuaContext, MacApp } from '../src/computer-use.ts';
import type { LocalEngine } from '../src/engine.ts';

type Task = Parameters<LocalEngine['run']>[0]['task'];
const task = (extra: Partial<Task> = {}): Task => ({
  task_id: 'tsk_1', agent: { name: '研究助理', system_prompt: '你是研究助理。', model: { engine: 'claude', model: '' } },
  prompt: '查季報', context: [], action_level: 'A2', data_level: 'internal', allowed_accounts: ['personal'], ...extra,
});
const settings = (apps: ComputerUseSettings['apps'] = [], status: Partial<ComputerUseSettings['status']> = {}): ComputerUseSettings => ({
  status: { screen_recording: 'granted', accessibility: 'granted', enabled: true, browser: 'agent_profile', supported: true, ...status }, apps,
});
const apps: Record<number, MacApp> = {
  11: { bundle_id: 'com.apple.Safari', name: 'Safari' },
  12: { bundle_id: 'com.apple.mail', name: '郵件' },
  13: { bundle_id: brainRippleBundleId, name: 'Brain Ripple' },
  14: { bundle_id: 'com.1password.1password', name: '1Password' },
  15: { bundle_id: 'com.apple.TextEdit', name: '文字編輯' },
};
const appAt = (pid: number) => {
  const found = apps[pid];
  if (!found) throw new Error('no app ' + String(pid));
  return found;
};
const installed: Record<string, MacApp> = {
  'com.apple.TextEdit': { bundle_id: 'com.apple.TextEdit', name: '文字編輯' },
  TextEdit: { bundle_id: 'com.apple.TextEdit', name: '文字編輯' },
  [brainRippleBundleId]: { bundle_id: brainRippleBundleId, name: 'Brain Ripple' },
};
const context = (list: ComputerUseSettings['apps'] = [], status: Partial<ComputerUseSettings['status']> = {}): CuaContext => ({
  settings: settings(list, status), blockedHosts: ['brain.example.test', 'localhost'], state: newCuaState(),
  appOf: (pid: number) => Promise.resolve(apps[pid]),
  installed: (_by, value) => Promise.resolve(installed[value]),
});
const app = (bundle_id: string, decision: 'ask' | 'allow' | 'deny', fixed: 'brain_ripple' | 'passwords' | 'admin_blocked' | null = null) =>
  ({ bundle_id, name: bundle_id, decision, fixed });

function desktopKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const identity: BridgeStdinIdentity = {
    desktop_public_key: publicKey.export({ format: 'jwk' }).x ?? '', bridge_id: 'brg_mac', tenant_id: 'tnt_1', user_id: 'usr_me',
  };
  return { identity, sign: (message: string) => sign(null, Buffer.from(message), privateKey).toString('base64url') };
}
const keys = desktopKeys();
function signedSettings(value: ComputerUseSettings, extra: { bridge_id?: string; issued_at_ms?: number } = {}) {
  const payload = JSON.stringify({ settings: value, bridge_id: extra.bridge_id ?? keys.identity.bridge_id, issued_at_ms: extra.issued_at_ms ?? Date.now() });
  return { payload, signature: keys.sign(computerUseSettingsFileMessage(payload)) };
}
async function writeSigned(file: string, signed: { payload: string; signature: string }, mode = 0o600) {
  await writeFile(file, JSON.stringify(signed));
  await chmod(file, mode);
}

const fakeTools = { listTools: () => Promise.resolve({ tools: [] }), callTool: () => Promise.resolve({ content: [] }) } as unknown as CuaTools;

let dir = '';
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'bridge-cu-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe('cua-driver', () => {
  it('is offered only on a local task with the switch on and both permissions (K-2)', async () => {
    expect(computerUseOffered(true, settings())).toBe(true);
    expect(computerUseOffered(undefined, settings())).toBe(false);
    expect(computerUseOffered(true, settings([], { enabled: false }))).toBe(false);
    expect(computerUseOffered(true, settings([], { accessibility: 'needs_restart' }))).toBe(false);
    const file = join(dir, 'cu.json');
    await writeSigned(file, signedSettings(settings()));
    const host = new ComputerUseHost();
    const setup = { cua: () => Promise.resolve(fakeTools), settingsFile: file, blockedHosts: [], report: () => undefined, host, identity: keys.identity };
    expect(await computerUseFor(true, setup)).toBeUndefined();
    host.acknowledged = true;
    expect(await computerUseFor(true, setup)).toBeUndefined(); // the registered desktop key is not known to match yet
    host.desktopKeyMatches = true;
    expect((await computerUseFor(true, setup))?.server()).toMatchObject({ type: 'sdk', name: 'computer_use' });
    host.desktopKeyMatches = false;
    expect(await computerUseFor(true, setup)).toBeUndefined();
    host.desktopKeyMatches = true;
    expect(await computerUseFor(false, setup)).toBeUndefined();
    expect(await computerUseFor(true, { ...setup, cua: undefined })).toBeUndefined();
    expect(await computerUseFor(true, { ...setup, cua: () => Promise.resolve(undefined) })).toBeUndefined();
    expect(await computerUseFor(true, { ...setup, settingsFile: join(dir, 'missing.json') })).toBeUndefined();
    expect(await computerUseFor(true, { ...setup, identity: undefined })).toBeUndefined();
  });
});

describe('the registered desktop key', () => {
  it('a mismatch turns Computer Use off and tells the desktop app once each time it begins, without the key', () => {
    const host = new ComputerUseHost();
    const lines: string[] = [];
    const write = (line: string) => { lines.push(line); };
    host.desktopKeyHeard(false, write);
    host.desktopKeyHeard(false, write);
    expect(lines).toEqual(['DESKTOP_KEY_MISMATCH\n']);
    expect(host.desktopKeyMatches).toBe(false);
    host.desktopKeyHeard(true, write);
    expect(host.desktopKeyMatches).toBe(true);
    host.desktopKeyHeard(false, write);
    expect(lines).toEqual(['DESKTOP_KEY_MISMATCH\n', 'DESKTOP_KEY_MISMATCH\n']);
    const fresh = new ComputerUseHost();
    fresh.desktopKeyHeard(true, write);
    expect(lines).toHaveLength(2);
  });
});

describe('the signed settings file', () => {
  const now = Date.now(); // the copies below are signed now unless a test says otherwise
  const seen = () => ({ settingsNewestMs: 0 });
  const readAt = async (file: string, signed: { payload: string; signature: string }, extra: { mode?: number; at?: number } = {}) => {
    await writeSigned(file, signed, extra.mode);
    return readComputerUseSettings(file, keys.identity, seen(), extra.at ?? now);
  };

  it('the app\'s own copy, signed for this Bridge in the last 120 s, counts', async () => {
    expect(await readAt(join(dir, 'ok.json'), signedSettings(settings(), { issued_at_ms: now - 119_000 }))).toEqual(settings());
  });

  it('every app set to 「允許」 by another program: off', async () => {
    const signed = signedSettings(settings([app('com.apple.mail', 'ask')]));
    const tampered = { ...signed, payload: signed.payload.replace('"ask"', '"allow"') };
    expect(tampered.payload).not.toBe(signed.payload);
    expect(await readAt(join(dir, 'untouched.json'), signed)).toBeDefined();
    expect(await readAt(join(dir, 'tampered.json'), tampered)).toBeUndefined();
  });

  it('another Mac\'s Bridge: off', async () => {
    expect(await readAt(join(dir, 'other.json'), signedSettings(settings(), { bridge_id: 'brg_other' }))).toBeUndefined();
  });

  it('older than 120 s, or more than 5 s in the future: off', async () => {
    expect(await readAt(join(dir, 'old.json'), signedSettings(settings(), { issued_at_ms: now - 121_000 }))).toBeUndefined();
    expect(await readAt(join(dir, 'future.json'), signedSettings(settings(), { issued_at_ms: now + 6_000 }))).toBeUndefined();
  });

  it('no signature, another key, or the old unsigned format: off', async () => {
    const signed = signedSettings(settings());
    expect(await readAt(join(dir, 'nosig.json'), { payload: signed.payload, signature: '' })).toBeUndefined();
    expect(await readAt(join(dir, 'otherkey.json'), { ...signed, signature: desktopKeys().sign(computerUseSettingsFileMessage(signed.payload)) })).toBeUndefined();
    const plain = join(dir, 'plain.json');
    await writeFile(plain, JSON.stringify(settings()), { mode: 0o600 });
    expect(await readComputerUseSettings(plain, keys.identity, seen(), now)).toBeUndefined();
  });

  it('a symlink, or a file others can read or write: off', async () => {
    const target = join(dir, 'target.json');
    await writeSigned(target, signedSettings(settings()));
    expect(await readComputerUseSettings(target, keys.identity, seen(), now)).toBeDefined();
    const link = join(dir, 'link.json');
    await symlink(target, link);
    expect(await readComputerUseSettings(link, keys.identity, seen(), now)).toBeUndefined();
    expect(await readAt(join(dir, 'shared.json'), signedSettings(settings()), { mode: 0o644 })).toBeUndefined();
  });

  it('an older copy put back after a newer one: off (no rollback)', async () => {
    const file = join(dir, 'rollback.json');
    const state = seen();
    const older = signedSettings(settings([app('com.apple.mail', 'allow')]), { issued_at_ms: now - 60_000 });
    await writeSigned(file, signedSettings(settings([app('com.apple.mail', 'deny')]), { issued_at_ms: now - 10_000 }));
    expect(await readComputerUseSettings(file, keys.identity, state, now)).toBeDefined();
    await writeSigned(file, older);
    expect(await readComputerUseSettings(file, keys.identity, state, now)).toBeUndefined();
  });
});

const read = (cx: CuaContext, pid: number, snapshot = 's0000002a') =>
  { recordCuaResult('get_window_state', { pid, window_id: 1 }, { content: [{ type: 'text', text: JSON.stringify({ snapshot_id: snapshot, pid }) }] }, cx.state); };
const bind = (cx: CuaContext, url: string, pid = 11) =>
  { recordCuaResult('get_browser_state', { pid, window_id: 2 }, { structuredContent: { target_id: 'bt_1', tabs: [{ tab_id: 'tab_1', url }] } }, cx.state); };
const tab = { target_id: 'bt_1', tab_id: 'tab_1' };

/** A read of a window with its elements, as get_window_state answers for tree_format 'both'. */
const readElements = (cx: CuaContext, elements: object[], pid = 15, snapshot = 's0000002a') =>
  { recordCuaResult('get_window_state', { pid, window_id: 1, tree_format: 'both' }, { structuredContent: { snapshot_id: snapshot, pid, elements } }, cx.state); };
const typedInto = async (cx: CuaContext, input: object, typed = '季報', tool = 'type_text') => {
  const step = await cuaStep(tool, { ...input, text: typed }, cx);
  if (step.kind !== 'step') throw new Error('refused: ' + JSON.stringify(step));
  return [step.request.text_plain, step.request.text_field];
};
const field = { element_token: 's0000002a:3' };
const fieldRead = { element_token: 's0000002a:3', role: 'AXTextField' };

describe('what the Bridge says about typed text', () => {
  it.each(['AXTextField', 'AXTextArea'])('plain text into an element that macOS calls %s', async role => {
    const cx = context();
    readElements(cx, [{ element_token: 's0000002a:3', role }]);
    expect(await typedInto(cx, field)).toEqual([true, true]);
  });

  it.each([
    ['a line feed', '\n'], ['a carriage return', '\r'], ['a tab', '\t'], ['an escape', '\u001b'], ['a next line character', '\u0085'],
    ['a line separator', '\u2028'], ['a paragraph separator', '\u2029'],
  ])('%s after the part that the card shows is found', async (_name, character) => {
    const cx = context();
    readElements(cx, [fieldRead]);
    expect(await typedInto(cx, field, '季'.repeat(approvalDetailMax) + character + '報')).toEqual([false, true]);
    expect(await typedInto(cx, field, '季'.repeat(approvalDetailMax + 1) + '報')).toEqual([true, true]);
  });

  it('an element of another kind is not a text field, though its words say so', async () => {
    const cx = context();
    readElements(cx, [{ element_token: 's0000002a:3', role: 'AXButton', title: 'AXTextField' }, { element_token: 's0000002a:4', role: 'AXTextField' }]);
    expect(await typedInto(cx, field)).toEqual([true, false]);
    expect(await typedInto(cx, { element_token: 's0000002a:4' })).toEqual([true, true]);
  });

  it('a password field of an app is not said to be a text field, and the field beside it is', async () => {
    const cx = context();
    readElements(cx, [{ ...fieldRead, subrole: 'AXSecureTextField' }, { element_token: 's0000002a:4', role: 'AXTextField', subrole: 'AXSearchField' }]);
    expect(await typedInto(cx, field)).toEqual([true, false]);
    expect(await typedInto(cx, { element_token: 's0000002a:4' })).toEqual([true, true]);
  });

  it('an element of a read without the elements list is not known to be a text field', async () => {
    const cx = context();
    read(cx, 15);
    expect(await typedInto(cx, field)).toEqual([true, false]);
  });

  it('the text fields of one read say nothing about the elements of another', async () => {
    const cx = context();
    read(cx, 15);
    readElements(cx, [fieldRead], 15, 's0000003b');
    expect(await typedInto(cx, field)).toEqual([true, false]);
  });

  it('no element named, or a point on the screen: not known to be a text field', async () => {
    const cx = context();
    readElements(cx, [fieldRead]);
    expect(await typedInto(cx, { pid: 15 })).toEqual([true, false]);
    expect(await typedInto(cx, { ...field, x: 3, y: 4 })).toEqual([true, false]);
  });

  it('a value that is set is looked at in the same way as typed text', async () => {
    const cx = context();
    readElements(cx, [fieldRead]);
    for (const [value, plain] of [['季報', true], ['季\n報', false]] as const) {
      expect(await cuaStep('set_value', { ...field, value }, cx)).toMatchObject({ kind: 'step', request: { act: 'type', text_plain: plain, text_field: true } });
    }
  });

  it('after a person used the screen, the text fields read before are not known any more', () => {
    const cx = context();
    readElements(cx, [fieldRead]);
    expect([...cx.state.textFields]).toEqual(['s0000002a:3']);
    forgetBefore(cx.state, 1);
    expect([...cx.state.textFields]).toEqual([]);
  });

  it('typing into a web page with the browser tools of cua-driver is never said to be into a text field', async () => {
    const cx = context();
    bind(cx, 'https://example.com/');
    expect(await typedInto(cx, { ...tab, ref: 'p1:2' }, '季報', 'browser_type')).toEqual([true, false]);
  });

  it('nothing is said of the kind for a step that types nothing', async () => {
    const cx = context();
    readElements(cx, [fieldRead]);
    const step = await cuaStep('click', field, cx);
    expect(step.kind === 'step' && Object.keys(step.request)).toEqual(['app', 'act', 'target', 'text_preview']);
  });
});

describe('steps', () => {
  it('Brain Ripple, password apps, denied and admin-blocked apps are refused; allow and ask decide the card', () => {
    const list = [app('com.apple.mail', 'deny'), app('com.apple.Safari', 'allow'), app('com.apple.TextEdit', 'ask', 'admin_blocked')];
    expect(appDecision(settings(list), appAt(13))).toBe('refused');
    expect(appDecision(settings([app(brainRippleBundleId, 'allow')]), appAt(13))).toBe('refused');
    // our own vault helper, whatever the settings file says.
    const vault = 'com.belltech.brainripple.vault';
    expect(appDecision(settings([app(vault, 'allow')]), { bundle_id: vault, name: 'Brain Ripple' })).toBe('refused');
    expect(appDecision(settings(list), appAt(14))).toBe('refused');
    expect(appDecision(settings(list), appAt(12))).toBe('refused');
    expect(appDecision(settings(list), appAt(15))).toBe('refused');
    expect(appDecision(settings(list), appAt(11))).toBe('allow');
    expect(appDecision(settings(), { bundle_id: 'com.example.new', name: '新 App' })).toBe('ask');
    expect(appDecision(settings([app('browser', 'allow')]), { bundle_id: 'com.google.Chrome', name: 'Chrome' })).toBe('allow');
  });

  it('refuses unknown tools, scripts, the clipboard, file uploads and the whole desktop', async () => {
    for (const tool of ['run_script', 'run_steps', 'page', 'replay_trajectory', 'clipboard_read', 'clipboard_write', 'get_desktop_state',
      'browser_set_input_files', 'browser_download', 'kill_app', 'drag', 'made_up']) {
      expect((await cuaStep(tool, { pid: 15 }, context())).kind).toBe('refused');
    }
    expect((await cuaStep('click', { x: 1, y: 1 }, context())).kind).toBe('refused'); // no window named
    expect((await cuaStep('click', { pid: 13, x: 1, y: 1 }, context())).kind).toBe('refused');
    expect((await cuaStep('get_window_state', { pid: 14, window_id: 1 }, context())).kind).toBe('refused');
    expect((await cuaStep('list_windows', {}, context())).kind).toBe('free');
  });

  it('only the listed fields: no file writes, desktop scope, other targets, foreground or permission prompts', async () => {
    const refusedWith = async (tool: string, input: Record<string, unknown>) => (await cuaStep(tool, input, context())).kind === 'refused';
    expect(await refusedWith('get_window_state', { pid: 15, window_id: 1, screenshot_out_file: '/tmp/x.png' })).toBe(true);
    expect(await refusedWith('click', { pid: 15, window_id: 1, x: 1, y: 1, debug_image_out: '/tmp/x.png' })).toBe(true);
    expect(await refusedWith('click', { scope: 'desktop', x: 1, y: 1 })).toBe(true);
    expect(await refusedWith('click', { pid: 15, x: 1, y: 1, target: { kind: 'window', pid: 13, window_id: 9 } })).toBe(true);
    expect(await refusedWith('type_text', { pid: 15, text: 'x', delivery_mode: 'foreground' })).toBe(true);
    expect(await refusedWith('check_permissions', { prompt: true })).toBe(true);
    expect(await refusedWith('launch_app', { bundle_id: 'com.apple.TextEdit', urls: ['/etc/passwd'] })).toBe(true);
    expect(await refusedWith('launch_app', { bundle_id: 'com.apple.TextEdit', additional_arguments: ['--x'] })).toBe(true);
    expect(await refusedWith('launch_app', { bundle_id: 'com.apple.TextEdit', webkit_inspector_port: 9222 })).toBe(true);
    expect(await refusedWith('launch_app', { name: '/Applications/Evil.app' })).toBe(true);
    expect(await refusedWith('launch_app', { bundle_id: brainRippleBundleId })).toBe(true);
    expect((await cuaStep('type_text', { pid: 15, text: 'x', delivery_mode: 'background' }, context())).kind).toBe('step');
  });

  it('launch names the app as macOS does, never as the agent wrote it', async () => {
    expect(await cuaStep('launch_app', { name: 'TextEdit', creates_new_application_instance: true }, context())).toMatchObject({
      kind: 'step', request: { act: 'launch', app: { bundle_id: 'com.apple.TextEdit', name: '文字編輯' }, target: 'com.apple.TextEdit' },
    });
    expect((await cuaStep('launch_app', { name: 'NoSuchApp' }, context())).kind).toBe('refused');
  });

  it('an element token acts only in the window whose read made it', async () => {
    const cx = context();
    expect((await cuaStep('click', { element_token: 's0000002a:3' }, cx)).kind).toBe('refused'); // not read yet
    read(cx, 15);
    expect(await cuaStep('click', { element_token: 's0000002a:3' }, cx)).toMatchObject({ kind: 'step', request: { app: { name: '文字編輯' } } });
    expect((await cuaStep('click', { element_token: 's0000002a:3', pid: 12 }, cx)).kind).toBe('refused');
    read(cx, 13, 's0000003b'); // a read of Brain Ripple's window: its tokens stay refused
    expect((await cuaStep('click', { element_token: 's0000003b:1' }, cx)).kind).toBe('refused');
  });

  it('typed text: whole on the card with its length, never in the detail; text naming a blocked host is refused', async () => {
    const typed = '季'.repeat(100);
    const step = await cuaStep('type_text', { pid: 15, text: typed }, context([app('com.apple.TextEdit', 'allow')]));
    expect(step).toMatchObject({ kind: 'step', allowed_by: 'app_setting',
      request: { act: 'type', text_preview: typed, text_length: 100 } });
    expect(step.kind === 'step' && step.detail).not.toContain('季');
    // Longer than a card holds: a key that the cut splits loses its start too (cutForSending), as the API masks only whole keys.
    const keyed = await cuaStep('type_text', { pid: 15, text: '季'.repeat(3_960) + ' ghp_' + 'A'.repeat(36) },
      context([app('com.apple.TextEdit', 'allow')]));
    expect(keyed).toMatchObject({ kind: 'step', request: { text_preview: '季'.repeat(3_960) + ' …', text_length: 4_001 } });
    expect(step.kind === 'step' && JSON.parse(step.detail)).toMatchObject({ tool: 'type_text', text_length: 100 });
    for (const text of ['open https://BRAIN.example.test/#/x', 'http://localhost:5173', 'see 127.0.0.1']) {
      expect((await cuaStep('type_text', { pid: 15, text }, context())).kind).toBe('refused');
    }
  });

  const longest = '季'.repeat(3_999) + '尾';
  it('type_text sends 4,000 characters whole', async () => {
    expect(await cuaStep('type_text', { pid: 15, text: longest }, context()))
      .toMatchObject({ kind: 'step', request: { act: 'type', text_preview: longest, text_length: 4_000 } });
  });

  it('set_value sends 4,000 characters whole', async () => {
    const cx = context();
    read(cx, 15);
    expect(await cuaStep('set_value', { pid: 15, window_id: 1, element_token: 's0000002a:5', value: longest }, cx))
      .toMatchObject({ kind: 'step', request: { act: 'type', text_preview: longest, text_length: 4_000 } });
  });

  it('browser_type sends 4,000 characters whole', async () => {
    const cx = context();
    bind(cx, 'https://example.com/form');
    expect(await cuaStep('browser_type', { ...tab, ref: 'p1:2', text: longest }, cx))
      .toMatchObject({ kind: 'step', request: { act: 'type', text_preview: longest, text_length: 4_000 } });
  });

  it('a text to type with U+0000 in it is refused', async () => {
    expect(await cuaStep('type_text', { pid: 15, text: '前\0後' }, context())).toEqual({ kind: 'refused', reason: notTextReason });
  });

  it('a text to type with half of a character in it is refused', async () => {
    for (const text of ['前\uD83D後', '前\uDE00後']) {
      expect(await cuaStep('type_text', { pid: 15, text }, context())).toEqual({ kind: 'refused', reason: notTextReason });
    }
  });

  it('a whole emoji is typed; a longer text cut inside one is sent without half of it', async () => {
    expect(await cuaStep('type_text', { pid: 15, text: '好😀' }, context())).toMatchObject({ kind: 'step', request: { text_preview: '好😀', text_length: 3 } });
    // The 4,000th unit is the first half of the emoji.
    expect(await cuaStep('type_text', { pid: 15, text: '季'.repeat(3_999) + '😀尾' }, context()))
      .toMatchObject({ kind: 'step', request: { text_preview: '季'.repeat(3_999) + '…', text_length: 4_002 } });
  });
});

describe('browser', () => {
  it('addresses Computer Use may not open', () => {
    const hosts = ['brain.example.test'];
    for (const url of [
      'https://brain.example.test/#/agent-dm/x', 'https://app.brain.example.test/', 'https://brain.example.test./', 'HTTPS://BRAIN.EXAMPLE.TEST',
      'http://localhost:5173/', 'http://LOCALHOST./', 'http://x.localhost/', 'http://127.0.0.1/', 'http://127.1/', 'http://2130706433/',
      'http://0x7f.1/', 'http://0.0.0.0/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::]/',
      'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'chrome://settings', 'not a url',
    ]) expect(blockedUrl(url, hosts), url).toBe(true);
    for (const url of ['https://example.com/report', 'about:blank', 'https://brain.example.test.evil.com/', 'https://notbrain.example.test.com/']) {
      expect(blockedUrl(url, hosts), url).toBe(false);
    }
  });

  it('native tools never act in a browser; browser steps need the tab read first and again after each change', async () => {
    const cx = context();
    expect((await cuaStep('click', { pid: 11, x: 1, y: 1 }, cx)).kind).toBe('refused');
    expect((await cuaStep('get_window_state', { pid: 11, window_id: 2 }, cx)).kind).toBe('refused');
    expect((await cuaStep('browser_click', { ...tab, ref: 'p1:2' }, cx)).kind).toBe('refused'); // never bound
    expect(await cuaStep('get_browser_state', { pid: 11, window_id: 2 }, cx)).toMatchObject({ kind: 'step', request: { act: 'read', app: { name: 'Safari' } } });
    expect((await cuaStep('get_browser_state', { pid: 15, window_id: 1 }, cx)).kind).toBe('refused'); // not a browser
    bind(cx, 'https://example.com/report');
    expect(await cuaStep('browser_click', { ...tab, ref: 'p1:2' }, cx)).toMatchObject({ kind: 'step', request: { act: 'click', target: 'p1:2' } });
    expect((await cuaStep('browser_click', { ...tab, ref: 'p1:3' }, cx)).kind).toBe('refused'); // the click may have navigated
    recordCuaResult('get_browser_state', tab, { structuredContent: { url: 'https://brain.example.test/#/agents' } }, cx.state);
    expect((await cuaStep('browser_type', { ...tab, ref: 'p2:1', text: '核准' }, cx)).kind).toBe('refused');
    expect((await cuaStep('get_browser_state', tab, cx)).kind).toBe('step'); // reading it again is fine
    recordCuaResult('get_browser_state', tab, { content: [{ type: 'text', text: JSON.stringify({ tab_id: 'tab_1', url: 'https://example.com/' }) }] }, cx.state);
    expect((await cuaStep('browser_type', { ...tab, ref: 'p3:1', text: 'q4' }, cx)).kind).toBe('step');
  });

  it('navigate: only allowed addresses, and the next step reads the tab again', async () => {
    const cx = context();
    bind(cx, 'about:blank');
    for (const url of ['https://brain.example.test/', 'http://127.1:4310/api', 'file:///Users/me']) {
      expect((await cuaStep('browser_navigate', { ...tab, url }, cx)).kind).toBe('refused');
    }
    expect(await cuaStep('browser_navigate', { ...tab, url: 'https://example.com/report' }, cx))
      .toMatchObject({ kind: 'step', request: { act: 'navigate', target: 'https://example.com/report', text_preview: null } });
    expect((await cuaStep('browser_click', { ...tab, ref: 'p1:1' }, cx)).kind).toBe('refused');
  });

  it('browser_prepare opens only the Agent\'s own profile, and only with the agent_profile setting', async () => {
    const own = { allow_launch: true, profile: { mode: 'isolated_named', name: agentBrowserProfile } };
    expect(await cuaStep('browser_prepare', own, context())).toMatchObject({
      kind: 'step', request: { act: 'launch', app: { bundle_id: 'browser' }, target: agentBrowserProfile },
    });
    expect((await cuaStep('browser_prepare', own, context([], { browser: 'my_browser' }))).kind).toBe('refused');
    for (const input of [
      { allow_launch: true, profile: { mode: 'isolated_new' } },
      { allow_launch: true, profile: { mode: 'isolated_named', name: 'other' } },
      { pid: 11, window_id: 2, strategy: { kind: 'existing_profile' } },
      { ...own, pid: 11 },
      { profile: own.profile },
    ]) expect((await cuaStep('browser_prepare', input, context())).kind).toBe('refused');
  });
});

describe('gate', () => {
  const options = (id: string) => ({ signal: new AbortController().signal, toolUseID: id }) as unknown as Parameters<ReturnType<typeof permissionGate>>[2];
  const post = (cu: ComputerUseRun, id: string, failed = false) => computerUseDone(cu)({
    hook_event_name: failed ? 'PostToolUseFailure' : 'PostToolUse', tool_name: 'mcp__computer_use__click', tool_input: {}, tool_response: {},
    tool_use_id: id, error: 'x',
  } as unknown as Parameters<ReturnType<typeof computerUseDone>>[0], id, { signal: new AbortController().signal });
  const readyHost = () => Object.assign(new ComputerUseHost(), { acknowledged: true, desktopKeyMatches: true });
  function run(approve: boolean, local = true, host = readyHost(), taskId = 'tsk_1') {
    const order: string[] = [];
    const actions: BridgeEvent[] = [];
    const cu: ComputerUseRun = {
      ...context(), server: () => cuaProxyServer(fakeTools), host, report: line => { order.push(line.trim()); }, reread: () => Promise.resolve(current.settings),
    };
    const current: { settings: ComputerUseSettings | undefined } = { settings: settings() };
    const input = {
      model: '', cwd: dir, task: task({ task_id: taskId, ...(local && { local: true }) }), computerUse: cu,
      tools: {
        signal: new AbortController().signal,
        emit: () => Promise.resolve({ results: [] }),
        requestAction: (event: BridgeEvent) => { actions.push(event); order.push('asked'); return Promise.resolve(approve); },
      },
    };
    return { gate: permissionGate(input), input, order, actions, cu, current };
  }
  const inactive = computerUseLine(false, null, null).trim();

  it('asks the service for every step and says 「running」 only after it is allowed (so its card can be approved)', async () => {
    const yes = run(true);
    expect((await yes.gate('mcp__computer_use__click', { pid: 15, x: 3, y: 4 }, options('tu_1')))?.behavior).toBe('allow');
    expect(yes.actions).toEqual([expect.objectContaining({
      type: 'action_request', level: 'A3', action: 'computer_use.click',
      computer_use: { app: { bundle_id: 'com.apple.TextEdit', name: '文字編輯' }, act: 'click', target: '(3, 4)', text_preview: null },
    })]);
    expect(yes.order).toEqual(['asked', computerUseLine(true, '研究助理', '文字編輯').trim()]);
    await post(yes.cu, 'tu_1');
    expect(yes.order.at(-1)).toBe(inactive);

    const no = run(false);
    expect(await no.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_2'))).toMatchObject({ behavior: 'deny', interrupt: true });
    expect(no.order).toEqual(['asked']);
  });

  it('a step a takeover ended is not done, and the run goes on: nobody rejected it', async () => {
    const held = run(false);
    let rejected = 0;
    const gate = permissionGate({ ...held.input, tools: { ...held.input.tools,
      requestAction: (_event: BridgeEvent, takenOver?: () => void) => { takenOver?.(); return Promise.resolve(false); } } }, () => { rejected += 1; });
    expect(await gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_3')))
      .toEqual({ behavior: 'deny', message: takenOverText, interrupt: false });
    expect(rejected).toBe(0);
    expect(held.order).toEqual([]); // never 「running」
  });

  /** A gate whose service answers that no card could show the step, and how often it heard of a refusal by a person. */
  const notShown = () => {
    const held = run(false);
    const heard = { rejected: 0 };
    const gate = permissionGate({ ...held.input, tools: { ...held.input.tools,
      requestAction: (_event: BridgeEvent, _takenOver?: () => void, tooLong?: () => void) => { tooLong?.(); return Promise.resolve(false); } } },
    () => { heard.rejected += 1; });
    return { held, heard, gate };
  };

  it('a text to type that no card could show is told so to the Agent, which goes on: nobody refused it', async () => {
    const { held, heard, gate } = notShown();
    expect(await gate('mcp__computer_use__type_text', { pid: 15, text: '一段文字' }, options('tu_4')))
      .toEqual({ behavior: 'deny', message: stepNotShownText, interrupt: false });
    expect(heard.rejected).toBe(0);
    expect(held.order).toEqual([]); // never 「running」
  });

  it('an address to open that no card could show is told so to the Agent, which goes on: nobody refused it', async () => {
    const { held, heard, gate } = notShown();
    bind(held.cu, 'about:blank');
    expect(await gate('mcp__computer_use__browser_navigate', { ...tab, url: 'https://example.com/report' }, options('tu_5')))
      .toEqual({ behavior: 'deny', message: stepNotShownText, interrupt: false });
    expect(heard.rejected).toBe(0);
    expect(held.order).toEqual([]);
  });

  it('type_text with a number as its text is refused before anybody is asked', async () => {
    const yes = run(true);
    expect(await yes.gate('mcp__computer_use__type_text', { pid: 15, text: 12_345 }, options('tu_6')))
      .toMatchObject({ behavior: 'deny', message: notTextReason });
    expect(yes.actions).toEqual([]);
  });

  it('set_value with a number as its value is refused before anybody is asked', async () => {
    const yes = run(true);
    read(yes.cu, 15);
    expect(await yes.gate('mcp__computer_use__set_value', { pid: 15, window_id: 1, element_token: 's0000002a:5', value: 12_345 }, options('tu_7')))
      .toMatchObject({ behavior: 'deny', message: notTextReason });
    expect(yes.actions).toEqual([]);
  });

  it('inactive also when a step fails, and only when no step is still running', async () => {
    const yes = run(true);
    await yes.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_a'));
    await yes.gate('mcp__computer_use__scroll', { pid: 15, direction: 'down' }, options('tu_b'));
    await post(yes.cu, 'tu_a', true);
    expect(yes.order.at(-1)).not.toBe(inactive);
    await post(yes.cu, 'tu_free'); // a call that was never a step changes nothing
    expect(yes.order.at(-1)).not.toBe(inactive);
    await post(yes.cu, 'tu_b', true);
    expect(yes.order.at(-1)).toBe(inactive);
  });

  it('the settings are read again before every step: switched off or an app denied now counts at once', async () => {
    const yes = run(true);
    yes.current.settings = settings([app('com.apple.TextEdit', 'deny')]);
    expect((await yes.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_1')))?.behavior).toBe('deny');
    yes.current.settings = settings([], { enabled: false });
    expect((await yes.gate('mcp__computer_use__list_windows', {}, options('tu_2')))?.behavior).toBe('deny');
    yes.current.settings = undefined; // file gone or no longer valid
    expect((await yes.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_3')))?.behavior).toBe('deny');
    expect(yes.actions).toEqual([]);
  });

  it('a desktop key mismatch found during a run stops the next step', async () => {
    const yes = run(true);
    expect((await yes.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_1')))?.behavior).toBe('allow');
    yes.cu.host.desktopKeyMatches = false;
    expect((await yes.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_2')))?.behavior).toBe('deny');
    expect(yes.actions).toHaveLength(1);
  });

  it('waits 100 ms after saying 「running」 before the step acts', async () => {
    const yes = run(true);
    const started = Date.now();
    await yes.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_1'));
    expect(Date.now() - started).toBeGreaterThanOrEqual(95);
  });

  it('one task at a time', async () => {
    const host = readyHost();
    const first = run(true, true, host, 'tsk_1');
    const second = run(true, true, host, 'tsk_2');
    expect((await first.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_1')))?.behavior).toBe('allow');
    expect((await second.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_2')))?.behavior).toBe('deny');
    expect(second.actions).toEqual([]);
  });

  it('refused steps and non-local tasks never reach the service', async () => {
    const yes = run(true);
    expect((await yes.gate('mcp__computer_use__click', { pid: 13, x: 1, y: 1 }, options('tu_1')))?.behavior).toBe('deny');
    const company = run(true, false);
    expect((await company.gate('mcp__computer_use__click', { pid: 15, x: 1, y: 1 }, options('tu_2')))?.behavior).toBe('deny');
    expect([...yes.actions, ...company.actions]).toEqual([]);
  });

  it('the sidecar is an MCP server only when Computer Use is on for the run', async () => {
    const base = { model: '', cwd: dir, task: task({ local: true }), tools: { signal: new AbortController().signal,
      emit: () => Promise.resolve({ results: [] }), requestAction: () => Promise.resolve(false) } };
    const on = await claudeOptions({ ...base, computerUse: { ...context(), server: () => cuaProxyServer(fakeTools), host: new ComputerUseHost(), report: () => undefined,
      reread: () => Promise.resolve(settings()) } }, new AbortController());
    expect(Object.keys(on.mcpServers ?? {})).toEqual(['computer_use']);
    expect(on.mcpServers?.['computer_use']).toMatchObject({ type: 'sdk', name: 'computer_use' });
    expect(on.hooks?.PostToolUse).toHaveLength(1);
    expect(on.hooks?.PostToolUseFailure).toHaveLength(1);
    const off = await claudeOptions(base, new AbortController());
    expect(off.mcpServers).toBeUndefined();
    expect(off.hooks?.PostToolUse).toBeUndefined();
  });
});
