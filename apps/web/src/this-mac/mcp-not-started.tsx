import type { McpNotStarted } from '@brain-ripple/contracts/desktop';

type CanChange = Extract<McpNotStarted, { reason: 'agent_can_change' }>;
type CouldChange = Extract<McpNotStarted, { reason: 'agent_could_change' }>;

const partText: Record<Exclude<CanChange['part'], 'package_settings'>, (name: string) => string> = {
  program: () => '它的程式', interpreter: () => '執行它的程式', working_folder: () => '啟動時的工作資料夾',
  argument: name => `設定裡第 ${name} 個參數指到的位置`, variable: name => `環境變數 ${name} 指到的位置`, package_cache: name => `下載程式的暫存（${name}）`,
};
/** Which part of the server it is, and the folder. The settings of the downloads are named in what to do. */
const whereText = ({ part, name, folder }: CanChange) =>
  (part === 'package_settings' ? '' : partText[part](name) + '在 ') + 'Agent 可以改的資料夾：' + folder;

const couldWhere = ({ part, name, folder }: CouldChange) =>
  (part === 'package_settings' ? `下載設定（${name}）` : partText[part](name)) + '在 Agent 以前可以改的資料夾：' + folder;

// The server is known by its name: under the old one it stays off, wherever it is.
const takenBackText = '撤銷授權不會解開。';
const newNameText = '然後在你的 Claude 設定指到新位置、換新名稱、刪掉舊的那筆，再回這一頁打開。只換位置、不換新名稱，還是會被擋。';
const newPlaceText = '請從原來的來源重新安裝（自己寫的，拿一份確認沒被改過的），放到從沒給過 Agent 的資料夾，不要把舊的那份搬過去。'
  + newNameText + '如果指到的只是資料，改指到從沒給過 Agent 的資料夾，一樣要換新名稱。';

/** What comes after the place is gone: `name` is one of packageCaches or packageSettings (launch-check.ts). */
function afterRemoval(name: string) {
  if (name.endsWith('rc') || name.endsWith('.toml')) return '裡面如果有登入金鑰，也會一起刪掉，之後要重新登入。要重新建一個的話，只寫你自己認得的網址。';
  return name === '~/.local/share/uv/tools' ? '用 uv 裝過的工具也會一起移除，要用的請重新安裝。' : '之後它會自己重新下載。';
}
const downloadsText = (name: string) =>
  '清單上如果還有包住它的資料夾，請先撤銷。等正在跑的工作都結束，再把它整個刪掉，不要改名或搬走。刪掉後馬上重新打開這一頁，這台 Mac 看到它不在了才算數。' + afterRemoval(name);

function whatToDo({ part, name, earlier }: CanChange) {
  const isDownloads = part === 'package_cache' || part === 'package_settings';
  // First: this folder is in no list, and pairing again does not clear it.
  if (earlier) {
    return '這個資料夾是這台 Mac 以前的配對授權的，現在的清單看不到。重新配對解不開，請照下面做。' + (isDownloads ? downloadsText(name) : newPlaceText);
  }
  if (part === 'package_settings') {
    return `這台 Mac 的下載設定（${name}）放在 Agent 改得到的資料夾，可能已經被改成從別的地方下載程式。` + downloadsText(name);
  }
  if (isDownloads) return downloadsText(name);
  return takenBackText + '如果是別人做的程式，請照它官方網站的說明，重新安裝到從沒給過 Agent 的資料夾，不要把這份搬過去。如果是你自己寫的，請先確認內容沒有被改過，再放到從沒給過 Agent 的資料夾。'
    + newNameText + '如果只是資料，改指到從沒給過 Agent 的資料夾，一樣要換新名稱。';
}

/** Why this Mac does not start an MCP server, and what the person can do. */
export function WhyNotStarted({ why }: { why: McpNotStarted }) {
  if (why.reason === 'lists_unreadable') {
    return <small className="warning">這台 Mac 的授權資料夾清單讀不到，所以在這台 Mac 上跑的 MCP 先不啟動。請重開 App；還是不行，請找公司的技術人員。</small>;
  }
  if (why.reason === 'agent_could_change' || why.reason === 'used_before') {
    return (
      <>
        <small className="warning">{why.reason === 'used_before' ? '這個名稱的 MCP 用過 Agent 以前可以改的東西，內容可能已經被改過。' : couldWhere(why)}</small>
        <small>{takenBackText + newPlaceText}</small>
      </>
    );
  }
  if (why.reason === 'downloads_could_change') {
    return (
      <>
        <small className="warning">{`Agent 以前可以改這台 Mac 下載程式的地方：${why.name}`}</small>
        <small>{downloadsText(why.name)}</small>
      </>
    );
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

