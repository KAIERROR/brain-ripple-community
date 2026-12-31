// Why a local task does not start in its working folder, and what its person reads about it.
import { notStarted, onThisMac, sentence, taskHead } from './protected-links.ts';

export type BlockedFolder =
  | { why: 'git' | 'head' }
  /** `name`: what the person sees in the list of authorized folders. */
  | { why: 'authorized'; name: string };

/** This goes to the service and stays in the conversation, so it says the reason and never where the folder is. */
export function blockedFolderText(blocked: BlockedFolder) {
  switch (blocked.why) {
    case 'git':
      return `${onThisMac}工作資料夾或它的上層有 \`.git\`，${notStarted}先看過是不是你要的東西，再把 \`.git\` 移到別的地方，然後再交辦一次。`;
    case 'head': return taskHead;
    case 'authorized':
      return sentence(name => `授權資料夾「${name}」包住了 Agent 的工作資料夾，${notStarted}`
        + '請到跑本機工作的 Mac，在桌面 App 撤銷這個授權，再交辦一次。', blocked.name);
  }
}
