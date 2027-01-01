import { z } from 'zod';

import {
  channelRecord, dmMessageRecord, dmRecord, messageRecord, unreadEntry,
} from './chat.ts';
import {
  approvalRecord, decisionCardRecord, staffMessageRecord, staffPlanRecord, taskRecord,
} from './a2a.ts';
import { levelRaiseRecord } from './dm.ts';
import { TaskId } from './ids.ts';
import { agentStatus } from './agents.ts';
import { StepId, stepReason, stepState, stepWaitingFor } from './bridge.ts';
import { AgentId, ApprovalId, ChannelId, MessageId, PromotionId, UserId } from './ids.ts';
import { promotionStatus } from './promotions.ts';
import { agentConversationRecord } from './sidebar.ts';

export const realtimePath = '/api/realtime';
export const heartbeatMs = 25000;

export const serverEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), user_id: UserId, server_time: z.iso.datetime({ offset: true }) }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('message.created'), message: messageRecord }),
  z.object({ type: z.literal('message.edited'), message: messageRecord }),
  z.object({ type: z.literal('message.deleted'), message: messageRecord }),
  z.object({ type: z.literal('topic.renamed'), channel_id: ChannelId, message_id: MessageId, topic: z.string() }),
  z.object({ type: z.literal('dm.created'), dm: dmRecord }),
  z.object({ type: z.literal('dm_message.created'), message: dmMessageRecord }),
  z.object({ type: z.literal('dm_message.edited'), message: dmMessageRecord }),
  z.object({ type: z.literal('dm_message.deleted'), message: dmMessageRecord.refine((message) => message.deleted_at !== null,
    { message: 'dm_message.deleted carries the tombstone' }) }),
  z.object({ type: z.literal('unread.changed'), entry: unreadEntry }),
  z.object({ type: z.literal('channel.joined'), channel: channelRecord }),
  z.object({ type: z.literal('channel.agent_auto_speak_changed'), channel_id: ChannelId, enabled: z.boolean() }),
  z.object({ type: z.literal('channel.left'), channel_id: ChannelId }),
  z.object({ type: z.literal('staff_message.created'), message: staffMessageRecord }),
  z.object({ type: z.literal('staff_plan.updated'), plan: staffPlanRecord }),
  z.object({ type: z.literal('task.updated'), task: taskRecord }),
  z.object({ type: z.literal('approval.requested'), approval: approvalRecord }),
  z.object({ type: z.literal('approval.decided'), approval: approvalRecord }),
  z.object({ type: z.literal('agent.status'), agent_id: AgentId, status: agentStatus }),
  z.object({
    type: z.literal('task.step'), task_id: TaskId, seq: z.number().int().positive(), label: z.string().max(200),
    step_id: StepId.optional(),
  }),
  // How a step went on. seq: the same number as state_seq of the catch-up page (dm.ts taskStreamEvent).
  z.object({
    type: z.literal('task.step_state'), task_id: TaskId, seq: z.number().int().positive(), step_id: StepId, state: stepState,
    reason: stepReason.optional(), waiting_for: stepWaitingFor.optional(), approval_id: ApprovalId.optional(),
    at: z.iso.datetime({ offset: true }),
  }),
  z.object({ type: z.literal('task.text_delta'), task_id: TaskId, seq: z.number().int().positive(), text: z.string().max(20000) }),
  // A3 card for a DM task, the same card as approval.requested (which is still sent); the thread embeds it.
  z.object({ type: z.literal('task.approval_requested'), task_id: TaskId, approval: approvalRecord }),
  z.object({ type: z.literal('task.level_raise_requested'), task_id: TaskId, level_raise: levelRaiseRecord }),
  z.object({ type: z.literal('task.level_raise_decided'), task_id: TaskId, level_raise: levelRaiseRecord }),
  z.object({ type: z.literal('decision_card.requested'), card: decisionCardRecord }),
  z.object({ type: z.literal('decision_card.decided'), card: decisionCardRecord }),
  z.object({ type: z.literal('channel.members_changed'), channel_id: ChannelId }),
  z.object({ type: z.literal('promotion.requested'), promotion_id: PromotionId }),
  z.object({ type: z.literal('promotion.decided'), promotion_id: PromotionId, status: promotionStatus }),
  z.object({ type: z.literal('agent_conversation.changed'), conversation: agentConversationRecord }),
]);
export type ServerEvent = z.infer<typeof serverEvent>;

// The only client → server frame. Anything else closes the socket with code 1008.
export const clientEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pong') }),
]);
export type ClientEvent = z.infer<typeof clientEvent>;

// Close codes used by the gateway.
export const closeCodes = {
  unauthorized: 4401,
  originRejected: 4403,
  tooManyConnections: 4429,
  policyViolation: 1008,
} as const;

