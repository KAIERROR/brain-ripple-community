// The cards of changes my own staff agent prepared (packages/contracts/src/change-drafts.ts): read, confirm, drop.
import { changeDraftApiPaths, changeDraftApplied, changeDraftApply, changeDraftList } from '@brain-ripple/contracts/change-drafts';
import type { ChangeDraftEnded, ChangeDraftList, ChangeDraftView } from '@brain-ripple/contracts/change-drafts';
import type { z } from 'zod';

import { ApiFailure, request } from './api.ts';

export type { ChangeDraftEnded, ChangeDraftList, ChangeDraftView };
export type ChangeDraftApplied = z.infer<typeof changeDraftApplied>;

export interface ChangeDraftsApi {
  /** Null when there is nothing of the kind for me: the server has it off, or my tier has no such cards. */
  list(): Promise<ChangeDraftList | null>;
  /** `version`: the card as I read it; `proof`: the desktop App's signature of this press. The link of an invitation is
   * in this one answer only. */
  apply(id: string, version: string, proof?: string): Promise<ChangeDraftApplied>;
  cancel(id: string): Promise<void>;
}

const messages = { 404: '看不到這張卡了，可能是你的身分變了。' };
/** The server says in its own words what changed, or that the desktop App has to confirm. */
const worded = [400, 409];

export const httpChangeDraftsApi: ChangeDraftsApi = {
  async list() {
    try {
      return changeDraftList.parse(await request(changeDraftApiPaths.list));
    } catch (problem) {
      if (problem instanceof ApiFailure && problem.status === 404) return null;
      throw problem;
    }
  },
  async apply(id, version, proof) {
    return changeDraftApplied.parse(await request(changeDraftApiPaths.apply(encodeURIComponent(id)),
      changeDraftApply.parse({ version, desktop_proof: proof }), 'POST', messages, worded));
  },
  async cancel(id) { await request(changeDraftApiPaths.cancel(encodeURIComponent(id)), {}, 'POST', messages, worded); },
};

