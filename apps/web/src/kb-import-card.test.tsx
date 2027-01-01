import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { kbImportPreview } from '@brain-ripple/contracts/kb';
import type { KbImportFolder, KbImportItem } from '@brain-ripple/contracts/kb';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { confirmedOf, ImportPreviewCard, itemsOf, mayApply, reasonTexts, refreshedConfirmations } from './kb-import-card.tsx';

const space = 'ksp_' + 'b'.repeat(24);
const ming = { user_id: 'usr_ming', name: '小明', tier: 'inner', doc_count: 2, highest_level: 'confidential', is_you: false } as const;
const me = { user_id: 'usr_core', name: '可可', tier: 'core', doc_count: 3, highest_level: 'secret', is_you: true } as const;
const newReaders: KbImportItem = { item_id: `${space}:new_readers`, kind: 'new_readers', readers: [ming], hidden_new_readers: 2 };
const below: KbImportItem = { item_id: `${space}:below_suggestion`, kind: 'below_suggestion', chosen_level: 'internal',
  suggested_level: 'confidential', doc_count: 1, reasons: ['sensitive_name', 'source_unreadable'] };
const unreadable: KbImportItem = { item_id: `${space}:source_unreadable`, kind: 'source_unreadable', doc_count: 2, readers: [me, ming],
  hidden_readers: 1 };
const previewOf = (items: KbImportItem[]) => kbImportPreview.parse({
  preview_id: 'kip_' + '1'.repeat(32), preview_version: 'a'.repeat(64), expires_at: '2026-12-21T00:00:00Z',
  folders: [{
    folder: '業務', space_id: space, setting: { kind: 'tenant', classification: 'internal' }, doc_count: 3,
    levels_after: { public: 0, internal: 2, confidential: 0, secret: 1 }, suggested_level: 'confidential',
    suggestion_reasons: ['sensitive_name', 'source_unreadable'], sensitive_name_count: 1,
    source: { complete_docs: 1, unreadable_docs: 2, outside_accounts: 1, groups: 3, link_anyone: true, domain_wide: false },
    readers_after: [{ ...me, seen_in_source: true }, { ...ming, seen_in_source: false }],
    hidden_readers: 4, hidden_new_readers: 2, items,
  }],
  needs_confirmation: items.length,
});
const nothing = () => undefined;
const card = (items: KbImportItem[], extra: { error?: string; closed?: boolean; again?: boolean } = {}) => renderToStaticMarkup(
  <ImportPreviewCard preview={previewOf(items)} outcome="設好後全公司的人就讀得到。" error={extra.error ?? ''}
    closed={extra.closed ?? false} again={extra.again ?? false} onApply={nothing} onAgain={nothing} onBack={nothing} />);
const applyButton = (html: string) => /<button[^>]*>套用設定<\/button>/.exec(html)?.[0] ?? '';

test('nothing on the card is ticked for the admin, and it cannot be applied until every item the server listed is', () => {
  const items = [newReaders, below, unreadable];
  const html = card(items);
  expect(html.match(/type="checkbox"/g)).toHaveLength(3);
  expect(html).not.toContain('checked=""');
  expect(html).toContain('要你確認（3 項）');
  expect(applyButton(html)).toContain('disabled=""');
  const ids = items.map(item => item.item_id);
  expect(mayApply(items, new Set())).toBe(false);
  expect(mayApply(items, new Set(ids.slice(1)))).toBe(false);
  expect(mayApply(items, new Set(ids))).toBe(true);
  // Nothing to confirm: applying is the only step left.
  const none = card([]);
  expect(none).toContain('沒有要另外確認的項目。');
  expect(none).not.toContain('type="checkbox"');
  expect(applyButton(none)).not.toContain('disabled');
  expect(mayApply([], new Set())).toBe(true);
});

test('only the ids of the server\'s items are sent back, in its order', () => {
  const items = itemsOf(previewOf([newReaders, below, unreadable]));
  expect(items.map(item => item.item_id)).toEqual([newReaders.item_id, below.item_id, unreadable.item_id]);
  const ticked = new Set([unreadable.item_id, 'ksp_' + 'c'.repeat(24) + ':new_readers', newReaders.item_id]);
  expect(confirmedOf(items, ticked)).toEqual([newReaders.item_id, unreadable.item_id]);
  expect(confirmedOf(items, new Set())).toEqual([]);
});

test('the card says who would read the folder and why each item is asked, in counts and names, never which document', () => {
  const html = card([newReaders, below, unreadable]);
  for (const said of ['「業務」設好後誰讀得到', '設好後全公司的人就讀得到。', '3 份文件，設好後：內部 2 份、極機密 1 份。',
    '建議等級「機密」（資料夾名或文件路徑含有薪資、合約這類字、來源沒有給出完整的分享名單）',
    '有 1 份文件的路徑含有薪資、合約這類字（路徑不列出）',
    '來源：1 份有完整的分享名單，2 份沒有。', '分享名單裡有 1 個帳號不是成員。', '分享給 3 個群組。', '有文件開了知道連結的人都能讀。',
    '設好後讀得到的成員：2 位，另有 4 位不列出名字',
    `小明（${defaultTierLabels.inner}）：2 份，最高「機密」。來源沒有分享給他們`, `你（${defaultTierLabels.core}）：3 份，最高「極機密」。來源原本就有分享`,
    '會有人新讀到', '1 位成員會讀到來源沒有分享給他們的文件。另有 2 位是經由你看不到的頻道或群組，不列出名字。',
    '等級比建議的低', '1 份文件會比建議的低：建議「機密」，你選的是「內部」。原因：資料夾名或文件路徑含有薪資、合約這類字、來源沒有給出完整的分享名單。',
    '來源看不出原本誰能讀', '2 份文件的來源沒有給出完整的分享名單', '另有 1 位是經由你看不到的頻道或群組',
    '每一項都勾了才能套用。', '24 小時內有效', '回去改']) expect(html).toContain(said);
  expect(html).not.toMatch(/\.md|薪資明細|分享給整個網域/);
  // The words are in the note about the 24 hours; the button is what is not offered.
  expect(html).not.toMatch(/<button[^>]*>重新預覽<\/button>/);
  // Each reason the server may give has words of its own.
  expect(new Set(Object.values(reasonTexts)).size).toBe(Object.keys(reasonTexts).length);
  const level = card([{ ...below, chosen_level: null }]);
  expect(level).toContain('你選的是照每份文件自己標的。');
});

test('a refused preview says why and cannot be applied; a new one is offered only when it may help', () => {
  const refused = card([], { error: '設定沒有套用：這份預覽已經超過 24 小時。', closed: true, again: true });
  expect(refused).toContain('role="alert">設定沒有套用：這份預覽已經超過 24 小時。');
  expect(applyButton(refused)).toContain('disabled=""');
  expect(refused).toMatch(/<button[^>]*>重新預覽<\/button>/);
  const ticked = card([newReaders], { closed: true });
  expect(ticked).toMatch(/<fieldset disabled="">/);
  expect(ticked).not.toMatch(/<button[^>]*>重新預覽<\/button>/);
});

const outcome = '設好後全公司的人就讀得到。';
const visibleReaders = { ...newReaders, hidden_new_readers: 0 };
const visiblePreview = previewOf([visibleReaders, below]);
const [previewFolder] = visiblePreview.folders;
if (previewFolder === undefined) throw new Error('Expected a folder in the preview fixture');
const visibleFolder = { ...previewFolder, hidden_readers: 0, hidden_new_readers: 0 };
const original = { ...visiblePreview, folders: [visibleFolder] };
const renewed = { ...original, preview_id: 'kip_' + '2'.repeat(32), preview_version: 'b'.repeat(64),
  expires_at: '2026-12-22T00:00:00Z' };
const ticks = [visibleReaders.item_id, below.item_id];
const refreshFolder = (folder: KbImportFolder) => refreshedConfirmations(original,
  { ...renewed, folders: [folder] }, outcome, outcome, ticks);

test('keeps checked items when only the preview metadata changes', () => {
  expect(refreshedConfirmations(original, renewed, outcome, outcome, ticks)).toEqual({
    confirmed: ticks, message: '重新算過了，結果和剛才一樣。',
  });
});

test('a newly listed reader clears confirmations and is named in the notice', () => {
  const refreshed = refreshFolder({ ...visibleFolder, readers_after: [...visibleFolder.readers_after,
    { ...ming, name: '小玲', user_id: 'usr_ling', seen_in_source: true }] });
  expect(refreshed.confirmed).toEqual([]);
  expect(refreshed.message).toContain('多了 小玲');
});

test('changes to folder facts require fresh confirmations', () => {
  const [firstReader, ...remainingReaders] = visibleFolder.readers_after;
  if (firstReader === undefined) throw new Error('Expected a reader in the preview fixture');
  for (const folder of [
    { ...visibleFolder, source: { ...visibleFolder.source, groups: visibleFolder.source.groups + 1 } },
    { ...visibleFolder, levels_after: { ...visibleFolder.levels_after, confidential: 1 } },
    { ...visibleFolder, suggestion_reasons: [] },
    { ...visibleFolder, readers_after: [{ ...firstReader, seen_in_source: null }, ...remainingReaders] },
    { ...visibleFolder, readers_after: visibleFolder.readers_after.toReversed() },
  ]) expect(refreshFolder(folder).confirmed).toEqual([]);
});

test('a changed item requires a fresh confirmation even with the same item id', () => {
  expect(refreshFolder({ ...visibleFolder, items: [visibleReaders, { ...below, doc_count: 2 }] }).confirmed).toEqual([]);
});

test('unlisted readers in either the folder or an item require fresh confirmations', () => {
  for (const folder of [
    { ...visibleFolder, hidden_readers: 1 },
    { ...visibleFolder, hidden_new_readers: 2 },
    { ...visibleFolder, items: [newReaders, below] },
    { ...visibleFolder, items: [visibleReaders, unreadable] },
  ]) {
    const starting = { ...original, folders: [folder] };
    const refreshed = refreshedConfirmations(starting, { ...renewed, folders: [folder] }, outcome, outcome, ticks);
    expect(refreshed.confirmed).toEqual([]);
    expect(refreshed.message).toMatch(/不列名的人數也沒變（[12] 位）/);
    expect(refreshed.message).not.toContain('結果和剛才一樣');
  }
});

test('a changed outcome sentence requires fresh confirmations', () => {
  const refreshed = refreshedConfirmations(original, renewed, outcome, '頻道成員就讀得到。', ticks);
  expect(refreshed.confirmed).toEqual([]);
  expect(refreshed.message).toContain('設定後的讀取對象說明已變更');
});

test('keeps only the items the admin checked', () => {
  expect(refreshedConfirmations(original, renewed, outcome, outcome, ticks.slice(0, 1)).confirmed).toEqual(ticks.slice(0, 1));
});

test('the card starts with only its supplied confirmations and announces the refresh', () => {
  const html = renderToStaticMarkup(
    <ImportPreviewCard preview={renewed} outcome={outcome} error="" closed={false} again={false}
      onApply={nothing} onAgain={nothing} onBack={nothing} initialConfirmed={ticks.slice(0, 1)}
      refreshMessage="重新算過了，結果和剛才一樣。" />,
  );
  expect(html.match(/checked=""/g)).toHaveLength(1);
  expect(applyButton(html)).toContain('disabled=""');
  expect(html).toContain('role="status">重新算過了，結果和剛才一樣。');
});
