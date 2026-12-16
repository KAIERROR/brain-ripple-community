import { describe, expect, test } from 'vitest';

import { staffRequest } from '@brain-ripple/contracts/a2a';
import { dmDefaultAction, dmDefaultActionCeiling } from '@brain-ripple/contracts/dm';
import {
  actionLevelRank, defaultActionCeiling, entryCeiling, entryKindFrom, maxActionForUse, raiseEntryKinds, taskEntryKind,
  useLevel,
} from '@brain-ripple/contracts/policy';
import { scheduleCreate } from '@brain-ripple/contracts/schedules';

describe('action ceiling by entry', () => {
  test('24: the table holds what each entry used before the change', () => {
    expect(defaultActionCeiling).toStrictEqual({
      agent_dm: 'A1', channel: 'A0', staff: 'A1', api: 'A0', schedule: 'A0', dispatch: 'A1', a2a_reply: 'A0',
    });
    expect(Object.keys(defaultActionCeiling).sort()).toStrictEqual([...taskEntryKind.options].sort());
    expect(dmDefaultActionCeiling).toBe('A1');
    expect(staffRequest.parse({ body: 'hi' }).action_level).toBeUndefined();
    expect(entryCeiling('staff', 'assign')).toBe('A1');
    expect(entryCeiling('staff', 'ask')).toBe('A0');
    const schedule = scheduleCreate.parse({
      agent_id: 'agt_00000000-0000-4000-8000-000000000001', title: 't', instructions: 'i',
      trigger: { kind: 'webhook' },
    });
    expect(schedule.action_level).toBe('A0');
  });

  test('entryKindOf: a schedule run reads as schedule whatever its entry; no entry reads as staff', () => {
    expect(entryKindFrom('schedule', 'agent_dm')).toBe('schedule');
    expect(entryKindFrom('schedule', undefined)).toBe('schedule');
    expect(entryKindFrom('person', 'agent_dm')).toBe('agent_dm');
    expect(entryKindFrom('person', 'channel')).toBe('channel');
    expect(entryKindFrom(undefined, 'channel')).toBe('channel');
    expect(entryKindFrom('person', undefined)).toBe('staff');
    expect(entryKindFrom(undefined, undefined)).toBe('staff');
    // What that means for a raise: a schedule run and a channel @ never ask; a DM and a staff request may.
    expect(raiseEntryKinds.has(entryKindFrom('schedule', 'agent_dm'))).toBe(false);
    expect(raiseEntryKinds.has(entryKindFrom('person', 'channel'))).toBe(false);
    expect(raiseEntryKinds.has(entryKindFrom('person', 'agent_dm'))).toBe(true);
    expect(raiseEntryKinds.has(entryKindFrom('person', undefined))).toBe(true);
  });

  test('23: an entry without a chosen level gets the lower of the table and the use level', () => {
    for (const entry of taskEntryKind.options) {
      for (const use of useLevel.options) {
        const table = actionLevelRank[defaultActionCeiling[entry]];
        const byUse = actionLevelRank[maxActionForUse[use]];
        expect(actionLevelRank[entryCeiling(entry, use)], entry + '/' + use).toBe(Math.min(table, byUse));
      }
      expect(entryCeiling(entry, 'ask'), entry).toBe('A0');
    }
    expect(entryCeiling('agent_dm', 'assign')).toBe('A1');
    expect(entryCeiling('dispatch', 'approve')).toBe('A1');
    expect(dmDefaultAction('ask')).toBe('A0');
    expect(dmDefaultAction('approve')).toBe('A1');
  });

  test('26: only entries with a person asking may raise; channel @, schedule and A2A replies may not', () => {
    expect([...raiseEntryKinds].sort()).toStrictEqual(['agent_dm', 'api', 'dispatch', 'staff']);
  });
});
