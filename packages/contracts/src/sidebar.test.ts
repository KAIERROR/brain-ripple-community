import { describe, expect, test } from 'vitest';

import {
  agentFiling, agentFolderCreate, agentFolderOrder, agentFolderRefusal, agentFolderRefusalMessages, defaultPinned, nameKey, navCategory,
  sidebarApiPaths, sidebarPrefsUpdate, systemFolderNames,
} from './sidebar.ts';

describe('pinned categories', () => {
  test('the default order holds only known categories', () => {
    expect(defaultPinned).toEqual(['home', 'agents', 'chat']);
    for (const category of defaultPinned) expect(navCategory.safeParse(category).success).toBe(true);
    expect(defaultPinned).not.toContain('usage');
  });

  test('any order, none or all; each once; nothing unknown; 更多 is not a category', () => {
    expect(sidebarPrefsUpdate.parse({ pinned: ['files', 'home'] }).pinned).toEqual(['files', 'home']);
    expect(sidebarPrefsUpdate.safeParse({ pinned: [] }).success).toBe(true);
    expect(sidebarPrefsUpdate.safeParse({ pinned: [...navCategory.options] }).success).toBe(true);
    expect(sidebarPrefsUpdate.safeParse({ pinned: ['home', 'home'] }).success).toBe(false);
    expect(sidebarPrefsUpdate.safeParse({ pinned: ['more'] }).success).toBe(false);
    expect(sidebarPrefsUpdate.safeParse({ pinned: ['home'], extra: 1 }).success).toBe(false);
  });
});

describe('Agent folders', () => {
  test('names are trimmed, 1–40 characters, no control characters', () => {
    expect(agentFolderCreate.parse({ name: '  客戶專案 ' }).name).toBe('客戶專案');
    expect(agentFolderCreate.safeParse({ name: '   ' }).success).toBe(false);
    expect(agentFolderCreate.safeParse({ name: 'x'.repeat(41) }).success).toBe(false);
    expect(agentFolderCreate.safeParse({ name: '甲\n乙' }).success).toBe(false);
    expect(agentFolderCreate.safeParse({ name: '甲\u200b乙' }).success).toBe(false); // zero-width space (Cf)
    expect(agentFolderCreate.safeParse({ name: '\u202e甲乙' }).success).toBe(false); // right-to-left override (Cf)
    for (const mark of ['\u202a', '\u202b', '\u202c', '\u202d', '\u2066', '\u2067', '\u2068', '\u2069', '\ufeff', '\u200e', '\u2028', '\u2029']) {
      expect(agentFolderCreate.safeParse({ name: '甲' + mark + '乙' }).success).toBe(false);
    }
  });

  test('emoji sequences are names: the zero-width joiner and the emoji variation selector, not alone', () => {
    for (const name of ['👨\u200d💻 工程', '❤\ufe0f 收藏', '👩\u200d👩\u200d👧']) {
      expect(agentFolderCreate.parse({ name }).name).toBe(name);
    }
    expect(agentFolderCreate.safeParse({ name: '\u200d' }).success).toBe(false);
    expect(agentFolderCreate.safeParse({ name: '\ufe0f\u200d' }).success).toBe(false);
    for (const name of ['\u2800', '\u{13441}', '\u{13442}', '\u{16fe4}', '\u{1d159}']) expect(agentFolderCreate.safeParse({ name }).success).toBe(false);
    expect(agentFolderCreate.safeParse({ name: '\u200d \u200d' }).success, 'only a space between them').toBe(false);
    for (const name of ['\u3164', '\u034f\ufe00', '\u{e0100}']) expect(agentFolderCreate.safeParse({ name }).success).toBe(false);
    // Still format characters, still refused: U+200C and the tag characters.
    for (const mark of ['\u200c', '\u{e0041}', '\u{e007f}']) {
      expect(agentFolderCreate.safeParse({ name: '甲' + mark + '乙' }).success).toBe(false);
    }
  });

  test('a name has one key whatever its width, letter case and default-ignorable characters; spaces count', () => {
    for (const name of ['ＱＡ 組', 'qa 組', 'Q\u200dA 組']) expect(nameKey(name)).toBe('qa 組');
    expect(nameKey('QA組')).not.toBe('qa 組');
  });

  test('the two system folders are 置頂 and 封存', () => {
    expect(systemFolderNames).toEqual({ pinned: '置頂', archived: '封存' });
  });

  test('an order lists each folder once; filing names one folder by id', () => {
    expect(agentFolderOrder.safeParse({ folder_ids: ['afd_a', 'afd_b'] }).success).toBe(true);
    expect(agentFolderOrder.safeParse({ folder_ids: ['afd_a', 'afd_a'] }).success).toBe(false);
    expect(agentFiling.safeParse({ folder_id: 'afd_a' }).success).toBe(true);
    expect(agentFiling.safeParse({ folder_id: 'agt_a' }).success).toBe(false);
  });

  test('every refusal has a fixed message, with no folder name in it', () => {
    for (const refusal of agentFolderRefusal.options) expect(agentFolderRefusalMessages[refusal]).toMatch(/。$/);
    expect(agentFolderRefusal.options).toContain('staff_folder');
  });

  test('paths encode ids', () => {
    expect(sidebarApiPaths.folder('afd_a')).toBe('/api/agent-folders/afd_a');
    expect(sidebarApiPaths.file('agt_a/b')).toBe('/api/agent-folders/agents/agt_a%2Fb');
  });
});
