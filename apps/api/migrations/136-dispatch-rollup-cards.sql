CREATE FUNCTION br_dispatch_rollup_cards(p_parent text) RETURNS TABLE (card_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT c.id FROM dispatch_cards c
          WHERE br_tenant() IS NOT NULL AND br_dispatch_rollup_reader(p_parent)
            AND c.tenant_id = br_tenant() AND c.parent_work_item_id = p_parent
          ORDER BY c.created_at, c.id LIMIT 500 $$;
REVOKE ALL ON FUNCTION br_dispatch_rollup_cards(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_dispatch_rollup_cards(text) TO brain_ripple_app;
