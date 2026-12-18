import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Tier, TierSettings } from '@brain-ripple/contracts/members';

// What this workspace calls each tier, for sentences outside the member pages (error texts, notices).
// The app sets it whenever the tier settings load; until then, and before sign-in, the defaults apply.
let current: Readonly<Record<Tier, string>> = defaultTierLabels;

export function rememberTierNames(settings: TierSettings | undefined) {
  current = settings?.tier_labels ?? defaultTierLabels;
}

export const tierName = (tier: Tier) => current[tier];
