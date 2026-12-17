import { useEffect, useState } from 'react';

import { aiExcludeApiPath, aiExcludeSettings } from '@brain-ripple/contracts/kb';
import type { AiExcludeSettings } from '@brain-ripple/contracts/kb';

import { ApiFailure, request } from './api.ts';

const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);

export function AiExcludeForm({ settings, busy, onSave }: {
  settings: AiExcludeSettings; busy: boolean; onSave: (patterns: string[]) => void;
}) {
  const [draft, setDraft] = useState(settings.patterns.join('\n'));
  return (
    <form onSubmit={(event) => { event.preventDefault(); onSave(lines(draft)); }}>
      <p className="muted">符合下列規則的檔案，Agent 一律讀不到（知識庫同步、搜尋、閱讀和 Drive 都一樣），即使員工本人有權限。
        * 代表任意字元，? 代表一個字元；比對完整路徑和檔名，不分大小寫。
        Drive 檔案用它所在的資料夾路徑比對，所以 <code>人資/薪資/*</code> 也會擋下 Drive 裡「人資」底下「薪資」資料夾的檔案；
        有含 / 的資料夾規則時，看不到上層資料夾的 Drive 檔案（例如別人單獨分享給你的檔案），AI 不讀；沒有這種規則時只比對檔名。
        資料夾超過 20 層，或同一個檔案的資料夾路徑超過 10 條時，AI 也不讀這個檔案。
        規則也會比對看得到的資料夾名稱，例如名稱含「密碼」的資料夾，底下的檔案都讀不到；看不到的上層資料夾，只有含 / 的規則會讓 AI 不讀。</p>
      <p className="muted">這份清單只管 AI：人照原本的權限，還是能看、改、刪知識庫裡的這些文件，文件旁會標「AI 不讀」。
        從 GitHub 同步的文件例外：符合規則後，下一次同步會從知識庫移除。</p>
      <p>固定排除：{settings.defaults.map((pattern) => <code key={pattern}>{pattern} </code>)}</p>
      <label>另外排除（一行一條，例如 <code>人資/薪資/*</code>）
        <textarea rows={4} maxLength={20_000} value={draft} onChange={(event) => { setDraft(event.currentTarget.value); }} />
      </label>
      <div className="form-actions"><button className="primary" type="submit" disabled={busy}>儲存排除清單</button></div>
    </form>
  );
}

export function AiExcludeSettingsSection() {
  const [settings, setSettings] = useState<AiExcludeSettings | null>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    request(aiExcludeApiPath).then(
      (value) => { if (active) setSettings(aiExcludeSettings.parse(value)); },
      (problem: unknown) => {
        if (!active) return;
        if (problem instanceof ApiFailure && problem.status === 403) setSettings(null);
        else setMessage('無法讀取排除清單。');
      },
    );
    return () => { active = false; };
  }, []);
  if (settings === null) return null;
  const save = (patterns: string[]) => {
    setBusy(true);
    setMessage('');
    request(aiExcludeApiPath, { patterns }, 'PUT').then(
      (value) => { setSettings(aiExcludeSettings.parse(value)); setMessage('已儲存。新增的規則下一次讀取就生效；拿掉的規則，檔案在各來源下一次同步後回來。'); },
      (problem: unknown) => { setMessage(problem instanceof Error ? problem.message : '儲存失敗，請再試一次。'); },
    ).finally(() => { setBusy(false); });
  };
  return (
    <section aria-labelledby="ai-exclude">
      <h2 id="ai-exclude">AI 永遠不讀的檔案</h2>
      {message && <p role="status">{message}</p>}
      {!settings && !message && <p>正在讀取…</p>}
      {settings && <AiExcludeForm key={settings.patterns.join('\n')} settings={settings} busy={busy} onSave={save} />}
    </section>
  );
}
