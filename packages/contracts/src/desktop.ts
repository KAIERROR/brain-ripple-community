import { z } from 'zod';

import { BridgeId, TenantId, UserId } from './ids.ts';
import { approvalDetailMax } from './text.ts';

export const desktopOnlyText = '請在桌面 App 設定';

export const desktopError = z.enum(['not_found', 'refused', 'in_use', 'no_permission', 'bridge_offline', 'local_not_allowed', 'invalid',
  'unsupported',
  // A folder that the agent could write cannot be written down, so nothing was changed.
  'not_noted',
  // An MCP server of the user runs on this Mac: until it ends the agent gets no folder to write.
  'mcp_running',
  // The folder is revoked or narrowed, but a task that had it, or a program it left behind, may still be using it.
  'still_stopping',
  // The same, and like `not_noted` of folder_revoke: which folders the agent could write is not written down.
  'still_stopping_not_noted',
  // Turning on an own MCP server: the server has not been told of the last off, too many tools to read, no pairing, or
  // a page signed in as someone else.
  'off_waiting', 'too_many_tools', 'not_paired', 'other_account']);
export const computerUseUnsupportedText = '這個版本還不支援';
/** What the person is told of an own MCP server whose command has code in it: on the settings page, and after a run. */
export const mcpCodeText = {
  settings: (name: string) => [
    `這台 Mac 不會啟動「${name}」：指令看起來直接寫了程式碼。請把程式碼存成檔案，到 Claude 設定把指令改成執行那個檔案。`,
    '如果裡面本來就沒有程式碼，請在 Claude 設定這樣改：-e、-p、-c 這類短寫換成完整寫法（例如 --env、--config、--publish 或 --port，看那個工具怎麼寫），要執行的檔案寫出副檔名（例如 server.js）。',
    '改好後回這裡打開。',
  ],
  run: '指令看起來直接寫了程式碼，到這台 Mac 的設定看怎麼改',
};

const timestamp = z.iso.datetime({ offset: true });
const LocalId = z.string().regex(/^[a-z]+_[A-Za-z0-9_-]{4,64}$/);
const empty = z.strictObject({});
const ok = z.object({ ok: z.literal(true) });

/** Folders take public, internal or confidential; secret never lands in an authorized folder. */
export const folderDataLevel = z.enum(['public', 'internal', 'confidential']);
/** Which of the person's own agents may use it (K-2: never company agents or other people's tasks). */
export const folderAgents = z.enum(['staff', 'staff_and_personal']);
export const authorizedFolder = z.object({
  id: LocalId,
  /** Real path (symlinks resolved), for display. */
  path: z.string().max(4096),
  name: z.string().max(255),
  access: z.enum(['read', 'read_write']),
  /** A label only: nothing compares it with what is written, and reading does not raise the task's level. */
  max_data_level: folderDataLevel,
  agents: folderAgents,
  /** Inside iCloud Drive, Dropbox, Google Drive or OneDrive: shown as a reminder, not blocked. */
  synced_cloud: z.boolean(),
  /** not_read: nobody looked yet. unreadable: there was no answer in time, or the look failed. */
  status: z.enum(['ok', 'missing', 'no_permission', 'not_read', 'unreadable']),
  last_used: z.object({ agent_name: z.string().max(100), action: z.enum(['read', 'write']), at: timestamp }).nullable(),
  created_at: timestamp,
});
/** Why a picked folder cannot be authorized (K-4 and the design's list). */
export const folderRefusal = z.enum([
  'home', 'disk_root', 'system', // the whole home folder, a disk root, /System, /Library, /Applications …
  'credentials', // ~/.ssh, keychains, AI tool sign-ins, password managers (sandbox.ts credentialLocations)
  'brain_ripple', // Brain Ripple's own data
  'git_data', // where git keeps a repository, under any name
  'not_folder', 'already_added',
]);
export const folderRefusalText: Record<z.infer<typeof folderRefusal>, string> = {
  home: '不能授權整個家目錄，請選裡面的資料夾。',
  disk_root: '不能授權整顆磁碟。',
  system: '不能授權系統資料夾。',
  credentials: '這裡放著密碼或登入資料，不能授權。',
  brain_ripple: '這是 Brain Ripple 自己的資料，不能授權。',
  git_data: '這裡是 git 存放版本紀錄的地方，不能授權。請改選放你檔案的資料夾。',
  not_folder: '請選一個資料夾。',
  already_added: '這個資料夾已經授權過了。',
};
/** folder_pick opens the native picker (no path is typed in the web page). Cancelled → `picked: null`. */
export const folderPick = z.object({
  picked: z.object({ path: z.string().max(4096), synced_cloud: z.boolean(), refusal: folderRefusal.nullable() }).nullable(),
});
/** Defaults (design 1-3): read only, public, 幕僚 only. `path` must be the one folder_pick just returned. */
export const folderAdd = z.strictObject({
  path: z.string().min(1).max(4096),
  access: z.enum(['read', 'read_write']).default('read'),
  max_data_level: folderDataLevel.default('public'),
  agents: folderAgents.default('staff'),
});
export const folderUpdate = z.strictObject({
  id: LocalId,
  access: z.enum(['read', 'read_write']).optional(),
  max_data_level: folderDataLevel.optional(),
  agents: folderAgents.optional(),
  /** Sent only after `in_use`: a Bridge from before this field refuses it. Never sent = false. */
  confirm: z.boolean().optional(),
});
/** Takes its settings off the list. `in_use`, unless confirm: before the save the Bridge found a task, or what one may have left,
 *  that was not told to stop for a folder yet. `still_stopping`: it is saved, but the Bridge could not tell in time that all that has ended;
 *  `still_stopping_not_noted` is that with `not_noted` below. */
export const folderRevoke = z.strictObject({ id: LocalId.optional(), all: z.boolean().default(false), confirm: z.boolean().default(false) })
  .refine(input => input.all !== (input.id !== undefined), 'id or all');
export const folderRevokeResult = z.object({
  revoked: z.number().int().nonnegative(),
  stopped_task_ids: z.string().max(80).array(),
  /** Revoked, but it could not be written down which folders the agent could write. */
  not_noted: z.literal(true).optional(),
});
/** A folder that was revoked or narrowed, and that a task may still be using. One for each path on the disk. */
export const folderStillStopping = z.object({
  id: LocalId,
  name: z.string().max(255),
  /** What was taken away. With more than one, the first of these. */
  change: z.enum(['revoked', 'staff_only', 'read_only']),
  /** Only when revoked: the innermost authorized folder around it. Its settings count now, unless `authorized_again`. */
  outer_name: z.string().max(255).optional(),
  /** Another folder inside it is authorized on its own. */
  inner_granted: z.boolean().optional(),
  since: timestamp.optional(),
  /** Nobody can tell any more whether everything has ended. */
  restart_needed: z.boolean().optional(),
  /** With restart_needed: the Bridge that ran them ended before they did, so nothing goes on to stop them. */
  not_ended_cleanly: z.boolean().optional(),
  /** What was taken away has been given again. After a revoke: the folder is authorized again, with whatever settings. */
  authorized_again: z.boolean().optional(),
});
/** One line of the read/write log (design 1-4, 1-5). File names only, relative to the folder; never contents. */
export const folderLogEntry = z.object({
  at: timestamp,
  folder_id: LocalId,
  agent_name: z.string().max(100),
  task_id: z.string().max(80).nullable(),
  action: z.enum(['read', 'create', 'overwrite', 'delete', 'blocked']),
  file: z.string().max(1024),
  warning: z.enum(['level_above_folder', 'synced_cloud']).nullable(),
  reason: z.string().max(200).nullable(),
});
/** A delete entry's reason when the file really went to the Trash; the only case the log may say so. */
export const folderTrashReason = 'moved_to_trash';
export const folderLogQuery = z.strictObject({ folder_id: LocalId.optional(), limit: z.number().int().min(1).max(500).default(100) });

/** The hash of a whole file. */
const fileHash = z.string().regex(/^[0-9a-f]{64}$/);

// ---- An own MCP server: its ids, and accepting its tools (asked of the API in a2a.ts mcpChangeRequest) ---------------
export const McpServerKey = z.string().regex(/^[0-9a-f]{32}$/);
export const McpChangeId = z.string().regex(/^mcc_[A-Za-z0-9_-]{1,64}$/);
export const mcpAcceptedTool = z.strictObject({
  tool: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).refine(name => !name.includes('__')), schema_hash: fileHash,
});
export const mcpAcceptChange = z.strictObject({
  op: z.literal('accept'),
  server: z.strictObject({
    name: z.string().trim().min(1).max(100),
    transport: z.enum(['stdio', 'http', 'sse']),
    target: z.string().min(1).max(2000),
  }),
  tools: mcpAcceptedTool.array().max(500).refine(tools => new Set(tools.map(one => one.tool)).size === tools.length),
});

const ownText = {
  changed: z.boolean().optional(),
  refused: z.string().max(300).optional(),
  hash: fileHash.optional(),
};
export const localClaudeMd = z.object({
  found: z.boolean(), path: z.string().max(4096), chars: z.number().int().nonnegative(), enabled: z.boolean(), ...ownText,
});
export const localSkill = z.object({
  id: LocalId, name: z.string().max(100), description: z.string().max(1000), path: z.string().max(4096), enabled: z.boolean(),
  chars: z.number().int().nonnegative().optional(),
  ...ownText,
});
const serverPart = z.enum(['program', 'interpreter', 'argument', 'variable', 'working_folder', 'package_cache', 'package_settings']);
/** Why this Mac does not start a server of the person. No text of its settings: that can hold a key. */
export const mcpNotStarted = z.discriminatedUnion('reason', [
  z.object({
    /** The agent can write in `folder`, and the server runs or reads something there. */
    reason: z.literal('agent_can_change'),
    part: serverPart,
    /** The number of the argument, the name of the variable, or the file or folder in the home folder. Empty for the rest. */
    name: z.string().max(100),
    folder: z.string().max(4096),
    /** Only an earlier pairing gave the folder, so the list of folders does not show it. */
    earlier: z.boolean(),
  }),
  z.object({
    /** The same for a folder that the agent could write in before. Taking it back changes nothing: what it left is there. */
    reason: z.literal('agent_could_change'),
    part: serverPart,
    name: z.string().max(100),
    folder: z.string().max(4096),
  }),
  /** A server of this name once ran or read something where the agent could write. */
  z.object({ reason: z.literal('used_before') }),
  /** `name`: the file or folder in the home folder where downloads are kept or set up. The agent could write there once. */
  z.object({ reason: z.literal('downloads_could_change'), name: z.string().max(100) }),
  /** `lists_unreadable`: nobody knows which folders the agent may write in. `cannot_check`: this one could not be looked at. */
  z.object({ reason: z.enum(['lists_unreadable', 'cannot_check']) }),
]);
export type McpNotStarted = z.infer<typeof mcpNotStarted>;
export const localMcpServer = z.object({
  id: LocalId,
  name: z.string().max(100),
  transport: z.enum(['stdio', 'http', 'sse']),
  /** The command or URL, for display. Header VALUES are in the keychain and never cross this boundary. */
  target: z.string().max(1000),
  has_headers: z.boolean(),
  /** The names of its environment variables (stdio) or headers, so the person sees which keys it is given. Never values. */
  key_names: z.string().max(100).array().max(500).optional(),
  enabled: z.boolean(),
  status: z.enum(['off', 'ok', 'error', 'tools_changed']),
  tools: z.string().max(200).array().max(500),
  changed: z.boolean().optional(),
  /** Off since an update of the App: the person has to read its tools and turn it on again. Its settings did not change. */
  reopen: z.boolean().optional(),
  /** Only with the status `error`: it was not tried, and this is why. */
  not_started: mcpNotStarted.optional(),
});
export const localExtensions = z.object({
  claude_md: localClaudeMd, skills: localSkill.array(), mcp_servers: localMcpServer.array(),
  keys_left: z.string().max(100).array().optional(),
  /** Servers that are not started because their command has code in it. Only the names: the command may hold a key. */
  mcp_blocked: z.string().max(100).array().optional(),
  /** Servers turned off here that the server has not been told of. Whose they are, so no other sign-in sends them. */
  offs_waiting: z.object({ server_key: McpServerKey, name: z.string().max(200), tenant_id: TenantId, user_id: UserId }).array().optional(),
});
const toggle = { kind: z.enum(['claude_md', 'skill', 'mcp_server']), id: LocalId.optional(), enabled: z.boolean() };
const idFits = (input: { kind: string; id?: string | undefined }) => (input.kind === 'claude_md') === (input.id === undefined);
const idRule = 'id for skills and MCP servers only';
/** What the page may ask of the App. It never names a hash: which file the person was asked about is not the page's to say.
 *  An MCP server is only turned off here; turning it on is mcp_change_ask, because the server has to agree first. */
const mcpOffOnly = (input: { kind: string; enabled: boolean }) => input.kind !== 'mcp_server' || !input.enabled;
const mcpOffRule = 'an MCP server is turned on with mcp_change_ask';
export const extensionToggle = z.strictObject(toggle).refine(idFits, idRule).refine(mcpOffOnly, mcpOffRule);
export const appExtensionToggle = z.strictObject({ ...toggle, hash: fileHash.optional() }).refine(idFits, idRule).refine(mcpOffOnly, mcpOffRule)
  .refine(input => (input.hash !== undefined) === input.enabled, 'hash to turn on CLAUDE.md or a skill only');

/** The most tools the App's question can list, and one answer of the Bridge can hold (64 KB). */
export const maxMcpTools = 200;
/** A server and its tools as the Bridge just read them: the person reads these, and these are what the server is sent. */
export const mcpPrepared = mcpAcceptChange.extend({ tools: mcpAcceptChange.shape.tools.max(maxMcpTools) });
const signedInAs = { tenant_id: TenantId, user_id: UserId };
/** Only the App asks these of its Bridge; the page cannot. */
export const appMcpCommands = {
  mcp_prepare: { input: z.strictObject({ id: LocalId }), output: mcpPrepared },
  mcp_accepted: { input: z.strictObject({ id: LocalId, fingerprint: fileHash }), output: localExtensions },
} as const;

export const macPermission = z.enum(['granted', 'not_granted', 'needs_restart', 'unknown']); // unknown counts as not granted
export const computerUseStatus = z.object({
  screen_recording: macPermission,
  accessibility: macPermission,
  /** The main switch; can only be on while both permissions are granted. */
  enabled: z.boolean(),
  browser: z.enum(['agent_profile', 'my_browser']),
  supported: z.boolean(),
});
export const computerUseApp = z.object({
  bundle_id: z.string().max(255),
  name: z.string().max(255),
  /** ask: asked the first time it is used (README decision 6). */
  decision: z.enum(['ask', 'allow', 'deny']),
  /** Always closed: Brain Ripple's own windows (K-5), passwords and keychains (K-4); or the admin's block list. */
  fixed: z.enum(['brain_ripple', 'passwords', 'admin_blocked']).nullable(),
});
export const computerUseSettings = z.object({ status: computerUseStatus, apps: computerUseApp.array() });
export const computerUseSettingsPayload = z.strictObject({
  settings: computerUseSettings,
  bridge_id: BridgeId,
  issued_at_ms: z.number().int().nonnegative(),
});
export const computerUseSettingsFile = z.strictObject({ payload: z.string().max(200_000), signature: z.string() });
export const computerUseSettingsFileMessage = (payload: string) => 'brain-ripple/computer-use-settings/v1\n' + payload;
export const computerUseSettingsMaxAgeMs = 120_000;
export const computerUseSettingsSkewMs = 5_000;
export const computerUseUpdate = z.strictObject({
  enabled: z.boolean().optional(),
  browser: z.enum(['agent_profile', 'my_browser']).optional(),
  app: z.strictObject({ bundle_id: z.string().max(255), decision: z.enum(['ask', 'allow', 'deny']) }).optional(),
});
export const systemSettingsPane = z.strictObject({ pane: z.enum(['screen_recording', 'accessibility']) });

const asWritten = (max: number) => z.string().min(1).max(max)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]+$/u).refine(text => text.trim() !== '');
/** The person's own name for a vault item. One rule for the Bridge (the helper's list) and the service (the card). The
 *  helper takes these characters out when a name is saved (VaultIndex.clean): one left in would hide the whole list. */
export const vaultItemName = asWritten(200);

/** One Computer Use step: what the card shows (a2a.ts approvalRecord.computer_use) and what the Bridge sends
 *  (bridge.ts action_request.computer_use). `app.name` comes from macOS, never from the agent. `target` is the
 *  element, coordinates, key or URL the step acts on. Typed text appears only as text_preview, whole, up to
 *  approvalDetailMax characters; it is never in the action's detail and never in the audit log. The Bridge masks
 *  none of that text, also for a password field: what looks like a key is masked by the service, any other text is on
 *  the card as it was typed. It stays there after the decision until the text of the work is removed; backups hold it too.
 *  act 'fill' types a vault item's user name, password or code into a login field. `fill` says which, and is
 *  there for that act only: item_name is the person's own name for the item and site the page's origin, both from the
 *  signed helper through the Bridge, never from the agent. The name is the owner's: it is on their card, and nowhere
 *  else (not in detail, task_events or the audit log). */
export const computerUseRequest = z.object({
  app: z.object({ bundle_id: z.string().min(1).max(255), name: z.string().min(1).max(255) }),
  /** read: look at a window or tab; navigate: open a URL in the browser; launch: open an app. */
  act: z.enum(['read', 'click', 'type', 'key', 'scroll', 'navigate', 'launch', 'fill']),
  target: z.string().max(200),
  text_preview: z.string().max(approvalDetailMax).nullable(),
  /** Length of the typed text, always sent with it. The service makes a card only when text_preview is that long: all of it. */
  text_length: z.number().int().nonnegative().optional(),
  /** For act 'type', said by the Bridge about the whole text and the element (goesWithoutAsking). An older Bridge sends
   *  neither. text_plain: no line break and no other control character in it. */
  text_plain: z.boolean().optional(),
  /** The step names an element that macOS or the browser itself calls an editable text field, and does not mark as one for a
   *  password or, in the browser, a one-time code or a payment card. */
  text_field: z.boolean().optional(),
  fill: z.strictObject({
    item_name: vaultItemName,
    field: z.enum(['username', 'password', 'totp']),
    site: asWritten(300),
  }).optional(),
}).refine(step => (step.act === 'fill') === (step.fill !== undefined), { message: 'fill with act fill only', path: ['fill'] });
export type ComputerUseRequest = z.infer<typeof computerUseRequest>;

/** filling a password or a code asks the person every time. Neither this Mac's 「允許」 nor a 「這次對話、這個 App
 *  …都允許」 grant lets it through, and its card takes scope 'once' only (conversation_app → 400). A user name is not a
 *  secret: it goes like any other step. */
export const asksEachTime = (step: Pick<ComputerUseRequest, 'fill'>) => step.fill !== undefined && step.fill.field !== 'username';

/** The steps that this Mac's 「允許」 or a 「這次對話…都允許」 grant lets through without a card: to look, to scroll, to type
 *  plain text into a text field, and to fill a user name. Every other step, and any this list does not know, is asked for
 *  every time: a click, a key, an address or an app to open. A new act has to be added here to go without a card. */
export function goesWithoutAsking(step: Pick<ComputerUseRequest, 'act' | 'fill' | 'text_plain' | 'text_field'>) {
  switch (step.act) {
    case 'read':
    case 'scroll':
      return true;
    case 'type':
      return step.text_plain === true && step.text_field === true;
    case 'fill':
      return step.fill?.field === 'username';
    default:
      return false;
  }
}

export const computerUseActive = z.object({
  active: z.boolean(),
  agent_name: z.string().max(100).nullable(),
  app: z.string().max(255).nullable(),
});
export const computerUseActiveEvent = 'computer-use://active';
export const computerUseLinePrefix = 'COMPUTER_USE ';
export const computerUseHoldMs = 1500;
export const desktopKeyMismatchLine = 'DESKTOP_KEY_MISMATCH';
export const desktopKeyRepairEvent = 'desktop-key://repair-needed';
export const desktopKeyRepair = z.object({ repair_needed: z.boolean() });
export const desktopKeyRepairText = '需要重新配對';

export const humanAction = z.enum(['approve', 'reject', 'stop', 'decide']);
export const humanClickRefusal = z.enum([
  'no_click', 'not_mouse', 'not_human', 'other_window', 'stale', 'moved', 'outside_button', 'too_soon', 'hidden',
  'only_in_app', 'computer_use_running',
]);
export const domClick = z.strictObject({
  detail: z.number().int().nonnegative(),
  x: z.number(),
  y: z.number(),
  rect: z.strictObject({ left: z.number(), top: z.number(), width: z.number().nonnegative(), height: z.number().nonnegative() }),
});
export const computerUseSet = computerUseUpdate.extend({ click: domClick.optional() });
export const folderPickInput = z.strictObject({ click: domClick.optional() });
export const folderAddInput = folderAdd.extend({ click: domClick.optional() });
export const touchIdConfirm = z.strictObject({ action: humanAction, reason: z.string().min(1).max(200) });

export const desktopKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/); // 32 bytes, base64url without padding
export const desktopProof = z.string().regex(/^[A-Za-z0-9_-]{86}$/); // 64 bytes, base64url without padding
const proofFields = z.strictObject({
  kind: z.enum(['approval', 'computer_use_step', 'decision', 'tier_change', 'takeover', 'mcp_change', 'change_draft']),
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  /** approval, computer_use_step: 'approve'; decision: the option id; tier_change: 'confirm'; takeover: 'done'; mcp_change: its op
   *  ('accept' or 'mark_readonly'), always once; change_draft: 'apply', always once. Rejecting (a takeover's cancel and reopen
   *  too) never needs a proof. */
  answer: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  /** conversation_app only with computer_use_step: the steps of goesWithoutAsking in this App, for this
   *  conversation. conversation_tool only with an approval, for one MCP tool in this conversation. The app signs no other pair, and asks for Touch ID for both. */
  scope: z.enum(['once', 'conversation_app', 'conversation_tool']),
  bridge_id: BridgeId,
  tenant_id: TenantId,
  user_id: UserId,
  issued_at: timestamp,
  /** mcp_change only, and always there: the content the person read (mcpChangeFingerprint). */
  fingerprint: fileHash.optional(),
});
export const desktopProofFields = proofFields.refine(fields => (fields.kind === 'mcp_change') === (fields.fingerprint !== undefined),
  'a fingerprint for an MCP change, and for nothing else');
export type DesktopProofFields = z.infer<typeof desktopProofFields>;
/** Nothing is signed or checked without the fingerprint it needs, nor with one it must not have. */
export const desktopProofMessage = (fields: DesktopProofFields) => [
  'brain-ripple/desktop-confirm/v1', fields.kind, fields.id, fields.answer, fields.scope, fields.bridge_id, fields.tenant_id,
  fields.user_id, fields.issued_at, ...(fields.kind === 'mcp_change' ? [fields.fingerprint ?? ''] : []),
].join('\n');
/** desktop_confirm: the app checks the click like confirm_human_click (refusing with a humanClickRefusal code; while
 *  Computer Use runs it refuses), fills in bridge_id itself (its own built-in Bridge), and signs. The page sends the proof
 *  with the answer (a2a.ts approvalDecision / decisionCardAnswer, members.ts tierChangeConfirm, takeover-payment.ts
 *  takeoverResolve, change-drafts.ts changeDraftApply). For a change_draft the app always asks for Touch ID. A Mac that is
 *  not paired for this person answers with the code below and has not used the click. */
export const desktopConfirmNotPaired = 'not_paired';
export const bridgeStdinIdentity = z.strictObject({
  desktop_public_key: desktopKey,
  bridge_id: BridgeId,
  tenant_id: TenantId,
  user_id: UserId,
});
export type BridgeStdinIdentity = z.infer<typeof bridgeStdinIdentity>;

const appSocket = { socket: z.string().startsWith('/').max(103), token: z.string().regex(/^[0-9a-f]{64}$/) };
export const bridgeStdinCua = z.strictObject({ ...appSocket, agent_browser: z.strictObject(appSocket).optional() });
export type BridgeStdinAgentBrowser = NonNullable<z.infer<typeof bridgeStdinCua>['agent_browser']>;
export type BridgeStdinCua = z.infer<typeof bridgeStdinCua>;

export const desktopConfirm = z.strictObject({
  /** Never an MCP change: that one is signed by mcp_change_sign only, over what the person read in the App. */
  fields: proofFields.omit({ bridge_id: true, fingerprint: true }).extend({ kind: proofFields.shape.kind.exclude(['mcp_change']) }),
  click: domClick,
});
/** Only the Mac that runs a computer_use card's task can approve it: elsewhere the card says this (rejecting works
 *  everywhere). While a person's Computer Use may run (a2a.ts approvalDecision), every approve outside the desktop
 *  app says desktopOnlyApproveText. */
export const computerUseElsewhereText = '請在執行這項工作的 Mac 上核准';
export const desktopOnlyApproveText = '「讓 AI 操作電腦」開著時，請在桌面 App 核准';
/** What gives people or Agents more access has no card to prove: while the person's Computer Use may run, and for 10
 *  seconds after it was stopped, the server refuses it (400, nothing changes) with this text. */
export const computerUseRunningText = 'AI 可能還在操作這台電腦，請先停止那件工作，等 10 秒再做這個變更。';

// ---- The Agent's browser on this Mac ---------------------------------------------------------------------------
/** agent: the Agent may use it. person: a person does, and the Agent sees nothing. stopped: a password or a code of the
 *  vault stood on the page, and it waits for a person. unavailable: it ended without being asked to. */
export const agentBrowserState = z.strictObject({ state: z.enum(['off', 'agent', 'person', 'stopped', 'unavailable']) });
export type AgentBrowserState = z.infer<typeof agentBrowserState>['state'];
/** 「接手」 and 「交還」: the app takes each only for the person's own press (checked in Rust, like desktopConfirm). */
export const agentBrowserPress = z.strictObject({ op: z.enum(['take_over', 'hand_back']), click: domClick });

export const workLimits = z.strictObject({
  max_turns: z.number().int().min(1).max(10_000).nullable().default(null),
  max_minutes: z.number().int().min(1).max(7 * 24 * 60).nullable().default(null),
  max_budget_usd: z.number().positive().max(10_000).nullable().default(null),
  keep_days: z.number().int().min(1).max(3650).default(90),
});

/**
 * The person may not use local work now, or could not a moment ago. `withdrawn`: what became of the tasks that ran here.
 * restart_needed: nobody can tell whether they ended. `given_back`: they may again, and earlier tasks have not all ended.
 */
export const localWorkWithdrawn = z.object({
  withdrawn: z.enum(['stopping', 'stopped', 'restart_needed']).optional(),
  given_back: z.literal(true).optional(),
});
export type LocalWorkWithdrawn = z.infer<typeof localWorkWithdrawn>;

// ---- Commands --------------------------------------------------------------------------------------------------------
export const desktopCommands = {
  folders_list: { input: empty, output: z.object({ items: authorizedFolder.array(), stopping: folderStillStopping.array().optional(),
    ...localWorkWithdrawn.shape }) },
  /** The same folders at once, all with the status not_read: no folder is looked at. */
  folders_saved: { input: empty, output: z.object({ items: authorizedFolder.array() }) },
  folder_pick: { input: folderPickInput, output: folderPick },
  /** `outer_wider`: `in_use`: a task that still counts got more at or around it. `unused`: none did, but the folder right around it gives more. */
  folder_add: { input: folderAddInput, output: authorizedFolder.extend({ outer_wider: z.enum(['unused', 'in_use']).optional() }) },
  folder_update: { input: folderUpdate, output: authorizedFolder },
  folder_revoke: { input: folderRevoke, output: folderRevokeResult },
  folder_log: { input: folderLogQuery, output: z.object({ items: folderLogEntry.array() }) },
  extensions_list: { input: empty, output: localExtensions },
  extension_set: { input: extensionToggle, output: localExtensions },
  /**
   * Turns an own MCP server on, or accepts its changed tools, in four steps. ask: the App lets its Bridge read the
   * tools, shows them to the person and gives back what they accepted, for the page to send to agentApiPaths.mcpChanges.
   * sign: the proof for that change, over what the App remembers, never over something of the page; each one asks for
   * Touch ID or the Mac's password. done: the server said yes, so it is written as on. Asked again within 5 minutes
   * after an error, ask gives the same answer at once.
   */
  mcp_change_ask: { input: z.strictObject({ id: LocalId, ...signedInAs }), output: mcpPrepared },
  mcp_change_sign: { input: z.strictObject({ id: LocalId, change_id: McpChangeId, issued_at: timestamp, ...signedInAs }),
    output: z.object({ proof: desktopProof, bridge_id: BridgeId }) },
  mcp_change_done: { input: z.strictObject({ id: LocalId }), output: localExtensions },
  /** The server was told that this one is off: it is no longer in offs_waiting. */
  mcp_off_sent: { input: z.strictObject({ server_key: McpServerKey }), output: localExtensions },
  computer_use_get: { input: empty, output: computerUseSettings },
  computer_use_set: { input: computerUseSet, output: computerUseSettings },
  open_system_settings: { input: systemSettingsPane, output: ok },
  computer_use_active: { input: empty, output: computerUseActive },
  /** The built-in Bridge's id (null: not paired), so a page shows a computer_use card's approve only on its Mac. */
  this_bridge: { input: empty, output: z.object({ bridge_id: BridgeId.nullable(), repair_needed: z.boolean() }) },
  /** At pairing: a new key pair; the public key goes with bridgePair (bridge.ts). */
  desktop_key_new: { input: empty, output: z.object({ desktop_key: desktopKey }) },
  desktop_confirm: { input: desktopConfirm, output: z.object({ proof: desktopProof, bridge_id: BridgeId }) },
  work_limits_get: { input: empty, output: workLimits },
  work_limits_set: { input: workLimits, output: workLimits },
  agent_browser_state: { input: empty, output: agentBrowserState },
  agent_browser_press: { input: agentBrowserPress, output: agentBrowserState },
} as const;
export type DesktopCommand = keyof typeof desktopCommands;
export type DesktopInput<C extends DesktopCommand> = z.input<(typeof desktopCommands)[C]['input']>;
export type DesktopOutput<C extends DesktopCommand> = z.infer<(typeof desktopCommands)[C]['output']>;
