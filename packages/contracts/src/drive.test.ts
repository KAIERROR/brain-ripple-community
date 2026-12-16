import { describe, expect, it } from 'vitest';

import { driveDefaultReturn, driveReturnPath } from './drive.ts';

describe('driveReturnPath', () => {
  it('keeps same-site paths', () => {
    expect(driveReturnPath('/#/settings')).toBe('/#/settings');
    expect(driveReturnPath('/')).toBe('/');
    expect(driveReturnPath('/kb?x=1#top')).toBe('/kb?x=1#top');
  });

  it('falls back for other hosts, schemes and odd characters', () => {
    for (const value of [
      '//evil.example/x', '/\\evil.example', '/\\/evil.example', 'https://evil.example/', 'evil.example', 'javascript:alert(1)',
      '/%2F%2Fevil.example', '/a b', '/\nx', '', undefined, '/' + 'a'.repeat(300),
    ]) expect(driveReturnPath(value), String(value)).toBe(driveDefaultReturn);
  });
});

describe('folder_unknown', () => {
  it('is a reason with a short message of its own', async () => {
    const { driveMessages, driveUnavailable } = await import('./drive.ts');
    const answer = { status: 'unavailable', reason: 'folder_unknown', message: driveMessages.folder_unknown };
    expect(driveUnavailable.parse(answer)).toEqual(answer);
    expect(driveMessages.folder_unknown).toContain('看不到這個檔案的來源資料夾');
    expect(driveMessages.folder_unknown.length).toBeLessThanOrEqual(200);
  });
});
