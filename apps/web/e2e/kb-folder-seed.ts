import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';
import { kbApiPaths, kbBridgePaths, kbClaimResponse, kbSourceRecord, kbSpaceList } from '@brain-ripple/contracts/kb';
import { readSynced } from './synced-read.ts';
import { pairConfirmed } from './pair-confirmed.ts';

/** Alice adds a source and her own Bridge syncs three folders into it; none is set yet. */
export async function seed(alice: Page) {
  const tag = crypto.randomUUID().slice(0, 6);
  const paired = bridgePairResult.parse(await (await pairConfirmed(alice, { device_name: 'e2e 資料夾設定 ' + tag })).json());
  const bearer = { authorization: 'Bearer ' + paired.token };
  expect((await alice.request.post(bridgePaths.heartbeat, { headers: bearer, data: { accounts: [], running_task_ids: [] } })).status()).toBe(200);
  const me = meView.parse(await readSynced(alice, '/api/me'));
  const created = await alice.request.post(kbApiPaths.sources, { data: {
    name: '資料夾設定 ' + tag, repo: 'belltech/e2e-setup-' + tag, sync_user_id: me.user_id,
  } });
  expect(created.status()).toBe(201);
  const source = kbSourceRecord.parse(await created.json());
  // 409: the background sweep already queued the first scheduled run for the new source; claim that one.
  expect([202, 409]).toContain((await alice.request.post(kbApiPaths.sourceSync(source.id))).status());
  const { job } = kbClaimResponse.parse(await (await alice.request.post(kbBridgePaths.claim, { headers: bearer, data: {} })).json());
  if (job?.source_id !== source.id) throw new Error('the sync run was not handed to Alice\'s Bridge');
  const head = 'b'.repeat(40);
  const changes = ['營運', 'Alice的筆記', '合約'].map(folder => ({
    op: 'upsert', path: `${folder}/薪資明細${tag}.md`, content: `# 薪資明細 ${tag}\n\n假資料。\n`,
  }));
  expect((await alice.request.post(kbBridgePaths.changes(job.run_id), { headers: bearer, data: { head_commit: head, changes } })).status()).toBe(200);
  expect((await alice.request.post(kbBridgePaths.complete(job.run_id), { headers: bearer, data: { status: 'succeeded', head_commit: head } })).status()).toBe(204);
  /** Her Bridge takes the run that 「立即同步」 queued and ends it with nothing new. Left over, it would go to the Bridge of
   *  the next test that syncs as Alice. */
  const endSync = async () => {
    const taken: { job: ReturnType<typeof kbClaimResponse.parse>['job'] } = { job: null };
    await expect.poll(async () => {
      // Heard from again first: a run waits for a Bridge that has been silent, and the sweep queues it once it is back.
      await alice.request.post(bridgePaths.heartbeat, { headers: bearer, data: { accounts: [], running_task_ids: [] } });
      taken.job = kbClaimResponse.parse(await (await alice.request.post(kbBridgePaths.claim, { headers: bearer, data: {} })).json()).job;
      return taken.job?.source_id;
    }, { timeout: 20_000 }).toBeDefined();
    if (taken.job?.source_id !== source.id) throw new Error('the sync run was not handed to Alice\'s Bridge');
    const run = taken.job.run_id;
    expect((await alice.request.post(kbBridgePaths.changes(run), { headers: bearer, data: { head_commit: head, changes: [] } })).status()).toBe(200);
    expect((await alice.request.post(kbBridgePaths.complete(run), { headers: bearer, data: { status: 'succeeded', head_commit: head } })).status()).toBe(204);
  };
  const spaces = async () => kbSpaceList.parse(await (await alice.request.get(kbApiPaths.sourceSpaces(source.id))).json()).items;
  return { tag, me: me.user_id, sourceId: source.id, spaces, endSync,
    cleanup: () => alice.request.delete(bridgePaths.pair + '/' + paired.bridge.id) };
}
