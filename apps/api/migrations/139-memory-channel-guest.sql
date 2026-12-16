CREATE FUNCTION br_memory_channel_has_guest(p_channel text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT CASE WHEN public.br_can_read_channel(public.br_tenant(), p_channel) THEN EXISTS (
      SELECT FROM public.channel_members cm
      JOIN public.member_tiers t ON t.tenant_id = cm.tenant_id AND t.user_id = cm.user_id
      WHERE cm.tenant_id = public.br_tenant() AND cm.channel_id = p_channel AND t.tier = 'guest'
    ) END
  $$;
REVOKE ALL ON FUNCTION br_memory_channel_has_guest(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_memory_channel_has_guest(text) TO brain_ripple_app;
