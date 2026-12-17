import { describe, expect, it } from 'vitest';
import {
  memoryBridgeSave, memoryExternalCode, memoryLooksSecret, memoryToolCode, memoryToolIsInternal, memoryUpdate,
} from './memory.ts';

describe('memoryLooksSecret', () => {
  it.each(['密碼：abc123', '密碼 abc123', 'password is hunter22', 'PIN: 4821', 'PIN碼 4821', '驗證碼 482913', 'OTP=771204',
    '482913 是驗證碼', '  482913  ', 'Wi-Fi 密碼是 fake-pass-99'])('refuses %s', (body) => {
    expect(memoryLooksSecret(body)).toBe(true);
  });
  it.each(['週報用表格，重點放最前面', '2026 年的預算 50000 元', 'pinned 的說明放上面', '電話分機 12', '客戶喜歡簡短回覆'])(
    'keeps %s', (body) => {
      expect(memoryLooksSecret(body)).toBe(false);
    });
});

describe('memoryToolIsInternal', () => {
  it('knows the knowledge, memory and task tools, not Drive or the web', () => {
    expect(['mcp__kb__kb_search', 'mcp__kb__kb_read', 'mcp__memory__save', 'mcp__task__progress'].every(memoryToolIsInternal)).toBe(true);
    expect(['mcp__kb__drive_search', 'WebFetch', 'mcp__kb__kb_search_more', 'Bash'].some(memoryToolIsInternal)).toBe(false);
  });
});

describe('memoryToolCode (預審必修 2)', () => {
  it('keeps an identifier-shaped name and stores anything else as tool:other, which always parses again', () => {
    expect(memoryToolCode('WebFetch')).toBe('tool:WebFetch');
    expect(memoryToolCode('mcp__kb__drive_search')).toBe('tool:mcp__kb__drive_search');
    for (const name of ['Web\nFetch', 'a\u0000b', 'has space', '工具', 'x'.repeat(101)]) {
      expect(memoryToolCode(name)).toBe('tool:other');
    }
    expect(memoryExternalCode.safeParse('tool:Web\nFetch').success).toBe(false);
    expect(memoryExternalCode.safeParse('tool:other').success).toBe(true);
    expect(memoryExternalCode.safeParse('dispatched').success).toBe(true);
  });
});

describe('contracts', () => {
  it('a Bridge save names no Agent or owner', () => {
    expect(memoryBridgeSave.safeParse({ body: '記住', agent_id: 'agt_x' }).success).toBe(false);
    expect(memoryBridgeSave.safeParse({ body: '記住', owner_id: 'usr_x' }).success).toBe(false);
    expect(memoryBridgeSave.parse({ body: '記住' }).tools_used).toBeUndefined();
  });
  it('an update changes something', () => {
    expect(memoryUpdate.safeParse({ updated_at: '2026-12-11T00:00:00.000Z' }).success).toBe(false);
    expect(memoryUpdate.safeParse({ pinned: true, updated_at: '2026-12-11T00:00:00.000Z' }).success).toBe(true);
  });
});
