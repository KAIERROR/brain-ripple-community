import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { audit } from '@brain-ripple/audit';
import { openFgaFromEnv } from './authz-openfga.ts';
import { AuthzSync } from './authz-sync.ts';
import { D1NotSigned, d1ReportMarkdown, runD1Migration } from './d1-migration.ts';
import type { D1MigrationReport } from './d1-migration.ts';
import { openDb } from './db.ts';

const localEnv = new URL('../../../.env', import.meta.url);
if (existsSync(localEnv)) process.loadEnvFile(localEnv);

const { values } = parseArgs({ options: {
  as: { type: 'string' }, tenant: { type: 'string', default: 'tnt_belltech' }, apply: { type: 'boolean', default: false },
  report: { type: 'string' }, agent: { type: 'string', multiple: true },
} });
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
if (!values.as) throw new Error('--as <core member user id> is required');

const output = async (report: D1MigrationReport) => {
  const markdown = d1ReportMarkdown(report);
  if (values.report) await writeFile(values.report, markdown + '\n');
  else console.log(markdown);
};

const db = openDb(url);
try {
  const authz = values.apply ? openFgaFromEnv(process.env, (message) => { console.warn(message); }) : undefined;
  if (values.apply && !authz) throw new Error('--apply needs OPENFGA_API_URL');
  const sync = authz ? new AuthzSync(db, authz) : null;
  try {
    await output(await runD1Migration(db, audit, sync, { tenantId: values.tenant, userId: values.as }, values.apply,
      values.agent));
  } catch (error) {
    if (!(error instanceof D1NotSigned)) throw error;
    await output(error.report);
    console.error(`--apply refused: ${String(error.report.unsigned.length)} widened item(s) are not signed:`);
    for (const entry of error.report.unsigned) {
      console.error(`  ${entry.agent_id} user:${entry.subject_id} ${entry.level} (${entry.reason})`);
    }
    process.exitCode = 2;
  }
} finally {
  await db.destroy();
}
