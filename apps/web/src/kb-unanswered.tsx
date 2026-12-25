import { useEffect, useState } from 'react';

import { kbApiPaths, kbUnansweredDays, kbUnansweredReport } from '@brain-ripple/contracts/kb';
import type { KbUnansweredReport } from '@brain-ripple/contracts/kb';

import { ApiFailure, request } from './api.ts';
import { tierName } from './tier-names.ts';

const dayLabel = (day: string) => String(Number(day.slice(5, 7))) + '/' + String(Number(day.slice(8, 10)));

/** Shown to everyone who can ask the knowledge base (notice duty), and above the admin list. */
export const unansweredNotice = () =>
  `查不到來源的題目，會匿名給${tierName('core')}看 ${String(kbUnansweredDays.shown)} 天，${String(kbUnansweredDays.kept)} 天後刪除。`;

export function UnansweredTable({ report }: { report: KbUnansweredReport }) {
  return (
    <>
      <p className="muted">最近 {kbUnansweredDays.shown} 天有 {report.questions} 題知識問答，其中 {report.with_source} 題找到來源。
        下面是沒有來源的題目，相同題目合併計數；不顯示是誰問的，只顯示日期。</p>
      <p className="muted">{unansweredNotice()}</p>
      {report.items.length === 0
        ? <p className="empty">最近 {kbUnansweredDays.shown} 天沒有找不到來源的題目。</p>
        : (
          <table aria-label="問了找不到的題目">
            <thead><tr><th scope="col">題目</th><th scope="col">次數</th><th scope="col">最後一次</th></tr></thead>
            <tbody>
              {report.items.map((item) => (
                <tr key={item.question}>
                  <td>{item.question}</td>
                  <td>{item.count}</td>
                  <td>{dayLabel(item.last_asked_on)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </>
  );
}

export function KbUnansweredSettings() {
  const [report, setReport] = useState<KbUnansweredReport | null>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    request(kbApiPaths.unanswered).then(
      (value) => { if (active) setReport(kbUnansweredReport.parse(value)); },
      (problem: unknown) => {
        if (!active) return;
        // Not an admin: the section is not shown at all.
        if (problem instanceof ApiFailure && problem.status === 403) setReport(null);
        else setError('無法讀取「問了找不到」清單。');
      },
    );
    return () => { active = false; };
  }, []);
  if (report === null) return null;
  return (
    <section aria-labelledby="kb-unanswered">
      <h2 id="kb-unanswered">問了找不到（最近 {kbUnansweredDays.shown} 天）</h2>
      {error && <p role="alert" className="error">{error}</p>}
      {!report && !error && <p>正在讀取…</p>}
      {report && <UnansweredTable report={report} />}
    </section>
  );
}
