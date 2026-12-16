CREATE OR REPLACE FUNCTION br_can_read_channel(p_tenant text, p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tier() IS NOT NULL AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant
        AND c.id = p_channel AND p_tenant = br_tenant()
        AND (((c.visibility = 'public' AND br_tier() <> 'guest') OR (c.created_by = br_user() AND c.unit_id IS NULL))
            AND br_data_level_rank(c.data_level) <= coalesce(br_data_level_rank(br_tier_max_level(br_tier())), 0)
          OR EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id
            AND m.user_id = br_user()))) $$;
