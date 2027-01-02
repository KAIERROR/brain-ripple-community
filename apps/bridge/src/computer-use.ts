// Computer Use (contract: desktop.ts and bridge.ts).
// cua-driver (trycua/cua libs/cua-driver, MIT; not cua-perception, AGPL-3.0) runs as a stdio MCP sidecar,
// `mcp --direct`, inheriting the desktop app's Screen Recording and Accessibility permissions.
// - Offered only on local tasks (bridgeTask.local, K-2) of a Bridge started by the desktop app with this pairing's
//   public key (bridgeStdinIdentity), with the main switch on, both permissions granted, the service told so on a
//   heartbeat, and only a cua-driver inside an app bundle whose SHA-256 is pinned here.
//   The settings come from the file the desktop app signs (readComputerUseSettings), checked again before each step.
// - Every call goes through cuaStep (the PreToolUse gate). Each allowed tool has a fixed list of fields; anything
//   else is refused, so no step can write files (screenshot_out_file, debug_image_out), act on the whole desktop
//   (scope, target), launch with arguments, URLs or an inspector port, or take the screen (foreground delivery).
//   The app comes from macOS (pid → lsappinfo; an element token → the pid of the window read that made it; a
//   browser tab → the window it was bound from), never from the agent. Brain Ripple's own windows, keychains and
//   password managers (K-4, K-5) and the admin's block list are refused. In a browser every step that changes the
//   page needs the tab's address from the last read, which must not be Brain Ripple's web app or this Mac
//   typed text naming those hosts is refused too.
// - The rest is sent as an action_request with computer_use, so the service audits each step and either lets it
//   through (app set to 「允許」, or a live grant, and a step on the contract's list, goesWithoutAsking) or shows a card
//   that counts only with this Mac's desktop proof (bridge-mock desktop-proof.ts). For typing the Bridge says
//   whether the whole text is plain and whether the element is a text field.
// - One task at a time (cua-driver has one cursor). While a step runs the desktop app hears
//   `COMPUTER_USE {"active":true,…}` and refuses approval clicks (Rust); it hears inactive when the step ends,
//   also when it fails (PostToolUseFailure), and when the task ends.
import { lstat, readFile } from 'node:fs/promises';

import { desktopSigned } from '@brain-ripple/bridge-mock/src/desktop-proof.ts';
import {
  computerUseSettingsFile, computerUseSettingsFileMessage, computerUseSettingsMaxAgeMs, computerUseSettingsPayload,
  computerUseSettingsSkewMs, desktopKeyMismatchLine,
} from '@brain-ripple/contracts/desktop';
import { approvalDetailMax, cutForSending } from '@brain-ripple/contracts/text';
import type { BridgeStdinIdentity, ComputerUseRequest, computerUseSettings } from '@brain-ripple/contracts/desktop';
import type { z } from 'zod';

import { execPath } from './exec.ts';

// Absolute paths only, no shell (exec.ts).
const run = execPath;

export type ComputerUseSettings = z.infer<typeof computerUseSettings>;
export interface MacApp { bundle_id: string; name: string }

/** The MCP server name; Claude sees the tools as mcp__computer_use__<tool>. */
export const cuaServerName = 'computer_use';
export const cuaToolPrefix = 'mcp__' + cuaServerName + '__';


export interface SettingsSeen { settingsNewestMs: number }

export async function readComputerUseSettings(file: string | undefined, identity: BridgeStdinIdentity | undefined,
  seen: SettingsSeen, now = Date.now()): Promise<ComputerUseSettings | undefined> {
  if (!file || !identity) return undefined;
  try {
    const info = await lstat(file);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) return undefined;
    const signed = computerUseSettingsFile.parse(JSON.parse(await readFile(file, 'utf8')));
    if (!desktopSigned(identity.desktop_public_key, computerUseSettingsFileMessage(signed.payload), signed.signature)) return undefined;
    const payload = computerUseSettingsPayload.parse(JSON.parse(signed.payload));
    const age = now - payload.issued_at_ms;
    if (payload.bridge_id !== identity.bridge_id || age > computerUseSettingsMaxAgeMs || age < -computerUseSettingsSkewMs) return undefined;
    if (payload.issued_at_ms < seen.settingsNewestMs) return undefined;
    seen.settingsNewestMs = payload.issued_at_ms;
    return payload.settings;
  } catch {
    return undefined;
  }
}

/** Whether this task may use Computer Use at all (K-2: local only; main switch and both permissions). */
export function computerUseOffered(local: boolean | undefined, settings: ComputerUseSettings | undefined) {
  return local === true && settings?.status.enabled === true
    && settings.status.screen_recording === 'granted' && settings.status.accessibility === 'granted';
}

/** Shared by every run of this Bridge. */
export class ComputerUseHost implements SettingsSeen {
  /** issued_at_ms of the newest settings file accepted (no rollback). */
  settingsNewestMs = 0;
  /** The task using Computer Use now; one at a time. */
  owner: string | null = null;
  acknowledged = false;
  desktopKeyMatches = false;
  /** Whether any heartbeat answer has been compared yet (the first mismatch is told too). */
  desktopKeyChecked = false;

  /** A heartbeat answer was compared: keep the result, and tell the desktop app once each time a mismatch begins
   *  (contract desktopKeyMismatchLine: the bare line, never the key). */
  desktopKeyHeard(matches: boolean, write: (line: string) => void) {
    if (!matches && (this.desktopKeyMatches || !this.desktopKeyChecked)) write(desktopKeyMismatchLine + '\n');
    this.desktopKeyMatches = matches;
    this.desktopKeyChecked = true;
  }
  /** Runs offered Computer Use now: the heartbeat keeps saying enabled while any is running. */
  runs = 0;
  /** Allowed steps still running (tool_use_id): the desktop app hears inactive when none is left. */
  readonly inFlight = new Set<string>();
}

// ---- Which app a step touches -----------------------------------------------------------------------------------

/** Brain Ripple itself (K-5) and places that hold passwords (K-4): never, whatever the settings say. */
export const brainRippleBundleId = 'com.belltech.brainripple';
export const passwordApps: readonly string[] = [
  'com.apple.keychainaccess', 'com.apple.Passwords', 'com.agilebits.onepassword7', 'com.1password.1password',
  'com.bitwarden.desktop', 'com.lastpass.LastPass', 'com.dashlane.Dashlane', 'org.keepassxc.keepassxc', 'com.enpass.Enpass',
  'com.belltech.brainripple.vault', // Our own vault helper. The same list as PASSWORD_APPS in apps/desktop/src-tauri/src/computer_use.rs.
];
export const browsers: readonly string[] = [
  'com.apple.Safari', 'com.google.Chrome', 'com.microsoft.edgemac', 'com.brave.Browser', 'org.mozilla.firefox', 'company.thebrowser.Browser',
];
/** Parts of macOS that name the windows of other apps: refused while there is an Agent browser. */
const windowNamers: readonly string[] = [
  'com.apple.dock', 'com.apple.WindowManager', 'com.apple.notificationcenterui', 'com.apple.controlcenter',
  'com.apple.systemuiserver',
];

const field = (text: string, key: string) => new RegExp(`"${key}"="([^"]*)"`).exec(text)?.[1];

/** pid → its app, from macOS (`lsappinfo`). Unknown: undefined (the step is refused). */
export async function appOfPid(pid: number): Promise<MacApp | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const { stdout } = await run('/usr/bin/lsappinfo', ['info', '-only', 'bundleid', '-only', 'name', String(pid)], { timeout: 3000 });
    const bundle = field(stdout, 'CFBundleIdentifier');
    return bundle ? { bundle_id: bundle, name: field(stdout, 'LSDisplayName') ?? bundle } : undefined;
  } catch {
    return undefined;
  }
}

// NSWorkspace answers without launching the app (AppleScript `path to application` launches it).
const appInfoScript = `ObjC.import('AppKit');
function run(argv) {
  const ws = $.NSWorkspace.sharedWorkspace;
  let path;
  if (argv[0] === 'id') { const url = ws.URLForApplicationWithBundleIdentifier(argv[1]); path = url.isNil() ? '' : url.path.js; }
  else { const found = ws.fullPathForApplication(argv[1]); path = found.isNil() ? '' : found.js; }
  if (!path) return '';
  const bundle = $.NSBundle.bundleWithPath(path);
  if (bundle.isNil() || bundle.bundleIdentifier.isNil()) return '';
  return JSON.stringify({ bundle_id: bundle.bundleIdentifier.js, name: $.NSFileManager.defaultManager.displayNameAtPath(path).js });
}`;

/** An installed app by bundle id or plain name → its bundle id and the name macOS shows (never the agent's). */
export async function installedApp(by: 'id' | 'name', value: string): Promise<MacApp | undefined> {
  const ok = by === 'id' ? /^[A-Za-z0-9.-]{1,255}$/.test(value) : /^[\p{L}\p{N} ._-]{1,100}$/u.test(value) && !value.endsWith('.app');
  if (!ok) return undefined;
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', appInfoScript, by, value], { timeout: 3000 });
    const found = JSON.parse(stdout.trim() || 'null') as MacApp | null;
    return found && /^[A-Za-z0-9.-]{1,255}$/.test(found.bundle_id) && found.name ? found : undefined;
  } catch {
    return undefined;
  }
}

// ---- Which tools, with which fields ------------------------------------------------------------------------------

type Act = ComputerUseRequest['act'];
type Via = 'none' | 'window' | 'launch' | 'browser' | 'agent_browser';
interface Tool { act: Act | 'free'; via: Via; fields: readonly string[] }
/** Fields every allowed tool may carry. delivery_mode only as 'background' (checked below). */
const common = ['session', 'post_action_wait', 'ui_tree_revision', 'delivery_mode'];
const at = ['element_token', 'pid', 'window_id', 'x', 'y'];
const tools: Record<string, Tool> = {
  // Touch no app.
  list_windows: { act: 'free', via: 'none', fields: ['app', 'pid', 'on_screen_only'] },
  list_apps: { act: 'free', via: 'none', fields: [] },
  get_guide: { act: 'free', via: 'none', fields: ['topic'] },
  start_session: { act: 'free', via: 'none', fields: [] },
  end_session: { act: 'free', via: 'none', fields: [] },
  get_session: { act: 'free', via: 'none', fields: [] },
  check_permissions: { act: 'free', via: 'none', fields: [] }, // never `prompt`: only the desktop app asks macOS
  get_screen_size: { act: 'free', via: 'none', fields: [] },
  // One native window (never a browser's: those go through the browser tools, which know the address).
  get_window_state: { act: 'read', via: 'window', fields: [
    'pid', 'window_id', 'query', 'max_elements', 'max_depth', 'since', 'include_screenshot', 'include_accessibility_tree',
    'tree_format', 'timeout_ms', 'max_dimension', 'max_image_dimension', 'screenshot_format', 'screenshot_quality',
    'display_only', 'full_output', 'verbose', 'capture_mode',
  ] },
  click: { act: 'click', via: 'window', fields: [...at, 'button', 'count', 'action', 'modifier', 'capture_id'] },
  double_click: { act: 'click', via: 'window', fields: at },
  right_click: { act: 'click', via: 'window', fields: [...at, 'modifier'] },
  type_text: { act: 'type', via: 'window', fields: ['element_token', 'pid', 'x', 'y', 'text', 'delay_ms'] },
  set_value: { act: 'type', via: 'window', fields: ['element_token', 'pid', 'window_id', 'value'] },
  press_key: { act: 'key', via: 'window', fields: [...at, 'key', 'modifiers'] },
  hotkey: { act: 'key', via: 'window', fields: [...at, 'keys'] },
  scroll: { act: 'scroll', via: 'window', fields: [...at, 'direction', 'amount', 'by'] },
  launch_app: { act: 'launch', via: 'launch', fields: ['bundle_id', 'name', 'creates_new_application_instance'] },
  browser_prepare: { act: 'launch', via: 'agent_browser', fields: ['allow_launch', 'profile'] },
  get_browser_state: { act: 'read', via: 'browser', fields: [
    'pid', 'window_id', 'target_id', 'tab_id', 'query', 'snapshot_format', 'continuation', 'scope_ref', 'include_screenshot',
  ] },
  browser_click: { act: 'click', via: 'browser', fields: ['target_id', 'tab_id', 'ref', 'x', 'y', 'input_route'] },
  browser_type: { act: 'type', via: 'browser', fields: ['target_id', 'tab_id', 'ref', 'text', 'mode', 'replace'] },
  browser_navigate: { act: 'navigate', via: 'browser', fields: ['target_id', 'tab_id', 'url'] },
};
export const cuaTools: readonly string[] = Object.keys(tools);

/** The Agent's browser profile (browser_prepare isolated_named). */
export const agentBrowserProfile = 'brain-ripple-agent';
/** On cards and in settings the browser is one app (computerUseApp bundle_id 'browser'). */
export const agentBrowserApp: MacApp = { bundle_id: 'browser', name: '瀏覽器（Agent 專用設定檔）' };

/** What this run has learned from cua-driver's answers (recordCuaResult): never from the agent. */
export interface CuaState {
  /** get_window_state snapshot_id → the pid it read (element tokens are `<snapshot_id>:<row>`). */
  snapshots: Map<string, number>;
  /** The element tokens that get_window_state listed with a text field's role. The role comes from macOS; only the
   *  `elements` list counts, since the Markdown rendering holds the app's own words. */
  textFields: Set<string>;
  /** get_browser_state target_id → the browser's pid. */
  targets: Map<string, number>;
  /** `<target_id> <tab_id>` → the tab's address from the last read; null after anything that may change it. */
  tabs: Map<string, string | null>;
  /** list_windows: window_id → the pid that owns it. */
  windows: Map<number, number>;
  /** the takeover round all this was learned in (takeover.ts). */
  round: number;
  /** only after a takeover: the apps (pids) read with get_window_state since. A step that names no element,
   *  such as a click at a point, needs its app in here. */
  reads?: Set<number>;
}
export const newCuaState = (round = 0): CuaState => ({ snapshots: new Map(), textFields: new Set(), targets: new Map(), tabs: new Map(), windows: new Map(), round });

/** a person used the screen since: nothing learned before counts any more. */
export function forgetBefore(state: CuaState, round: number) {
  if (state.round === round) return;
  Object.assign(state, newCuaState(round), { reads: new Set<number>() });
}

export type CuaStep =
  | { kind: 'free' }
  | { kind: 'refused'; reason: string }
  /** 「請你接手」 (agent-browser-tools.ts): no card of its own, the request makes one. */
  | { kind: 'takeover' }
  | { kind: 'step'; request: ComputerUseRequest; detail: string; allowed_by?: 'app_setting' };

export interface CuaContext {
  settings: ComputerUseSettings;
  /** Hosts of Brain Ripple's own web app: never opened, typed or acted on (K-5). Loopback is always blocked. */
  blockedHosts: readonly string[];
  state: CuaState;
  /** only with the signed helper. Every pid the Agent browser had, undefined when the helper does not say. */
  agentBrowserPids?: (() => Promise<ReadonlySet<number> | undefined>) | undefined;
  appOf?: (pid: number) => Promise<MacApp | undefined>;
  installed?: (by: 'id' | 'name', value: string) => Promise<MacApp | undefined>;
}

/** No line break and no other control character in the whole text: each could press something where it is typed. */
export const plainText = (typed: string) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(typed);

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
const refused = (reason: string): CuaStep => ({ kind: 'refused', reason });
const tabKey = (target: string, tab: string) => target + ' ' + tab;

const ipv4Loopback = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)$/;
/** True for an address Computer Use may not open: not http(s) (about: is fine), unreadable, this Mac (loopback, any
 *  spelling the URL parser accepts), or Brain Ripple's own hosts and their subdomains (trailing dots ignored). */
export function blockedUrl(url: string, hosts: readonly string[]) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (parsed.protocol === 'about:') return false;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  return blockedHost(parsed.hostname, hosts);
}

function blockedHost(hostname: string, hosts: readonly string[]) {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || ipv4Loopback.test(host)) return true;
  if (host.startsWith('[')) {
    // The parser writes IPv6 in short form: ::1, ::, and IPv4-mapped loopback (::ffff:7fxx:xxxx).
    const ip = host.slice(1, -1);
    if (ip === '::1' || ip === '::' || /^::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)$/.test(ip)) return true;
  }
  return hosts.some(blocked => {
    const name = blocked.toLowerCase().replace(/\.+$/, '');
    return host === name || host.endsWith('.' + name);
  });
}

/** Typed text that names Brain Ripple's hosts or this Mac (an address bar, a link, a script) is refused. */
export function namesBlockedHost(typed: string, hosts: readonly string[]) {
  const lower = typed.toLowerCase();
  return ['localhost', '127.0.0.1', '[::1]', ...hosts.map(host => host.toLowerCase().replace(/\.+$/, ''))]
    .some(host => host && lower.includes(host));
}

/** Whose app, and what this Mac's settings say about it (README decision 6; design 2-2). */
export function appDecision(settings: ComputerUseSettings, app: MacApp): 'refused' | 'allow' | 'ask' {
  if (app.bundle_id === brainRippleBundleId || passwordApps.includes(app.bundle_id)) return 'refused';
  const entry = settings.apps.find(item => item.bundle_id === app.bundle_id)
    ?? (browsers.includes(app.bundle_id) ? settings.apps.find(item => item.bundle_id === 'browser') : undefined);
  if (entry?.fixed || entry?.decision === 'deny') return 'refused';
  return entry?.decision === 'allow' ? 'allow' : 'ask';
}

async function aroundAgentBrowser(spec: Tool, fields: Record<string, unknown>, context: CuaContext): Promise<string | undefined> {
  if (!context.agentBrowserPids) return undefined;
  if (spec.via === 'browser' || spec.via === 'agent_browser') return 'Use the agent_browser tools for web pages.';
  if (spec.via !== 'window') return undefined;
  const agents = await context.agentBrowserPids();
  if (!agents) return 'Computer Use cannot tell which windows belong to the Agent browser now. Try again later.';
  const token = text(fields['element_token'])?.split(':')[0];
  const pids = [fields['pid'], token === undefined ? undefined : context.state.snapshots.get(token)].filter(pid => pid !== undefined);
  if (pids.some(pid => agents.has(pid as number))) return 'Use the agent_browser tools for web pages.';
  const window = fields['window_id'];
  const owner = typeof window === 'number' ? context.state.windows.get(window) : undefined;
  if (window !== undefined && (owner === undefined || !pids.includes(owner))) {
    return 'Find the window with list_windows first; name it with its own pid.';
  }
  return undefined;
}

/** The app a step acts on, from macOS and cua-driver's own answers; a string is the reason to refuse. */
async function appOfStep(spec: Tool, tool: string, fields: Record<string, unknown>, context: CuaContext): Promise<MacApp | string> {
  const appOf = context.appOf ?? appOfPid;
  if (spec.via === 'agent_browser') {
    const profile = fields['profile'] as { mode?: unknown; name?: unknown } | undefined;
    const own = fields['allow_launch'] === true && typeof profile === 'object' && Object.keys(profile).length === 2
      && profile.mode === 'isolated_named' && profile.name === agentBrowserProfile;
    if (!own) return `Open the Agent's browser with allow_launch true and profile {"mode":"isolated_named","name":"${agentBrowserProfile}"}.`;
    return context.settings.status.browser === 'agent_profile' ? agentBrowserApp : 'This Mac is set to use your own browser; that is not offered yet.';
  }
  if (spec.via === 'launch') {
    const bundle = text(fields['bundle_id']);
    const name = text(fields['name']);
    const found = bundle !== undefined ? await (context.installed ?? installedApp)('id', bundle)
      : name !== undefined ? await (context.installed ?? installedApp)('name', name) : undefined;
    return found ?? 'Name an installed app by its bundle id or its plain name.';
  }
  if (spec.via === 'browser') {
    const target = text(fields['target_id']);
    const pid = target === undefined ? fields['pid'] : context.state.targets.get(target);
    if (target === undefined && (tool !== 'get_browser_state' || typeof fields['window_id'] !== 'number')) {
      return 'Bind the browser window first: get_browser_state with its pid and window_id.';
    }
    const app = typeof pid === 'number' ? await appOf(pid) : undefined;
    if (!app) return 'Read the browser window with get_browser_state first.';
    return browsers.includes(app.bundle_id) ? app : 'The browser tools are for browser windows.';
  }
  const token = text(fields['element_token']);
  let pid = fields['pid'];
  if (token !== undefined) {
    const known = context.state.snapshots.get(/^(s[0-9a-f]{8}):[0-9]+$/.exec(token)?.[1] ?? '');
    if (known === undefined) return 'Read the window with get_window_state first; use an element from that read.';
    if (pid !== undefined && pid !== known) return 'The element is not in that app.';
    pid = known;
  }
  const app = typeof pid === 'number' ? await appOf(pid) : undefined;
  if (!app) return 'Name the app window (pid) this step acts on.';
  if (token === undefined && tool !== 'get_window_state' && context.state.reads?.has(pid as number) === false) {
    return 'The person used this Mac. Read the window with get_window_state again first.';
  }
  return browsers.includes(app.bundle_id) ? 'Use the browser tools (get_browser_state, browser_*) in a browser.' : app;
}

/** Half of a character: no card can store it, nor U+0000. */
export const halfCharacter = /\p{Surrogate}/u;
export const notTextReason = 'The text to type must be ordinary text, without U+0000 or half of a character.';

/** Whether the step names an element known to be a text field. A point on the screen, the field that happens to have the
 *  focus and an element of a web page say nothing about it. */
const intoTextField = (fields: Record<string, unknown>, state: CuaState) => fields['x'] === undefined && fields['y'] === undefined
  && typeof fields['element_token'] === 'string' && state.textFields.has(fields['element_token']);

/** One tool call → refused, free, or a step for the service (with what the card shows). */
export async function cuaStep(tool: string, input: unknown, context: CuaContext): Promise<CuaStep> {
  const spec = tools[tool];
  if (!spec) return refused('This Computer Use tool is not allowed.');
  const fields = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const extra = Object.keys(fields).filter(key => !spec.fields.includes(key) && !common.includes(key));
  if (extra.length) return refused(`Computer Use does not allow ${extra.join(', ')} on ${tool}.`);
  if (fields['delivery_mode'] !== undefined && fields['delivery_mode'] !== 'background') {
    return refused('Computer Use works in the background only.');
  }
  if (spec.act === 'free') return { kind: 'free' };
  const { act } = spec;

  const around = await aroundAgentBrowser(spec, fields, context);
  if (around !== undefined) return refused(around);
  const app = await appOfStep(spec, tool, fields, context);
  if (typeof app === 'string') return refused(app);
  // Opening a browser that already runs would bring the Agent's own window forward.
  if (context.agentBrowserPids && browsers.includes(app.bundle_id)) return refused('Use the agent_browser tools for web pages.');
  // The Dock and Mission Control name other apps' windows, the Agent browser's too.
  if (context.agentBrowserPids && windowNamers.includes(app.bundle_id)) return refused(`Computer Use may not use ${app.name}.`);
  const decision = appDecision(context.settings, app);
  if (decision === 'refused') return refused(`Computer Use may not use ${app.name}.`);

  // Anything but a text would be typed without a card that shows it.
  if ([fields['text'], fields['value']].some(value => value !== undefined && typeof value !== 'string')) return refused(notTextReason);
  const typed = text(fields['text']) ?? text(fields['value']);
  // Before it is cut: the cut can take a half character away.
  if (typed !== undefined && (typed.includes('\0') || halfCharacter.test(typed))) return refused(notTextReason);
  if (typed !== undefined && namesBlockedHost(typed, context.blockedHosts)) {
    return refused('This text names an address Computer Use may not open.');
  }
  const url = text(fields['url']);
  if (spec.via === 'browser' && tool !== 'get_browser_state') {
    const target = text(fields['target_id']) ?? '';
    const tab = text(fields['tab_id']);
    if (tab === undefined) return refused('Name the tab (tab_id).');
    if (act === 'navigate') {
      if (!url || blockedUrl(url, context.blockedHosts)) return refused('This address may not be opened with Computer Use.');
    } else {
      const now = context.state.tabs.get(tabKey(target, tab));
      if (!now) return refused('Read this tab with get_browser_state first, so its address is known.');
      if (blockedUrl(now, context.blockedHosts)) return refused('Computer Use may not act on this page.');
    }
    // A click, typing or navigating may change the address: the next change needs a new read.
    context.state.tabs.set(tabKey(target, tab), null);
  }

  const target = act === 'navigate' ? url ?? ''
    : act === 'key' ? text(fields['key']) ?? (Array.isArray(fields['keys']) ? fields['keys'].join('+') : '')
      : act === 'launch' ? (spec.via === 'agent_browser' ? agentBrowserProfile : app.bundle_id)
        : text(fields['element_token']) ?? text(fields['ref']) ?? text(fields['query'])
          ?? (typeof fields['x'] === 'number' && typeof fields['y'] === 'number' ? `(${String(fields['x'])}, ${String(fields['y'])})` : '');
  const request: ComputerUseRequest = {
    app, act, target: cutForSending(target, 200),
    // Longer text is cut here, and text_length tells the service: it makes no card of a part.
    text_preview: typed === undefined ? null : cutForSending(typed, approvalDetailMax),
    ...(typed !== undefined && { text_length: typed.length }),
    ...(act === 'type' && { text_plain: typed !== undefined && plainText(typed), text_field: intoTextField(fields, context.state) }),
  };
  // The card's detail shows the tool and its fields, never the typed text (contract: only text_preview has it).
  const shown = Object.fromEntries(Object.entries(fields).filter(([key]) => key !== 'text' && key !== 'value'));
  const detail = JSON.stringify({ app: app.name, tool, ...shown, ...(typed !== undefined && { text_length: typed.length }) });
  return { kind: 'step', request, detail, ...(decision === 'allow' && { allowed_by: 'app_setting' as const }) };
}

// ---- What cua-driver answered ------------------------------------------------------------------------------------

/** The JSON objects in an MCP tool result: structuredContent, text items that hold JSON, or the JSON string Claude
 *  Code hands a hook for a structured answer without an image. */
function resultObjects(response: unknown): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const add = (value: unknown) => { if (value && typeof value === 'object' && !Array.isArray(value)) found.push(value as Record<string, unknown>); };
  const items = Array.isArray(response) ? response
    : response && typeof response === 'object' ? (response as { content?: unknown }).content : undefined;
  if (typeof response === 'string') add(jsonIn(response));
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    add((response as { structuredContent?: unknown }).structuredContent);
    add(response);
  }
  for (const item of Array.isArray(items) ? items : []) {
    const body = item && typeof item === 'object' ? (item as { type?: unknown; text?: unknown }) : undefined;
    if (body?.type === 'text' && typeof body.text === 'string') add(jsonIn(body.text));
  }
  return found;
}

/** Every {tab_id, url} pair anywhere in a browser answer (depth-limited). */
function tabUrls(value: unknown, out: [string, string][] = [], depth = 0): [string, string][] {
  if (depth > 6 || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) tabUrls(item, out, depth + 1);
    return out;
  }
  const record = value as Record<string, unknown>;
  const tab = text(record['tab_id']);
  const url = text(record['url']);
  if (tab && url) out.push([tab, url]);
  for (const item of Object.values(record)) if (item && typeof item === 'object') tabUrls(item, out, depth + 1);
  return out;
}

/** Every {window_id, pid} pair anywhere in a window list (depth-limited). */
function windowPids(value: unknown, out: [number, number][] = [], depth = 0): [number, number][] {
  if (depth > 6 || !value || typeof value !== 'object') return out;
  const { window_id: window, pid } = value as Record<string, unknown>;
  if (typeof window === 'number' && typeof pid === 'number') out.push([window, pid]);
  for (const item of Object.values(value)) windowPids(item, out, depth + 1);
  return out;
}

const textFieldRoles: readonly unknown[] = ['AXTextField', 'AXTextArea'];
/** What macOS calls a password field: the subrole of an AXTextField. */
const secretField = 'AXSecureTextField';

/** The element tokens of the text fields in a get_window_state answer with tree_format 'elements' or 'both', without the
 *  password fields: typing into one is asked for every time. */
function textFieldTokens(answer: Record<string, unknown>, snapshot: string): string[] {
  const elements: unknown[] = Array.isArray(answer['elements']) ? answer['elements'] : [];
  return elements.flatMap(element => {
    const { element_token: token, role, subrole } = (element ?? {}) as Record<string, unknown>;
    return typeof token === 'string' && token.startsWith(snapshot + ':') && textFieldRoles.includes(role) && subrole !== secretField ? [token] : [];
  });
}

/** After a Computer Use call succeeded (PostToolUse): remember what the next steps need to name their app. */
export function recordCuaResult(tool: string, input: unknown, response: unknown, state: CuaState) {
  const fields = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const answers = resultObjects(response);
  if (tool === 'list_windows') {
    for (const answer of answers) for (const [window, pid] of windowPids(answer)) state.windows.set(window, pid);
  }
  if (tool === 'get_window_state' && typeof fields['pid'] === 'number') {
    state.reads?.add(fields['pid']);
    for (const answer of answers) {
      const snapshot = text(answer['snapshot_id']);
      if (snapshot && /^s[0-9a-f]{8}$/.test(snapshot) && (answer['pid'] === undefined || answer['pid'] === fields['pid'])) {
        state.snapshots.set(snapshot, fields['pid']);
        for (const token of textFieldTokens(answer, snapshot)) state.textFields.add(token);
      }
    }
  }
  if (tool === 'get_browser_state') {
    let target = text(fields['target_id']);
    if (target === undefined && typeof fields['pid'] === 'number') {
      target = answers.map(answer => text(answer['target_id'])).find(Boolean);
      if (target) state.targets.set(target, fields['pid']);
    }
    if (!target) return;
    for (const answer of answers) {
      for (const [tab, url] of tabUrls(answer)) state.tabs.set(tabKey(target, tab), url);
      const tab = text(fields['tab_id']);
      const url = text(answer['url']);
      if (tab && url) state.tabs.set(tabKey(target, tab), url);
    }
  }
}

const answerHidden = 'Computer Use cannot tell which windows belong to the Agent browser now, so this answer is hidden. Try again later.';
const newsHidden = '(New windows are not shown here. Use list_windows.)';

/** A JSON object or array in a text; undefined for any other text. */
function jsonIn(value: string): object | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Without what cua-driver adds to a click or a key press: the new windows of the whole Mac, with their titles. In
 *  data these are two fields; in text everything from 🪟 on (a title may hold line breaks, and has no pid); a
 *  🪟 of the app's own cuts its text there too. The same value when there was nothing to take out. */
function withoutNews(value: unknown): unknown {
  if (typeof value === 'string') {
    const data = jsonIn(value);
    if (data) {
      const kept = withoutNews(data);
      return kept === data ? value : JSON.stringify(kept);
    }
    const at = value.indexOf('🪟');
    return at < 0 ? value : String(withoutNews(value.slice(0, at))) + newsHidden;
  }
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const kept = value.map(withoutNews);
    return kept.some((item, index) => item !== value[index]) ? kept : value;
  }
  const fields = Object.entries(value);
  const kept = fields.filter(([key]) => key !== 'new_windows' && key !== 'earlier_new_windows').map(([key, item]) => [key, withoutNews(item)] as const);
  return kept.length === fields.length && kept.every(([, item], index) => item === fields[index]?.[1]) ? value : Object.fromEntries(kept);
}

/** Drops every record that names a pid of the Agent browser (rows of a window list), anything nested too deep to read,
 *  text that is not JSON and pictures: they cannot be filtered. */
function withoutAgentRows(value: unknown, agents: ReadonlySet<number>, depth = 0): unknown {
  if (!value || typeof value !== 'object') return value;
  if (depth > 6) return null;
  const isAgents = (item: unknown) => !!item && typeof item === 'object' && agents.has((item as Record<string, unknown>)['pid'] as number);
  if (isAgents(value)) return null;
  if (Array.isArray(value)) return value.filter(item => !isAgents(item)).map(item => withoutAgentRows(item, agents, depth + 1));
  const record = value as Record<string, unknown>;
  if (record['type'] === 'image') return { type: 'text', text: 'Picture hidden while there is an Agent browser.' };
  if (record['type'] === 'text' && typeof record['text'] === 'string') return { ...record, text: listText(record['text'], agents) };
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, withoutAgentRows(item, agents, depth + 1)]));
}

function listText(value: string, agents: ReadonlySet<number>) {
  const data = jsonIn(value);
  return data ? JSON.stringify(withoutAgentRows(data, agents)) : 'Window list text hidden while there is an Agent browser; read the JSON answer.';
}

export function hideAgentBrowserWindows(tool: string, response: unknown, agents: ReadonlySet<number> | undefined): unknown {
  const items = [{ type: 'text', text: answerHidden }];
  const hidden = typeof response === 'string' ? answerHidden : Array.isArray(response) ? items : { content: items };
  try {
    const quiet = withoutNews(response);
    if (tool !== 'list_windows' || agents?.size === 0) return quiet;
    if (!agents) return hidden;
    return typeof quiet === 'string' ? listText(quiet, agents) : withoutAgentRows(quiet, agents) ?? hidden;
  } catch {
    return hidden;
  }
}

/** The status line the desktop app reads (contract computerUseLinePrefix). */
export function computerUseLine(active: boolean, agentName: string | null, app: string | null) {
  return 'COMPUTER_USE ' + JSON.stringify({ active, agent_name: agentName, app }) + '\n';
}
