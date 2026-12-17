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
// amount or any text written as letters and digits fits in one), and not a run of spaces or line breaks.
const automaticSpeech = [
  /^(?:已完成|尚未開始|進行中|測試中|驗證中|等待審查)[。.!]?$/u,
  /^目前進度[:：] ?(?:已完成|尚未開始|進行中|測試中|驗證中|等待審查)[。.!]?$/u,
  /^請問(?:目前進度如何|這項工作的狀態是什麼|驗證已完成了嗎)[?？]$/u,
  /^(?:completed|not started|in progress|testing|awaiting review)[.!]?$/u,
  /^(?:what is the current status|is verification complete)\?$/u,
];

/** null allows this text class. Channel policy, membership and data level are checked separately. */
export function a2aSpeechReviewReason(body: string): A2aSpeechReviewReason | null {
  const text = body.normalize('NFKC').trim().toLowerCase();
  for (const [category, pattern] of lockedCategories) {
    if (pattern.test(text)) return category;
  }
  return automaticSpeech.some((pattern) => pattern.test(text)) ? null : 'unclassified';
}
