ALTER TABLE channels ALTER COLUMN data_level SET DEFAULT 'internal';

CREATE FUNCTION br_tier_max_level(p_tier text) RETURNS text LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT CASE p_tier WHEN 'core' THEN 'secret' WHEN 'inner' THEN 'confidential'
    WHEN 'outer' THEN 'internal' WHEN 'guest' THEN 'public' END $$;
GRANT EXECUTE ON FUNCTION br_tier_max_level(text) TO brain_ripple_app;

CREATE FUNCTION br_channel_level_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        AND NOT coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      IF public.br_user() IS NULL OR NEW.created_by IS DISTINCT FROM public.br_user()
          OR NEW.tenant_id IS DISTINCT FROM public.br_tenant() THEN
        RAISE EXCEPTION 'a channel is created by the signed-in person, in their company' USING ERRCODE = '42501';
      END IF;
      IF public.br_data_level_rank(NEW.data_level)
          > coalesce(public.br_data_level_rank(public.br_tier_max_level(public.br_tier())), 0) THEN
        RAISE EXCEPTION 'a channel cannot be above the level its creator reads' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_channel_level_guard() FROM PUBLIC;
CREATE TRIGGER channels_level_guard BEFORE INSERT ON channels
  FOR EACH ROW EXECUTE FUNCTION br_channel_level_guard();
