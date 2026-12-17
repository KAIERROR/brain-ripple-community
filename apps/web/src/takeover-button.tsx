import { useState } from 'react';
import { takeoverRefusedText } from '@brain-ripple/contracts/a2a';

import { ApiFailure } from './api.ts';
import { takeoverButton, takeoverConfirm, takeoverDone } from './takeover.ts';

export function TakeoverButton({ asker, onTakeOver }: { asker: string; onTakeOver: () => Promise<unknown> }) {
  const [step, setStep] = useState<'idle' | 'confirm' | 'busy' | 'done'>('idle');
  const [error, setError] = useState('');
  const confirm = () => {
    setStep('busy');
    setError('');
    onTakeOver().then(() => { setStep('done'); }, (problem: unknown) => {
      setStep('idle');
      setError(problem instanceof ApiFailure && problem.status === 409
        ? takeoverRefusedText(asker)
        : problem instanceof Error && problem.message ? problem.message : '沒有送出，請再試一次。');
    });
  };
  if (step === 'done') return <p className="takeover-note" role="status">{takeoverDone}</p>;
  return (
    <div className="takeover">
      {step === 'idle' && (
        <button type="button" className="link" onClick={() => { setError(''); setStep('confirm'); }}>{takeoverButton}</button>
      )}
      {(step === 'confirm' || step === 'busy') && (
        <div className="confirm-takeover" role="alertdialog" aria-label={takeoverButton}>
          <p>{takeoverConfirm(asker)}</p>
          <div className="form-actions">
            <button type="button" className="primary" disabled={step === 'busy'} onClick={confirm}>接手</button>
            <button type="button" disabled={step === 'busy'} onClick={() => { setStep('idle'); }}>取消</button>
          </div>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
