COMMENT ON FUNCTION br_agent_positions(text[]) IS
  'S-3 chain checks. Returns id, kind, owner_id and position_tier of the given agents in the caller''s workspace '
  '(br_tenant()) only, for every member of it: company agents with their position, personal agents and 幕僚 with '
  'their owner (chain_owner). No names, prompts or settings. Not filtered by what the caller may use, on purpose: a '
  'hop may reach a company agent the asker cannot use, and its ceiling must still count. The API refuses any agent '
  'on a chain this function does not return.';
