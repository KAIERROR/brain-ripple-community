import { expect, test } from 'vitest';
import type { DmLimits } from '@brain-ripple/contracts/dm';

import { pickSkill, slashHelp, slashOutcome } from './slash.ts';

const limits: DmLimits = { mode: 'assign', my_use: 'approve', action_level: 'A1', max_data_level: 'confidential', data_level: 'internal', can_raise: true };
const idle = { current: undefined, busy: false, statusName: '', limits, data: 'internal' as const };
const running = { current: { status: 'running' as const, progress: '整理回答', action_ceiling: 'A2' as const }, busy: true, statusName: '執行中', limits, data: 'internal' as const };

test('plain text and //text are sent; //text loses one slash', () => {
  expect(slashOutcome('你好', idle)).toEqual({ kind: 'send', body: '你好' });
  expect(slashOutcome('//stop 不是指令', idle)).toEqual({ kind: 'send', body: '/stop 不是指令' });
});

test('unknown commands only show a hint and keep the text; nothing is sent to the agent', () => {
  const outcome = slashOutcome('/deploy prod', idle);
  expect(outcome).toEqual({ kind: 'hint', text: `不認得「/deploy」，沒有送給 Agent。${slashHelp}`, clear: false });
  expect(slashOutcome('/stop now', running)).toEqual({ kind: 'hint', text: '用法：/stop（停止目前的工作），沒有送給 Agent。', clear: false });
  expect(slashOutcome('/skill', idle)).toMatchObject({ kind: 'hint', clear: false });
});

test('/stop stops only while a task runs; /status and /level describe the current state', () => {
  expect(slashOutcome('/stop', running)).toEqual({ kind: 'stop' });
  expect(slashOutcome('/STOP', running)).toEqual({ kind: 'stop' });
  expect(slashOutcome('/stop', idle)).toMatchObject({ kind: 'hint', clear: true });
  expect(slashOutcome('/status', running)).toEqual({ kind: 'hint', text: '目前的工作：執行中：整理回答', clear: true });
  expect(slashOutcome('/status', idle)).toMatchObject({ text: '這段對話還沒有工作。' });
  expect(slashOutcome('/level', running)).toMatchObject({ text: expect.stringContaining('這件工作已放寬到 A2 內部變更') as string });
  expect(slashOutcome('/level', { ...idle, limits: { ...limits, mode: 'ask', action_level: 'A0' } }))
    .toMatchObject({ text: expect.stringContaining('只能問') as string });
});

test('/skill names an installed skill: longest name wins, the rest is the message; busy or unknown sends nothing', () => {
  expect(slashOutcome('/skill 週報 整理這週', idle)).toEqual({ kind: 'skill', arg: '週報 整理這週' });
  expect(slashOutcome('/skill 週報', running)).toMatchObject({ kind: 'hint', clear: false });
  const installed = [{ id: 'skl_a', name: '週報' }, { id: 'skl_b', name: '週報 英文版' }];
  expect(pickSkill('週報 英文版 本週', installed)).toEqual({ skill: installed[1], body: '本週' });
  expect(pickSkill('週報', installed)).toEqual({ skill: installed[0], body: '請用「週報」技能。' });
  expect(pickSkill('週報表', installed)).toBeNull();
  expect(pickSkill('月報', installed)).toBeNull();
});
