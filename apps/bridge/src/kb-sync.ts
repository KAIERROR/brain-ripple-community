import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { vcsEnv } from './engine.ts';
import { execPath, finder } from './exec.ts';

import { gitCommit, isAiExcluded, kbBridgePaths, kbClaimResponse, kbMaxFileBytes, kbPath } from '@brain-ripple/contracts/kb';
import type { KbChange } from '@brain-ripple/contracts/kb';
import { cutText } from '@brain-ripple/contracts/text';

const run = execPath;
const gitPath = finder('git');
const ghPath = finder('gh');
const localGit = async (cwd: string, args: string[], signal: AbortSignal) =>
  run(await gitPath(), args, { cwd, signal, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: vcsEnv() });

export async function vaultDiff(vault: string, ref: string, base: string | null, signal: AbortSignal,
  exclude: readonly string[] = [], resendAll = false) {
  const git = (args: string[]) => localGit(vault, args, signal);
  const head = gitCommit.parse((await git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])).stdout.trim());
  const linked: string[] = [];
  async function tree(commit: string, skip: readonly string[], links?: string[]) {
    const rows = (await git(['ls-tree', '-rlz', commit])).stdout.split('\0');
    const files = new Map<string, { blob: string; bytes: number }>();
    for (const row of rows) {
      const link = /^120000 blob [0-9a-f]{40} +[0-9-]+\t([\s\S]+)$/.exec(row);
      if (link) {
        const path = kbPath.safeParse(link[1]);
        if (links && path.success && !isAiExcluded(path.data, skip)) links.push(path.data);
        continue;
      }
      const match = /^(100644|100755) blob ([0-9a-f]{40}) +([0-9]+)\t([\s\S]+)$/.exec(row);
      const path = kbPath.safeParse(match?.[4]);
      const blob = match?.[2];
      if (match && path.success && blob && !isAiExcluded(path.data, skip)) files.set(path.data, { blob, bytes: Number(match[3]) });
    }
    return files;
  }
  const [old, next] = await Promise.all([
    // The old tree keeps every file, so one the service still holds from before a pattern existed is deleted.
    base ? tree(gitCommit.parse(base), []) : Promise.resolve(new Map<string, { blob: string; bytes: number }>()),
    tree(head, exclude, linked),
  ]);
  async function authored(path: string): Promise<{ author?: string; authored_at?: string }> {
    const out = (await git(['log', '-1', '--format=%an%x00%aI', head, '--', path])).stdout.trim();
    const [name = '', at = ''] = out.split('\0');
    // eslint-disable-next-line no-control-regex -- dropping control characters is the point
    const author = cutText(name.replace(/[\u0000-\u001f\u007f]/g, '').trim(), 200);
    const time = Date.parse(at);
    return { ...(author ? { author } : {}), ...(Number.isNaN(time) ? {} : { authored_at: new Date(time).toISOString() }) };
  }
  const changes: KbChange[] = [];
  const removed = new Map([...old].filter(([path]) => !next.has(path)));
  const skipped: string[] = [];
  for (const [path, file] of next) {
    if (file.bytes > kbMaxFileBytes) {
      skipped.push(path);
      // The tree confirms this path still exists. Keep any previously indexed version until it can be read again.
      continue;
    }
    // resendAll (the list lost a pattern): unchanged files go again, so ones that were excluded come back.
    if (!resendAll && old.get(path)?.blob === file.blob) continue;
    const content = (await git(['cat-file', 'blob', file.blob])).stdout;
    const from = [...removed].find(([, previous]) => previous.blob === file.blob)?.[0];
    if (from) {
      removed.delete(from);
      changes.push({ op: 'rename', from, path, content, ...await authored(path) });
    } else {
      changes.push({ op: 'upsert', path, content, ...await authored(path) });
    }
  }
  for (const path of removed.keys()) changes.push({ op: 'delete', path });
  return { head, changes, skipped, linked };
}

/** owner/name as GitHub compares it (case-insensitive). */
export const repoKey = (repo: string) => repo.trim().toLowerCase();

export async function syncKnowledgeOnce(apiUrl: string, token: string, signal: AbortSignal, fixture?: string,
  allowedRepos: ReadonlySet<string> = new Set()) {
  async function post(path: string, body: object) {
    return fetch(new URL(path, apiUrl), {
      method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
  }
  const claimed = await post(kbBridgePaths.claim, {});
  if (claimed.status === 401) return false;
  if (!claimed.ok) throw new Error('Knowledge sync claim unavailable');
  const { job } = kbClaimResponse.parse(await claimed.json());
  if (!job) return true;
  const runId = job.run_id;
  if (!fixture && !allowedRepos.has(repoKey(job.repo))) {
    console.warn('[bridge] 拒絕同步不在 --kb-repo 清單的 repo：' + job.repo);
    const refused = await post(kbBridgePaths.complete(runId), { status: 'failed', error_kind: 'not_found' });
    await refused.body?.cancel();
    return true;
  }

  const temp = fixture ? undefined : await mkdtemp(join(tmpdir(), 'brain-ripple-vault-'));
  try {
    let vault = fixture ?? '';
    if (temp) {
      vault = join(temp, 'vault');
      // A fixed GitHub host and argument array keep repository names out of shell interpretation.
      await run(await ghPath(), ['repo', 'clone', 'https://github.com/' + job.repo, vault, '--', '--no-checkout'],
        { signal, timeout: 120_000, env: vcsEnv() });
    }
    const prefix = temp ? 'refs/remotes/origin/' : 'refs/heads/';
    const result = await vaultDiff(vault, prefix + job.branch, job.base_commit, signal, job.exclude, job.resend_all);
    let batch: KbChange[] = [];
    let bytes = 0;
    async function push() {
      const send = () => post(kbBridgePaths.changes(runId), { head_commit: result.head, changes: batch });
      let sent = await send();
      for (let again = 0; sent.status === 429 && again < 10; again += 1) {
        await sent.body?.cancel();
        const asked = Number(sent.headers.get('retry-after') ?? 0) * 1000 || 0;
        await delay(Math.min(5000, Math.max(1000 * 2 ** again, asked)), undefined, { signal });
        sent = await send();
      }
      if (!sent.ok) throw new Error('Knowledge sync changes rejected');
      await sent.body?.cancel();
      batch = [];
      bytes = 0;
    }
    for (const change of result.changes) {
      const size = Buffer.byteLength(JSON.stringify(change));
      if (batch.length === 200 || bytes + size > 7 * 1024 * 1024) await push();
      batch.push(change);
      bytes += size;
    }
    await push();
    const missing = job.import ? result.skipped.length + result.linked.length : result.skipped.length;
    const done = await post(kbBridgePaths.complete(runId), {
      status: 'succeeded', head_commit: result.head, skipped_too_large: missing,
    });
    if (job.import && result.skipped.length > 0) {
      console.warn('[bridge] 知識庫匯入沒有完成：下列檔案超過 1 MiB，縮小後再匯入：' + result.skipped.slice(0, 50).join('、'));
    }
    if (job.import && result.linked.length > 0) {
      console.warn('[bridge] 知識庫匯入沒有完成：下列 Markdown 是捷徑（symlink），換成實際檔案後再匯入：'
        + result.linked.slice(0, 50).join('、'));
    }
    if (!done.ok) throw new Error('Knowledge sync completion rejected');
  } catch {
    if (!signal.aborted) {
      const failed = await post(kbBridgePaths.complete(runId), { status: 'failed', error_kind: 'other' });
      await failed.body?.cancel();
    }
    throw new Error('Knowledge sync did not finish');
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
  return true;
}

export async function runKnowledgeSync(apiUrl: string, token: string, signal: AbortSignal, fixture?: string,
  allowedRepos: ReadonlySet<string> = new Set()) {
  while (!signal.aborted) {
    try {
      if (!await syncKnowledgeOnce(apiUrl, token, signal, fixture, allowedRepos)) return;
    } catch {
      if (signal.reason === undefined) console.warn('[bridge] 知識庫同步未完成。');
    }
    // Interval between sync rounds (also the retry after a failed round); stopping the Bridge ends the wait.
    await delay(5000, undefined, { signal }).catch(() => undefined);
  }
}
