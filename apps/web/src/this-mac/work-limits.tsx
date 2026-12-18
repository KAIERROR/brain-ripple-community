import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import { useState } from 'react';

import { useLoad } from '../hooks/use-resource.ts';
import { DesktopFailure, type DesktopApi } from './desktop-api.ts';

type Limits = DesktopOutput<'work_limits_get'>;
type LimitKey = 'max_turns' | 'max_minutes' | 'max_budget_usd';
const said = (problem: unknown) => problem instanceof Error ? problem.message : '沒有完成，請再試一次。';
export const saveProblem = (problem: unknown) =>
  problem instanceof DesktopFailure && problem.code === 'refused' ? '沒有儲存，設定維持原樣。' : said(problem);
const fields: { key: LimitKey; label: string; unit: string; step: string; min: number }[] = [
  { key: 'max_turns', label: '每件工作最多回合', unit: '回合', step: '1', min: 1 },
  { key: 'max_minutes', label: '每件工作最長時間', unit: '分鐘', step: '1', min: 1 },
  { key: 'max_budget_usd', label: '每件工作最多花費', unit: '美元', step: '0.5', min: 0.5 },
];

export function WorkLimitsSettings({ desktop }: { desktop: DesktopApi }) {
  const [limits, setLimits] = useState<Limits>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useLoad('work_limits_get', () => desktop.call('work_limits_get', {}), setLimits, problem => { setError(said(problem)); });
  if (!limits) return error ? <p className="error" role="alert">{error}</p> : null;
  const change = (patch: Partial<Limits>) => { setLimits({ ...limits, ...patch }); setSaved(false); };

  return (
    <form aria-label="長時間工作" className="this-mac-section entry-form" onSubmit={event => {
      event.preventDefault();
      setError('');
      setSaved(false);
      desktop.call('work_limits_set', limits).then(result => { setLimits(result); setSaved(true); }, (problem: unknown) => { setError(saveProblem(problem)); });
    }}>
      <h3>長時間工作</h3>
      <p className="muted">你的幕僚和個人 Agent 在私訊裡會接著同一段對話做，不再每件工作重開。下面的上限只管這些工作，預設不限；公司 Agent 的工作照舊（12 回合、5 分鐘、1 美元）。</p>
      {error && <p className="error" role="alert">{error}</p>}
      {fields.map(field => {
        const value = limits[field.key];
        return (
          <fieldset key={field.key} className="setting-row">
            <legend>{field.label}</legend>
            <label><input type="checkbox" checked={value === null}
              onChange={event => { change({ [field.key]: event.currentTarget.checked ? null : field.min * 10 }); }} />不限</label>
            {value !== null && (
              <label>
                <input type="number" min={field.min} step={field.step} value={value} aria-label={field.label}
                  onChange={event => { change({ [field.key]: Number(event.currentTarget.value) }); }} />
                {field.unit}
              </label>
            )}
          </fieldset>
        );
      })}
      <label>對話紀錄保存
        <input type="number" min={1} max={3650} value={limits.keep_days} aria-label="對話紀錄保存天數"
          onChange={event => { change({ keep_days: Number(event.currentTarget.value) }); }} />天
        <small className="muted">超過天數沒再用的對話會刪除，只刪 Brain Ripple 自己的，不動你其他的 Claude 紀錄。</small>
      </label>
      <p className="muted">調小保存天數，或把上限調高、改成不限時，桌面 App 會先跳出視窗問你一次。</p>
      <div className="form-actions">
        <button className="primary" type="submit">儲存</button>
        {saved && <span role="status" className="muted">已儲存，下一件工作開始生效。</span>}
      </div>
    </form>
  );
}
