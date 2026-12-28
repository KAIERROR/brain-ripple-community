import { useCallback, useEffect, useState } from 'react';

import type { AgentsApi, Bridge } from './agents-api.ts';

/** Every signed-in page and the desktop app show it, until 「知道了」 or 撤銷 in any of them. */
export const newPairingText = (device: string, at: string) =>
  `你的帳號剛配對了一台新電腦：「${device}」（${at}）。這台電腦可以用你的身分執行你的 Agent。如果不是你配對的，請馬上撤銷。`;
export const newPairingFailedText = '沒有完成，請再試一次。';

const when = (iso: string) => new Date(iso).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' });
export const unseenPairings = (bridges: readonly Bridge[]) => bridges.filter(bridge => bridge.pairing_unseen === true && !bridge.revoked_at);

export function NewPairingNoticeView({ bridges, busy, error, onSeen, onRevoke }: {
  bridges: readonly Bridge[]; busy: boolean; error: string;
  onSeen: (id: string) => void; onRevoke: (id: string) => void;
}) {
  const unseen = unseenPairings(bridges);
  if (unseen.length === 0) return null;
  return (
    <section className="new-pairing banner" role="alert" aria-label="新的電腦配對">
      {unseen.map(bridge => (
        <div key={bridge.id} className="new-pairing-row">
          <p>{newPairingText(bridge.device_name, when(bridge.created_at))}</p>
          <div className="form-actions">
            <button type="button" className="danger" disabled={busy} onClick={() => { onRevoke(bridge.id); }}>撤銷這台電腦</button>
            <button type="button" disabled={busy} onClick={() => { onSeen(bridge.id); }}>知道了，是我配對的</button>
          </div>
        </div>
      ))}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

/** Reads the person's Bridges when the page opens, every minute and when the window comes back to the front. */
export function NewPairingNotice({ api, everyMs = 60_000 }: { api: Pick<AgentsApi, 'bridges' | 'seenBridge' | 'revokeBridge'>; everyMs?: number }) {
  const [bridges, setBridges] = useState<readonly Bridge[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const read = useCallback(() => { api.bridges().then(setBridges, () => undefined); }, [api]);
  useEffect(() => {
    read();
    const timer = setInterval(read, everyMs);
    window.addEventListener('focus', read);
    return () => { clearInterval(timer); window.removeEventListener('focus', read); };
  }, [read, everyMs]);
  const act = (step: () => Promise<void>) => {
    setBusy(true);
    setError('');
    step().then(read, () => { setError(newPairingFailedText); }).finally(() => { setBusy(false); });
  };
  return <NewPairingNoticeView bridges={bridges} busy={busy} error={error}
    onSeen={id => { act(() => api.seenBridge(id)); }} onRevoke={id => { act(() => api.revokeBridge(id)); }} />;
}
