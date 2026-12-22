-- A channel's creator reads it through created_by only while nobody is in it yet: the moment it is made, before the
-- creator's own owner row. From then on a private channel is read by being in it, so a creator who leaves it reads
-- it no more, like anyone else who leaves. Public channels and the data level ceiling are as before (121).
CREATE OR REPLACE FUNCTION br_can_read_channel(p_tenant text, p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT br_tier() IS NOT NULL AND EXISTS (SELECT FROM channels c WHERE c.tenant_id = p_tenant
        AND c.id = p_channel AND p_tenant = br_tenant()
        AND (((c.visibility = 'public' AND br_tier() <> 'guest') OR (c.created_by = br_user() AND c.unit_id IS NULL
              AND NOT EXISTS (SELECT FROM channel_members e WHERE e.tenant_id = c.tenant_id AND e.channel_id = c.id)))
            AND br_data_level_rank(c.data_level) <= coalesce(br_data_level_rank(br_tier_max_level(br_tier())), 0)
          OR EXISTS (SELECT FROM channel_members m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id
            AND m.user_id = br_user()))) $$;
