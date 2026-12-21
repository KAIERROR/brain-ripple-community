import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { audit } from '@brain-ripple/audit';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { openDb } from './db.ts';
import { WorkspaceAdminRefused, setWorkspaceAdmin } from './workspace-admin.ts';

const localEnv = new URL('../../../.env', import.meta.url);
if (existsSync(localEnv)) process.loadEnvFile(localEnv);

const args = process.argv.slice(2);
const { values } = parseArgs({ args: args[0] === '--' ? args.slice(1) : args, options: {
  tenant: { type: 'string' }, user: { type: 'string' },
} });
const url = process.env.DATABASE_MIGRATION_URL;
if (!url) throw new Error('DATABASE_MIGRATION_URL is required');
if (!values.tenant || !values.user) throw new Error('--tenant <tnt_…> and --user <usr_…> are required');

const db = openDb(url);
try {
  const result = await setWorkspaceAdmin(db, audit, values.tenant, values.user);
  console.log(result.changed
    ? `主要管理員：${result.from ?? '（無）'} → ${result.to}（已寫稽核，已通知新的主要管理員和全體${defaultTierLabels.core}）`
    : `${result.to} 已經是主要管理員，沒有變更。`);
} catch (error) {
  if (!(error instanceof WorkspaceAdminRefused)) throw error;
  console.error(error.message);
  process.exitCode = 2;
} finally {
  await db.destroy();
}
