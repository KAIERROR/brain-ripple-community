import type { AgentTask } from '@brain-ripple/contracts/a2a';
import { parseSlashCommand, slashCommands } from '@brain-ripple/contracts/dm';
import type { DmLimits } from '@brain-ripple/contracts/dm';
import type { ActionLevel, DataLevel } from '@brain-ripple/contracts/policy';

const actionWords: Record<ActionLevel, string> = { A0: 'A0 只回答', A1: 'A1 讀與草稿', A2: 'A2 內部變更', A3: 'A3 對外動作' };
const dataWords: Record<DataLevel, string> = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' };

export const slashHelp = '可用的指令：' + slashCommands.map(command => command.usage).join('、') + '。要送出以 / 開頭的文字，請打兩個 /。';

export type SlashOutcome =
  | { kind: 'send'; body: string } // not a command: send this text
  | { kind: 'stop' } // stop the current task (same as the 停止 button)
  | { kind: 'hint'; text: string; clear: boolean } // say something on the screen; `clear` empties the composer
  | { kind: 'skill'; arg: string }; // `/skill <名稱> [文字]`: the screen looks the skill up, then sends with skill_id

export function slashOutcome(text: string, context: {
  current: Pick<AgentTask, 'status' | 'progress' | 'action_ceiling'> | undefined;
  busy: boolean;
  statusName: string;
  limits: DmLimits;
  data: DataLevel;
}): SlashOutcome {
  const body = text.trim();
  if (body.startsWith('//')) return { kind: 'send', body: body.slice(1) };
  const command = parseSlashCommand(body);
  if (!command) return { kind: 'send', body };
  if (command.kind === 'unknown') {
    // A known name with the wrong argument (「/stop now」, 「/skill」 without a name) gets its usage instead.
    const known = slashCommands.find(item => item.name === command.name);
    if (known) return { kind: 'hint', text: `用法：${known.usage}（${known.description}），沒有送給 Agent。`, clear: false };
    const shown = command.name ? '/' + command.name : '/';
    return { kind: 'hint', text: `不認得「${shown}」，沒有送給 Agent。${slashHelp}`, clear: false };
  }
  switch (command.name) {
    case 'stop':
      return context.busy ? { kind: 'stop' } : { kind: 'hint', text: '目前沒有進行中的工作，不用停止。', clear: true };
    case 'status': {
      if (!context.current) return { kind: 'hint', text: '這段對話還沒有工作。', clear: true };
      const progress = context.current.progress ? `：${context.current.progress}` : '';
      return { kind: 'hint', text: `目前的工作：${context.statusName}${progress}`, clear: true };
    }
    case 'level': {
      const raised = context.busy && context.current?.action_ceiling && context.current.action_ceiling !== context.limits.action_level
        ? `；這件工作已放寬到 ${actionWords[context.current.action_ceiling]}` : '';
      const action = context.limits.mode === 'ask' ? '只能問（不寫入、不對外）' : `${actionWords[context.limits.action_level]}${raised}`;
      return {
        kind: 'hint', clear: true,
        text: `動作上限：${action}。資料等級：這一則最高到「${dataWords[context.data]}」，這段對話上限「${dataWords[context.limits.max_data_level]}」。`,
      };
    }
    case 'skill':
      if (context.busy) return { kind: 'hint', text: '工作進行中，「/skill」要等這一輪結束再送。', clear: false };
      return { kind: 'skill', arg: command.arg };
  }
}

export interface InstalledSkill { id: string; name: string }

/** `/skill 週報 整理這週`: the longest installed skill name the argument starts with (names may contain spaces),
 *  and the rest as the message. Without text, the message asks the agent to use the skill. */
export function pickSkill(arg: string, installed: readonly InstalledSkill[]): { skill: InstalledSkill; body: string } | null {
  const lowered = arg.toLowerCase();
  const fits = installed.filter(skill => {
    const name = skill.name.toLowerCase();
    return lowered === name || (lowered.startsWith(name) && /^\s/.test(arg.slice(name.length)));
  }).sort((a, b) => b.name.length - a.name.length);
  const skill = fits[0];
  if (!skill) return null;
  const rest = arg.slice(skill.name.length).trim();
  return { skill, body: rest || `請用「${skill.name}」技能。` };
}
