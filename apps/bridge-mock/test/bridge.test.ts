import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bridgeHeartbeatMs, emergencyStopDeadlineMs } from '@brain-ripple/contracts/policy';

import { classifyFailure, HttpError, maxRetryDelayMs, memberLeftKey, retryDelay, sleep, startBridge, type BridgeOptions, type RunningBridge } from '../src/bridge.ts';
import { chooseAccount, defaultAccounts, parseAccounts, parseScript } from '../src/scenario.ts';
import { now, startFakeService, type FakeService } from './fake-service.ts';

const accounts = parseAccounts(defaultAccounts);

describe('scenario helpers', () => {
  it('parses --accounts', () => {
    expect(parseAccounts(['claude:personal:sonnet,opus', 'codex:personal:gpt-5'])).toEqual([
      { engine: 'claude', account: 'personal', models: ['sonnet', 'opus'] },
      { engine: 'codex', account: 'personal', models: ['gpt-5'] },
    ]);
    expect(() => parseAccounts(['claude:personal'])).not.toThrow();
    expect(() => parseAccounts(['openai:personal:gpt'])).toThrow();
    expect(() => parseAccounts(['claude:team:sonnet'])).toThrow();
  });

  it('parses script markers', () => {
    expect(parseScript('[A3][慢] 寄信 [交接 agt_qa] [失敗:quota]')).toEqual({
      fail: 'quota', approvalA3: true, slow: true, handoffTo: 'agt_qa', kbQuery: null, repoRead: null, driveQuery: null, raiseTo: null,
      decide: null, memorySave: null, memorySearch: null,
    });
    expect(parseScript('一般問題')).toEqual({
      fail: null, approvalA3: false, slow: false, handoffTo: null, kbQuery: null, repoRead: null, driveQuery: null, raiseTo: null,
      decide: null, memorySave: null, memorySearch: null,
    });
  });

  it('parses the decision card markers', () => {
    expect(parseScript('[決定] 排程')).toMatchObject({ decide: 'stay' });
    expect(parseScript('[決定:逾時取消] 排程')).toMatchObject({ decide: 'cancel' });
  });

  it('parses the WO-44/WO-36 markers', () => {
    expect(parseScript('查一下 [知識:產品 路線圖] 並回報')).toMatchObject({ kbQuery: '產品 路線圖', repoRead: null });
    expect(parseScript('看 [repo:BellTech/handbook docs/s4/README.md] 的內容')).toMatchObject({
      repoRead: { repo: 'BellTech/handbook', path: 'docs/s4/README.md' },
    });
    expect(parseScript('[repo:only-repo]')).toMatchObject({ repoRead: null });
    expect(parseScript('看一下 [Drive:第三季 預算] 再回報')).toMatchObject({ driveQuery: '第三季 預算' });
  });

  it('chooses the preferred model, else the first usable one', () => {
    const agent = (engine: 'claude' | 'codex' | 'gemini', model: string) =>
      ({ name: 'x', system_prompt: 'x', model: { engine, model } });
    const allowed = ['personal' as const];
    expect(chooseAccount({ allowed_accounts: allowed, agent: agent('claude', 'opus') }, accounts))
      .toMatchObject({ ok: true, engine: 'claude', model: 'opus', fallback: false });
    expect(chooseAccount({ allowed_accounts: allowed, agent: agent('codex', '') }, accounts))
      .toMatchObject({ ok: true, engine: 'codex', model: 'gpt-5', fallback: false });
    expect(chooseAccount({ allowed_accounts: allowed, agent: agent('claude', 'haiku') }, accounts))
      .toMatchObject({ ok: true, engine: 'claude', model: 'sonnet', fallback: true });
    expect(chooseAccount({ allowed_accounts: allowed, agent: agent('gemini', 'pro') }, accounts))
      .toMatchObject({ ok: true, engine: 'claude', model: 'sonnet', fallback: true });
    expect(chooseAccount({ allowed_accounts: [], agent: agent('claude', 'opus') }, accounts)).toMatchObject({ ok: false });
    // Confidential data: company accounts only; this Bridge has personal accounts only.
    expect(chooseAccount({ allowed_accounts: ['company'], agent: agent('claude', 'opus') }, accounts)).toMatchObject({ ok: false });
  });
});

describe('fake service', () => {
  it('waitFor ignores a wall-clock jump', async () => {
    const service = await startFakeService();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let ready = false;
      setTimeout(() => {
        vi.setSystemTime(Date.now() + 10 * 60_000);
        setTimeout(() => { ready = true; }, 60);
      }, 30);
      await service.waitFor(() => ready, 1000);
    } finally {
      vi.useRealTimers();
      await service.close();
    }
  });
});

describe('mock Bridge against the contract', () => {
  let fake: FakeService;
  let bridge: RunningBridge;
  const logs: string[] = [];
  /** Every backoff the Bridge asked for, in order. The wait itself takes 1 ms: no test depends on real backoff time. */
  const backoffs: { what: string; ms: number }[] = [];
  const backoffsOf = (what: string) => backoffs.filter(wait => wait.what === what).map(wait => wait.ms);

  function start(extra: { slowSteps?: number; slowStepMs?: number; heartbeatMs?: number; realBackoff?: boolean;
    deviceCapabilities?: BridgeOptions['deviceCapabilities']; features?: BridgeOptions['features'];
    before?: BridgeOptions['before']; beforeEnd?: BridgeOptions['beforeEnd']; execute?: BridgeOptions['execute'] } = {}) {
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: extra.heartbeatMs ?? 100,
      slowSteps: extra.slowSteps ?? 30, slowStepMs: extra.slowStepMs ?? 1000, log: line => logs.push(line),
      ...(extra.deviceCapabilities && { deviceCapabilities: extra.deviceCapabilities }),
      ...(extra.features && { features: extra.features }),
      ...(extra.before && { before: extra.before }),
      ...(extra.beforeEnd && { beforeEnd: extra.beforeEnd }),
      ...(extra.execute && { execute: extra.execute }),
      ...(!extra.realBackoff && {
        backoff: async (ms: number, what: string, signal: AbortSignal) => {
          backoffs.push({ what, ms });
          await sleep(1, signal);
        },
      }),
    });
  }
  const done = (id: string) => () => fake.completions.has(id);
  /** Waits until the Bridge has sent `count` more heartbeats: "still waiting" without a fixed real-time sleep. */
  async function afterHeartbeats(count: number) {
    const seen = fake.heartbeats.length;
    await fake.waitFor(() => fake.heartbeats.length >= seen + count);
  }

  beforeEach(async () => {
    fake = await startFakeService();
    logs.length = 0;
    backoffs.length = 0;
  });
  afterEach(async () => {
    await bridge.stop();
    await fake.close();
    expect(fake.violations).toEqual([]);
  });

  it('sends heartbeats with accounts and running tasks', async () => {
    start({ slowStepMs: 50 });
    fake.push({ task_id: 'tsk_hb', prompt: '[慢]' });
    await fake.waitFor(() => fake.heartbeats.some(beat => beat.body.running_task_ids.includes('tsk_hb')));
    expect(fake.heartbeats[0]?.body.accounts).toEqual(accounts);
    expect(() => startBridge({ apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: bridgeHeartbeatMs + 1 })).toThrow();
  });

  it('answers a plain task with the preferred model', async () => {
    start();
    fake.push({ task_id: 'tsk_plain', prompt: '整理 S3 驗收清單' });
    await fake.waitFor(done('tsk_plain'));
    const result = fake.completions.get('tsk_plain')?.body;
    expect(result).toMatchObject({ status: 'succeeded', engine: 'claude', account: 'personal', model_used: 'sonnet' });
    expect(fake.events.get('tsk_plain')?.map(event => event.type)).toEqual(['step', 'text', 'usage']);
  });

  it('falls back to the first model and reports the model actually used', async () => {
    start();
    fake.push({ task_id: 'tsk_fallback', prompt: 'hi', agent: { name: 'x', system_prompt: 'x', model: { engine: 'gemini', model: 'pro' } } });
    await fake.waitFor(done('tsk_fallback'));
    const result = fake.completions.get('tsk_fallback')?.body;
    expect(result).toMatchObject({ status: 'succeeded', engine: 'claude', model_used: 'sonnet' });
    expect(result?.text).toContain('改用 claude:sonnet');
  });

  it('never runs a task with empty allowed_accounts, or without an allowed account', async () => {
    start();
    fake.push({ task_id: 'tsk_secret', prompt: 'x', data_level: 'secret', allowed_accounts: [] });
    fake.push({ task_id: 'tsk_conf', prompt: 'x', data_level: 'confidential', allowed_accounts: ['company'] });
    await fake.waitFor(() => fake.completions.has('tsk_secret') && fake.completions.has('tsk_conf'));
    for (const id of ['tsk_secret', 'tsk_conf']) {
      expect(fake.completions.get(id)?.body).toMatchObject({ status: 'failed', error_kind: 'blocked', model_used: '' });
      expect(fake.events.has(id)).toBe(false);
    }
  });

  it('[失敗:quota] fails with error_kind quota', async () => {
    start();
    fake.push({ task_id: 'tsk_quota', prompt: '[失敗:quota]' });
    await fake.waitFor(done('tsk_quota'));
    expect(fake.completions.get('tsk_quota')?.body).toMatchObject({ status: 'failed', error_kind: 'quota' });
  });

  it('sends the device report only after the service asks for it, and stops when the service stops asking', async () => {
    fake.deviceReports.service = 'asks';
    start({ deviceCapabilities: ['local_workspace'] });
    await fake.waitFor(() => fake.heartbeats.length >= 2);
    expect(fake.heartbeats[0]?.body).not.toHaveProperty('device_capabilities');
    expect(fake.heartbeats[1]?.body.device_capabilities).toEqual(['local_workspace']);
    fake.deviceReports.service = 'silent';
    await afterHeartbeats(2);
    expect(fake.heartbeats.at(-1)?.body).not.toHaveProperty('device_capabilities');
  });

  it('a service rolled back to an older version rejects the report once, then gets heartbeats without it', async () => {
    fake.deviceReports.service = 'asks';
    start({ deviceCapabilities: ['local_workspace'] });
    await fake.waitFor(() => fake.heartbeats.some(beat => beat.body.device_capabilities !== undefined));
    fake.deviceReports.service = 'rejects';
    await fake.waitFor(() => fake.answers.some(answer => answer.path === '/api/bridge/heartbeat' && answer.status === 400));
    const rejected = fake.heartbeats.length;
    await afterHeartbeats(2);
    expect(fake.heartbeats.slice(rejected).filter(beat => beat.body.device_capabilities !== undefined)).toEqual([]);
    expect(fake.answers.filter(answer => answer.path === '/api/bridge/heartbeat' && answer.status === 400)).toHaveLength(1);
  });

  it('names the change-draft feature only while the service says it has them; the other features always', async () => {
    fake.changeDrafts.service = 'on';
    start({ features: ['staff_plan_v1', 'change_drafts_v1'] });
    await fake.waitFor(() => fake.heartbeats.length >= 2);
    expect(fake.heartbeats[0]?.body.features).toEqual(['staff_plan_v1']);
    expect(fake.heartbeats[1]?.body.features).toEqual(['staff_plan_v1', 'change_drafts_v1']);
    fake.changeDrafts.service = 'off';
    await afterHeartbeats(2);
    expect(fake.heartbeats.at(-1)?.body.features).toEqual(['staff_plan_v1']);
  });

  it('a service rolled back to before the change drafts refuses their feature once, then gets heartbeats without it', async () => {
    fake.changeDrafts.service = 'on';
    start({ features: ['staff_plan_v1', 'change_drafts_v1'] });
    await fake.waitFor(() => fake.heartbeats.some(beat => beat.body.features?.includes('change_drafts_v1')));
    fake.changeDrafts.service = 'rejects';
    await fake.waitFor(() => fake.answers.some(answer => answer.path === '/api/bridge/heartbeat' && answer.status === 400));
    const rejected = fake.heartbeats.length;
    await afterHeartbeats(2);
    expect(fake.heartbeats.slice(rejected).filter(beat => beat.body.features?.includes('change_drafts_v1'))).toEqual([]);
    expect(fake.answers.filter(answer => answer.path === '/api/bridge/heartbeat' && answer.status === 400)).toHaveLength(1);
  });

  it('[A3] waits for approval on heartbeat, then continues', async () => {
    start();
    fake.push({ task_id: 'tsk_a3ok', prompt: '[A3] 寄信給客戶' });
    await fake.waitFor(() => fake.events.get('tsk_a3ok')?.some(event => event.type === 'action_request') ?? false);
    expect(fake.events.get('tsk_a3ok')?.find(event => event.type === 'action_request')).toMatchObject({ level: 'A3' });
    await afterHeartbeats(3);
    expect(fake.completions.has('tsk_a3ok')).toBe(false); // paused
    fake.decide('tsk_a3ok', 'approve');
    await fake.waitFor(done('tsk_a3ok'));
    expect(fake.completions.get('tsk_a3ok')?.body.status).toBe('succeeded');
  });

  it('[A3] rejected → cancelled; denied → failed', async () => {
    start();
    fake.push({ task_id: 'tsk_a3no', prompt: '[A3]' });
    await fake.waitFor(() => fake.events.get('tsk_a3no')?.some(event => event.type === 'action_request') ?? false);
    fake.decide('tsk_a3no', 'reject');
    await fake.waitFor(done('tsk_a3no'));
    expect(fake.completions.get('tsk_a3no')?.body.status).toBe('cancelled');
    fake.outcomes.action = 'denied';
    fake.push({ task_id: 'tsk_a3deny', prompt: '[A3]' });
    await fake.waitFor(done('tsk_a3deny'));
    expect(fake.completions.get('tsk_a3deny')?.body).toMatchObject({ status: 'failed', error_kind: 'blocked' });
  });

  it('[慢] sends one step per interval for 30 steps', async () => {
    start({ slowStepMs: 20 });
    fake.push({ task_id: 'tsk_slowfull', prompt: '[慢]' });
    await fake.waitFor(done('tsk_slowfull'));
    const steps = fake.events.get('tsk_slowfull')?.filter(event => event.type === 'step') ?? [];
    expect(steps).toHaveLength(31); // start + 30
    expect(fake.completions.get('tsk_slowfull')?.body.status).toBe('succeeded');
  });

  it('[慢] stops within 1 s of receiving a cancel', async () => {
    start({ heartbeatMs: 1000 });
    fake.push({ task_id: 'tsk_slow', prompt: '[慢]' });
    await fake.waitFor(() => (fake.events.get('tsk_slow')?.length ?? 0) >= 2);
    fake.cancel('tsk_slow');
    await fake.waitFor(done('tsk_slow'));
    const delivered = fake.cancelDeliveredAt.get('tsk_slow') ?? 0;
    expect(fake.completions.get('tsk_slow')?.body.status).toBe('stopped');
    expect((fake.completions.get('tsk_slow')?.at ?? Infinity) - delivered).toBeLessThan(1000);
  });

  it('stopTasks with a reason: the result of the task says it, and the first reason stays', async () => {
    start();
    const ids = ['tsk_why', 'tsk_twice', 'tsk_none'];
    for (const task_id of ids) fake.push({ task_id, prompt: '[慢] x' });
    await fake.waitFor(() => ids.every(id => (fake.events.get(id)?.length ?? 0) >= 2));
    bridge.stopTasks(['tsk_unknown', 'tsk_why', 'tsk_twice'], '第一個原因');
    bridge.stopTasks(['tsk_twice'], '第二個原因');
    bridge.stopTasks(['tsk_none']);
    await fake.waitFor(() => ids.every(id => fake.completions.has(id)));
    expect(ids.map(id => fake.completions.get(id)?.body)).toMatchObject([
      { status: 'stopped', text: '第一個原因' }, { status: 'stopped', text: '第一個原因' }, { status: 'stopped', text: '工作已停止（取消或停止）。' },
    ]);
  });

  it('stopTasks with a reason, for a task that an engine runs: the result says it as well', async () => {
    let began = false;
    start({ execute: async (_task, { signal }) => {
      began = true;
      await sleep(60_000, signal);
      throw new Error('it was not stopped');
    } });
    fake.push({ task_id: 'tsk_engine', prompt: 'x' });
    await fake.waitFor(() => began);
    bridge.stopTasks(['tsk_engine'], '這台電腦的原因');
    await fake.waitFor(done('tsk_engine'));
    expect(fake.completions.get('tsk_engine')?.body).toMatchObject({ status: 'stopped', text: '這台電腦的原因' });
  });

  it('asks the service nothing until what comes before is over, however that ends', async () => {
    let over = () => { /* set below */ };
    start({ before: new Promise((_, reject) => { over = () => { reject(new Error('x')); }; }) });
    fake.push({ task_id: 'tsk_before', prompt: 'x' });
    await sleep(300);
    expect(fake.answers).toEqual([]);
    over();
    await fake.waitFor(done('tsk_before'));
    await afterHeartbeats(1);
  });

  it('can be stopped before it has asked anything', async () => {
    start({ before: new Promise(() => undefined) });
    // It asked for no work, so no answer is waited for: well before the 5 s that a stop may take.
    const first = await Promise.race([bridge.stop().then(() => 'stopped'), sleep(2000).then(() => 'still waiting after 2 s')]);
    expect(first).toBe('stopped');
    await bridge.done;
    expect(fake.answers).toEqual([]);
  });

  it('emergency stop: 5 running tasks all stop within the deadline', async () => {
    start({ heartbeatMs: 1000 });
    const ids = ['tsk_e1', 'tsk_e2', 'tsk_e3', 'tsk_e4', 'tsk_e5'];
    ids.forEach(task_id => { fake.push({ task_id, prompt: task_id === 'tsk_e5' ? '[A3][慢]' : '[慢]' }); });
    await fake.waitFor(() => fake.heartbeats.some(beat => ids.every(id => beat.body.running_task_ids.includes(id))));
    const stopAt = now();
    fake.cancel(...ids);
    await fake.waitFor(() => ids.every(id => fake.completions.has(id)), emergencyStopDeadlineMs);
    const last = Math.max(...ids.map(id => fake.completions.get(id)?.at ?? Infinity));
    expect(last - stopAt).toBeLessThan(bridgeHeartbeatMs + 1000);
    expect(ids.map(id => fake.completions.get(id)?.body.status)).toEqual(Array(5).fill('stopped'));
  });

  it('told to stop, it takes no more work while the work it has comes to its end', async () => {
    let end = () => { /* replaced at once */ };
    const ended = new Promise<void>(resolve => { end = resolve; });
    const started: string[] = [];
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 100, log: line => logs.push(line),
      execute: async (task) => {
        started.push(task.task_id);
        await ended;
        return { status: 'stopped', text: 'ended', summary: '', engine: 'mock', account: 'personal', model_used: '' };
      },
    });
    fake.push({ task_id: 'tsk_has', prompt: 'x' });
    await fake.waitFor(() => started.length === 1);
    const stopping = bridge.stop();
    fake.push({ task_id: 'tsk_later', prompt: 'x' });
    await afterHeartbeats(3);
    end();
    await stopping;
    expect(started).toEqual(['tsk_has']);
    expect(fake.completions.get('tsk_has')?.body.status).toBe('stopped');
  });

  it('told to stop while the service gives it work: no AI starts for that work, and it is handed back', async () => {
    let end = () => { /* replaced at once */ };
    fake.claimAnswer.rest = new Promise<void>(resolve => { end = resolve; });
    const started: string[] = [];
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 100, log: line => logs.push(line),
      execute: (task) => {
        started.push(task.task_id);
        return Promise.resolve({ status: 'succeeded', text: 'ran', summary: '', engine: 'mock', account: 'personal', model_used: '' });
      },
    });
    fake.push({ task_id: 'tsk_given', prompt: 'x' });
    await fake.waitFor(() => fake.claimAnswer.begun);
    await afterHeartbeats(2); // by now the Bridge has the beginning of the answer too
    const stopping = bridge.stop();
    end();
    await stopping;
    expect(started).toEqual([]);
    expect(fake.completions.get('tsk_given')?.body.status).toBe('stopped');
  });

  it('told to stop while the service answers a claim that the person left: their key is still handed over', async () => {
    const key = 'lk_' + 'a'.repeat(32);
    let end = () => { /* replaced at once */ };
    fake.claimAnswer.rest = new Promise<void>(resolve => { end = resolve; });
    fake.faultBody = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: key };
    fake.fault = path => (path === '/api/bridge/claim' ? 401 : undefined);
    const forgotten: string[] = [];
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 100, log: line => logs.push(line),
      onNotMember: (left) => { forgotten.push(left); return Promise.resolve(); },
    });
    const ended = bridge.done.then(() => null, (error: unknown) => error);
    await fake.waitFor(() => fake.claimAnswer.begun);
    await afterHeartbeats(2); // by now the Bridge has the beginning of the answer too
    const stopping = bridge.stop();
    end();
    await stopping;
    const problem = await ended;
    expect(forgotten).toEqual([key]);
    expect(memberLeftKey(problem)).toBe(key);
  });

  it('told only while it stops that the person left: what the tasks left behind is told again, before the data is handed over', async () => {
    const order: string[] = [];
    let end = () => { /* replaced at once */ };
    fake.claimAnswer.rest = new Promise<void>(resolve => { end = resolve; });
    fake.faultBody = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: 'lk_' + 'a'.repeat(32) };
    fake.fault = path => (path === '/api/bridge/claim' ? 401 : undefined);
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 100, log: line => logs.push(line),
      beforeEnd: async (left) => { await sleep(1); order.push(left ? 'told, the person left' : 'told'); },
      onNotMember: async () => { order.push('handed over'); await sleep(1); },
    });
    const ended = bridge.done.then(() => null, (error: unknown) => error);
    await fake.waitFor(() => fake.claimAnswer.begun);
    await afterHeartbeats(2); // by now the Bridge has the beginning of the answer too
    const stopping = bridge.stop();
    end();
    await stopping;
    await ended;
    expect(order).toEqual(['told', 'told, the person left', 'handed over']);
  });

  it('told only while it stops that the service rejects it: what the tasks left behind is told again', async () => {
    const told: boolean[] = [];
    let end = () => { /* replaced at once */ };
    fake.claimAnswer.rest = new Promise<void>(resolve => { end = resolve; });
    fake.faultBody = { error: { code: 'INJECTED' } };
    fake.fault = path => (path === '/api/bridge/claim' ? 401 : undefined);
    start({ beforeEnd: async (rejected) => { await sleep(1); told.push(rejected); } });
    const ended = bridge.done.then(() => null, (error: unknown) => error);
    await fake.waitFor(() => fake.claimAnswer.begun);
    await afterHeartbeats(2); // by now the Bridge has the beginning of the answer too
    const stopping = bridge.stop();
    end();
    await stopping;
    expect(memberLeftKey(await ended)).toBeUndefined();
    expect(told).toEqual([false, true]);
  });

  it('told to stop while a claim gets no answer: it does not wait for one', async () => {
    fake.fault = path => (path === '/api/bridge/claim' ? 'silent' : undefined);
    start();
    await fake.waitFor(() => fake.answers.some(answer => answer.status === 'silent'));
    const first = await Promise.race([bridge.stop().then(() => 'stopped'), sleep(2000).then(() => 'still waiting after 2 s')]);
    expect(first).toBe('stopped');
  });

  it('[交接 agt_x] sends a handoff_request', async () => {
    start();
    fake.push({ task_id: 'tsk_hand', prompt: '請測試 [交接 agt_qa]', action_level: 'A1' });
    await fake.waitFor(done('tsk_hand'));
    expect(fake.events.get('tsk_hand')?.find(event => event.type === 'handoff_request')).toEqual({
      type: 'handoff_request', to_agent_id: 'agt_qa', title: '交接給 agt_qa', instructions: '請測試', action_level: 'A1',
    });
    expect(fake.completions.get('tsk_hand')?.body.text).toContain('tsk_handoff1');
    fake.outcomes.handoff = 'denied';
    fake.push({ task_id: 'tsk_hand4', prompt: '[交接 agt_fourth]' });
    await fake.waitFor(done('tsk_hand4'));
    expect(fake.completions.get('tsk_hand4')?.body).toMatchObject({ status: 'failed', error_kind: 'blocked' });
  });

  it('stops on a rejected token', async () => {
    bridge = startBridge({ apiUrl: fake.url, token: 'y'.repeat(40), accounts, heartbeatMs: 100 });
    await expect(bridge.done).rejects.toThrow(/401/);
  });

  const eventsOf = (id: string) => (path: string) => path === `/api/bridge/tasks/${id}/events`;
  const isOnline = async () => {
    const before = fake.heartbeats.length;
    await fake.waitFor(() => fake.heartbeats.length > before + 1);
  };
  const errorLines = () => logs.filter(line => /HTTP 409|could not report/.test(line));

  it('401 on a task call stops the Bridge', async () => {
    start({ slowSteps: 50, slowStepMs: 30 });
    fake.push({ task_id: 'tsk_s401', prompt: '[慢] x' });
    await fake.waitFor(() => (fake.events.get('tsk_s401')?.length ?? 0) >= 2);
    fake.fault = path => (eventsOf('tsk_s401')(path) ? 401 : undefined);
    await expect(bridge.done).rejects.toThrow(/401/);
  });

  const notMember = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: 'lk_' + 'a'.repeat(32) };
  for (const [what, body, key] of [['BRIDGE_NOT_MEMBER', notMember, notMember.local_key], ['a plain 401', null, undefined]] as const) {
    it(`${what}: the Bridge stops; ${key ? 'after the running task stopped, the key is handed over once' : 'nothing is deleted'}`, async () => {
      const forgotten: { key: string; running: number }[] = [];
      bridge = startBridge({
        apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 100, slowSteps: 50, slowStepMs: 30, log: line => logs.push(line),
        onNotMember: async (left) => { forgotten.push({ key: left, running: bridge.runningTaskIds().length }); await sleep(1); },
      });
      fake.push({ task_id: 'tsk_left', prompt: '[慢] x' });
      await fake.waitFor(() => (fake.events.get('tsk_left')?.length ?? 0) >= 2);
      fake.faultBody = body;
      fake.fault = () => 401;
      const stopped = await bridge.done.then(() => null, (error: unknown) => error);
      expect(stopped).toBeInstanceOf(HttpError);
      expect(memberLeftKey(stopped)).toBe(key);
      expect(forgotten).toEqual(key ? [{ key, running: 0 }] : []);
    });
  }
  it('what ends together with the Bridge is told whether the service has rejected it', async () => {
    const told: boolean[] = [];
    const beforeEnd = async (rejected: boolean) => { told.push(rejected); await sleep(1); };
    start({ beforeEnd });
    await isOnline();
    await bridge.stop();
    expect(told).toEqual([false]);
    start({ beforeEnd });
    await isOnline();
    fake.fault = () => 401;
    await expect(bridge.done).rejects.toThrow(/401/);
    expect(told).toEqual([false, true]);
  });

  it('BRIDGE_NOT_MEMBER: the local data is handed over only after what the tasks left behind was told to end', async () => {
    const order: string[] = [];
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, accounts, heartbeatMs: 100, log: line => logs.push(line),
      // Longer than the Bridge takes to end when it does not wait for this.
      beforeEnd: async (left) => { await sleep(500); order.push(left ? 'told, the person left' : 'told'); },
      onNotMember: async () => { order.push('handed over'); await sleep(1); },
    });
    await isOnline();
    fake.faultBody = notMember;
    fake.fault = () => 401;
    await expect(bridge.done).rejects.toThrow(/401/);
    expect(order).toEqual(['told, the person left', 'handed over']);
  });
  it('memberLeftKey: only a 401 that carries a key', () => {
    expect(memberLeftKey(new HttpError(401, 'x', 'lk_1'))).toBe('lk_1');
    expect(memberLeftKey(new HttpError(401, 'x'))).toBeUndefined();
    expect(memberLeftKey(new HttpError(403, 'x', 'lk_1'))).toBeUndefined();
    expect(memberLeftKey(new Error('x'))).toBeUndefined();
  });

  for (const status of [403, 404] as const) {
    it(`${String(status)} ends only that task; the Bridge keeps running and takes the next task`, async () => {
      start({ slowSteps: 50, slowStepMs: 30 });
      const id = `tsk_s${String(status)}`;
      fake.push({ task_id: id, prompt: '[慢] x' });
      await fake.waitFor(() => (fake.events.get(id)?.length ?? 0) >= 2);
      fake.fault = path => (path.startsWith(`/api/bridge/tasks/${id}/`) ? status : undefined);
      await fake.waitFor(() => !bridge.runningTaskIds().includes(id));
      expect(fake.completions.has(id)).toBe(false);
      expect(logs.some(line => line.includes(`${id}: ended by the service`))).toBe(true);
      await isOnline();
      fake.push({ task_id: `${id}next`, prompt: '下一個' });
      await fake.waitFor(done(`${id}next`));
      expect(fake.completions.get(`${id}next`)?.body.status).toBe('succeeded');
    });
  }

  it('409 means already final: the task ends quietly, no error logged, Bridge keeps running', async () => {
    start({ slowSteps: 50, slowStepMs: 30 });
    fake.push({ task_id: 'tsk_s409', prompt: '[慢] x' });
    await fake.waitFor(() => (fake.events.get('tsk_s409')?.length ?? 0) >= 2);
    fake.fault = path => (path.startsWith('/api/bridge/tasks/tsk_s409/') ? 409 : undefined);
    await fake.waitFor(() => !bridge.runningTaskIds().includes('tsk_s409'));
    expect(logs).toContain('tsk_s409: already final on the service (409); stopped quietly');
    expect(errorLines()).toEqual([]);
    await isOnline();
  });

  it('409 on the stop report after a cancel is quiet', async () => {
    start({ slowSteps: 50, slowStepMs: 50 });
    fake.push({ task_id: 'tsk_c409', prompt: '[慢] x' });
    await fake.waitFor(() => (fake.events.get('tsk_c409')?.length ?? 0) >= 2);
    fake.fault = path => (path === '/api/bridge/tasks/tsk_c409/complete' ? 409 : undefined);
    fake.cancel('tsk_c409');
    await fake.waitFor(() => fake.answers.some(a => a.path.endsWith('tsk_c409/complete') && a.status === 409));
    await fake.waitFor(() => !bridge.runningTaskIds().includes('tsk_c409'));
    expect(errorLines()).toEqual([]);
  });

  it('503 keeps the task and retries with backoff ≤ 5 s until the service is back', async () => {
    start({ slowSteps: 6, slowStepMs: 30 });
    fake.push({ task_id: 'tsk_s503', prompt: '[慢] x' });
    await fake.waitFor(() => (fake.events.get('tsk_s503')?.length ?? 0) >= 2);
    fake.fault = path => (eventsOf('tsk_s503')(path) ? 503 : undefined);
    // Down long enough to reach the cap: 250 ms, 500 ms, 1 s, 2 s, 4 s, then 5 s (no real time passes).
    await fake.waitFor(() => backoffsOf('tsk_s503: events').length >= 8);
    expect(bridge.runningTaskIds()).toContain('tsk_s503');
    fake.fault = null;
    await fake.waitFor(done('tsk_s503'));
    expect(fake.completions.get('tsk_s503')?.body.status).toBe('succeeded');
    const delays = backoffsOf('tsk_s503: events');
    expect(delays.slice(0, 8)).toEqual([250, 500, 1000, 2000, 4000, 5000, 5000, 5000]);
    expect(Math.max(...delays)).toBe(maxRetryDelayMs);
    expect(logs.some(line => /tsk_s503: events: service unavailable .*retrying in 250 ms/.test(line))).toBe(true);
  });

  it('429 on events and on complete keeps the task and sends the same request again, not before Retry-After', async () => {
    start({ slowSteps: 4, slowStepMs: 30 });
    fake.push({ task_id: 'tsk_s429', prompt: '[慢] x' });
    await fake.waitFor(() => (fake.events.get('tsk_s429')?.length ?? 0) >= 2);
    const refusals = { events: 0, complete: 0 };
    fake.faultHeaders = { 'retry-after': '1' };
    fake.fault = path => {
      if (eventsOf('tsk_s429')(path) && refusals.events < 4) { refusals.events += 1; return 429; }
      if (path === '/api/bridge/tasks/tsk_s429/complete' && refusals.complete < 2) { refusals.complete += 1; return 429; }
      return undefined;
    };
    await fake.waitFor(done('tsk_s429'));
    expect(refusals).toEqual({ events: 4, complete: 2 });
    expect(backoffsOf('tsk_s429: events')).toEqual([1000, 1000, 1000, 2000]);
    expect(backoffsOf('tsk_s429: complete')).toEqual([1000, 1000]);
    expect(fake.completions.get('tsk_s429')?.body.status).toBe('succeeded');
    // Nothing was lost or sent twice: the same events as a run without a refusal.
    fake.fault = null;
    fake.push({ task_id: 'tsk_plain', prompt: '[慢] x' });
    await fake.waitFor(done('tsk_plain'));
    expect(fake.events.get('tsk_s429')).toEqual(fake.events.get('tsk_plain'));
  });

  it('a long Retry-After still waits at most 5 s', async () => {
    start({ slowSteps: 4, slowStepMs: 30 });
    fake.push({ task_id: 'tsk_l429', prompt: '[慢] x' });
    await fake.waitFor(() => (fake.events.get('tsk_l429')?.length ?? 0) >= 2);
    let refused = 0;
    fake.faultHeaders = { 'retry-after': '3600' };
    fake.fault = path => (eventsOf('tsk_l429')(path) && refused++ < 1 ? 429 : undefined);
    await fake.waitFor(done('tsk_l429'));
    expect(backoffsOf('tsk_l429: events')).toEqual([maxRetryDelayMs]);
  });

  it('a dropped connection is retried like 503', async () => {
    start({ slowSteps: 4, slowStepMs: 30 });
    fake.push({ task_id: 'tsk_drop', prompt: '[慢] x' });
    await fake.waitFor(() => (fake.events.get('tsk_drop')?.length ?? 0) >= 2);
    let drops = 0;
    fake.fault = path => (eventsOf('tsk_drop')(path) && drops++ < 3 ? 'drop' : undefined);
    await fake.waitFor(done('tsk_drop'));
    expect(drops).toBeGreaterThanOrEqual(3);
    expect(backoffsOf('tsk_drop: events')).toEqual([250, 500, 1000]);
    expect(fake.completions.get('tsk_drop')?.body.status).toBe('succeeded');
  });

  it('without an injected backoff, a retry really waits (lower bound only)', async () => {
    start({ slowSteps: 3, slowStepMs: 30, realBackoff: true });
    fake.push({ task_id: 'tsk_realwait', prompt: '[慢] x' });
    await fake.waitFor(() => (fake.events.get('tsk_realwait')?.length ?? 0) >= 2);
    const tries: number[] = [];
    fake.fault = path => {
      if (!eventsOf('tsk_realwait')(path)) return undefined;
      tries.push(performance.now());
      return tries.length === 1 ? 'drop' : undefined;
    };
    await fake.waitFor(done('tsk_realwait'));
    expect(fake.completions.get('tsk_realwait')?.body.status).toBe('succeeded');
    expect(tries.length).toBeGreaterThanOrEqual(2);
    expect((tries[1] ?? 0) - (tries[0] ?? 0)).toBeGreaterThanOrEqual(240);
    expect(backoffs).toEqual([]);
  });

  it('503 on heartbeat and claim never stops the Bridge', async () => {
    start();
    fake.fault = path => (path === '/api/bridge/heartbeat' || path === '/api/bridge/claim' ? 503 : undefined);
    await fake.waitFor(() => fake.answers.filter(a => a.status === 503).length >= 5 && backoffsOf('claim').length >= 5);
    fake.fault = null;
    fake.push({ task_id: 'tsk_after', prompt: '恢復後' });
    await fake.waitFor(done('tsk_after'));
    // Claim backs off 1 s, 2 s, 4 s, then 5 s.
    expect(backoffsOf('claim').slice(0, 5)).toEqual([1000, 2000, 4000, 5000, 5000]);
    expect(fake.completions.get('tsk_after')?.body.status).toBe('succeeded');
  });
});

describe('status code rules', () => {
  it('classifies every status the contract names', () => {
    expect(classifyFailure(new HttpError(401, 'x'))).toBe('revoked');
    expect(classifyFailure(new HttpError(403, 'x'))).toBe('task_gone');
    expect(classifyFailure(new HttpError(404, 'x'))).toBe('task_gone');
    expect(classifyFailure(new HttpError(409, 'x'))).toBe('task_final');
    expect(classifyFailure(new HttpError(429, 'x'))).toBe('retry');
    expect(classifyFailure(new HttpError(503, 'x'))).toBe('retry');
    expect(classifyFailure(new TypeError('fetch failed'))).toBe('retry');
    expect(classifyFailure(new HttpError(500, 'x'))).toBe('other');
  });

  it('backs off up to 5 s', () => {
    expect([0, 1, 2, 3, 4, 5, 20].map(retryDelay)).toEqual([250, 500, 1000, 2000, 4000, 5000, 5000]);
    expect(maxRetryDelayMs).toBe(5000);
  });
});
