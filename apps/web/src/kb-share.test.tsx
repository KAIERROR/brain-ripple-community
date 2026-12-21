import { kbLimitMessages } from '@brain-ripple/contracts/kb';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { ApiFailure } from './api.ts';
import { ShareConflict, httpKbApi } from './kb-api.ts';
import type { SharePanelProps } from './kb-share.tsx';
import { CompanyCopies, SharePanel, rangeNote, startLevel, suggestionNote } from './kb-share.tsx';

const spaces: SharePanelProps['spaces'] = [
  { space_id: 'ksp_public', space: '公開', kind: 'tenant', levels: ['public', 'internal', 'confidential', 'secret'] },
  { space_id: 'ksp_inner', space: '內部', kind: 'tenant', levels: ['internal', 'confidential'] },
  { space_id: 'ksp_room', space: '專案室', kind: 'channel', levels: ['public'] },
];
const noop = () => undefined;
const panel = (props: Partial<SharePanelProps>) => renderToStaticMarkup(<SharePanel spaces={spaces}
  suggestion={{ level: 'internal', by: 'default', reason: 'no_ai' }} copies={[]} spaceId="" level={undefined}
  busy={false} error="" onSpace={noop} onLevel={noop} onConfirm={noop} onReplace={noop} onCancel={noop} {...props} />);

test('the starting level is the suggestion, moved into the space\'s range', () => {
  expect(startLevel('internal', ['public', 'internal'])).toBe('internal');
  expect(startLevel('public', ['internal', 'confidential'])).toBe('internal');
  expect(startLevel('secret', ['public', 'internal'])).toBe('internal');
  expect(rangeNote('public', ['internal', 'confidential'])).toBe('這個空間最低是「內部」，所以從這裡開始。');
  expect(rangeNote('internal', ['public'])).toBe('你在這個空間最高只能選「公開」。');
  expect(rangeNote('internal', ['internal'])).toBe('');
});

test('a default is never shown as the AI\'s judgement', () => {
  expect(suggestionNote({ level: 'public', by: 'ai' })).toBe('AI 建議：公開（只看了標題和前 2,000 字，請自己確認）');
  expect(suggestionNote({ level: 'internal', by: 'default', reason: 'no_ai' }))
    .toBe('預設值：內部（還沒接上你的 AI，這不是 AI 的判斷）');
  expect(suggestionNote({ level: 'internal', by: 'default', reason: 'confidential' }))
    .toBe('預設值：內部（這份是機密以上，不交給 AI 判斷）');
  expect(suggestionNote({ level: 'internal', by: 'default', reason: 'excluded' }))
    .toBe('預設值：內部（這份在 AI 排除清單上，不交給 AI 判斷）');
});

test('the form lists the server\'s spaces; levels appear only after a space is chosen, and only its own', () => {
  const closed = panel({});
  expect(closed).toContain('公開');
  expect(closed).toContain('專案室');
  expect(closed).toContain('頻道');
  expect(closed).not.toContain('副本的等級');
  expect(closed).toMatch(/<button type="submit"[^>]*disabled/);
  const inner = panel({ spaceId: 'ksp_inner', level: 'internal' });
  expect(inner).toContain('預設值：內部（還沒接上你的 AI，這不是 AI 的判斷）');
  expect(inner).toContain('<option value="internal" selected="">內部</option>');
  expect(inner).toContain('<option value="confidential">機密</option>');
  expect(inner).not.toContain('<option value="public">');
  expect(inner).not.toContain('<option value="secret">');
  expect(inner).not.toMatch(/<button type="submit"[^>]*disabled/);
});

test('nothing to share to, loading, an existing copy and a refusal each say so', () => {
  expect(panel({ spaces: [] })).toContain('目前沒有你能分享到的公司空間。');
  expect(panel({ spaces: undefined })).toContain('載入中…');
  const copies = [{ doc_id: 'kbd_copy', space_id: 'ksp_public', space: '公開', outdated: true }];
  expect(panel({ copies })).toContain('已有一份（是舊的，這次會更新它）');
  expect(panel({ error: '不能分享到這個空間或這個等級。請換一個空間或等級。' }))
    .toContain('role="alert">不能分享到這個空間或這個等級。');
});

test('no room for the copy: the reason is shown, and the chosen space and level stay so it can be tried again', async () => {
  const space = 'ksp_' + 'a'.repeat(24);
  for (const code of ['UPLOAD_LIMIT_MEMBER', 'UPLOAD_LIMIT_WORKSPACE'] as const) {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json(
      { error: { code, message: kbLimitMessages[code], retryable: false } }, { status: 422 })));
    try {
      const problem = await httpKbApi.shareToCompany('kbd_note', space, 'internal').catch((caught: unknown) => caught);
      expect(problem).toBeInstanceOf(ApiFailure);
      const error = (problem as ApiFailure).message;
      expect(error).toBe(kbLimitMessages[code]);
      const html = panel({ spaceId: 'ksp_inner', level: 'confidential', error });
      expect(html).toContain('role="alert">' + kbLimitMessages[code]);
      expect(html).toMatch(/<input type="radio"[^>]*checked=""[^>]*value="ksp_inner"|<input type="radio"[^>]*value="ksp_inner"[^>]*checked=""/);
      expect(html).toContain('<option value="confidential" selected="">機密</option>');
      expect(html).not.toMatch(/<button type="submit"[^>]*disabled/);
    } finally {
      vi.unstubAllGlobals();
    }
  }
});

test('a copy somebody edited: the question with the time, 「仍要分享」 and 「取消」 instead of 「確認分享」', () => {
  const modifiedAt = '2026-12-13T02:05:00.000Z';
  const asked = panel({ spaceId: 'ksp_inner', level: 'internal', conflict: { modifiedAt } });
  const when = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(modifiedAt));
  expect(asked).toContain('<strong>公司那份在你上次分享後有人改過</strong>（最後修改：' + when
    + '）。再分享會換成你的版本，目前這版會留在版本紀錄，可以還原。');
  expect(asked).toContain('>仍要分享</button>');
  expect(asked).toContain('>取消</button>');
  expect(asked).not.toContain('確認分享');
  const plain = panel({ spaceId: 'ksp_inner', level: 'internal' });
  expect(plain).not.toContain('有人改過');
  expect(plain).not.toContain('仍要分享');
});

test('the client turns the server\'s 409 into the question, and 「仍要分享」 names the version it was about', async () => {
  const sent: unknown[] = [];
  const answers = [
    new Response(JSON.stringify({ error: { code: 'CONFLICT', message: '公司那份在你上次分享後有人改過。', retryable: false },
      copy: { revision: 6, modified_at: '2026-12-13T02:05:00.000Z' } }), { status: 409 }),
    new Response(JSON.stringify({ copy_id: 'kbd_copy', rev: 7, created: false, changed: true,
      space_id: 'ksp_' + 'a'.repeat(24), data_level: 'internal' }), { status: 200 }),
    new Response(JSON.stringify({ error: { code: 'CONFLICT', message: 'x', retryable: false } }), { status: 409 }),
  ];
  vi.stubGlobal('fetch', (_path: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return Promise.resolve(answers.shift());
  });
  try {
    const space = 'ksp_' + 'a'.repeat(24);
    const problem = await httpKbApi.shareToCompany('kbd_note', space, 'internal').catch((caught: unknown) => caught);
    expect(problem).toBeInstanceOf(ShareConflict);
    expect(problem).toMatchObject({ revision: 6, modifiedAt: '2026-12-13T02:05:00.000Z' });
    await expect(httpKbApi.shareToCompany('kbd_note', space, 'internal', 6)).resolves.toMatchObject({ rev: 7 });
    expect(sent).toEqual([{ space_id: space, data_level: 'internal' },
      { space_id: space, data_level: 'internal', expected_revision: 6, force: true }]);
    // Any other 409 stays an ordinary error, never a question the person could say yes to.
    await expect(httpKbApi.shareToCompany('kbd_note', space, 'internal')).rejects.toBeInstanceOf(ApiFailure);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('an old company copy shows the reminder; an up-to-date one does not', () => {
  const html = renderToStaticMarkup(<CompanyCopies onOpen={noop} onUpdate={noop} copies={[
    { doc_id: 'kbd_old', space_id: 'ksp_public', space: '公開', outdated: true },
    { doc_id: 'kbd_new', space_id: 'ksp_inner', space: '內部', outdated: false },
  ]} />);
  expect(html.match(/公司那份是舊的，要更新嗎？/g)).toHaveLength(1);
  expect(html).toContain('href="#/kb-doc/kbd_old"');
  expect(html).toContain('href="#/kb-doc/kbd_new"');
  expect(renderToStaticMarkup(<CompanyCopies onOpen={noop} onUpdate={noop} copies={[]} />)).toBe('');
});
