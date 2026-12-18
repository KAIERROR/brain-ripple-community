import { takenOverNoticeText } from '@brain-ripple/contracts/a2a';

export interface TakeoverLine {
  author_id: string;
  offers_takeover?: true | undefined;
  deleted_at?: string | null | undefined;
  deleted_by?: 'author' | 'admin' | null | undefined;
}

export function offersTakeover(line: TakeoverLine, me: string) {
  return line.offers_takeover === true && line.author_id !== me && !line.deleted_at && !line.deleted_by;
}

export const takeoverButton = '改由我接手';

export function takeoverConfirm(asker: string) {
  return '改由你接手：會用你的電腦（Brain Bridge）和你自己的 AI 帳號，在這個主題重新交辦。'
    + asker + ' 這件工作會停止，待核准和待決定的卡會作廢。同事接手不借 ' + asker + ' 的帳號、不帶 ' + asker
    + ' 的密鑰、不另收 AI 費。';
}

export const takeoverDone = '已改由你接手，新工作在首頁「進行中」。';

/** On the new task's card (05a contract: taken_over_from_user_id). */
export function takenOverFrom(asker: string) {
  return '接手自 ' + asker;
}

/** On the asker's old task (05a contract: taken_over_by); the contract's words, the same as the server's 幕僚 message. A
 *  channel the asker can no longer read has no name here. */
export function takenOverBy(taker: string, channel?: string) {
  return channel ? takenOverNoticeText(taker, channel) : takenOverNoticeText(taker, '').replace('在 # ', '');
}
