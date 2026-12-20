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

  it('a move or rename record that names a document or its path is refused', () => {
    const named = [{ path: '別處/新名.md' }, { name: '新名' }, { from_path: '原處/舊名.md' }, { to_path: '別處/新名.md' },
      { updated: ['kbd_fakelinker'] }];
    for (const extra of named) {
      expect(move({ ...moved, updated_doc_count: 1, ...extra }), JSON.stringify(extra)).toThrow();
      expect(rename({ ...renamed, updated_doc_count: 1, ...extra }), JSON.stringify(extra)).toThrow();
    }
  });
});

describe('applied import preview audit records', () => {
  it('accepts short and maximum-length user ids and refuses other ids', () => {
    const preview_id = 'kip_' + 'a'.repeat(32);
    const applied = (new_reader_ids: string[]) => () => parseAuditInput({
      ...base, objectId: preview_id, action: 'kb.import_preview_applied',
      metadata: { preview_id, confirmed: [], space_ids: ['ksp_' + 'b'.repeat(24)], new_reader_ids,
        hidden_readers: 0, hidden_new_readers: 0 },
    });

    expect(applied(['usr_a', 'usr_' + 'x'.repeat(64)])).not.toThrow();
    for (const id of ['usr_', 'agt_fake', 'usr_has space', 'usr_' + 'x'.repeat(65)]) {
      expect(applied([id]), id).toThrow();
    }
  });
});
