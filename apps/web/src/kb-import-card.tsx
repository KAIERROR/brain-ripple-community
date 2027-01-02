import { useState } from 'react';
import type { KbImportFolder, KbImportItem, KbImportReason } from '@brain-ripple/contracts/kb';
import type { DataLevel } from '@brain-ripple/contracts/policy';

import { levelNames, spaceName } from './kb-api.ts';
import type { KbImportPreview } from './kb-setup-api.ts';
import { tierName } from './tier-names.ts';

export const reasonTexts: Record<KbImportReason, string> = {
  sensitive_name: '資料夾名或文件路徑含有薪資、合約這類字',
  looks_personal: '名稱像是個人的資料夾',
  source_owner_only: '來源只有擁有者讀得到',
  source_few: '來源只分享給指定的人',
  source_unreadable: '來源沒有給出完整的分享名單',
  source_domain: '來源分享給整個網域',
  source_link: '來源開了知道連結的人都能讀',
};

type Reader = Extract<KbImportItem, { kind: 'new_readers' }>['readers'][number];
const levelOrder: readonly DataLevel[] = ['public', 'internal', 'confidential', 'secret'];

/** What has to be confirmed: the server's items, nothing the page works out itself. */
export const itemsOf = (preview: KbImportPreview) => preview.folders.flatMap(folder => folder.items);
/** Every item the server listed is ticked. */
export const mayApply = (items: readonly KbImportItem[], ticked: ReadonlySet<string>) => items.every(item => ticked.has(item.item_id));
/** What is sent back: the ids of the server's items that are ticked, nothing else. */
export const confirmedOf = (items: readonly KbImportItem[], ticked: ReadonlySet<string>) =>
  items.flatMap(item => ticked.has(item.item_id) ? [item.item_id] : []);

const readerName = (reader: Reader) => reader.is_you ? '你' : reader.name;
const readerLine = (reader: Reader) =>
  `${readerName(reader)}（${tierName(reader.tier)}）：${String(reader.doc_count)} 份，最高「${levelNames[reader.highest_level]}」`;

function hiddenReaderCount(folder: KbImportFolder) {
  // Items can count the same readers as the folder and each other.
  return Math.max(folder.hidden_readers, folder.hidden_new_readers, ...folder.items.map(item => {
    if (item.kind === 'new_readers') return item.hidden_new_readers;
    return item.kind === 'source_unreadable' ? item.hidden_readers : 0;
  }));
}

function folderChanges(previous: KbImportFolder, next: KbImportFolder) {
  const previousIds = new Set(previous.readers_after.map(reader => reader.user_id));
  const nextIds = new Set(next.readers_after.map(reader => reader.user_id));
  const added = next.readers_after.filter(reader => !previousIds.has(reader.user_id));
  const removed = previous.readers_after.filter(reader => !nextIds.has(reader.user_id));
  const changes = levelOrder.filter(level => previous.levels_after[level] !== next.levels_after[level])
    .map(level => `${levelNames[level]}從 ${String(previous.levels_after[level])} 份變 ${String(next.levels_after[level])} 份`);
  if (added.length) changes.push('多了 ' + added.map(readerName).join('、'));
  if (removed.length) changes.push('少了 ' + removed.map(readerName).join('、'));
  return changes;
}

export function refreshedConfirmations(previous: KbImportPreview, next: KbImportPreview,
  previousOutcome: string, nextOutcome: string, confirmed: readonly string[]) {
  // The API parses both responses with the same schema. Keep array order and compare every folder field.
  const sameFolders = JSON.stringify(previous.folders) === JSON.stringify(next.folders);
  if (!sameFolders || previousOutcome !== nextOutcome) {
    const changes = next.folders.flatMap(folder => {
      const before = previous.folders.find(candidate => candidate.space_id === folder.space_id);
      return before ? folderChanges(before, folder) : [];
    });
    if (previousOutcome !== nextOutcome) changes.unshift('設定後的讀取對象說明已變更');
    return { confirmed: [], message: changes.length
      ? `有變動，請重新確認：${changes.join('；')}。請重看整份預覽。`
      : '內容有變動，請重看一次。' };
  }
  const hidden = next.folders.map(hiddenReaderCount).filter(count => count > 0);
  if (hidden.length) {
    const counts = hidden.map(count => `${String(count)} 位`).join('、');
    return { confirmed: [], message: `看得到的都和剛才一樣，不列名的人數也沒變（${counts}），但看不到是不是同一批人，請重新確認。` };
  }
  return { confirmed, message: '重新算過了，結果和剛才一樣。' };
}

export const itemTitle = (item: KbImportItem) => item.kind === 'new_readers' ? '會有人新讀到'
  : item.kind === 'below_suggestion' ? '等級比建議的低' : '來源看不出原本誰能讀';

/** One item, in counts and names only: which document is never said. */
export function itemText(item: KbImportItem) {
  if (item.kind === 'new_readers') {
    const named = item.readers.length > 0 ? `${String(item.readers.length)} 位成員會讀到來源沒有分享給他們的文件。` : '';
    const hidden = item.hidden_new_readers > 0
      ? `另有 ${String(item.hidden_new_readers)} 位是經由你看不到的頻道或群組，不列出名字。` : '';
    return named + hidden;
  }
  if (item.kind === 'below_suggestion') {
    const chosen = item.chosen_level ? `「${levelNames[item.chosen_level]}」` : '照每份文件自己標的';
    return `${String(item.doc_count)} 份文件會比建議的低：建議「${levelNames[item.suggested_level]}」，你選的是${chosen}。`
      + `原因：${item.reasons.map(reason => reasonTexts[reason]).join('、')}。`;
  }
  const hidden = item.hidden_readers > 0 ? `另有 ${String(item.hidden_readers)} 位是經由你看不到的頻道或群組，不列出名字。` : '';
  return `${String(item.doc_count)} 份文件的來源沒有給出完整的分享名單，看不出原本誰能讀。設好後讀得到的成員都列在下面。${hidden}`;
}

const itemReaders = (item: KbImportItem): readonly Reader[] => item.kind === 'below_suggestion' ? [] : item.readers;

function FolderFacts({ folder }: { folder: KbImportFolder }) {
  const levels = levelOrder.filter(level => folder.levels_after[level] > 0)
    .map(level => `${levelNames[level]} ${String(folder.levels_after[level])} 份`);
  const { source } = folder;
  const reasons = folder.suggestion_reasons.map(reason => reasonTexts[reason]).join('、');
  return (
    <div className="kb-import-facts">
      <p>{folder.doc_count} 份文件{levels.length > 0 && `，設好後：${levels.join('、')}`}。</p>
      <p>建議等級「{levelNames[folder.suggested_level]}」{reasons && `（${reasons}）`}。</p>
      {folder.sensitive_name_count > 0 && <p>有 {folder.sensitive_name_count} 份文件的路徑含有薪資、合約這類字（路徑不列出）。</p>}
      <p>來源：{source.complete_docs} 份有完整的分享名單，{source.unreadable_docs} 份沒有。
        {source.outside_accounts > 0 && `分享名單裡有 ${String(source.outside_accounts)} 個帳號不是成員。`}
        {source.groups > 0 && `分享給 ${String(source.groups)} 個群組。`}
        {source.domain_wide && '有文件分享給整個網域。'}
        {source.link_anyone && '有文件開了知道連結的人都能讀。'}</p>
      <details>
        <summary>設好後讀得到的成員：{folder.readers_after.length} 位{folder.hidden_readers > 0 && `，另有 ${String(folder.hidden_readers)} 位不列出名字`}</summary>
        <ul>
          {folder.readers_after.map(reader => (
            <li key={reader.user_id}>{readerLine(reader)}{reader.seen_in_source === false ? '。來源沒有分享給他們'
              : reader.seen_in_source === true ? '。來源原本就有分享' : '。來源看不出'}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

/** The preview of one waiting folder, and the admin's confirmation of each item the server listed. Nothing is ticked for
 *  them. Rendered with key={preview.preview_id}: the items of a new preview of the same folder have the same ids, and what
 *  was ticked for the old one only carries over when the full preview is unchanged. */
export function ImportPreviewCard({ preview, outcome, working, error, closed, again, onApply, onAgain, onBack,
  initialConfirmed, refreshMessage }: {
  preview: KbImportPreview;
  /** Who the setting gives the folder to, in one sentence. */
  outcome: string;
  working?: 'apply' | 'again' | undefined;
  error: string;
  /** The server refused this preview: it cannot be applied any more. */
  closed: boolean;
  /** A new preview may help. */
  again: boolean;
  onApply: (confirmed: string[]) => void;
  onAgain: (confirmed: string[]) => void;
  onBack: () => void;
  initialConfirmed?: readonly string[] | undefined;
  refreshMessage?: string | undefined;
}) {
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(initialConfirmed));
  const items = itemsOf(preview);
  const name = spaceName(preview.folders[0]?.folder ?? '');
  const busy = working !== undefined;
  const tick = (id: string, on: boolean) => {
    setTicked(current => {
      const next = new Set(current);
      if (on) next.add(id); else next.delete(id);
      return next;
    });
  };
  return (
    <div className="kb-setup-form kb-import-card" role="group" aria-label={'看過再套用：' + name}>
      <p><strong>「{name}」設好後誰讀得到</strong></p>
      <p>{outcome}</p>
      {refreshMessage && <p role="status">{refreshMessage}</p>}
      {preview.folders.map(folder => <FolderFacts key={folder.space_id} folder={folder} />)}
      {items.length > 0 ? (
        <fieldset disabled={busy || closed}>
          <legend>要你確認（{items.length} 項）</legend>
          <p className="muted">每一項都勾了才能套用。</p>
          {items.map(item => (
            <div key={item.item_id} className="kb-import-item">
              <label>
                <input type="checkbox" checked={ticked.has(item.item_id)}
                  onChange={event => { tick(item.item_id, event.currentTarget.checked); }} />
                {itemTitle(item)}
              </label>
              <p>{itemText(item)}</p>
              {itemReaders(item).length > 0 && <ul>{itemReaders(item).map(reader => <li key={reader.user_id}>{readerLine(reader)}</li>)}</ul>}
            </div>
          ))}
        </fieldset>
      ) : <p>沒有要另外確認的項目。</p>}
      <p className="muted">這份預覽 24 小時內有效；成員、文件或分享變了，就要重新預覽。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button type="button" className="primary" disabled={busy || closed || !mayApply(items, ticked)}
          onClick={() => { onApply(confirmedOf(items, ticked)); }}>{working === 'apply' ? '套用中…' : '套用設定'}</button>
        {again && <button type="button" className="outline" disabled={busy}
          onClick={() => { onAgain(confirmedOf(items, ticked)); }}>{working === 'again' ? '預覽中…' : '重新預覽'}</button>}
        <button type="button" className="outline" disabled={busy} onClick={onBack}>回去改</button>
      </div>
    </div>
  );
}
