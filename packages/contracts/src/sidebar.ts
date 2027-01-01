import { z } from 'zod';

import { AgentId } from './ids.ts';

const timestamp = z.iso.datetime({ offset: true });

// ---- Pinned categories ------------------------------------------------------------------------------------------

export const navCategory = z.enum(['home', 'agents', 'chat', 'work', 'schedules', 'files', 'usage', 'tables']);
export type NavCategory = z.infer<typeof navCategory>;
export const defaultPinned: readonly NavCategory[] = ['home', 'agents', 'chat'];

const pinnedList = navCategory.array().max(navCategory.options.length)
  .refine((items) => new Set(items).size === items.length, { message: 'each category once' });

// GET sidebarApiPaths.prefs → 200 sidebarPrefs. PUT sidebarApiPaths.prefs sidebarPrefsUpdate → 200 sidebarPrefs.
export const sidebarPrefs = z.object({
  /** Pinned categories in the person's order. Empty is allowed (everything under 「更多」). */
  pinned: navCategory.array(),
  /** null = never saved: pinned is defaultPinned. */
  updated_at: timestamp.nullable(),
});
export type SidebarPrefs = z.infer<typeof sidebarPrefs>;
/** Replaces the whole list. Last write wins (one person, a few devices; no version check). */
export const sidebarPrefsUpdate = z.strictObject({
  pinned: pinnedList,
  only_if_unsaved: z.literal(true).optional(),
});

// ---- Agent folders ----------------------------------------------------------------------------------------------

export const AgentFolderId = z.string().regex(/^afd_[A-Za-z0-9_-]{1,64}$/);
export type AgentFolderId = z.infer<typeof AgentFolderId>;

/** The two folders every person has. They cannot be renamed or deleted, only moved in the folder order. */
export const systemFolder = z.enum(['pinned', 'archived']);
export const systemFolderNames: Record<z.infer<typeof systemFolder>, string> = { pinned: '置頂', archived: '封存' };
export const agentFolderMax = 50;
export const stripInvisible = (text: string) => text.replace(/\p{Default_Ignorable_Code_Point}/gu, '');
/** For a name people read (folder, Agent name, Agent title): no control or format character (invisible ones, ones that
 *  turn the reading direction, NUL) except the two that emoji are made with, no line or paragraph separator (U+2028,
 *  U+2029), and something in it other than spaces, those that show as one (U+2800, U+13441, U+13442, U+16FE4, U+1D159)
 *  and default-ignorable characters. Agent names
 *  and titles have the same rule in the database: br_text_readable, migration 212. */
export const readableText = (text: string) =>
  /^(?:[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\u200d|\ufe0f)*$/u.test(text) && /[^\s\u{16fe4}\u2800\u{13441}\u{13442}\u{1d159}]/u.test(stripInvisible(text));
/** What counts when two names are compared: not the width, the letter case or a default-ignorable character. */
export const nameKey = (name: string) => stripInvisible(stripInvisible(name).normalize('NFKC').toLowerCase());
export const agentFolderName = z.string().trim().min(1).max(40)
  .refine(readableText, { message: 'no control or format characters, no line or paragraph separators, and something to see' });

export const agentFolderRecord = z.object({
  id: AgentFolderId,
  /** The shown name; for a system folder always systemFolderNames[system]. */
  name: z.string(),
  system: systemFolder.nullable(),
  /** 0-based place in the person's folder order. */
  position: z.number().int().nonnegative(),
  /** Visible agents in this folder, the most recently filed last. An agent is in at most one folder. */
  agent_ids: AgentId.array(),
});
export type AgentFolder = z.infer<typeof agentFolderRecord>;
export const defaultFolderNames = { personal: '個人 Agent', team: '公司 Agent' } as const;
/** All the caller's folders in order; the two system folders are always there (created on first use). Agents in
 *  no folder are the rest of GET /api/agents. */
export const agentFolderList = z.object({ items: agentFolderRecord.array() });

// POST sidebarApiPaths.folders agentFolderCreate → 201 agentFolderRecord (added last, empty).
export const agentFolderCreate = z.strictObject({ name: agentFolderName });
// PATCH sidebarApiPaths.folder(id) agentFolderRename → 200 agentFolderRecord. A system folder → 400 system_folder.
export const agentFolderRename = z.strictObject({ name: agentFolderName });
// DELETE sidebarApiPaths.folder(id) → 204; its agents go back to no folder. A system folder → 400 system_folder.
// PUT sidebarApiPaths.folderOrder agentFolderOrder → 200 agentFolderList. Must list every folder of the caller exactly
// once (another device added or deleted one meanwhile → 409 stale_order; the screen reloads the list).
export const agentFolderOrder = z.strictObject({
  folder_ids: AgentFolderId.array().max(agentFolderMax + 2)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'each folder once' }),
});
export const agentFiling = z.strictObject({ folder_id: AgentFolderId });

export const agentFolderRefusal = z.enum([
  'name_taken', // the caller already has a folder with this name (case-insensitive), or it is 置頂 or 封存
  'too_many', // agentFolderMax folders of the caller's own already
  'system_folder', // 置頂 and 封存 cannot be renamed or deleted
  'stale_order', // 409: the order did not list exactly the caller's folders (changed on another device)
  'staff_folder',
]);
export type AgentFolderRefusal = z.infer<typeof agentFolderRefusal>;
export const agentFolderRefusalMessages: Record<AgentFolderRefusal, string> = {
  name_taken: '已經有同名的資料夾。',
  too_many: `資料夾最多 ${String(agentFolderMax)} 個。`,
  system_folder: '「置頂」和「封存」不能改名或刪除。',
  stale_order: '資料夾在別的裝置改過了，已重新載入，請再排一次。',
  staff_folder: '幕僚只能放進「置頂」或「封存」。',
};

export const sidebarApiPaths = {
  prefs: '/api/me/sidebar',
  folders: '/api/agent-folders',
  folder: (id: string) => '/api/agent-folders/' + encodeURIComponent(id),
  folderOrder: '/api/agent-folders/order',
  file: (agentId: string) => '/api/agent-folders/agents/' + encodeURIComponent(agentId),
  conversations: '/api/agent-conversations',
  conversationRead: (agentId: string) => '/api/agent-conversations/' + encodeURIComponent(agentId) + '/read',
} as const;


/** Characters of the preview; the server cuts there and ends a cut preview with 「…」. */
export const agentConversationPreviewMax = 80;
/** Unread at most this; more reads as 99+ (unread_more). */
export const agentConversationUnreadMax = 99;

export const agentConversationRecord = z.object({
  /** The Agent; for the 幕僚 thread the caller's own 幕僚 agent id. */
  agent_id: AgentId,
  staff: z.boolean(),
  last_message: z.object({
    id: z.string(),
    /** user: the caller wrote it; staff: the Agent (or 幕僚) did. */
    role: z.enum(['user', 'staff']),
    preview: z.string().max(agentConversationPreviewMax + 1),
    created_at: timestamp,
  }).nullable(),
  unread: z.number().int().min(0).max(agentConversationUnreadMax),
  /** More than agentConversationUnreadMax unread: show 99+. */
  unread_more: z.boolean(),
});
export type AgentConversation = z.infer<typeof agentConversationRecord>;
// GET sidebarApiPaths.conversations → 200 agentConversationList: the 幕僚 first, then the rest in GET /api/agents order.
export const agentConversationList = z.object({ items: agentConversationRecord.array() });
// POST sidebarApiPaths.conversationRead(agentId) agentConversationRead → 200 agentConversationRecord. Marks the
// thread read up to message_id (default: its last message now); a position never moves back. An Agent the caller
// cannot use now, or a message not in this thread, answers 404.
export const agentConversationRead = z.strictObject({ message_id: z.string().regex(/^stm_[A-Za-z0-9_-]{1,64}$/).optional() });

