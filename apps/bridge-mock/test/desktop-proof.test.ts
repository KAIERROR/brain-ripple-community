import { generateKeyPairSync, sign } from 'node:crypto';

import { desktopProofMessage } from '@brain-ripple/contracts/desktop';
import type { BridgeStdinIdentity, DesktopProofFields } from '@brain-ripple/contracts/desktop';
import { startBridge } from '@brain-ripple/bridge-mock/transport';
import type { BridgeExecution, BridgeOptions, RunningBridge } from '@brain-ripple/bridge-mock/transport';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { computerUseApproved, desktopProofValid } from '../src/desktop-proof.ts';
import { startFakeService } from './fake-service.ts';
import type { FakeService } from './fake-service.ts';

const step = { app: { bundle_id: 'com.apple.Safari', name: 'Safari' }, act: 'click', target: '下一頁', text_preview: null } as const;

function desktopKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x ?? '';
  const identity: BridgeStdinIdentity = { desktop_public_key: x, bridge_id: 'brg_mac', tenant_id: 'tnt_1', user_id: 'usr_me' };
  const proof = (fields: Partial<DesktopProofFields> & { id: string; issued_at: string }) =>
    sign(null, Buffer.from(desktopProofMessage({
      kind: 'computer_use_step', answer: 'approve', scope: 'once', bridge_id: identity.bridge_id, tenant_id: identity.tenant_id,
      user_id: identity.user_id, ...fields,
    })), privateKey).toString('base64url');
  return { identity, proof };
}

const at = '2026-12-06T08:00:00.000Z';

describe('desktop proof', () => {
  const { identity, proof } = desktopKeys();
  const card = { approval_id: 'apr_1', issued_at: at };

  it('only an approve this key signed for this card, scope, Bridge, person and time', () => {
    const good = proof({ id: 'apr_1', issued_at: at, scope: 'conversation_app' });
    expect(good).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(computerUseApproved(identity, card, { decision: 'approve', scope: 'conversation_app', desktop_proof: good })).toBe(true);
    expect(computerUseApproved(identity, card, { decision: 'approve', scope: 'once', desktop_proof: good })).toBe(false);
    expect(computerUseApproved(identity, { ...card, approval_id: 'apr_2' }, { decision: 'approve', scope: 'conversation_app', desktop_proof: good })).toBe(false);
    expect(computerUseApproved(identity, { ...card, issued_at: '2026-12-06T08:00:01.000Z' }, { decision: 'approve', scope: 'conversation_app', desktop_proof: good })).toBe(false);
    expect(computerUseApproved({ ...identity, bridge_id: 'brg_other' }, card, { decision: 'approve', scope: 'conversation_app', desktop_proof: good })).toBe(false);
    expect(computerUseApproved({ ...identity, user_id: 'usr_other' }, card, { decision: 'approve', scope: 'conversation_app', desktop_proof: good })).toBe(false);
    expect(computerUseApproved(identity, card, { decision: 'reject', scope: 'conversation_app', desktop_proof: good })).toBe(false);
    expect(computerUseApproved(identity, card, { decision: 'approve' })).toBe(false);
  });

  it('a plain approval signed for the same card is no step approval', () => {
    for (const scope of ['once', 'conversation_app'] as const) {
      const signed = (kind: 'approval' | 'computer_use_step') =>
        computerUseApproved(identity, card, { decision: 'approve', scope, desktop_proof: proof({ kind, id: 'apr_1', issued_at: at, scope }) });
      expect(signed('computer_use_step')).toBe(true);
      expect(signed('approval')).toBe(false);
    }
  });

  it('another key, a bad key or a mangled proof never passes', () => {
    const other = desktopKeys();
    const fields: DesktopProofFields = { kind: 'computer_use_step', id: 'apr_1', answer: 'approve', scope: 'once', bridge_id: 'brg_mac',
      tenant_id: 'tnt_1', user_id: 'usr_me', issued_at: at };
    const good = proof({ id: 'apr_1', issued_at: at });
    expect(desktopProofValid(identity.desktop_public_key, fields, good)).toBe(true);
    expect(desktopProofValid(other.identity.desktop_public_key, fields, good)).toBe(false);
    expect(desktopProofValid('A'.repeat(43), fields, good)).toBe(false);
    expect(desktopProofValid(identity.desktop_public_key, fields, good.slice(0, -2) + (good.endsWith('AA') ? 'BB' : 'AA'))).toBe(false);
    expect(desktopProofValid(identity.desktop_public_key, fields, 'x')).toBe(false);
  });
});

describe('runner: Computer Use steps', () => {
  let fake: FakeService;
  let bridge: RunningBridge;
  const { identity, proof } = desktopKeys();
  const answers = new Map<string, boolean[]>();
  const takenOver = new Set<string>();
  const execute: BridgeExecution = async (task, tools) => {
    const steps = task.prompt === 'twice' ? 2 : 1;
    const results: boolean[] = [];
    for (let index = 0; index < steps; index += 1) {
      results.push(await tools.requestAction({ type: 'action_request', level: 'A3', action: 'computer_use.click', detail: '{}', computer_use: step },
        () => { takenOver.add(task.task_id); }));
    }
    answers.set(task.task_id, results);
    return { status: 'succeeded', text: results.join(','), summary: '', engine: 'mock', account: 'personal', model_used: '' };
  };
  const start = (extra: Partial<BridgeOptions> = {}, withKey = true) => startBridge({
    apiUrl: fake.url, token: fake.token, heartbeatMs: 50, accounts: [], execute, ...(withKey && { desktop: identity }), ...extra,
  });
  // A fresh service too: a stopped Bridge's long-poll claim could still take the next task.
  const restart = async (extra: Partial<BridgeOptions> = {}, withKey = true) => {
    await bridge.stop();
    await fake.close();
    fake = await startFakeService();
    fake.outcomes.action = 'pending';
    bridge = start(extra, withKey);
  };
  beforeEach(async () => {
    fake = await startFakeService();
    fake.outcomes.action = 'pending';
    bridge = start();
  });
  afterEach(async () => {
    await bridge.stop();
    await fake.close();
    expect(fake.violations).toEqual([]);
  });
  const done = (id: string) => () => fake.completions.has(id);
  /** The answer given before this has reached the Bridge. */
  const beats = async (count: number) => {
    const seen = fake.heartbeats.length;
    await fake.waitFor(() => fake.heartbeats.length >= seen + count);
  };
  const carded = (id: string, count = 1) => () => (fake.cards.get(id)?.length ?? 0) >= count;
  const cardOf = (id: string, index = 0) => {
    const card = fake.cards.get(id)?.[index];
    if (!card) throw new Error('no card for ' + id);
    return card;
  };

  it('not a local task, or no desktop key: refused without asking the service (K-2)', async () => {
    fake.push({ task_id: 'tsk_company', prompt: 'x' });
    await fake.waitFor(done('tsk_company'));
    expect(answers.get('tsk_company')).toEqual([false]);
    expect(fake.events.get('tsk_company')).toBeUndefined();
    await restart({}, false);
    fake.push({ task_id: 'tsk_nokey', prompt: 'x', local: true });
    await fake.waitFor(done('tsk_nokey'));
    expect(answers.get('tsk_nokey')).toEqual([false]);
    expect(fake.events.get('tsk_nokey')).toBeUndefined();
  });

  it('a matching approved_actions hint never approves a Computer Use step', async () => {
    fake.push({
      task_id: 'tsk_hint', prompt: 'x', local: true,
      approved_actions: [{ approval_id: 'apr_resubmitted_cu', action: 'computer_use.click', detail: '{}' }],
    });
    await fake.waitFor(carded('tsk_hint'));
    const sent = fake.events.get('tsk_hint') ?? [];
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'action_request', action: 'computer_use.click' });
    expect(sent[0]).not.toHaveProperty('approval_id');
    fake.decide('tsk_hint', 'reject', { approval_id: cardOf('tsk_hint').approval_id });
    await fake.waitFor(done('tsk_hint'));
    expect(answers.get('tsk_hint')).toEqual([false]);
  });

  it('counts only an approve of the awaited card with this Mac\'s proof', async () => {
    fake.push({ task_id: 'tsk_noproof', prompt: 'x', local: true });
    await fake.waitFor(carded('tsk_noproof'));
    fake.decide('tsk_noproof', 'approve', { approval_id: cardOf('tsk_noproof').approval_id, scope: 'once' });
    await fake.waitFor(done('tsk_noproof'));
    expect(answers.get('tsk_noproof')).toEqual([false]);

    fake.push({ task_id: 'tsk_proof', prompt: 'x', local: true });
    await fake.waitFor(carded('tsk_proof'));
    const card = cardOf('tsk_proof');
    fake.decide('tsk_proof', 'approve', { approval_id: card.approval_id, scope: 'once', desktop_proof: proof({ id: card.approval_id, issued_at: card.issued_at }) });
    await fake.waitFor(done('tsk_proof'));
    expect(answers.get('tsk_proof')).toEqual([true]);
    expect(fake.events.get('tsk_proof')?.[0]).toMatchObject({ type: 'action_request', computer_use: step });
  });

  it('an answer about another card is not this step\'s, and a used approval never counts again', async () => {
    fake.push({ task_id: 'tsk_swap', prompt: 'x', local: true });
    await fake.waitFor(carded('tsk_swap'));
    // A valid proof, but for a different card than the one this step waits for: the step still waits.
    const { approval_id, issued_at } = cardOf('tsk_swap');
    const other = { scope: 'once' as const, desktop_proof: proof({ id: 'apr_other', issued_at }) };
    fake.decide('tsk_swap', 'approve', { approval_id: 'apr_other', ...other });
    await beats(3);
    expect(fake.completions.has('tsk_swap')).toBe(false);
    // The same proof under this card's id does not fit it.
    fake.decide('tsk_swap', 'approve', { approval_id, ...other });
    await fake.waitFor(done('tsk_swap'));
    expect(answers.get('tsk_swap')).toEqual([false]);

    fake.push({ task_id: 'tsk_replay', prompt: 'twice', local: true });
    await fake.waitFor(carded('tsk_replay'));
    const first = cardOf('tsk_replay');
    const answer = { approval_id: first.approval_id, scope: 'once' as const, desktop_proof: proof({ id: first.approval_id, issued_at: first.issued_at }) };
    fake.decide('tsk_replay', 'approve', answer);
    await fake.waitFor(carded('tsk_replay', 2));
    // The service sends the first card's answer again while the second step waits: ignored, then the real answer.
    fake.decide('tsk_replay', 'approve', answer);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(fake.completions.has('tsk_replay')).toBe(false);
    fake.decide('tsk_replay', 'reject', { approval_id: cardOf('tsk_replay', 1).approval_id });
    await fake.waitFor(done('tsk_replay'));
    expect(answers.get('tsk_replay')).toEqual([true, false]);
  });

  it('a step held by a 「請你接手」 card waits until the person is done, is not done, and is nobody\'s no', async () => {
    fake.takeover.waiting = true;
    fake.push({ task_id: 'tsk_held', prompt: 'x', local: true });
    await fake.waitFor(() => (fake.events.get('tsk_held')?.length ?? 0) > 0);
    const beats = fake.heartbeats.length;
    await fake.waitFor(() => fake.heartbeats.length >= beats + 3);
    expect(fake.completions.has('tsk_held')).toBe(false);
    expect(fake.events.get('tsk_held')).toHaveLength(1);
    fake.takeover.waiting = false;
    await fake.waitFor(done('tsk_held'));
    expect(answers.get('tsk_held')).toEqual([false]);
    expect(takenOver.has('tsk_held')).toBe(true);
  });

  it('an approved step the service voided for a takeover is not done and is nobody\'s no', async () => {
    fake.push({ task_id: 'tsk_voided', prompt: 'x', local: true });
    await fake.waitFor(carded('tsk_voided'));
    fake.decide('tsk_voided', 'reject', { approval_id: cardOf('tsk_voided').approval_id, reason: 'takeover' });
    await fake.waitFor(done('tsk_voided'));
    expect(answers.get('tsk_voided')).toEqual([false]);
    expect(takenOver.has('tsk_voided')).toBe(true);

    // A person's own no stays one, also after a takeover that names another card.
    for (const id of ['tsk_no', 'tsk_other']) {
      fake.push({ task_id: id, prompt: 'x', local: true });
      await fake.waitFor(carded(id));
      if (id === 'tsk_other') {
        fake.decide(id, 'reject', { approval_id: 'apr_other', reason: 'takeover' });
        await beats(3);
        expect(fake.completions.has(id)).toBe(false);
      }
      fake.decide(id, 'reject', { approval_id: cardOf(id).approval_id });
      await fake.waitFor(done(id));
      expect([answers.get(id), takenOver.has(id)]).toEqual([[false], false]);
    }
  });

  it('a stopped task does not wait for the person any more', async () => {
    fake.takeover.waiting = true;
    fake.push({ task_id: 'tsk_stopped', prompt: 'x', local: true });
    await fake.waitFor(() => (fake.events.get('tsk_stopped')?.length ?? 0) > 0);
    fake.cancel('tsk_stopped');
    await fake.waitFor(() => fake.cancelDeliveredAt.has('tsk_stopped'));
    await fake.waitFor(() => fake.heartbeats.at(-1)?.body.running_task_ids.includes('tsk_stopped') === false);
    expect(takenOver.has('tsk_stopped')).toBe(false);
  });

  it('an A3 card that is not Computer Use needs no proof (unchanged)', async () => {
    const plainPending: BridgeExecution = async (task, tools) => {
      const ok = await tools.requestAction({ type: 'action_request', level: 'A3', action: 'claude.WebFetch', detail: '{}' });
      answers.set(task.task_id, [ok]);
      return { status: 'succeeded', text: String(ok), summary: '', engine: 'mock', account: 'personal', model_used: '' };
    };
    await restart({ execute: plainPending });
    fake.push({ task_id: 'tsk_a3', prompt: 'x' });
    await fake.waitFor(() => (fake.events.get('tsk_a3')?.length ?? 0) > 0);
    fake.decide('tsk_a3', 'approve');
    await fake.waitFor(done('tsk_a3'));
    expect(answers.get('tsk_a3')).toEqual([true]); // a plain A3 card needs no proof (unchanged)
  });

  describe('a call of the person\'s own MCP server', () => {
    const mcp = { server_key: 'a'.repeat(32), tool: 'look', schema_hash: 'b'.repeat(64), args_sha256: 'c'.repeat(64),
      args_json: '{"query":"假資料","page_id":"page-1"}' };
    const asks = (id: string) => ({ type: 'action_request', level: 'A3', action: id, detail: '{}' }) as const;
    const calls: BridgeExecution = async (task, tools) => {
      const event = task.prompt === 'command' ? asks('claude.Bash') : { ...asks('mcp.' + mcp.server_key + '.look'), mcp };
      answers.set(task.task_id, [await tools.requestAction(event, () => { takenOver.add(task.task_id); })]);
      return { status: 'succeeded', text: '', summary: '', engine: 'mock', account: 'personal', model_used: '' };
    };
    const asked = (id: string) => () => (fake.events.get(id)?.length ?? 0) > 0;
    /** The yes to another card is not heard: the action still waits for its own answer. */
    const notItsCard = async (id: string, prompt: string) => {
      fake.push({ task_id: id, prompt, local: true });
      await fake.waitFor(carded(id));
      fake.decide(id, 'approve', { approval_id: 'apr_other' });
      await beats(3);
      expect(fake.completions.has(id)).toBe(false);
      fake.decide(id, 'reject', { approval_id: cardOf(id).approval_id });
      await fake.waitFor(done(id));
      expect(answers.get(id)).toEqual([false]);
    };
    beforeEach(async () => { await restart({ execute: calls }); });

    it('on a task that is not local the service is not even asked', async () => {
      fake.push({ task_id: 'tsk_far', prompt: 'x' });
      await fake.waitFor(done('tsk_far'));
      expect([answers.get('tsk_far'), fake.events.get('tsk_far') ?? []]).toEqual([[false], []]);
    });

    it('counts only the yes that names its own card', async () => {
      fake.push({ task_id: 'tsk_mcp', prompt: 'x', local: true });
      await fake.waitFor(carded('tsk_mcp'));
      fake.decide('tsk_mcp', 'approve', { approval_id: cardOf('tsk_mcp').approval_id });
      await fake.waitFor(done('tsk_mcp'));
      expect(answers.get('tsk_mcp')).toEqual([true]);
      await notItsCard('tsk_mcp_other', 'x');
      fake.push({ task_id: 'tsk_mcp_bare', prompt: 'x', local: true });
      await fake.waitFor(carded('tsk_mcp_bare'));
      fake.decide('tsk_mcp_bare', 'approve', {});
      await fake.waitFor(done('tsk_mcp_bare'));
      expect(answers.get('tsk_mcp_bare')).toEqual([false]);
    });

    it('a command does not run on the yes of another card', async () => {
      await notItsCard('tsk_command', 'command');
    });

    it('waits while a 「請你接手」 card waits, and a takeover is nobody\'s no', async () => {
      fake.takeover.waiting = true;
      fake.push({ task_id: 'tsk_mcp_held', prompt: 'x', local: true });
      await fake.waitFor(asked('tsk_mcp_held'));
      await beats(3);
      expect(fake.completions.has('tsk_mcp_held')).toBe(false);
      fake.takeover.waiting = false;
      await fake.waitFor(done('tsk_mcp_held'));
      fake.push({ task_id: 'tsk_mcp_void', prompt: 'x', local: true });
      await fake.waitFor(carded('tsk_mcp_void'));
      fake.decide('tsk_mcp_void', 'reject', { approval_id: cardOf('tsk_mcp_void').approval_id, reason: 'takeover' });
      await fake.waitFor(done('tsk_mcp_void'));
      for (const id of ['tsk_mcp_held', 'tsk_mcp_void']) expect([answers.get(id), takenOver.has(id)]).toEqual([[false], true]);
    });
  });

  it('the registered desktop key must be stdin\'s; a mismatch is told on the next heartbeat', async () => {
    const heard: boolean[] = [];
    await restart({ computerUse: { enabled: () => true, heard: (_enabled, keyMatches) => { heard.push(keyMatches); } } });
    await fake.waitFor(() => heard.length > 0);
    expect(heard.every(match => !match)).toBe(true); // the service does not say: no Computer Use
    fake.registered.desktopKey = identity.desktop_public_key;
    await fake.waitFor(() => heard.at(-1) === true);
    expect(fake.heartbeats.some(beat => beat.body.desktop_key_mismatch === true)).toBe(true);
    const before = fake.heartbeats.length;
    fake.registered.desktopKey = desktopKeys().identity.desktop_public_key; // replaced on the Mac, or re-paired elsewhere
    await fake.waitFor(() => heard.at(-1) === false && fake.heartbeats.slice(before).some(beat => beat.body.desktop_key_mismatch === true));
    fake.registered.desktopKey = null;
    await fake.waitFor(() => heard.at(-1) === false);
  });

  it('the heartbeat carries the switch, and the Bridge hears when the service has it', async () => {
    const heard: boolean[] = [];
    let on = false;
    await restart({ computerUse: { enabled: () => on, heard: enabled => { heard.push(enabled); } } });
    await fake.waitFor(() => heard.length > 0);
    on = true;
    await fake.waitFor(() => heard.includes(true));
    expect(fake.heartbeats.some(beat => beat.body.computer_use_enabled === true)).toBe(true);
    expect(fake.heartbeats.some(beat => beat.body.computer_use_enabled === false)).toBe(true);
  });
});
