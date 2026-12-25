-- A card that waited for its asker's confirmation and was stopped before it was confirmed never went out. It stays the
-- asker's alone, as it was while it waited (114): its executor, the owner of its executing Agent and the owner of its
-- dispatching Agent are not its parties, so they read neither the card nor its events, transfers or result.
--
-- How the database knows, from what the app cannot rewrite:
-- - auto: true on every card that waited (091 CHECK), and only a confirmation clears it (091 guard). A card that was
--   confirmed and then stopped is not automatic, and its parties keep it.
-- - a 'needs_confirm' event: written with the card when it was held at a cap (dispatch-bridge.ts), never for a card that
--   started pending. Events are never deleted or retyped. One written later by a party only hides the card from the other
--   parties above; it never shows a card to anyone.
-- A stopped card with both never reached its executor: 'needs_confirm' leaves only to 'pending' (a confirmation) or to
-- 'stopped' (091 guard).
--
-- br_dispatch_party_of is the same rule for a person named by the caller (108: who a card's notification may reach).

CREATE OR REPLACE FUNCTION br_dispatch_party(p_tenant text, p_card text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND EXISTS (SELECT FROM dispatch_cards c
          CROSS JOIN LATERAL (SELECT CASE
              WHEN c.status = 'needs_confirm' THEN false
              WHEN c.status = 'stopped' AND c.auto THEN NOT EXISTS (SELECT FROM dispatch_card_events e
                WHERE e.tenant_id = c.tenant_id AND e.card_id = c.id AND e.type = 'needs_confirm')
              ELSE true END AS sent) s
          WHERE c.tenant_id = p_tenant AND c.id = p_card
          AND br_dispatch_tier_reads(c.tenant_id, br_user(), c.data_level, c.work_item_id) AND (
            c.origin_user_id = br_user()
            OR (c.dispatcher_kind = 'user' AND c.dispatcher_id = br_user())
            OR (s.sent AND ('user:' || br_user()) = ANY (c.handler_ids))
            OR EXISTS (SELECT FROM agents a WHERE a.tenant_id = c.tenant_id AND a.owner_id = br_user()
                 AND ((s.sent AND ('agent:' || a.id) = ANY (c.handler_ids))
                   OR (s.sent AND c.dispatcher_kind = 'agent' AND c.dispatcher_id = a.id))))) $$;
REVOKE ALL ON FUNCTION br_dispatch_party(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_party(text, text) TO brain_ripple_app;

CREATE OR REPLACE FUNCTION br_dispatch_party_of(p_tenant text, p_card text, p_user text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_user IS NOT NULL AND EXISTS (SELECT FROM dispatch_cards c
          CROSS JOIN LATERAL (SELECT CASE
              WHEN c.status = 'needs_confirm' THEN false
              WHEN c.status = 'stopped' AND c.auto THEN NOT EXISTS (SELECT FROM dispatch_card_events e
                WHERE e.tenant_id = c.tenant_id AND e.card_id = c.id AND e.type = 'needs_confirm')
              ELSE true END AS sent) s
          WHERE c.tenant_id = p_tenant AND c.id = p_card
          AND br_dispatch_tier_reads(c.tenant_id, p_user, c.data_level, c.work_item_id) AND (
            c.origin_user_id = p_user
            OR (c.dispatcher_kind = 'user' AND c.dispatcher_id = p_user)
            OR (s.sent AND ('user:' || p_user) = ANY (c.handler_ids))
            OR EXISTS (SELECT FROM agents a WHERE a.tenant_id = c.tenant_id AND a.owner_id = p_user
                 AND ((s.sent AND ('agent:' || a.id) = ANY (c.handler_ids))
                   OR (s.sent AND c.dispatcher_kind = 'agent' AND c.dispatcher_id = a.id))))) $$;
REVOKE ALL ON FUNCTION br_dispatch_party_of(text, text, text) FROM PUBLIC;
