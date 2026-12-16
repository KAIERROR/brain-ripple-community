import { randomUUID } from 'node:crypto';
import process from 'node:process';

import { beforeAll, describe, expect, it } from 'vitest';

import { createAuthz, type TenantAuthz } from './index.ts';

const url = process.env['OPENFGA_TEST_URL'];
if (!url && process.env['CI']) throw new Error('OPENFGA_TEST_URL must be set in CI.');
const options = { apiUrl: url ?? '', ...(process.env['OPENFGA_TEST_TOKEN'] ? { apiToken: process.env['OPENFGA_TEST_TOKEN'] } : {}) };
const team = { team: true, channelScopeId: null, guestAsk: false, excluded: [] };

describe.skipIf(!url)('OpenFGA integration', () => {
  // A fresh tenant (store) per run keeps runs independent.
  const tenantId = `tnt_it_${randomUUID().slice(0, 8)}`;
  const pm = 'agt_pm';
  let authz: TenantAuthz;
  const baseTiers = [
    { user_id: 'usr_kai', tier: 'core' }, { user_id: 'usr_dana', tier: 'core' },
    { user_id: 'usr_alice', tier: 'inner' }, { user_id: 'usr_bob', tier: 'outer' },
    { user_id: 'usr_carol', tier: 'outer' }, { user_id: 'usr_gus', tier: 'guest' },
  ] as const;

  beforeAll(async () => {
    authz = await createAuthz(options).ensureStore(tenantId);
    await authz.syncTenantTiers(baseTiers);
    await authz.syncChannelMembers('chn_product', ['usr_alice', 'usr_bob', 'usr_gus'], ['usr_alice']);
    await authz.syncGroupMembers('grp_leads', ['usr_carol']);
    await authz.setAgentOwner(pm, 'usr_kai');
    await authz.writeAgentPolicy(pm, team);
    await authz.writeAgentPosition(pm, 'inner');
  });

  it('reuses the same store and model for the same tenant', async () => {
    const again = await createAuthz(options).ensureStore(tenantId);
    expect(again.storeId).toBe(authz.storeId);
    expect(again.modelId).toBe(authz.modelId);
  });

  it('position decides assign; outer asks; ownership gives nothing', async () => {
    expect(await authz.useLevel('usr_kai', pm)).toBe('approve');
    expect(await authz.useLevel('usr_alice', pm)).toBe('approve');
    expect(await authz.useLevel('usr_bob', pm)).toBe('ask');
    expect(await authz.useLevel('usr_gus', pm)).toBeNull();
    expect(await authz.canSend('usr_bob', pm, 'A1')).toBe(false);
    expect(await authz.listUsableAgents('usr_alice', 'assign')).toEqual([pm]);
    expect(await authz.listUsableAgents('usr_bob', 'assign')).toEqual([]);
    const own = 'agt_own';
    await authz.setAgentOwner(own, 'usr_bob');
    await authz.writeAgentPolicy(own, { ...team, team: false });
    expect(await authz.useLevel('usr_bob', own)).toBeNull();
  });

  it('both position tuples are written together and read back; demotion and removal apply at once', async () => {
    expect(await authz.readAgentPosition(pm)).toEqual({ object: ['inner'], subject: ['inner'] });
    await authz.writeAgentPosition(pm, 'core');
    expect(await authz.readAgentPosition(pm)).toEqual({ object: ['core'], subject: ['core'] });
    expect(await authz.useLevel('usr_alice', pm)).toBe('ask');
    await authz.writeAgentPosition(pm, 'outer');
    expect(await authz.useLevel('usr_bob', pm)).toBe('assign');
    await authz.writeAgentPosition(pm, null);
    expect(await authz.readAgentPosition(pm)).toEqual({ object: [], subject: [] });
    expect(await authz.useLevel('usr_kai', pm)).toBe('ask');
    await authz.writeAgentPosition(pm, 'inner');
  });

  it('exceptions add assign or ask, never approve; approve, channel and role entries are not written', async () => {
    const core = 'agt_core';
    await authz.writeAgentPolicy(core, team);
    await authz.writeAgentPosition(core, 'core');
    await authz.writeAgentGrants(core, [
      { subject: 'group', group_id: 'grp_leads', level: 'assign' },
      { subject: 'user', user_id: 'usr_gus', level: 'ask' },
      { subject: 'user', user_id: 'usr_bob', level: 'approve' },
      { subject: 'channel', channel_id: 'chn_product', level: 'assign' },
      { subject: 'role', role: 'admin', level: 'assign' },
    ]);
    expect(await authz.useLevel('usr_carol', core)).toBe('assign');
    expect(await authz.useLevel('usr_gus', core)).toBe('ask');
    // Bob's approve entry was dropped (fail closed): outer → ask only.
    expect(await authz.useLevel('usr_bob', core)).toBe('ask');
    expect(await authz.useLevel('usr_alice', core)).toBe('ask');
    expect(await authz.useLevel('usr_dana', core)).toBe('approve');
  });

  it('a channel-only agent: only members of that channel ask or assign, team_of never widens it', async () => {
    const chan = 'agt_chan';
    await authz.writeAgentPolicy(chan, { ...team, channelScopeId: 'chn_product' });
    await authz.writeAgentPosition(chan, 'outer');
    expect(await authz.useLevel('usr_alice', chan)).toBe('approve');
    expect(await authz.useLevel('usr_bob', chan)).toBe('assign');
    expect(await authz.useLevel('usr_gus', chan)).toBe('ask');
    expect(await authz.useLevel('usr_carol', chan)).toBeNull();
    expect(await authz.useLevel('usr_kai', chan)).toBeNull();
  });

  it('exclusion wins over everything', async () => {
    const ex = 'agt_ex';
    await authz.writeAgentPolicy(ex, { ...team, excluded: [{ subject: 'user', user_id: 'usr_alice' }, { subject: 'group', group_id: 'grp_leads' }] });
    await authz.writeAgentPosition(ex, 'guest');
    await authz.writeAgentGrants(ex, [{ subject: 'user', user_id: 'usr_alice', level: 'assign' }]);
    expect(await authz.useLevel('usr_alice', ex)).toBeNull();
    expect(await authz.useLevel('usr_carol', ex)).toBeNull();
    expect(await authz.useLevel('usr_bob', ex)).toBe('assign');
  });

  it('agents hold data reach by position, never abilities', async () => {
    expect(await authz.checkAgentTenant(pm, 'read_confidential')).toBe(true);
    expect(await authz.checkAgentTenant(pm, 'read_secret')).toBe(false);
    expect(await authz.checkAgentTenant(pm, 'approve_high_risk')).toBe(false);
    expect(await authz.checkAgentTenant('agt_own', 'read_public')).toBe(false);
  });

  it('agents assign by their own position too (min over the chain)', async () => {
    const low = 'agt_low';
    await authz.writeAgentPolicy(low, team);
    await authz.writeAgentPosition(low, 'outer');
    // pm (inner) may assign an outer agent; an outer agent may only ask the inner pm; a personal agent gets nothing.
    expect(await authz.agentUseLevel(pm, low)).toBe('assign');
    expect(await authz.agentUseLevel(low, pm)).toBe('ask');
    expect(await authz.agentUseLevel('agt_own', pm)).toBeNull();
    // Agents never approve A3 (approve_high_risk is for people only).
    expect(await authz.agentUseLevel('agt_core', low)).toBe('assign');
  });

  it('legacy S4 tuples are ignored by the model and can be deleted', async () => {
    await authz.deleteLegacyAgentTuples(pm);
    expect(await authz.useLevel('usr_alice', pm)).toBe('approve');
  });

  it('keeps tenants apart', async () => {
    const other = await createAuthz(options).ensureStore(`tnt_it_${randomUUID().slice(0, 8)}`);
    expect(other.storeId).not.toBe(authz.storeId);
    expect(await other.useLevel('usr_kai', pm)).toBeNull();
  });

  it('replaces large exception lists in chunks of 100', async () => {
    const big = 'agt_big';
    await authz.writeAgentPolicy(big, team);
    await authz.writeAgentPosition(big, 'core');
    const people = Array.from({ length: 150 }, (_, index) => `usr_p${String(index)}`);
    await authz.syncTenantTiers([...baseTiers, ...people.map(user_id => ({ user_id, tier: 'guest' as const }))]);
    await authz.syncGroupMembers('grp_big', people);
    await authz.writeAgentGrants(big, [...people, 'usr_outsider'].map(user_id => ({ subject: 'user' as const, user_id, level: 'ask' as const })));
    expect(await authz.useLevel('usr_p149', big)).toBe('ask');
    // Not a member of the workspace (no tier): out of scope, so the exception gives nothing.
    expect(await authz.useLevel('usr_outsider', big)).toBeNull();
    await authz.writeAgentGrants(big, [{ subject: 'group', group_id: 'grp_big', level: 'assign' }]);
    expect(await authz.useLevel('usr_p149', big)).toBe('assign');
    expect(await authz.useLevel('usr_p0', big)).toBe('assign');
  });
});
