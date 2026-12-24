const lockedCategories = [
  ['account', /驗證碼|認證碼|一次性密碼|帳號|通行碼|密碼|\b(?:otp|2fa|mfa|passcode|password|verification code)\b|^\d{6}$/u],
  ['money', /報價|金額|預算|毛利|薪資|薪水|成本|費用|折扣|[$€£¥₩₹]|\b(?:usd|twd|eur|jpy|gbp|quote|budget)\b|\d\s*(?:元|塊錢|%)/u],
  ['permission', /權限|授權|存取|開放分享|管理員|\b(?:permission|access|grant|admin)\b/u],
  ['commitment', /承諾|保證|答應|同意|核准|拒絕|分派|安排工作|之前交付|\b(?:commit|promise|approve|reject|assign)\b/u],
  ['people_and_legal', /人事|法務|勞動|聘用|解僱|解雇|契約|合約|資遣|訴訟|\b(?:legal|lawsuit|layoff|employment)\b/u],
] as const;

type LockedCategory = typeof lockedCategories[number][0];
export type A2aSpeechReviewReason = LockedCategory | 'unclassified';

// Match the whole message, with nothing in it that the Agent can choose: not a number before the status (a code, an
// amount or any text written as letters and digits fits in one), and not a run of spaces or line breaks. Each match is
// posted as the server's own sentence (its wording, case, punctuation and spacing), never as the Agent wrote it.
const zhStatus = '(已完成|尚未開始|進行中|測試中|驗證中|等待審查)';
const enSentence: Record<string, string> = {
  'completed': 'Completed.', 'not started': 'Not started.', 'in progress': 'In progress.', 'testing': 'Testing.',
  'awaiting review': 'Awaiting review.', 'what is the current status': 'What is the current status?',
  'is verification complete': 'Is verification complete?',
};
const automaticSpeech: readonly (readonly [RegExp, (said: string) => string])[] = [
  [new RegExp(`^${zhStatus}[。.!]?$`, 'u'), (said) => `${said}。`],
  [new RegExp(`^目前進度[:：] ?${zhStatus}[。.!]?$`, 'u'), (said) => `目前進度：${said}。`],
  [/^請問(目前進度如何|這項工作的狀態是什麼|驗證已完成了嗎)[?？]$/u, (said) => `請問${said}？`],
  [/^(completed|not started|in progress|testing|awaiting review)[.!]?$/u, (said) => enSentence[said] ?? said],
  [/^(what is the current status|is verification complete)\?$/u, (said) => enSentence[said] ?? said],
];

/** The server's sentence for a text it allows; null when it is not one, or names a locked category. */
export function a2aFixedSentence(body: string): string | null {
  const text = body.normalize('NFKC').trim().toLowerCase();
  if (lockedCategories.some(([, pattern]) => pattern.test(text))) return null;
  for (const [pattern, sentence] of automaticSpeech) {
    const match = pattern.exec(text);
    if (match) return sentence(match[1]);
  }
  return null;
}

/** null allows this text class. Channel policy, membership and data level are checked separately. */
export function a2aSpeechReviewReason(body: string): A2aSpeechReviewReason | null {
  const text = body.normalize('NFKC').trim().toLowerCase();
  for (const [category, pattern] of lockedCategories) {
    if (pattern.test(text)) return category;
  }
  return automaticSpeech.some(([pattern]) => pattern.test(text)) ? null : 'unclassified';
}

/**
 * The second guard on a sentence the server wrote itself. Its words are fixed and its id is
 * the database's, so it is never unclassified in the sense above; a locked category still stops it.
 */
export function serverSentencePasses(body: string): boolean {
  const reason = a2aSpeechReviewReason(body);
  return reason === null || reason === 'unclassified';
}
