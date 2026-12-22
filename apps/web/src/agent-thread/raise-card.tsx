import { levelRaiseAbilities } from '@brain-ripple/contracts/dm';
import type { LevelRaise } from '@brain-ripple/contracts/dm';

import type { DmApi } from './dm-api.ts';
import { InlineDecision } from './inline-decision.tsx';
import { canDecideRaise } from './thread-model.ts';

export function RaiseCard({ raise, me, dm }: { raise: LevelRaise; me: string; dm: DmApi }) {
  const abilities = raise.abilities.length > 0 ? raise.abilities : levelRaiseAbilities[raise.to_level] ?? [];
  return (
    <InlineDecision kind="raise" card={raise} title={`從 ${raise.from_level} 放寬到 ${raise.to_level}`}
      caption={`只放寬這件工作。放寬後可以：${abilities.join('、')}。`}
      detail={raise.reason} detailLabel="Agent 的說法" status={raise.status} canDecide={canDecideRaise(raise, me)}
      cannotReason="只有原始提問人可以決定。"
      choices={[
        { value: 'approve', label: '只放寬這件工作', description: '之後的工作和排入的指示不受影響' },
        { value: 'reject', label: '不放寬', description: 'Agent 只能在目前上限內完成' },
      ]}
      onDecide={async (decision, proof) => { if (decision !== 'keep_draft') await dm.decideLevelRaise(raise.id, decision, proof); }}
      onReact={async decision => { await dm.decideLevelRaise(raise.id, decision); }} />
  );
}
