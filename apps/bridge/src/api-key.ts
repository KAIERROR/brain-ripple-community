import { execPath, spawnPath } from './exec.ts';

const capture = execPath;
const security = '/usr/bin/security';

export const apiKeyService = 'brain-ripple.claude-api-key';
const accountPattern = /^[A-Za-z0-9._-]{1,64}$/;
export const apiKeyPattern = /^sk-ant-[A-Za-z0-9_-]{20,300}$/;

export interface ApiKeyStore {
  /** Whether a key is saved (never reads the key itself). */
  has: () => Promise<boolean>;
  set: (key: string) => Promise<void>;
  remove: () => Promise<boolean>;
  /** The `apiKeyHelper` command Claude Code runs to read the key. Contains no secret. */
  helper: () => string;
}

export function keychainStore(account = 'default', keychain?: string): ApiKeyStore {
  if (!accountPattern.test(account)) throw new Error('Invalid API key profile name');
  if (keychain !== undefined && !/^[A-Za-z0-9._/-]+$/.test(keychain)) throw new Error('Invalid keychain path');
  const where = keychain ? [keychain] : [];
  return {
    async has() {
      try {
        await capture(security, ['find-generic-password', '-s', apiKeyService, '-a', account, ...where], { timeout: 4000 });
        return true;
      } catch {
        return false;
      }
    },
    async set(key) {
      if (!apiKeyPattern.test(key)) throw new Error('這不是 Anthropic API 金鑰的格式（sk-ant-…）。');
      // Interactive mode reads the command from stdin: the key stays off every command line.
      const line = `add-generic-password -U -s ${apiKeyService} -a ${account} -l "Brain Ripple Claude API key" -w ${key}`
        + (keychain ? ' ' + keychain : '') + '\n';
      await new Promise<void>((resolve, reject) => {
        const child = spawnPath(security, ['-i'], { stdio: ['pipe', 'ignore', 'ignore'] });
        child.once('error', reject);
        child.once('exit', (code) => { if (code === 0) resolve(); else reject(new Error('無法存進鑰匙圈。')); });
        child.stdin.end(line);
      });
      if (!await this.has()) throw new Error('無法存進鑰匙圈。');
    },
    async remove() {
      try {
        await capture(security, ['delete-generic-password', '-s', apiKeyService, '-a', account, ...where], { timeout: 4000 });
        return true;
      } catch {
        return false;
      }
    },
    helper: () => [security, 'find-generic-password', '-s', apiKeyService, '-a', account, '-w', ...where].join(' '),
  };
}

/** Reads a key from stdin (piped, or typed with echo off) for `bridge api-key set`. */
export async function readKeyFromStdin(input: NodeJS.ReadStream = process.stdin) {
  if (input.isTTY) input.setRawMode(true);
  let text = '';
  try {
    for await (const chunk of input) {
      text += String(chunk);
      if (input.isTTY && ['\r', '\n', '\u0003', '\u0004'].some((stop) => text.includes(stop))) break;
    }
  } finally {
    if (input.isTTY) input.setRawMode(false);
  }
  return text.split('').filter((char) => !['\r', '\n', '\u0003', '\u0004'].includes(char)).join('').trim();
}
