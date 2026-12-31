// Why a local task does not start in its working folder: what its person reads about it, and what stays on this Mac.
import { notStarted, onThisMac, sentence, taskHead } from './protected-links.ts';

/** `path` is for this Mac only: the desktop app's own page, or the terminal of this Bridge. */
export type BlockedFolder =
  /** `path`: the folder that has it, for `.git` the working folder or one above it. */
  | { why: 'git' | 'head'; path: string }
  /** `path` and `name`: both as in the list of authorized folders, so that the person finds it there. */
  | { why: 'authorized'; path: string; name: string };

/** What the desktop app reads, on one line (JSON) whatever the folder is called; null: nothing is in the way. */
export const blockedFolderSaid = (blocked: BlockedFolder | null) =>
  ({ blocked_folder: blocked && { why: blocked.why, path: blocked.path } });

/** This goes to the service and stays in the conversation, so it says the reason, the name of an authorized folder and never a path. */
export function blockedFolderText(blocked: BlockedFolder, inApp: boolean) {
  const where = inApp ? '位置寫在那台 Mac 桌面 App 的「伺服器與桌面設定」。' : '位置寫在那台 Mac 跑 Bridge 的終端機裡。';
  switch (blocked.why) {
    case 'git':
      return `${onThisMac}工作資料夾或它的上層有 \`.git\`，${notStarted}先看過是不是你要的東西，再把 \`.git\` 移到別的地方，然後再交辦一次。${where}`;
    case 'head': return taskHead + where;
    case 'authorized':
      return sentence(name => `授權資料夾「${name}」包住了 Agent 的工作資料夾，${notStarted}`
        + '請到跑本機工作的 Mac，在桌面 App 撤銷這個授權，再交辦一次。', blocked.name);
  }
}
