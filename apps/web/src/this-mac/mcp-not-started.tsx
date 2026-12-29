import type { McpNotStarted } from '@brain-ripple/contracts/desktop';

type CanChange = Extract<McpNotStarted, { reason: 'agent_can_change' }>;

const partText: Record<Exclude<CanChange['part'], 'package_settings'>, (name: string) => string> = {
  program: () => '它的程式', interpreter: () => '執行它的程式', working_folder: () => '啟動時的工作資料夾',
  argument: name => `設定裡第 ${name} 個參數指到的位置`, variable: name => `環境變數 ${name} 指到的位置`, package_cache: name => `下載程式的暫存（${name}）`,
};
/** Which part of the server it is, and the folder. The settings of the downloads are named in what to do. */
const whereText = ({ part, name, folder }: CanChange) =>
  (part === 'package_settings' ? '' : partText[part](name) + '在 ') + 'Agent 可以改的資料夾：' + folder;

function whatToDo({ part, name, earlier }: CanChange) {
  // First: this folder is in no list, so nothing else the person does on this page can take it back.
  if (earlier) {
    return '這個資料夾是這台 Mac 以前的配對授權的，現在的清單看不到。請先重開 App 再試。還是被擋，就按「中斷配對」再重新配對。這樣 MCP、CLAUDE.md 和 Skills 都會關掉，要自己再打開（MCP 金鑰會從原本的設定再讀一次），資料夾也要重新選。重新配對後還是被擋，請找公司的技術人員。';
  }
  if (part === 'package_settings') {
    return `這台 Mac 的下載設定（${name}）放在 Agent 改得到的資料夾，可能已經被改成從別的地方下載程式。請先把它移到 Agent 改不到的位置，打開來刪掉你不認得的網址，再重新安裝。`;
  }
  return '如果是別人做的程式，請照它官方網站的說明，重新安裝到 Agent 改不到的位置，再把這台 MCP 的設定改指過去。不要把這份搬過去。如果是你自己寫的，請先確認內容沒有被改過，再放到 Agent 改不到的位置。如果只是資料，這個版本還不能用。';
}

/** Why this Mac does not start an MCP server, and what the person can do. */
export function WhyNotStarted({ why }: { why: McpNotStarted }) {
  if (why.reason === 'lists_unreadable') {
    return <small className="warning">這台 Mac 的授權資料夾清單讀不到，所以在這台 Mac 上跑的 MCP 先不啟動。請重開 App；還是不行，請找公司的技術人員。</small>;
  }
  if (why.reason !== 'agent_can_change') {
    return <small className="warning">這台 Mac 現在檢查不了它的程式和檔案，所以先不啟動。請重開 App 再試；還是不行，請找公司的技術人員。</small>;
  }
  return (
    <>
      <small className="warning">{whereText(why)}</small>
      <small>{whatToDo(why)}</small>
    </>
  );
}

