import { useEffect, useState } from 'react';
import { attachmentRetention } from '@brain-ripple/contracts/attachments';
import type { AttachmentRetention } from '@brain-ripple/contracts/attachments';
import { dmFileKeepDays } from '@brain-ripple/contracts/chat';
import { dmApiPaths } from '@brain-ripple/contracts/dm';

import { request } from './api.ts';

export async function httpAttachmentRetention(): Promise<AttachmentRetention> {
  return attachmentRetention.parse(await request(dmApiPaths.attachmentRetention));
}

export const retentionUnavailable = '暫時讀不到保存期限，請稍後再試。';

export function AttachmentRetentionSettings({ load }: { load: () => Promise<AttachmentRetention> }) {
  const [retention, setRetention] = useState<AttachmentRetention | 'failed'>();
  useEffect(() => {
    let active = true;
    load().then(value => { if (active) setRetention(value); }, () => { if (active) setRetention('failed'); });
    return () => { active = false; };
  }, [load]);
  return <AttachmentRetentionView retention={retention} />;
}

/** undefined while loading. */
export function AttachmentRetentionView({ retention }: { retention: AttachmentRetention | 'failed' | undefined }) {
  return (
    <section className="content settings attachment-retention" aria-labelledby="attachment-retention-heading">
      <h2 id="attachment-retention-heading">附檔保存期限</h2>
      {retention === 'failed' ? <p className="error" role="alert">{retentionUnavailable}</p> : retention && (
        <ul>
          <li>Agent 私訊附檔：工作結束後 {retention.sent_days} 天刪除。</li>
          <li>人與人私訊附檔：送出後 {dmFileKeepDays} 天刪除。</li>
          <li>還沒送出的附檔：上傳後 {retention.unsent_hours} 小時刪除。</li>
        </ul>
      )}
    </section>
  );
}
