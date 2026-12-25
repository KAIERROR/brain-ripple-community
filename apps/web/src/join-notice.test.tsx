import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { joinNoticeVersion } from '@brain-ripple/contracts/auth';
import { kbUnansweredDays } from '@brain-ripple/contracts/kb';

import { ApiFailure } from './api.ts';
import { httpNoticeApi, JoinNoticeGate, noticeFailure, NoticeText } from './join-notice.tsx';
import { noticeDraftLabel, noticeIntro, noticePoints, noticeTitle } from './join-notice-text.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const signedVersions: Readonly<Record<string, string>> = {
  '2026-12-16-draft-4': '298af4d8e398132c09c57136752113ea16255fd93e71827ba00dcc75f73685c8',
  '2026-12-22-draft-5': '093d14533c2660111546a9fa388910379a96988bfcaaef66e02f293cbc1a34ca',
};
const history = Object.fromEntries(Object.entries(import.meta.glob<string>('./join-notice-history/*.txt', {
  query: '?raw', import: 'default', eager: true,
})).map(([path, text]) => [path.replace(/^.*\/|\.txt$/g, ''), text]));
const sha256 = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
  .map(byte => byte.toString(16).padStart(2, '0')).join('');

test('改條文要升版本號: the text on screen is the snapshot of the current version', () => {
  const text = JSON.stringify({ title: noticeTitle, label: noticeDraftLabel, intro: noticeIntro, points: noticePoints });
  expect(history[joinNoticeVersion], '改條文要升版本號：沒有版本 ' + joinNoticeVersion + ' 的條文快照，請在 join-notice-history/ 加一個').toBeDefined();
  expect(text, '改條文要升版本號：條文和版本 ' + joinNoticeVersion + ' 的快照不同。請升 joinNoticeVersion，加新的快照和雜湊（不要改舊的）').toBe(history[joinNoticeVersion]);
});

test('signed versions are append only: every snapshot matches its recorded hash, none is missing or extra', async () => {
  expect(Object.keys(history).sort(), '每個簽過的版本都要有快照，快照也都要有雜湊').toEqual(Object.keys(signedVersions).sort());
  for (const [version, hash] of Object.entries(signedVersions)) {
    expect(await sha256(history[version] ?? ''), '版本 ' + version + ' 的快照或雜湊被改過：已經有人按過的版本不能改').toBe(hash);
  }
  expect(new Set(Object.values(signedVersions)).size, '兩個版本不能是同一份條文').toBe(Object.keys(signedVersions).length);
  // Versions only move forward: the current one is the newest.
  expect(Object.keys(signedVersions).sort().at(-1)).toBe(joinNoticeVersion);
});

test('the notice is marked as a draft and names all seven points', () => {
  const html = renderToStaticMarkup(<NoticeText />);
  expect(html).toContain('草稿，尚未定稿');
  expect(noticePoints.map(point => point.title)).toEqual(
    ['工作成果屬於公司', '資料保留多久', '個人空間', '人與人的私訊', '工作區解散與備份', '查不到來源的題目', 'Bell Tech 的角色']);
  for (const words of ['離開工作區後仍會保留', '工作附檔和 Agent 私訊附檔在工作結束後 1 年刪除', '人與人私訊的附檔從送出起滿 1 年刪除',
    '凍結 30 天再刪除', '可以匯出', '私訊變成唯讀',
    '72 小時冷卻期', '30 天內可以還原', '受工作區委託處理資料', '不顯示是誰問的', '請避免寫進題目']) expect(html).toContain(words);
});

test('the notice gives the days the code keeps questions without a source', () => {
  const point = noticePoints.find(item => item.title === '查不到來源的題目');
  const days = [...(point?.body ?? '').matchAll(/(\d+) 天/g)].map(match => Number(match[1]));
  // Shown to the core tier for kbUnansweredDays.shown days, deleted after kbUnansweredDays.kept (the API window and
  // the purge are held to the same two numbers in kb.integration.ts).
  expect(days).toEqual([kbUnansweredDays.shown, kbUnansweredDays.kept]);
  expect(point?.body).toContain('看 ' + String(kbUnansweredDays.shown) + ' 天、' + String(kbUnansweredDays.kept) + ' 天後刪除');
});

test('the gate keeps the workspace closed until the notice has loaded', () => {
  const api = { get: () => new Promise<never>(() => undefined), accept: () => new Promise<never>(() => undefined) };
  const html = renderToStaticMarkup(<JoinNoticeGate api={api} onSignOut={() => undefined}><p>工作區內容</p></JoinNoticeGate>);
  expect(html).not.toContain('工作區內容');
  expect(html).toContain('正在載入告知內容');
  expect(html).toContain('>登出<');
});

test('the client reads the notice and accepts the version it showed; 409 reads 「告知內容已更新」', async () => {
  const calls: string[] = [];
  const answers = [
    new Response(JSON.stringify({ version: joinNoticeVersion, accepted: false, accepted_at: null }), { status: 200 }),
    new Response(JSON.stringify({ version: joinNoticeVersion, accepted: true, accepted_at: '2026-12-06T10:00:00.000Z' }), { status: 200 }),
    new Response(null, { status: 409 }),
  ];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + path + (typeof init.body === 'string' ? ' ' + init.body : ''));
    return Promise.resolve(answers.shift());
  });
  await expect(httpNoticeApi.get()).resolves.toMatchObject({ accepted: false });
  await expect(httpNoticeApi.accept(joinNoticeVersion)).resolves.toMatchObject({ accepted: true });
  await expect(httpNoticeApi.accept('older')).rejects.toThrow('告知內容已更新');
  expect(calls).toEqual(['GET /api/notice', `POST /api/notice/acceptance {"version":"${joinNoticeVersion}"}`,
    'POST /api/notice/acceptance {"version":"older"}']);
});

test('a 401 on the notice is left to the expired-session flow (api.ts), never 「無法載入」', () => {
  expect(noticeFailure(new ApiFailure(401), '目前無法載入告知內容，請稍後再試。')).toBeUndefined();
  expect(noticeFailure(new ApiFailure(503), 'x')).toBe(new ApiFailure(503).message);
  expect(noticeFailure(new TypeError('Failed to fetch'), '目前無法載入告知內容，請稍後再試。')).toBe('目前無法載入告知內容，請稍後再試。');
});
