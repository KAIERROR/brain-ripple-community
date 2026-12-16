// GitHub connector v0: reads a GitHub reference with the Bridge owner's own `gh` sign-in (MIT, reused),
// so the answer follows the person's GitHub permissions. The service only sends references the asker created or
// may use, and a Bridge only receives tasks its owner asked for, so this never borrows someone else's access.
// v0 covers a repository (README), one file, and a folder listing; issues, pull requests and releases fall back
// to the plain URL summary. Nothing is cached or written outside the task.
import { engineEnv } from './engine.ts';
import { execPath, finder, locateExecutable } from './exec.ts';
import { cutText } from '@brain-ripple/contracts/text';


export const githubMaxChars = 20000;

export interface GithubSource { source_id: string; uri: string; title: string }
export type GithubTarget =
  | { kind: 'repo'; repo: string }
  | { kind: 'file' | 'dir'; repo: string; ref: string; path: string };

const safePart = /^[A-Za-z0-9_.-]{1,100}$/;
const safeRef = /^[A-Za-z0-9._/-]{1,200}$/;

/** https://github.com/<owner>/<repo>[/blob|tree/<ref>/<path>] → a target; anything else → null. */
export function parseGithubUrl(uri: string): GithubTarget | null {
  let url: URL;
  try { url = new URL(uri); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || !['github.com', 'www.github.com'].includes(url.hostname.toLowerCase())) {
    return null;
  }
  let parts: string[];
  try { parts = url.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part)); } catch { return null; }
  const [owner, name, mode, ref, ...rest] = parts;
  if (!owner || !name || !safePart.test(owner) || !safePart.test(name)) return null;
  const repo = owner + '/' + name;
  if (mode === undefined) return { kind: 'repo', repo };
  if ((mode === 'blob' || mode === 'tree') && ref && rest.length > 0) {
    if (!safeRef.test(ref) || ref.split('/').some((part) => part === '..' || part === '')) return null;
    const path = rest.join('/');
    if (path.length > 300 || path.split('/').some((part) => part === '..' || part === '')) return null;
    return { kind: mode === 'tree' ? 'dir' : 'file', repo, ref, path };
  }
  return null;
}

export type RunGh = (args: string[], signal: AbortSignal) => Promise<string>;

export function ghRunner(locate: (bin: string) => Promise<string | null> = locateExecutable): RunGh {
  const gh = finder('gh', locate);
  return async (args, signal) =>
    (await execPath(await gh(), args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal, env: engineEnv() })).stdout;
}

export const runGh: RunGh = ghRunner();

export const untrustedGh: RunGh = () =>
  Promise.reject(Object.assign(new Error('gh is not run under --trusted-executables'), { code: 'EUNTRUSTED' }));

export const githubFailure = (problem: unknown): 'missing' | 'untrusted' | 'auth' | 'not_found' | 'too_large' | 'other' => {
  if (typeof problem === 'object' && problem && 'code' in problem && problem.code === 'ENOENT') return 'missing';
  if (typeof problem === 'object' && problem && 'code' in problem && problem.code === 'EUNTRUSTED') return 'untrusted';
  const message = problem instanceof Error ? problem.message : String(problem);
  if (/maxBuffer|stdout maxBuffer/i.test(message)) return 'too_large';
  if (/auth|login|credential|\b401\b|\b403\b|forbidden|sso/i.test(message)) return 'auth';
  if (/not found|\b404\b/i.test(message)) return 'not_found';
  return 'other';
};

const failureText: Record<ReturnType<typeof githubFailure>, string> = {
  missing: '找不到本機的 gh，無法讀取這個 GitHub 來源。',
  untrusted: '這台電腦的 Bridge 只執行可驗證簽章的程式，不執行 gh，所以沒有讀這個 GitHub 來源。',
  auth: '目前的本機 gh 登入無法讀取這個 GitHub 來源。',
  not_found: '這個 GitHub 來源不存在，或目前的登入看不到。',
  too_large: '這個 GitHub 來源太大，只讀了前面一部分。',
  other: '讀取這個 GitHub 來源時失敗。',
};

const clip = (text: string) => text.length > githubMaxChars
  ? cutText(text, githubMaxChars) + '\n…（已截斷）' : text;

/** One GitHub reference as context text, or a short reason when it cannot be read. */
export async function readGithub(source: GithubSource, signal: AbortSignal, run: RunGh = runGh): Promise<string> {
  const target = parseGithubUrl(source.uri);
  if (!target) return '這個 GitHub 連結的格式還不支援，只能用連結本身。';
  const raw = (path: string) => ['api', '-H', 'Accept: application/vnd.github.raw', 'repos/' + target.repo + path];
  try {
    if (target.kind === 'file') {
      const ref = '?ref=' + encodeURIComponent(target.ref);
      return clip(await run(raw('/contents/' + target.path.split('/').map(encodeURIComponent).join('/') + ref), signal));
    }
    if (target.kind === 'dir') {
      const ref = '?ref=' + encodeURIComponent(target.ref);
      const listing = JSON.parse(await run(['api', 'repos/' + target.repo + '/contents/'
        + target.path.split('/').map(encodeURIComponent).join('/') + ref], signal)) as
        { name?: string; type?: string; size?: number }[];
      const lines = Array.isArray(listing)
        ? listing.map((entry) => (entry.type === 'dir' ? '📁 ' : '📄 ') + (entry.name ?? '') + (entry.size ? ' (' + String(entry.size) + ' bytes)' : ''))
        : [];
      return lines.length > 0 ? clip('資料夾 ' + target.path + '：\n' + lines.join('\n')) : '這個資料夾是空的。';
    }
    const repo = JSON.parse(await run(['repo', 'view', target.repo, '--json', 'name,description,url,defaultBranchRef'], signal)) as
      { name?: string; description?: string; url?: string; defaultBranchRef?: { name?: string } };
    const head = [repo.name, repo.description, repo.url].filter(Boolean).join('\n');
    const readme = await run(['api', '-H', 'Accept: application/vnd.github.raw', 'repos/' + target.repo + '/readme'], signal)
      .catch(() => '');
    return clip(head + (readme ? '\n\n' + readme : ''));
  } catch (problem) {
    return failureText[githubFailure(problem)];
  }
}

/** Context items for a task's GitHub references; never throws. */
export async function githubContext(
  sources: GithubSource[], signal: AbortSignal, run: RunGh = runGh,
): Promise<{ ref: string; text: string }[]> {
  const items = await Promise.allSettled(sources.map(async (source) => {
    const text = await readGithub(source, signal, run);
    return {
      ref: 'source:' + source.source_id,
      text: '<data source="github" id="' + source.source_id + '">\n' + escapeTag(clip(text)) + '\n</data>',
    };
  }));
  return items.flatMap((item) => item.status === 'fulfilled' ? [item.value] : []);
}

const escapeTag = (text: string) => text.replace(/<(\/?)data/gi, '＜$1data');
