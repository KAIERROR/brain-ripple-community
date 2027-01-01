import { z } from 'zod';

export const TenantId = z.string().regex(/^tnt_[A-Za-z0-9_-]{1,64}$/);
export type TenantId = z.infer<typeof TenantId>;

export const UserId = z.string().regex(/^usr_[A-Za-z0-9_-]{1,64}$/);
export type UserId = z.infer<typeof UserId>;

export const DataTableId = z.string().regex(/^dt_[A-Za-z0-9_-]{1,64}$/);
export type DataTableId = z.infer<typeof DataTableId>;

export const DataColumnId = z.string().regex(/^dc_[A-Za-z0-9_-]{1,64}$/);
export type DataColumnId = z.infer<typeof DataColumnId>;

export const DataRowId = z.string().regex(/^drw_[A-Za-z0-9_-]{1,64}$/);
export type DataRowId = z.infer<typeof DataRowId>;

export const GoalId = z.string().regex(/^goal_[A-Za-z0-9_-]{1,64}$/);
export type GoalId = z.infer<typeof GoalId>;

export const SpaceId = z.string().regex(/^spc_[A-Za-z0-9_-]{1,64}$/);
export type SpaceId = z.infer<typeof SpaceId>;

export const WorkItemId = z.string().regex(/^wi_[A-Za-z0-9_-]{1,64}$/);
export type WorkItemId = z.infer<typeof WorkItemId>;

export const WaitId = z.string().regex(/^wait_[A-Za-z0-9_-]{1,64}$/);
export type WaitId = z.infer<typeof WaitId>;

export const DecisionId = z.string().regex(/^dec_[A-Za-z0-9_-]{1,64}$/);
export type DecisionId = z.infer<typeof DecisionId>;

export const SourceId = z.string().regex(/^src_[A-Za-z0-9_-]{1,64}$/);
export type SourceId = z.infer<typeof SourceId>;

export const RunId = z.string().regex(/^run_[A-Za-z0-9_-]{1,64}$/);
export type RunId = z.infer<typeof RunId>;

export const EventId = z.string().regex(/^evt_[A-Za-z0-9_-]{1,64}$/);
export type EventId = z.infer<typeof EventId>;

export const AuditId = z.string().regex(/^aud_[A-Za-z0-9_-]{1,64}$/);
export type AuditId = z.infer<typeof AuditId>;

export const ChannelId = z.string().regex(/^chn_[A-Za-z0-9_-]{1,64}$/);
export type ChannelId = z.infer<typeof ChannelId>;

export const MessageId = z.string().regex(/^msg_[A-Za-z0-9_-]{1,64}$/);
export type MessageId = z.infer<typeof MessageId>;

export const DmId = z.string().regex(/^dm_[A-Za-z0-9_-]{1,64}$/);
export type DmId = z.infer<typeof DmId>;

export const DmMessageId = z.string().regex(/^dmm_[A-Za-z0-9_-]{1,64}$/);
export type DmMessageId = z.infer<typeof DmMessageId>;

export const PromotionId = z.string().regex(/^prm_[A-Za-z0-9_-]{1,64}$/);
export type PromotionId = z.infer<typeof PromotionId>;

export const AgentId = z.string().regex(/^agt_[A-Za-z0-9_-]{1,64}$/);
export type AgentId = z.infer<typeof AgentId>;
export const hiddenAgentId = 'agt_hidden';
export const hiddenUserId = 'usr_hidden';
export const InputAgentId = AgentId.refine((id) => id !== hiddenAgentId, { message: 'not an Agent' });

export const GroupId = z.string().regex(/^grp_[A-Za-z0-9_-]{1,64}$/);
export type GroupId = z.infer<typeof GroupId>;

export const HandoffId = z.string().regex(/^hnd_[A-Za-z0-9_-]{1,64}$/);
export type HandoffId = z.infer<typeof HandoffId>;

/** Made by the app for one message, and sent again with that message. Stored in small letters. */
export const ClientKey = z.uuid().toLowerCase();
export type ClientKey = z.infer<typeof ClientKey>;

export const TaskId = z.string().regex(/^tsk_[A-Za-z0-9_-]{1,64}$/);
export type TaskId = z.infer<typeof TaskId>;

export const RequestId = z.string().regex(/^req_[A-Za-z0-9_-]{1,64}$/);
export type RequestId = z.infer<typeof RequestId>;

export const StaffPlanId = z.string().regex(/^spl_[A-Za-z0-9_-]{1,64}$/);
export type StaffPlanId = z.infer<typeof StaffPlanId>;

export const ApprovalId = z.string().regex(/^apr_[A-Za-z0-9_-]{1,64}$/);
export type ApprovalId = z.infer<typeof ApprovalId>;

export const BridgeId = z.string().regex(/^brg_[A-Za-z0-9_-]{1,64}$/);
export type BridgeId = z.infer<typeof BridgeId>;

export const OrgUnitId = z.string().regex(/^ou_[A-Za-z0-9_-]{1,64}$/);
export type OrgUnitId = z.infer<typeof OrgUnitId>;

export const DispatchCardId = z.string().regex(/^dsp_[A-Za-z0-9_-]{1,64}$/);
export type DispatchCardId = z.infer<typeof DispatchCardId>;
export const DispatchTransferId = z.string().regex(/^dtr_[A-Za-z0-9_-]{1,64}$/);
export type DispatchTransferId = z.infer<typeof DispatchTransferId>;
export const DispatchEventId = z.string().regex(/^dce_[A-Za-z0-9_-]{1,64}$/);
export type DispatchEventId = z.infer<typeof DispatchEventId>;
export const DispatchResultId = z.string().regex(/^dres_[A-Za-z0-9_-]{1,64}$/);
export type DispatchResultId = z.infer<typeof DispatchResultId>;
export const DispatchRollupId = z.string().regex(/^drl_[A-Za-z0-9_-]{1,64}$/);
export type DispatchRollupId = z.infer<typeof DispatchRollupId>;

export const NotificationId = z.string().regex(/^ntf_[A-Za-z0-9_-]{1,64}$/);
export type NotificationId = z.infer<typeof NotificationId>;
