import { describe, expect, it } from 'vitest';

import { heartbeatRequest, heartbeatResponse } from './bridge.ts';

describe('heartbeat accounts', () => {
  const account = { engine: 'claude', account: 'personal', models: ['sonnet'] };
  it('takes engine, account kind and models', () => {
    expect(heartbeatRequest.safeParse({ accounts: [account], running_task_ids: [] }).success).toBe(true);
  });
  it('refuses any other field, such as a token or an email address', () => {
    for (const extra of [{ token: 'x' }, { email: 'a@example.test' }, { api_key: 'x' }]) {
      expect(heartbeatRequest.safeParse({ accounts: [{ ...account, ...extra }], running_task_ids: [] }).success).toBe(false);
    }
  });
});

describe('device capability reports', () => {
  const heartbeat = { accounts: [], running_task_ids: [] };
  it('preserves the difference between no report and a report of no tools', () => {
    expect(heartbeatRequest.parse(heartbeat).device_capabilities).toBeUndefined();
    expect(heartbeatRequest.parse({ ...heartbeat, device_capabilities: [] }).device_capabilities).toEqual([]);
    expect(heartbeatResponse.parse({ cancel_task_ids: [], approvals: [] }).device_capability_protocol).toBeUndefined();
  });
  it('accepts only unique known capability names and no accompanying data', () => {
    expect(heartbeatRequest.parse({ ...heartbeat, device_capabilities: ['local_workspace'] }).device_capabilities)
      .toEqual(['local_workspace']);
    for (const device_capabilities of [['private-host'], ['computer_use', 'computer_use'], [{ tool: 'computer_use', token: 'x' }]]) {
      expect(heartbeatRequest.safeParse({ ...heartbeat, device_capabilities }).success).toBe(false);
    }
  });
});
