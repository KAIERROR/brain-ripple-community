import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { audit } from '@brain-ripple/audit';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { openDb } from './db.ts';
import { FirstInviteRefused, createFirstInvite } from './first-invite.ts';

const localEnv = new URL('../../../.env', import.meta.url);
if (existsSync(localEnv)) process.loadEnvFile(localEnv);

const args = process.argv.slice(2);
const { values } = parseArgs({ args: args[0] === '--' ? args.slice(1) : args, options: {
  email: { type: 'string' }, replace: { type: 'boolean', default: false },
} });
const url = process.env.DATABASE_MIGRATION_URL;
if (!url) throw new Error('DATABASE_MIGRATION_URL is required');
const origin = process.env.WEB_ORIGIN;
if (!origin) throw new Error('WEB_ORIGIN is required');
const email = z.email().max(254).safeParse(values.email);
if (!email.success) throw new Error('--email <address> is required');

const db = openDb(url);
try {
  const invite = await createFirstInvite(db, audit, 'tnt_belltech', { email: email.data, replace: values.replace });
  if (invite.replaced) console.log(`已取消給 ${invite.replaced} 的邀請，換成 ${invite.email}。`);
  console.log(invite.created ? `第一張邀請已建立，給 ${invite.email}：` : `給 ${invite.email} 的邀請還有效，沒有新增：`);
  console.log(new URL('/invite/' + invite.id, origin).href);
  console.log(`到期：${invite.expiresAt.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}（台北時間）。對方要用這個 email 的 Google 帳號登入並按接受，之後就是${defaultTierLabels.core}和主要管理員。`);
} catch (error) {
  if (!(error instanceof FirstInviteRefused)) throw error;
  console.error(error.message);
  process.exitCode = 2;
} finally {
  await db.destroy();
}
