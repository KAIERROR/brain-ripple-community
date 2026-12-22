-- Who may approve a high-risk (A3) action of an agent is checked here too, next to the permission service: the API lets it
-- through only when both say yes.
-- The rule, as the permission service's agent#approve and tenant#approve_high_risk: a company member at least inner, and
--   * a company agent: at least the agent's position, in its scope (the whole company, or the members of its channel),
--     not excluded by name or through a group;
--   * a 幕僚 or personal agent: its owner (as the API's own reading of these agents).
-- The rule takes any person, so no role may run it. The app asks it only through:
--   * br_agent_may_approve: about the caller;
--   * br_approval_approver_may: about who approved a card the caller may read (their own), to know whether that person may
--     still approve. A card the caller may not read gives no.
CREATE FUNCTION br_agent_approver_ok(p_tenant text, p_agent text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT COALESCE((
      SELECT br_kb_tier_rank(t.tier) >= br_kb_tier_rank('inner')
         AND CASE WHEN a.kind = 'team' THEN
               br_kb_tier_rank(t.tier) >= br_kb_tier_rank(a.position_tier)
               AND (a.channel_scope_id IS NULL OR EXISTS (SELECT FROM channel_members c
                     WHERE c.tenant_id = a.tenant_id AND c.channel_id = a.channel_scope_id AND c.user_id = p_user))
               AND NOT EXISTS (SELECT FROM agent_exclusions x
                     WHERE x.tenant_id = a.tenant_id AND x.agent_id = a.id
                       AND (x.subject = 'user' AND x.subject_id = p_user
                         OR x.subject = 'group' AND EXISTS (SELECT FROM group_members g
                              WHERE g.tenant_id = a.tenant_id AND g.group_id = x.subject_id AND g.user_id = p_user)))
             ELSE a.owner_id = p_user END
        FROM agents a
        JOIN member_tiers t ON t.tenant_id = a.tenant_id AND t.user_id = p_user
       WHERE a.tenant_id = p_tenant AND a.id = p_agent), false) $$;
REVOKE ALL ON FUNCTION br_agent_approver_ok(text, text, text) FROM PUBLIC;

CREATE FUNCTION br_agent_may_approve(p_agent text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_agent_approver_ok(br_tenant(), p_agent, br_user()) $$;
REVOKE ALL ON FUNCTION br_agent_may_approve(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_agent_may_approve(text) TO brain_ripple_app;

-- The card is read as the app role reads cards (approval_read: the caller's own, in the caller's company).
CREATE FUNCTION br_approval_approver_may(p_approval text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT COALESCE((SELECT br_agent_approver_ok(a.tenant_id, a.agent_id, a.decided_by) FROM approvals a
                          WHERE a.tenant_id = br_tenant() AND a.id = p_approval AND a.origin_user_id = br_user()), false) $$;
REVOKE ALL ON FUNCTION br_approval_approver_may(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_approval_approver_may(text) TO brain_ripple_app;
