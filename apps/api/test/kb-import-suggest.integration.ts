import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb } from '../src/db.ts';
import { looksSensitive, sensitiveNameWords, suggestLevel } from '../src/kb-import-suggest.ts';
import type { FolderFacts, SourceAudience } from '../src/kb-import-suggest.ts';

const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to a migrated test database');
const admin = openDb(adminUrl);
after(() => admin.destroy());

const few: SourceAudience = { complete: true, ownerOnly: false, domains: [], linkAnyone: false };
const wide: SourceAudience = { ...few, domains: ['firma.test'] };
const suggest = (facts: Partial<FolderFacts>) =>
  suggestLevel({ folder: '產品', sensitiveNames: 0, looksPersonal: false, audiences: [wide], ...facts });

void test('the sensitive names and the suggestion are the shared ones', () => {
  const names = ['薪資', '人事', '合約', '財報', '報價', '身分證', '存摺'];
  assert.deepEqual([...sensitiveNameWords], names);
  for (const name of names) {
    assert.equal(looksSensitive('2026' + name + '表'), true, name);
    assert.deepEqual(suggest({ folder: name }), { level: 'confidential', reasons: ['sensitive_name'] }, name);
  }
  assert.equal(looksSensitive('產品'), false);

  const cases: [string, Partial<FolderFacts>, ReturnType<typeof suggestLevel>][] = [
    ['the whole domain', {}, { level: 'internal', reasons: ['source_domain'] }],
    ['a link anyone can open', { audiences: [{ ...few, linkAnyone: true }] }, { level: 'internal', reasons: ['source_link'] }],
    ['a sensitive file name', { sensitiveNames: 1 }, { level: 'confidential', reasons: ['sensitive_name'] }],
    ['somebody\'s notes', { looksPersonal: true }, { level: 'confidential', reasons: ['looks_personal'] }],
    ['only its owner', { audiences: [{ ...few, ownerOnly: true }] }, { level: 'confidential', reasons: ['source_owner_only'] }],
    ['a few people', { audiences: [wide, few] }, { level: 'confidential', reasons: ['source_few'] }],
    ['no list', { audiences: [wide, null] }, { level: 'confidential', reasons: ['source_unreadable'] }],
    ['a part of a list', { audiences: [{ ...wide, complete: false }] }, { level: 'confidential', reasons: ['source_unreadable'] }],
    ['no documents', { audiences: [] }, { level: 'confidential', reasons: [] }],
    ['several', { sensitiveNames: 2, looksPersonal: true, audiences: [few, null] },
      { level: 'confidential', reasons: ['sensitive_name', 'looks_personal', 'source_few', 'source_unreadable'] }],
  ];
  for (const [name, facts, expected] of cases) assert.deepEqual(suggest(facts), expected, name);
});

void test('the server\'s sensitive words are the database\'s words', async () => {
  const words = (await sql<{ word: string }>`select word from kb_sensitive_name_words`.execute(admin)).rows.map(({ word }) => word);
  assert.deepEqual(words.sort(), [...sensitiveNameWords].sort());
});
