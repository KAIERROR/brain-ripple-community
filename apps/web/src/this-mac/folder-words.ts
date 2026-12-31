// What the folder settings say about the tasks that use a folder: what was changed, what the tasks were asked to do and
// what is seen now. A program that a command left behind may not be seen, so nothing here says that everything has
// ended, and each text about a folder that was revoked or narrowed says what does make sure of it.
import type { DesktopOutput, LocalWorkWithdrawn } from '@brain-ripple/contracts/desktop';

type Folder = Pick<DesktopOutput<'folders_list'>['items'][number], 'id' | 'name' | 'path'>;
export type Stopping = NonNullable<DesktopOutput<'folders_list'>['stopping']>[number];
type Change = Stopping['change'];

export const restartText = '如果工作在背景留下程式，重新開機可以確定停止。';
export const restartBeforeText = '如果之前的工作在背景留下程式，重新開機可以確定停止。';
export const restartNowText = '要確定停下來，請把這台 Mac 重新開機。';
/** After a revoke of which there is no note. */
export const notNotedText = '這台 Mac 沒辦法留下紀錄，之後用到剛撤銷的資料夾的 MCP，可能不先問你就啟動。';
export const innerFolderText = '裡面另外授權的資料夾，照自己的設定，還可以用。';
/** stoppingText asks for a restart when the list was read this long after `since` or, without it, after `seenAt`. */
const restartAfterMs = 60_000;

const words: Record<Change, { done: string; late: string; asks: string; use: string }> = {
  revoked: { done: '已撤銷，新的工作不能再用。', late: '已經撤銷，新的工作不能再用。', asks: '撤銷後會要求它們停下來', use: '讀寫' },
  staff_only: {
    done: '已改成只給幕僚，個人 Agent 的新工作不能再用。', late: '已經改成只給幕僚，個人 Agent 的新工作不能再用。', asks: '這次修改會要求它們停下來', use: '讀寫',
  },
  read_only: { done: '已改成唯讀，新的工作不能再寫入。', late: '已經改成唯讀，新的工作不能再寫入。', asks: '這次修改會要求它們停下來', use: '寫入' },
};
const outerText = (outer: string) => `這個資料夾的單獨設定已經拿掉。它在「${outer}」裡面，會照「${outer}」的設定使用。`;

/** The question before a change that tasks are in the way of. No name: all folders. */
export const askText = (change: Change, name?: string) =>
  `有工作，或之前的工作留下的程式，正在使用${name === undefined ? '這些資料夾' : `「${name}」`}。${words[change].asks}，已寫出的檔案不會收回。${restartText}`;

/** The authorized folder closest around this one, and whether others are authorized inside it. */
export function around(id: string | undefined, folders: readonly Folder[]): { outer?: string; inner: boolean } {
  const path = folders.find(folder => folder.id === id)?.path;
  if (path === undefined) return { inner: false };
  const outer = folders.filter(folder => path.startsWith(folder.path + '/')).sort((a, b) => b.path.length - a.path.length).at(0);
  return { ...(outer && { outer: outer.name }), inner: folders.some(folder => folder.path.startsWith(path + '/')) };
}

/** A change that was made. `asked`: how many tasks the Bridge names for it. */
export const changedText = (change: Change, asked: number, { outer, inner }: { outer?: string; inner: boolean }) =>
  (outer === undefined ? words[change].done : outerText(outer))
  + (asked > 0 ? `已要求 ${String(asked)} 件正在使用的工作停下來。已寫出的檔案不會收回。${restartText}` : restartBeforeText)
  + (inner ? innerFolderText : '');

/** A folder that was revoked or narrowed, and that a task may still be using. */
export function stoppingText(item: Stopping & { seenAt: number }, now: number) {
  const { late, use } = words[item.change];
  const since = item.since === undefined ? item.seenAt : Date.parse(item.since);
  const changed = item.outer_name === undefined ? `「${item.name}」${late}` : outerText(item.outer_name);
  const first = item.authorized_again ? '' : changed + '但';
  const using = `可能還在${use}${item.authorized_again ? `「${item.name}」` : '這個資料夾'}。`;
  const inner = item.inner_granted ? innerFolderText : '';
  // Nothing is left that could be asked to stop, so this never says that somebody goes on asking.
  if (item.not_ended_cleanly) {
    return (item.authorized_again ? '' : changed) + 'Brain Ripple 上次沒有正常結束，沒辦法確認之前'
      + `${item.authorized_again ? `使用「${item.name}」` : ''}的工作都停了。請把這台 Mac 重新開機。${inner}`;
  }
  // Other tasks that use the folder may still be asked to stop. The page cannot tell, so this text does not say whether they are.
  if (item.restart_needed) return `${first}無法確認之前的工作是否停下來了，${using}${restartNowText}${inner}`;
  return `${first}${item.authorized_again ? '之前的工作還沒停下來' : '還有工作沒有停下來'}，現在${using}這一頁開著時會自己重新檢查。`
    + (now - since >= restartAfterMs ? restartNowText : restartText) + inner;
}

const withdrawnFirst = '你現在的身分不能用這台 Mac 上的資料夾';
const restartOnlyText = '請把這台 Mac 重新開機。';
/** The authorizations and tools stay on the list while the person may not use them. */
export const noEffectText = '這些授權和工具現在沒有作用。身分改回來以後會再生效，不想留的可以先撤銷或關掉。';

/** The person may not use local work now, or could not a moment ago and earlier work goes on. `seenAt`: when this page first saw it. */
export function withdrawnText({ withdrawn, given_back }: LocalWorkWithdrawn, seenAt: number, now: number): string | undefined {
  if (withdrawn === undefined) return undefined;
  if (withdrawn === 'stopped') return `${withdrawnFirst}，本機工作已經停止。已寫出的檔案不會收回。${restartText}`;
  if (withdrawn === 'restart_needed') return `${given_back ? '' : `${withdrawnFirst}。`}沒辦法確認之前的本機工作都停了，${restartOnlyText}`;
  return (given_back ? '之前的本機工作還沒停下來' : `${withdrawnFirst}，但還有本機工作沒有停下來`) + '，現在可能還在讀寫。我們會繼續停止它。'
    + (now - seenAt >= restartAfterMs ? restartOnlyText : '');
}

/** What was in the list of those above and is not any more. */
export const notSeenText = (item: Pick<Stopping, 'name' | 'inner_granted'>) =>
  `目前找不到之前的工作還在使用「${item.name}」。${restartBeforeText}${item.inner_granted ? innerFolderText : ''}`;

/** A folder that was added. With `outer_wider` a sentence on a restart follows, and with `in_use` one on the running tasks. */
export const addedText = (outerWider: DesktopOutput<'folder_add'>['outer_wider']) => '已授權。'
  + (outerWider === 'in_use' ? '正在跑的工作還是照原來的設定，新的設定從下一件工作開始。' : '') + (outerWider ? restartBeforeText : '');
