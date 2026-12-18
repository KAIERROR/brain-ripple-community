import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import type { MessageRemoval } from '@brain-ripple/contracts/chat';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { RemovalResult, topicCheckNotice } from './message-removal.tsx';

const removal = (extra: Partial<MessageRemoval> = {}): MessageRemoval => ({
  id: 'mrm_1', message_id: 'msg_1', channel_id: 'chn_1', author_id: 'usr_bob', requested_by: 'usr_alice',
  reason: 'personal_data', status: 'removed', sole_core: true, created_at: '2026-12-11T01:00:00.000Z',
  expires_at: '2026-12-18T01:00:00.000Z', decided_by: 'usr_alice', decided_at: '2026-12-11T01:00:00.000Z',
  sent_task_ids: [], summary_ids_to_check: [], ...extra,
});
const nothing = () => { /* rendering only */ };
const result = (answer: MessageRemoval, topic?: string) => renderToStaticMarkup(<RemovalResult removal={answer} topic={topic}
  describe={item => item} onRemoveSummaries={() => Promise.resolve({ removed: 0, waiting: 0, handled: [], failed: [], limited: false })}
  onClose={nothing} />);

test('topic_to_check: the reminder names the topic, asks 核心圈 to check it and links to it', () => {
  const html = result(removal({ topic_to_check: true }), '週會 A&B');
  expect(html).toContain('aria-label="要檢查的主題名稱"');
  expect(html).toContain(`主題名稱「週會 A&amp;B」沒有跟著改，可能也有同樣的內容。請${defaultTierLabels.core}檢查名稱；要換掉名稱，請移除開這個主題的第一則訊息。`);
  expect(html).toContain('href="#/channel/chn_1/' + encodeURIComponent('週會 A&B').replace(/&/g, '&amp;') + '"');
  expect(html).toContain('>到這個主題</a>');
  // It sits in the same result area as the summaries to check.
  const both = result(removal({ topic_to_check: true, summary_ids_to_check: ['msg_s1'] }), '週會');
  expect(both.indexOf('要檢查的主題名稱')).toBeLessThan(both.indexOf('要檢查的幕僚摘要'));
});

test('topic_to_check without the topic on screen: the same reminder, linking to the channel', () => {
  expect(topicCheckNotice()).toBe(`這則訊息所在主題的名稱沒有跟著改，可能也有同樣的內容。請${defaultTierLabels.core}檢查名稱；要換掉名稱，請移除開這個主題的第一則訊息。`);
  const html = result(removal({ topic_to_check: true }));
  expect(html).toContain('href="#/channel/chn_1"');
  expect(html).toContain('>到這個頻道</a>');
});

test('no topic_to_check: no reminder', () => {
  expect(result(removal(), '週會')).not.toContain('要檢查的主題名稱');
  expect(result(removal({ summary_ids_to_check: ['msg_s1'] }), '週會')).not.toContain(`請${defaultTierLabels.core}檢查名稱`);
});
