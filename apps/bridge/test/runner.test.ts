import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBridge } from '@brain-ripple/bridge-mock/transport';
import type { RunningBridge } from '@brain-ripple/bridge-mock/transport';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService } from '../../bridge-mock/test/fake-service.ts';
import type { FakeService } from '../../bridge-mock/test/fake-service.ts';
import { executeWithEngines } from '../src/engine.ts';
import { fakeEngines } from '../src/fake.ts';
import { runKnowledgeSync } from '../src/kb-sync.ts';
import { fixtureRepoTools, kbQaTools } from '../src/kb-qa.ts';

describe('runner on fake engines', () => {
  let fake: FakeService;
  let bridge: RunningBridge;

  function start(specs?: string[]) {
    const engines = fakeEngines(specs, { steps: 30, ms: 200 });
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, heartbeatMs: 100,
      accounts: (specs ?? ['claude:personal:sonnet', 'codex:personal:gpt-5.6-sol']).map(spec => {
        const [engine, account, models] = spec.split(':');
        return { engine: engine as 'claude', account: account as 'personal', models: (models ?? '').split(',') };
      }),
      execute: executeWithEngines(engines),
    });
  }
  const completed = (id: string) => () => fake.completions.has(id);

  beforeEach(async () => { fake = await startFakeService(); });
  afterEach(async () => {
    await bridge.stop();
    await fake.close();
    expect(fake.violations).toEqual([]);
  });

  it('completes a plain task with the preferred engine', async () => {
    start();
    fake.push({ task_id: 'tsk_plain', prompt: '整理需求' });
    await fake.waitFor(completed('tsk_plain'));
    expect(fake.completions.get('tsk_plain')?.body).toMatchObject({ status: 'succeeded', engine: 'claude', model_used: 'sonnet' });
  });

  it('[A3] approve → succeeded; reject → cancelled', async () => {
    start();
    fake.push({ task_id: 'tsk_yes', prompt: '[A3] 核准' });
    fake.push({ task_id: 'tsk_no', prompt: '[A3] 拒絕' });
    // An answer names its card, so both cards must exist first; the engine's own events come before them.
    await fake.waitFor(() => fake.cards.has('tsk_yes') && fake.cards.has('tsk_no'));
    fake.decide('tsk_yes', 'approve');
    fake.decide('tsk_no', 'reject');
    await fake.waitFor(() => fake.completions.has('tsk_yes') && fake.completions.has('tsk_no'));
    expect(fake.completions.get('tsk_yes')?.body.status).toBe('succeeded');
    expect(fake.completions.get('tsk_no')?.body.status).toBe('cancelled');
  });

  it('[慢] stops within a second of a cancel', async () => {
    start();
    fake.push({ task_id: 'tsk_slow', prompt: '[慢] 長工作' });
    await fake.waitFor(() => (fake.events.get('tsk_slow')?.length ?? 0) > 2);
    const cancelled = performance.now();
    fake.cancel('tsk_slow');
    await fake.waitFor(completed('tsk_slow'));
    expect(fake.completions.get('tsk_slow')?.body.status).toBe('stopped');
    expect(performance.now() - cancelled).toBeLessThan(1500);
  });

  it('[交接 agt_x] sends a handoff_request', async () => {
    start();
    fake.push({ task_id: 'tsk_hand', prompt: '[交接 agt_writer] 寫稿' });
    await fake.waitFor(completed('tsk_hand'));
    expect(fake.events.get('tsk_hand')).toContainEqual(expect.objectContaining({ type: 'handoff_request', to_agent_id: 'agt_writer' }));
    expect(fake.completions.get('tsk_hand')?.body.status).toBe('succeeded');
  });

  it('Claude out of quota → Codex finishes and the switch is reported', async () => {
    start();
    fake.push({ task_id: 'tsk_quota', prompt: '[額度:claude] 換手' });
    await fake.waitFor(completed('tsk_quota'));
    expect(fake.events.get('tsk_quota')).toContainEqual({ type: 'engine_changed', engine: 'codex', account: 'personal', model: 'gpt-5.6-sol' });
    expect(fake.completions.get('tsk_quota')?.body).toMatchObject({ status: 'succeeded', engine: 'codex' });
  });

  it('confidential work on a company account waits for quota instead of moving to a personal account', async () => {
    start(['claude:company:sonnet', 'codex:personal:gpt-5.6-sol']);
    fake.push({ task_id: 'tsk_secret', prompt: '[額度:claude] 機密', data_level: 'confidential', allowed_accounts: ['company', 'personal'] });
    await fake.waitFor(completed('tsk_secret'));
    expect(fake.completions.get('tsk_secret')?.body).toMatchObject({ status: 'waiting_quota', error_kind: 'quota', account: 'company' });
    expect(fake.events.get('tsk_secret')?.filter(event => event.type === 'engine_changed').map(event => event.engine)).toEqual(['claude']);
  });

  it('[知識:…] answers from the live kb tools with <data> and a clickable citation', async () => {
    fake.kbDocs.push({
      id: 'kbd_roadmap', space: '專案', path: '專案/路線圖.md', title: '路線圖',
      body: '公司方向。\n\n## 第二季\n\n第二季要推出知識問答。',
    });
    bridge = startBridge({
      apiUrl: fake.url, token: fake.token, heartbeatMs: 100,
      accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }],
      execute: executeWithEngines(fakeEngines()),
      kb: (taskId, signal) => kbQaTools(fake.url, fake.token, taskId, signal),
    });
    fake.push({ task_id: 'tsk_kbqa', prompt: '查一下 [知識:第二季] 然後摘要' });
    await fake.waitFor(completed('tsk_kbqa'));
    expect(fake.kbCalls).toContain('tsk_kbqa:search');
    expect(fake.kbCalls).toContain('tsk_kbqa:read');
    const text = fake.completions.get('tsk_kbqa')?.body.text ?? '';
    expect(text).toContain('<data source="kb_doc" id="kbd_roadmap">');
    expect(text).toContain('第二季要推出知識問答');
    expect(text).toContain('[[kb:kbd_roadmap#第二季|專案/路線圖.md › 第二季]]');
  });

  it('[repo:…] reads a fixture repo through the repo tools', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'repo-fixture-'));
    await mkdir(join(repo, 'belltech/handbook/docs'), { recursive: true });
    await writeFile(join(repo, 'belltech/handbook/README.md'), '# 手冊\n本機 repo 內容。');
    await writeFile(join(repo, 'belltech/handbook/docs/s4.md'), 'S4 內容。');
    try {
      bridge = startBridge({
        apiUrl: fake.url, token: fake.token, heartbeatMs: 100,
        accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }],
        execute: executeWithEngines(fakeEngines()),
        repo: fixtureRepoTools(repo),
      });
      fake.push({ task_id: 'tsk_repo', prompt: '看 [repo:belltech/handbook README.md] 說明',
        github: [{ source_id: 'src_handbook', uri: 'https://github.com/BellTech/handbook', title: '手冊' }] });
      await fake.waitFor(completed('tsk_repo'));
      const text = fake.completions.get('tsk_repo')?.body.text ?? '';
      expect(text).toContain('<data source="repo_file" id="belltech/handbook:README.md">');
      expect(text).toContain('本機 repo 內容。');
      // A repo the asker did not attach to the task is never read, even when this Bridge's `gh` could.
      fake.push({ task_id: 'tsk_repo_other', prompt: '看 [repo:belltech/handbook README.md] 說明' });
      await fake.waitFor(completed('tsk_repo_other'));
      expect(fake.completions.get('tsk_repo_other')?.body.text ?? '').not.toContain('本機 repo 內容。');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('[M-3] refuses a kb sync job for a repo outside the --kb-repo allowlist as failed/not_found', async () => {
    fake.kbJobs.push({ run_id: 'kbr_refuse', source_id: 'kbs_fixture', repo: 'evil/private', branch: 'main', base_commit: null, exclude: [], resend_all: false, import: false });
    const knowledge = new AbortController();
    void runKnowledgeSync(fake.url, fake.token, knowledge.signal, undefined, new Set(['belltech/handbook']));
    await fake.waitFor(() => fake.kbCompletions.has('kbr_refuse'));
    knowledge.abort();
    expect(fake.kbCompletions.get('kbr_refuse')?.body).toEqual({ status: 'failed', error_kind: 'not_found' });
    expect(fake.violations).toEqual([]);
  });
});
