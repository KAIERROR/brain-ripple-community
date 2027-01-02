import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import type { AuditRecord } from './audit-api.ts';
import { namesOf } from './audit-rows.ts';
import { AuditTable } from './audit-table.tsx';

const blocked = (action: string, reason: string): AuditRecord => ({
  id: 'aud_1', recorded_at: '2026-12-24T00:07:31.000Z', action, actor_id: null, object: null, agent_id: null,
  conversation_id: null, result: 'blocked', reason, details: {},
});
const table = (record: AuditRecord) => renderToStaticMarkup(<AuditTable records={[record]} names={namesOf([], () => undefined, [])} />);

test('a row gives its reason in the words for its own event', () => {
  const search = table(blocked('task.external_service_refused', 'secret'));
  expect(search).toContain('Agent 的網頁搜尋被擋下');
  expect(search).toContain('原因：搜尋字含有像密碼或金鑰的內容');
  expect(table(blocked('task.external_service_unexpected', 'secret'))).toContain('原因：機密資料');
});
