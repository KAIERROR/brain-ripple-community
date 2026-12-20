import type { AppWritable } from '../app-writable-check.ts';

const planOwn = 'column grant (088): plan_task_id, status, items, level, summary, fallback_reason, decided_at and ' +
  'expires_at only (never owner_id, request_id, input or candidate_ids). Policy staff_plans_own: USING and WITH CHECK ' +
  'tenant_id = br_tenant() AND owner_id = br_user(), so a change can neither reach nor move a plan into another ' +
  'person or company';

const companyStop = (what: string) => 'the workspace-wide emergency stop, core tier only and within the caller\'s ' +
  'workspace: ' + what;
const clears = 'a core member removes the plan task\'s output (through plain helpers br_find_task_copies and ' +
  'br_clear_task_copies, 169): ';

export default [
  {
    table: 'staff_plans', columns: ['status'],
    readBy: {
      br_cancel_proposed_plans: companyStop('takes the plans whose status is proposed and writes cancelled. An owner ' +
        'changing it only moves their own plan in or out of that set, and a plan that is not proposed cannot be confirmed'),
      br_remove_member_rows: 'only mentions status of invitation (SET status = \'canceled\' WHERE status = ' +
        '\'pending\'); it deletes staff_plans by tenant and owner_id = p_user and never reads this column',
      br_remove_task_output: clears + 'only names agent_tasks.status; a plan keeps its status',
    },
    why: planOwn + '; CHECK staff_plans_fallback_reason and staff_plans_confirmed_when keep it consistent',
  },
  {
    table: 'staff_plans', columns: ['decided_at'],
    readBy: { br_cancel_proposed_plans: companyStop('writes now() next to status = \'cancelled\'; never reads this column') },
    why: planOwn + '; the time the plan ended as its owner sees it',
  },
  {
    table: 'staff_plans', columns: ['plan_task_id'],
    readBy: {
      br_remove_task_output: clears + 'which plan to clear. An owner pointing it at another own plan task only changes which ' +
        'of their own plans loses its words',
    },
    why: planOwn + '; WITH CHECK also wants the owner\'s own task of origin staff_plan (read under agent_tasks\' row ' +
      'security), since the foreign key check skips RLS',
  },
  {
    table: 'staff_plans', columns: ['items'],
    readBy: {
      br_remove_task_output: clears + 'replaces the instructions, and follows task_id to the work that was sent out: only ' +
        'tasks of the same request and the same asker (neither has an UPDATE grant), whatever id the owner writes there',
    },
    why: planOwn + '; CHECK: an array of at most 5',
  },
  {
    table: 'staff_plans', columns: ['summary'],
    readBy: { br_remove_task_output: clears + 'only replaces it with the label; never copied' },
    why: planOwn + '; CHECK: at most 200 characters',
  },
  {
    table: 'staff_plans', columns: ['expires_at', 'fallback_reason', 'level'],
    readBy: {},
    why: planOwn + '; the plan\'s life as its owner sees it; no definer mentions these columns',
  },
  {
    table: 'staff_ai_usage', columns: ['count'], readBy: {},
    why: 'column grant (088) is count only. Policy staff_ai_usage_own: USING and WITH CHECK tenant_id = br_tenant() ' +
      'AND user_id = br_user(). Trigger staff_ai_usage_cap: only today\'s (Taipei) row changes, the count never goes ' +
      'down and never passes br_staff_ai_per_day(); no definer mentions it',
  },
  {
    table: 'bridges', columns: ['features'], readBy: {},
    why: 'column grant (088), the Bridge\'s heartbeat writes it under the existing bridges policy (the owner\'s own ' +
      'Bridge); CHECK allows only names the contract knows (staff_plan_v1), at most 8. No definer mentions it; the ' +
      'claim reads it as the asker',
  },
] satisfies AppWritable[];
