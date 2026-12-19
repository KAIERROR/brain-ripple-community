import { useEffect, useState } from 'react';

import type { Category } from './nav/nav-model.ts';

export const pageHints: Record<Category, string> = {
  home: '等你決定的事、正在進行的工作，都列在這一頁。',
  agents: '在這裡和你的 Agent 說話，或新增一個。',
  chat: '在這裡和同事用頻道、私訊討論。',
  work: '在這裡看工作的進度，和做過的決定。',
  schedules: '在這裡安排 Agent 在固定時間做的事。',
  files: '在這裡看 Agent 回答時會查的公司文件。',
  tables: '在這裡和同事一起填、一起查資料表。',
};

export type HintStore = Pick<Storage, 'getItem' | 'setItem'>;
const browserStore = (): HintStore | undefined => {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
};
const hintKey = (me: string, page: Category) => `br-page-hint:${page}:${me}`;
export function hintSeen(me: string, page: Category, store = browserStore()) {
  try { return store?.getItem(hintKey(me, page)) === '1'; } catch { return false; }
}
export function saveHintSeen(me: string, page: Category, store = browserStore()) {
  try { store?.setItem(hintKey(me, page), '1'); } catch { /* private mode: shown again next time */ }
}

/** One line the first time a person opens a section in this browser. Give it a key per section. */
export function PageHint({ me, page }: { me: string; page: Category }) {
  const [shown, setShown] = useState(() => !hintSeen(me, page));
  useEffect(() => { saveHintSeen(me, page); }, [me, page]);
  if (!shown) return null;
  return (
    <p className="page-hint">
      <span>{pageHints[page]}</span>
      <button type="button" aria-label="關掉說明" onClick={() => { setShown(false); }}>×</button>
    </p>
  );
}
