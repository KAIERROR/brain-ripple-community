import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { driveOffMessage } from '@brain-ripple/contracts/drive';

import { DriveCard, driveLinkMessages, DriveUnconfirmed, linkDrive, unlinkDrive } from './drive-settings.tsx';

afterEach(() => { vi.unstubAllGlobals(); });

const card = (status: Parameters<typeof DriveCard>[0]['status']) =>
  renderToStaticMarkup(<DriveCard status={status} busy={false} onLink={vi.fn()} onUnlink={vi.fn()} />);

test('offers linking when Google is set up and Drive is not linked', () => {
  const html = card({ available: true, linked: false });
  expect(html).toContain('連結 Google Drive');
  expect(html).not.toContain('中斷連結');
});

test('a linked Drive shows the unlink button and says channels never read it', () => {
  const html = card({ available: true, linked: true });
  expect(html).toContain('中斷連結');
  expect(html).toContain('頻道裡的 Agent 不會讀你的 Drive');
});

test('without Google sign-in there is no link button', () => {
  expect(card({ available: false, linked: false })).not.toContain('<button');
});

test('while Google Drive is not in use the card says so, offers no link and does not blame the Google sign-in', () => {
  const html = card({ available: false, linked: false, disabled: true });
  expect(html).toContain('此環境未啟用 Google Drive。用 Google 登入不受影響。');
  expect(html).not.toContain('尚未設定 Google 登入');
  expect(html).not.toContain('<button');
});

test('while Google Drive is not in use an earlier link is shown as not read, and can still be ended', () => {
  const html = card({ available: false, linked: true, disabled: true });
  expect(html).toContain('你之前的連結還在，Agent 不會讀你的 Drive');
  expect(html).not.toContain('只有私訊 Agent 時會使用');
  expect(html).toContain('中斷連結</button>');
  expect(html).not.toContain('連結 Google Drive</button>');
});

test('starting a link after Google Drive was switched off says that it is not in use', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
    error: { code: 'DRIVE_DISABLED', message: 'x', retryable: false },
  }, { status: 404 }))));
  const go = vi.fn();
  await expect(linkDrive(go)).rejects.toThrow(driveOffMessage);
  expect(go).not.toHaveBeenCalled();
});

test('linking in an environment without Google says so, not 「服務暫時忙碌」', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
    error: { code: 'GOOGLE_LOGIN_UNAVAILABLE', message: '此環境尚未設定 Google 登入。', retryable: false },
  }, { status: 503 }))));
  const go = vi.fn();
  await expect(linkDrive(go)).rejects.toThrow(driveLinkMessages[503]);
  expect(go).not.toHaveBeenCalled();

  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ url: 'https://accounts.google.com/o/oauth2/auth?x=1' }))));
  await linkDrive(go);
  expect(go).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/auth?x=1');
});

test('unlinking knows whether Google confirmed it', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))));
  expect(await unlinkDrive()).toBe(true);
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ google_confirmed: false }))));
  expect(await unlinkDrive()).toBe(false);
});

test('an unconfirmed unlink says what is done here and where to finish at Google', () => {
  const html = renderToStaticMarkup(<DriveUnconfirmed />);
  expect(html).toContain('這邊已刪除，Google 那邊沒有確認');
  expect(html).toContain('移除 Brain Ripple 的存取權');
  expect(html).toContain('href="https://myaccount.google.com/permissions"');
});

test('A-2: someone who signs in with GitHub is told Drive goes on a Google sign-in', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
    error: { code: 'CONFLICT', message: 'x', retryable: false },
  }, { status: 409 }))));
  const go = vi.fn();
  await expect(linkDrive(go)).rejects.toThrow(driveLinkMessages[409]);
  expect(driveLinkMessages[409]).toContain('GitHub');
  expect(go).not.toHaveBeenCalled();
});
