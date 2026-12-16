REVOKE UPDATE ON member_tiers FROM brain_ripple_app;
GRANT UPDATE (tier, updated_by, updated_at) ON member_tiers TO brain_ripple_app;

CREATE FUNCTION br_member_tier_stamp() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        AND NOT coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      NEW.updated_at := clock_timestamp();
      IF public.br_user() IS NOT NULL THEN
        NEW.updated_by := public.br_user();
      END IF;
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_member_tier_stamp() FROM PUBLIC;
CREATE TRIGGER member_tiers_stamp BEFORE INSERT OR UPDATE ON member_tiers
  FOR EACH ROW EXECUTE FUNCTION br_member_tier_stamp();
