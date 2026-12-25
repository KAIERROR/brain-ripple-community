// Copyright (c) 2026 貝爾科技有限公司
// A move or rename record counts the documents whose links it rewrote and never names one: updated_doc_count is a
// whole number of 0 or more, optional on a move (only a move under a new file name has it) and always on a rename.
import { describe, expect, it } from 'vitest';
import { parseAuditInput } from './schema.ts';

const base = { tenantId: 'tnt_fakekbaudit', actorId: 'usr_fakekbaudit', objectId: 'kbd_fakekbaudit' };
const operation_id = 'kbo_' + 'a'.repeat(24);
const moved = { rev: 2, from_space_id: 'ksp_fakefrom', to_space_id: 'ksp_faketo', from_level: 'public', to_level: 'internal',
  operation_id };
const renamed = { rev: 2, from_path_hash: 'b'.repeat(64), to_path_hash: 'c'.repeat(64), operation_id };
const move = (metadata: object) => () => parseAuditInput({ ...base, action: 'kb.doc_moved', metadata });
const rename = (metadata: object) => () => parseAuditInput({ ...base, action: 'kb.doc_renamed', metadata });

describe('knowledge move and rename audit records', () => {
  it('a move record passes without updated_doc_count, with 0 and with a count', () => {
    expect(move(moved)).not.toThrow();
    expect(move({ ...moved, updated_doc_count: 0 })).not.toThrow();
    expect(move({ ...moved, updated_doc_count: 3 })).not.toThrow();
  });

  it('a rename record always carries updated_doc_count, 0 included', () => {
    expect(rename({ ...renamed, updated_doc_count: 0 })).not.toThrow();
    expect(rename({ ...renamed, updated_doc_count: 2 })).not.toThrow();
    expect(rename(renamed)).toThrow();
  });

  it('updated_doc_count takes a whole number of 0 or more only', () => {
    for (const count of [-1, 1.5, '1', null, [1]]) {
      expect(move({ ...moved, updated_doc_count: count }), JSON.stringify(count)).toThrow();
      expect(rename({ ...renamed, updated_doc_count: count }), JSON.stringify(count)).toThrow();
    }
  });

  it('a move record says whether more people read the document, or nothing in a record from before it was asked', () => {
    for (const grew of [true, false]) expect(move({ ...moved, readers_grew: grew })).not.toThrow();
    expect(parseAuditInput({ ...base, action: 'kb.doc_moved', metadata: { ...moved, readers_grew: true } }).metadata)
      .toEqual({ ...moved, readers_grew: true });
    for (const other of [3, 'true', null, ['usr_fakekbaudit']]) {
      expect(move({ ...moved, readers_grew: other }), JSON.stringify(other)).toThrow();
    }
    expect(rename({ ...renamed, updated_doc_count: 0, readers_grew: true })).toThrow();
  });

  it('a move or rename record that names a document or its path is refused', () => {
    const named = [{ path: '別處/新名.md' }, { name: '新名' }, { from_path: '原處/舊名.md' }, { to_path: '別處/新名.md' },
      { updated: ['kbd_fakelinker'] }];
    for (const extra of named) {
      expect(move({ ...moved, updated_doc_count: 1, ...extra }), JSON.stringify(extra)).toThrow();
      expect(rename({ ...renamed, updated_doc_count: 1, ...extra }), JSON.stringify(extra)).toThrow();
    }
  });
});

// A folder setting record says that the folder was frozen with owner_left: true, and with nothing else.
const setting = (metadata: object) => () => parseAuditInput({ ...base, objectId: 'ksp_fakekbaudit', action: 'kb.space_updated',
  metadata: { kind: 'personal', classification: 'confidential', ...metadata } });

describe('knowledge folder setting audit records', () => {
  it('a setting of a frozen folder passes with owner_left: true, and one of any folder without it', () => {
    expect(setting({ owner_left: true })).not.toThrow();
    expect(setting({})).not.toThrow();
  });

  it('owner_left takes true only', () => {
    for (const value of [false, 'true', 1, null]) expect(setting({ owner_left: value }), JSON.stringify(value)).toThrow();
  });
});
