import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { aiExcludeDefaults } from '@brain-ripple/contracts/kb';

import { AiExcludeForm } from './ai-exclude-settings.tsx';

test('shows every fixed default and the workspace patterns, one per line', () => {
  const html = renderToStaticMarkup(<AiExcludeForm busy={false} onSave={vi.fn()}
    settings={{ defaults: [...aiExcludeDefaults], patterns: ['人資/薪資/*', '*報價*'] }} />);
  for (const pattern of aiExcludeDefaults) expect(html).toContain('<code>' + pattern + ' </code>');
  expect(html).toContain('人資/薪資/*\n*報價*');
  expect(html).toContain('即使員工本人有權限');
  expect(html).toContain('這份清單只管 AI：人照原本的權限，還是能看、改、刪知識庫裡的這些文件，文件旁會標「AI 不讀」。');
  expect(html).toContain('看不到上層資料夾的 Drive 檔案（例如別人單獨分享給你的檔案），AI 不讀；沒有這種規則時只比對檔名。');
});
