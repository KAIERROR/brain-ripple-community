import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { audit } from '@brain-ripple/audit';
import { purgeMemberAttachments } from './attachment-retention.ts';
import { openDb } from './db.ts';
import { assertDefinerOwnersBypassRls } from './definer-owners.ts';

const localEnv = new URL('../../../.env', import.meta.url);
if (existsSync(localEnv)) process.loadEnvFile(localEnv);

// pnpm passes the `--` separator through; skip it.
const args = process.argv.slice(2);
const { values } = parseArgs({ args: args[0] === '--' ? args.slice(1) : args, options: {
  as: { type: 'string' }, member: { type: 'string' }, reason: { type: 'string' },
  tenant: { type: 'string', default: 'tnt_belltech' }, apply: { type: 'boolean', default: false },
} });
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
if (!values.as) throw new Error('--as <core member user id> is required');
if (!values.member) throw new Error('--member <user id> is required');
if (values.reason !== 'left' && values.reason !== 'request') throw new Error('--reason must be left or request');
const reason = values.reason === 'left' ? 'member_left' : 'member_request';

const db = openDb(url);
try {
  await assertDefinerOwnersBypassRls(db);
  const result = await purgeMemberAttachments(db, audit, { tenantId: values.tenant, userId: values.as }, values.member,
    reason, values.apply);
  const kept = `${String(result.kept)} sent attachment(s) stay with their tasks (company records, normal retention).`;
  console.log(result.applied
    ? `Deleted ${String(result.files)} unsent attachment(s) of ${values.member}; ${kept} Audit attachment.purged written.`
    : `Dry run: ${String(result.files)} unsent attachment(s) of ${values.member} would be deleted; ${kept} Add --apply to delete.`);
} catch (error) {
  if (error && typeof error === 'object' && 'code' in error && error.code === '42501') {
    console.error('Refused: --as must be a core member of the workspace.');
    process.exitCode = 2;
  } else {
    throw error;
  }
} finally {
  await db.destroy();
}
