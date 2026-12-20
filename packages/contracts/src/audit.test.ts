import { expect, test } from 'vitest';
import { isDmPrivateAudit } from './audit.ts';

test('only direct-message file downloads and refusals are private-message audit entries', () => {
  expect(isDmPrivateAudit({ action: 'dm_file.downloaded' })).toBe(true);
  expect(isDmPrivateAudit({ action: 'access.denied', metadata: { kind: 'dm_file' } })).toBe(true);
  expect(isDmPrivateAudit({ action: 'access.denied', metadata: { kind: 'kb_doc' } })).toBe(false);
  expect(isDmPrivateAudit({ action: 'access.denied' })).toBe(false);
  expect(isDmPrivateAudit({ action: 'attachment.downloaded' })).toBe(false);
  expect(isDmPrivateAudit({ action: 'kb.doc_opened' })).toBe(false);
  expect(isDmPrivateAudit({ action: 'kb.passages_delivered' })).toBe(false);
  expect(isDmPrivateAudit({ action: 'channel_file.downloaded' })).toBe(false);
  expect(isDmPrivateAudit({ action: 'access.denied', metadata: { kind: 'channel_file' } })).toBe(false);
});
