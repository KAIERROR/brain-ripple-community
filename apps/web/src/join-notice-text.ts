import { kbUnansweredDays } from '@brain-ripple/contracts/kb';

export const noticeTitle = '加入 Bell Tech 工作區前請先閱讀';
export const noticeDraftLabel = '草稿，尚未定稿。';
export const noticeIntro = '依個人資料保護法第 8 條，加入前請先了解這個工作區怎麼保存和刪除你的資料：';

export const noticePoints: readonly { title: string; body: string }[] = [
  { title: '工作成果屬於公司',
    body: '你在工作區裡的工作成果、驗收成果，以及在工作和頻道裡上傳的檔案，都屬於公司；你離開工作區後仍會保留。' },
  { title: '資料保留多久',
    body: '工作區存在期間都會保留；工作區解散後依解散流程刪除。工作附檔和 Agent 私訊附檔在工作結束後 1 年刪除；一直沒有結束的工作，最多保存到保存期限的 2 倍。' },
  { title: '個人空間',
    body: '你的個人檔案庫和個人知識庫，在你離開後凍結 30 天再刪除；刪除前你可以匯出。' },
  { title: '人與人的私訊',
    body: '你離開後，私訊變成唯讀；人與人私訊的附檔從送出起滿 1 年刪除。你可以依個人資料保護法要求刪除自己的私訊。' },
  { title: '工作區解散與備份',
    body: '管理員解散工作區時有 72 小時冷卻期，解散後 30 天內可以還原，之後刪除。備份依輪替期限刪除（天數在正式上線前訂定）。' },
  // The two numbers come from the retention the code keeps (kbUnansweredDays): changing it changes this text,
  // and the snapshot test then asks for a new version.
  { title: '查不到來源的題目',
    body: '知識庫問答查不到來源的題目，會匿名給核心成員看 ' + String(kbUnansweredDays.shown) + ' 天、'
      + String(kbUnansweredDays.kept) + ' 天後刪除，不顯示是誰問的；但題目原文若含你寫進去的個資，也會被看到，請避免寫進題目。' },
  { title: 'Bell Tech 的角色',
    body: 'Bell Tech 是受工作區委託處理資料的一方：刪除要求由工作區判斷，Bell Tech 提供刪除的工具。試用期間可能使用境外的搜尋服務，只會送出查詢內容。' },
];
