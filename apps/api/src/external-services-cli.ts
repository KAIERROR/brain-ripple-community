import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { audit } from '@brain-ripple/audit';
import { openDb } from './db.ts';
import { ExternalServiceRefused, setExternalService } from './external-services.ts';

const localEnv = new URL('../../../.env', import.meta.url);
if (existsSync(localEnv)) process.loadEnvFile(localEnv);

const args = process.argv.slice(2);
const { values } = parseArgs({ args: args[0] === '--' ? args.slice(1) : args, options: {
  tenant: { type: 'string' }, 'web-search': { type: 'string' },
} });
const url = process.env.DATABASE_MIGRATION_URL;
if (!url) throw new Error('DATABASE_MIGRATION_URL is required');
const webSearch = values['web-search'];
if (!values.tenant || (webSearch !== 'on' && webSearch !== 'off')) {
  throw new Error('Usage: --tenant <tnt_…> --web-search on|off');
}

const db = openDb(url);
try {
  const result = await setExternalService(db, audit, values.tenant, 'web_search', webSearch === 'on');
  console.log(result.changed
    ? `網路搜尋：已${result.enabled ? '開啟' : '關閉'}（${values.tenant}，已寫稽核）`
    : `網路搜尋本來就是${result.enabled ? '開啟' : '關閉'}，沒有變更。`);
  if (result.enabled) {
    console.log('注意：打開後，Agent 可能把讀到的內容和 Agent 的記憶（必帶記憶、記憶搜尋找到的記憶），不只是檔案，'
      + '寫進搜尋字，送到台灣以外的搜尋服務（Anthropic、OpenAI 及其搜尋供應商）。'
      + 'Claude 會擋下含 email、程式認得寫法的電話、身分證字號或金鑰的搜尋字，也會擋下和記憶連續 10 個字相同（不算空白、標點、符號）的搜尋字，'
      + '但擋不住改寫；帶必帶記憶的工作在 Codex 上不搜尋。'
      + '以本機能力領取的工作不搜（自己 Agent 的私訊通常是；身分調低後例外），A0 也不搜；機密（secret）等級的工作也不搜，'
      + '可能搜尋的工作讀知識庫最多只到 confidential 等級，讀不到 secret 文件。每次搜尋都寫稽核，不記搜尋字。');
  }
} catch (error) {
  if (!(error instanceof ExternalServiceRefused)) throw error;
  console.error(error.message);
  process.exitCode = 2;
} finally {
  await db.destroy();
}
