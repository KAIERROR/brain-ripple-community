import { z } from 'zod';

import { desktopProof } from './desktop.ts';
import { AgentId, ChannelId, UserId } from './ids.ts';
import { memoryCleanText } from './memory.ts';
import { tier } from './members.ts';
import { dataLevel } from './policy.ts';

const timestamp = z.iso.datetime({ offset: true });

/**
 * Change drafts: a person's own staff agent prepares one change for one person, and only that person can make it
 * happen, by pressing the card. The agent never applies anything and never writes a word on the card: every field here
 * is read by the server when the card is drawn.
 */
export const ChangeDraftId = z.string().regex(/^chd_[a-f0-9]{32}$/);

/** The only three kinds. Anything else is refused, whoever asks. */
export const changeDraftKind = z.enum(['tier', 'channel', 'invite']);
export type ChangeDraftKind = z.infer<typeof changeDraftKind>;

/** Core is never prepared: not as the tier somebody gets, not as the tier somebody loses, not in an invitation. */
export const changeDraftTier = z.enum(['inner', 'outer', 'guest']);

export const changeDraftLimits = {
  open: 10,
  daily: 20,
  hours: 24,
  /** Days that the contents of a closed draft are kept. A deployment can make this shorter, never longer. */
  keep_days: 30,
  /** Days that the person still sees that one ended without a press. */
  ended_days: 3,
  invite_days: 7,
  invite_days_max: 30,
  search_results: 20,
} as const;

// ---- What the agent may ask, through its Bridge -----------------------------------------------------------------

const query = z.string().trim().min(1).max(80);
export const changeDraftPeopleQuery = z.strictObject({ query });
export const changeDraftChannelQuery = z.strictObject({ query });

/** Name, tier and departments only. The email address stays out, for a workspace admin's own agent too. */
export const changeDraftPerson = z.strictObject({
  id: UserId,
  name: z.string(),
  /** Only when the person who asks may see tiers. */
  tier: tier.optional(),
  departments: z.string().array(),
});
export const changeDraftChannel = z.strictObject({ id: ChannelId, name: z.string(), private: z.boolean() });

export const changeDraftCreate = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('tier'), member_id: UserId, to_tier: changeDraftTier }),
  z.strictObject({ kind: z.literal('channel'), member_id: UserId, channel_id: ChannelId }),
  z.strictObject({
    kind: z.literal('invite'),
    email: z.email().max(254),
    tier: changeDraftTier,
    channel_ids: ChannelId.array().max(50).default([]),
    valid_days: z.number().int().min(1).max(changeDraftLimits.invite_days_max).default(changeDraftLimits.invite_days),
  }),
]);
export type ChangeDraftCreate = z.infer<typeof changeDraftCreate>;

/**
 * Why nothing was prepared. `not_found` covers every case of "no such person or channel" and "not yours to change", so
 * the answer never tells a hidden channel from one that does not exist. `one_per_run`: this run has prepared its one draft,
 * so text that gives orders gets one card at most.
 */
export const changeDraftRefusal = z.enum(['not_here', 'one_per_run', 'limit', 'duplicate', 'not_found']);
export type ChangeDraftRefusal = z.infer<typeof changeDraftRefusal>;
const refused = z.strictObject({ outcome: z.literal('refused'), reason: changeDraftRefusal });

export const changeDraftPeopleResult = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('ok'), people: changeDraftPerson.array() }), refused,
]);
export type ChangeDraftPeopleResult = z.infer<typeof changeDraftPeopleResult>;
export const changeDraftChannelResult = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('ok'), channels: changeDraftChannel.array() }), refused,
]);
export type ChangeDraftChannelResult = z.infer<typeof changeDraftChannelResult>;
export const changeDraftCreateResult = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('drafted'), id: ChangeDraftId, expires_at: timestamp }), refused,
]);
export type ChangeDraftCreateResult = z.infer<typeof changeDraftCreateResult>;

/** The Bridge that claimed the task calls them; the server acts as the task's asker. There is none that applies a draft. */
export const changeDraftBridgePaths = {
  people: (taskId: string) => `/api/bridge/tasks/${taskId}/change-drafts/people`, // POST changeDraftPeopleQuery → changeDraftPeopleResult
  channels: (taskId: string) => `/api/bridge/tasks/${taskId}/change-drafts/channels`, // POST changeDraftChannelQuery → changeDraftChannelResult
  create: (taskId: string) => `/api/bridge/tasks/${taskId}/change-drafts/create`, // POST changeDraftCreate → changeDraftCreateResult
} as const;

// ---- The card, for the person who asked only ----------------------------------------------------------------------

export const changeDraftStatus = z.enum(['open', 'applied', 'cancelled', 'expired', 'void']);

const base = {
  id: ChangeDraftId,
  agent_id: AgentId,
  status: z.literal('open'),
  created_at: timestamp,
  expires_at: timestamp,
  /** What the card shows, as one value. A press sends it back; the server refuses when anything on the card changed. */
  version: z.string().regex(/^[a-f0-9]{64}$/),
};

/** Tells two people with the same name apart. An admin sees the email; everybody else a part of the account's id. */
export const changeDraftSubject = z.strictObject({
  id: UserId,
  name: z.string(),
  departments: z.string().array(),
  email: z.string().optional(),
  id_end: z.string().optional(),
});

export const changeDraftView = z.discriminatedUnion('kind', [
  z.strictObject({
    ...base, kind: z.literal('tier'), subject: changeDraftSubject, from_tier: tier, to_tier: changeDraftTier,
    max_level_before: dataLevel, max_level_after: dataLevel,
    /** Channels whose level is above the new tier's: the person leaves them. */
    channels_left: z.number().int().nonnegative(),
  }),
  z.strictObject({
    ...base, kind: z.literal('channel'), subject: changeDraftSubject,
    channel: z.strictObject({ id: ChannelId, name: z.string(), private: z.boolean(), level: dataLevel }),
    /** What the person will see from the past as well, not from now on only. */
    past_messages: z.boolean(), past_files: z.boolean(), folders: z.string().array(), shared_docs: z.boolean(),
  }),
  z.strictObject({
    ...base, kind: z.literal('invite'), email: z.string(), tier: changeDraftTier,
    channels: z.strictObject({ id: ChannelId, name: z.string() }).array(),
    valid_days: z.number().int(),
    /** The address is outside the presser's own company domain, or at a public mail service. */
    outside_domain: z.boolean(),
  }),
]);
export type ChangeDraftView = z.infer<typeof changeDraftView>;
/** One that ended without a press: nobody decided within 24 hours, or a person or channel in it changed. Nothing was applied. */
export const changeDraftEnded = z.strictObject({
  id: ChangeDraftId, agent_id: AgentId, kind: changeDraftKind, status: changeDraftStatus.extract(['expired', 'void']),
  created_at: timestamp, ended_at: timestamp,
});
export type ChangeDraftEnded = z.infer<typeof changeDraftEnded>;
/** `ended`: from the last ended_days only. */
export const changeDraftList = z.strictObject({ items: changeDraftView.array(), ended: changeDraftEnded.array() });
export type ChangeDraftList = z.infer<typeof changeDraftList>;

export const changeDraftApiPaths = {
  list: '/api/change-drafts', // GET → changeDraftList, the caller's own
  apply: (id: string) => `/api/change-drafts/${id}/apply`, // POST changeDraftApply → changeDraftApplied
  cancel: (id: string) => `/api/change-drafts/${id}/cancel`, // POST → 204
} as const;

export const changeDraftApply = z.strictObject({
  version: z.string().regex(/^[a-f0-9]{64}$/), desktop_proof: desktopProof.optional(),
});
/** The invitation's link is in this one answer only, for the person who pressed. Nothing else ever carries it. */
export const changeDraftApplied = z.strictObject({
  id: ChangeDraftId, status: z.literal('applied'), invite_url: z.string().optional(),
});

/** A name as the card and the agent get it: one line, without invisible or direction-changing characters. */
export const changeDraftName = (name: string) => memoryCleanText(name).replace(/\s+/gu, ' ').trim();

const publicMail = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'yahoo.com.tw',
  'icloud.com', 'me.com', 'mac.com', 'proton.me', 'protonmail.com', 'qq.com', '163.com', '126.com', 'gmx.com',
  'aol.com', 'mail.com', 'zoho.com', 'yandex.com', 'pchome.com.tw', 'hinet.net',
]);
const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();
/** No workspace setting names the company's domain, so the presser's own address stands for it. */
export const outsideDomain = (email: string, own: string) =>
  domainOf(email) !== domainOf(own) || publicMail.has(domainOf(email));

