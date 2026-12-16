ALTER POLICY approval_create ON approvals
  WITH CHECK (
    tenant_id = br_tenant() AND origin_user_id = br_user()
    AND EXISTS (
      SELECT FROM agent_tasks task
      WHERE task.tenant_id = approvals.tenant_id AND task.id = approvals.task_id
        AND task.origin_user_id = approvals.origin_user_id AND task.agent_id = approvals.agent_id
    )
  );
