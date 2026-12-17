// Temporary: shows what a Bridge report meets while another person's access keeps changing. Removed before merge.
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail, groupCreate, groupRecord } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgePairResult, bridgePaths, claimResponse, eventsRequest } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, dmSendResult } from '@brain-ripple/contracts/dm';

import { signInHere } from './nav.ts';
import { asBridge, readSynced } from './synced-read.ts';

const accessChanges = 80;
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

async function signedIn(browser: Browser, who: string) {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
}

/** Alice puts herself in a test group and takes herself out again, over and over; `work` repeats until she is done. */
async function whileAccessChanges(alice: Page, tag: string, work: () => Promise<void>) {
  const me = meView.parse(await readSynced(alice, agentApiPaths.me)).user_id;
  const made = await asBridge(() => alice.request.post(agentApiPaths.groups, { data: groupCreate.parse({ name: 'resend ' + tag }) }));
  expect(made.status(), await made.text()).toBe(201);
  const group = groupRecord.parse(await made.json());
  const state = { changed: 0, done: false };
  const change = async () => {
    let member = false;
    for (let turn = 0; turn < accessChanges; turn++) {
      const response = member ? await alice.request.delete(agentApiPaths.groupMember(group.id, me))
        : await alice.request.post(agentApiPaths.groups + '/' + group.id + '/members', { data: { user_id: me } });
      if (response.ok()) {
        member = !member;
        state.changed += 1;
      }
      await pause(40);
    }
  };
  const repeat = async () => { while (!state.done) await work(); };
  await Promise.all([change().finally(() => { state.done = true; }), repeat()]);
  return state.changed;
}

/** Gina's running task, reported on by her paired Bridge: `send` sends one report once. */
async function withRunningTask(gina: Page, tag: string, use: (send: () => ReturnType<Page['request']['post']>) => Promise<void>) {
  const created = await gina.request.post('/api/agents', { data: agentCreate.parse({
    name: 'Resend ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: 'Test only.', capability: { summary: 'Test only' }, scope: {},
  }) });
  expect(created.status(), await created.text()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  const pair = await gina.request.post(bridgePaths.pair, { data: { device_name: 'resend ' + tag } });
  expect(pair.status(), await pair.text()).toBe(201);
  const paired = bridgePairResult.parse(await pair.json());
  const post = (path: string, data: object) => gina.request.post(path, { headers: { authorization: 'Bearer ' + paired.token }, data });
  let taskId: string | undefined;
  try {
    const beat = await asBridge(() => post(bridgePaths.heartbeat, { accounts: [{ engine: 'claude', account: 'personal', models: [] }],
      running_task_ids: [] }));
    expect(beat.status(), await beat.text()).toBe(200);
    const sent = await gina.request.post(dmApiPaths.messages(agent.id), { data: { body: 'Report ' + tag, advanced: { data_level: 'internal' } } });
    expect(sent.status(), await sent.text()).toBe(201);
    const { task } = dmSendResult.parse(await sent.json());
    taskId = task.id;
    await expect.poll(async () => claimResponse.parse(await (await asBridge(() => post(bridgePaths.claim, {}))).json()).task?.task_id,
      { timeout: 10_000 }).toBe(task.id);
    const report = eventsRequest.parse({ events: [
      { type: 'engine_changed', engine: 'claude', account: 'personal', model: 'claude-sonnet-5-5' }] });
    await use(() => post(bridgePaths.events(task.id), report));
  } finally {
    if (taskId !== undefined) await gina.request.post(agentApiPaths.cancelTask(taskId));
    await gina.request.delete(bridgePaths.pair + '/' + paired.bridge.id);
  }
}

test('reports sent once while access changes', async ({ browser }) => {
  test.slow();
  const tag = crypto.randomUUID().slice(0, 6);
  const [gina, alice] = await Promise.all([signedIn(browser, 'gina'), signedIn(browser, 'alice')]);
  await withRunningTask(gina, tag, async send => {
    const answers: { status: number; body: string }[] = [];
    const once = async () => {
      const response = await send();
      answers.push({ status: response.status(), body: await response.text() });
    };
    const summary = () => {
      const refused = answers.filter(({ status }) => status !== 200);
      const kinds = [...new Set(refused.map(({ status, body }) => String(status) + ' ' + body))];
      return `${String(refused.length)} of ${String(answers.length)} reports not answered 200; answers: ${kinds.join(' | ') || 'none'}`;
    };
    for (let turn = 0; turn < 100; turn++) await once();
    console.log('[sent once] access left alone: ' + summary());
    answers.length = 0;
    const changed = await whileAccessChanges(alice, tag, once);
    console.log(`[sent once] access changed ${String(changed)} times: ` + summary());
    expect(answers.find(({ status }) => status !== 200)?.status ?? 200, summary()).toBe(200);
  });
  await Promise.all([gina, alice].map(page => page.context().close()));
});

test('reports sent again after a retryable 503 while access changes', async ({ browser }) => {
  test.slow();
  const tag = crypto.randomUUID().slice(0, 6);
  const [gina, alice] = await Promise.all([signedIn(browser, 'gina'), signedIn(browser, 'alice')]);
  await withRunningTask(gina, tag, async send => {
    const reports: { status: number; sent: number }[] = [];
    const changed = await whileAccessChanges(alice, tag, async () => {
      let sent = 0;
      const response = await asBridge(() => {
        sent += 1;
        return send();
      });
      reports.push({ status: response.status(), sent });
    });
    const again = reports.filter(({ sent }) => sent > 1).length;
    const most = Math.max(...reports.map(({ sent }) => sent));
    const failed = reports.filter(({ status }) => status !== 200).length;
    console.log(`[sent again] access changed ${String(changed)} times: ${String(failed)} of ${String(reports.length)} reports not answered `
      + `200; ${String(again)} were sent more than once, at most ${String(most)} times`);
    expect(failed).toBe(0);
    expect(again, 'no report met a 503, so nothing was shown').toBeGreaterThan(0);
  });
  await Promise.all([gina, alice].map(page => page.context().close()));
});
