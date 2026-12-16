
-- ---- (1) core_tier_changes -------------------------------------------------------------------------------------------
CREATE FUNCTION br_core_tier_change_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF public.br_user() IS NULL
        OR current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW.status <> 'pending_confirmation' OR NEW.requested_by IS DISTINCT FROM public.br_user()
          OR NEW.resolved_at IS NOT NULL OR NEW.resolved_by IS NOT NULL THEN
        RAISE EXCEPTION 'a tier change request starts open, as the signed-in user' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.status NOT IN ('pending_confirmation', 'cooling_down') THEN
      RAISE EXCEPTION 'a closed tier change request stays as it is' USING ERRCODE = '42501';
    END IF;
    IF (NEW.tenant_id, NEW.subject, NEW.target_id, NEW.requested_by, NEW.kind, NEW.from_tier, NEW.to_tier,
          NEW.from_channel_scope_id, NEW.to_channel_scope_id, NEW.created_at, NEW.expires_at, NEW.effective_at)
        IS DISTINCT FROM (OLD.tenant_id, OLD.subject, OLD.target_id, OLD.requested_by, OLD.kind, OLD.from_tier, OLD.to_tier,
          OLD.from_channel_scope_id, OLD.to_channel_scope_id, OLD.created_at, OLD.expires_at, OLD.effective_at) THEN
      RAISE EXCEPTION 'a tier change request keeps what it is about' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'confirmed' AND (NEW.resolved_by IS DISTINCT FROM public.br_user()
        OR NEW.requested_by = public.br_user()) THEN
      RAISE EXCEPTION 'a tier change is confirmed by a core member other than the one who asked'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'confirmed' AND OLD.expires_at IS NOT NULL AND OLD.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'a tier change request past its deadline is not confirmed' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'confirmed' THEN
      NEW.resolved_at := transaction_timestamp();
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_core_tier_change_guard() FROM PUBLIC;
CREATE TRIGGER core_tier_changes_guard BEFORE INSERT OR UPDATE ON core_tier_changes
  FOR EACH ROW EXECUTE FUNCTION br_core_tier_change_guard();

-- ---- (2) d1_review ---------------------------------------------------------------------------------------------------
CREATE FUNCTION br_d1_review_stamp() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF public.br_user() IS NOT NULL
        AND current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        AND NOT coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false)
        AND NEW.decided_by IS NOT NULL
        AND (TG_OP = 'INSERT' OR NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.status IS DISTINCT FROM OLD.status
          OR (NEW.remedy, NEW.agent_id, NEW.kind) IS DISTINCT FROM (OLD.remedy, OLD.agent_id, OLD.kind)) THEN
      NEW.decided_by := public.br_user();
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_d1_review_stamp() FROM PUBLIC;
CREATE TRIGGER d1_review_stamp BEFORE INSERT OR UPDATE ON d1_review
  FOR EACH ROW EXECUTE FUNCTION br_d1_review_stamp();

-- ---- (3) agents ------------------------------------------------------------------------------------------------------
-- Not SECURITY DEFINER: it reads core_tier_changes and d1_review under the signed-in core member's own row policies and
-- the core list through br_core_tier_tenure(), which already answers core members only.
CREATE FUNCTION br_agent_two_person() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    me text := public.br_user();
    ranks constant text[] := ARRAY['guest', 'outer', 'inner', 'core'];
    old_position text;
    old_scope text;
    new_rank int;
    old_rank int;
    sole boolean;
  BEGIN
    IF me IS NULL
        OR current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      old_position := OLD.position_tier;
      old_scope := OLD.channel_scope_id;
    END IF;

    IF TG_OP = 'INSERT' AND NEW.kind = 'team' AND NEW.position_tier IS NULL THEN
      RAISE EXCEPTION 'a new company agent has a position' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.position_tier IS NULL AND OLD.open_to_outer AND NOT NEW.open_to_outer THEN
      RAISE EXCEPTION 'the legacy flags of an agent with no position stay' USING ERRCODE = '42501';
    END IF;

    IF NEW.position_tier IS DISTINCT FROM old_position THEN
      IF NEW.position_tier IS NULL THEN
        RAISE EXCEPTION 'a company agent keeps its position' USING ERRCODE = '42501';
      END IF;
      new_rank := array_position(ranks, NEW.position_tier);
      old_rank := array_position(ranks, old_position);
      -- core: the workspace admin alone, checked by agents_core_by_admin (049).
      IF NEW.position_tier <> 'core' THEN
        IF old_rank IS NOT NULL AND new_rank < old_rank THEN
          IF NOT public.br_is_admin() THEN
            RAISE EXCEPTION 'only a core member lowers a company agent''s position' USING ERRCODE = '42501';
          END IF;
        ELSE
          sole := (SELECT count(*) = 1 AND min(user_id) = me FROM public.br_core_tier_tenure());
          IF NOT sole
              AND NOT (TG_OP = 'INSERT' AND NEW.position_tier IN ('outer', 'guest'))
              AND NOT (TG_OP = 'UPDATE' AND old_position IS NULL AND new_rank <= array_position(ranks,
                CASE WHEN OLD.open_to_outer THEN 'outer' ELSE 'inner' END))
              AND NOT (TG_OP = 'UPDATE' AND EXISTS (SELECT FROM public.core_tier_changes c
                WHERE c.tenant_id = NEW.tenant_id AND c.subject = 'agent' AND c.target_id = NEW.id AND c.kind = 'promote'
                  AND c.status = 'confirmed' AND c.resolved_by = me AND c.requested_by <> me
                  AND c.resolved_at = transaction_timestamp()
                  AND c.to_tier = NEW.position_tier AND c.from_tier IS NOT DISTINCT FROM old_position))
              AND NOT (TG_OP = 'UPDATE' AND old_position IS NULL AND EXISTS (SELECT FROM public.d1_review r
                WHERE r.tenant_id = NEW.tenant_id AND r.agent_id = NEW.id AND r.kind = 'widened' AND r.status = 'dropped'
                  AND r.remedy ->> 'kind' = 'position' AND r.remedy ->> 'position' = NEW.position_tier
                  AND r.decided_by IS NOT NULL AND r.decided_by <> me)) THEN
            RAISE EXCEPTION 'a company agent is promoted only with a second core member''s confirmation'
              USING ERRCODE = '42501';
          END IF;
        END IF;
      END IF;
    END IF;

    -- A scope on an agent that has none only narrows (INSERT, or UPDATE from NULL); clearing or moving one widens.
    IF TG_OP = 'UPDATE' AND old_scope IS NOT NULL AND NEW.channel_scope_id IS DISTINCT FROM old_scope THEN
      sole := coalesce(sole, (SELECT count(*) = 1 AND min(user_id) = me FROM public.br_core_tier_tenure()));
      IF NOT sole AND NOT EXISTS (SELECT FROM public.core_tier_changes c
          WHERE c.tenant_id = NEW.tenant_id AND c.subject = 'agent' AND c.target_id = NEW.id AND c.kind = 'scope'
            AND c.status = 'confirmed' AND c.resolved_by = me AND c.requested_by <> me
            AND c.resolved_at = transaction_timestamp()
            AND c.from_channel_scope_id = old_scope AND c.to_channel_scope_id IS NOT DISTINCT FROM NEW.channel_scope_id) THEN
        RAISE EXCEPTION 'a company agent''s channel scope widens only with a second core member''s confirmation'
          USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_agent_two_person() FROM PUBLIC;
CREATE TRIGGER agents_two_person_update BEFORE UPDATE OF position_tier, channel_scope_id, open_to_outer ON agents
  FOR EACH ROW WHEN (NEW.position_tier IS DISTINCT FROM OLD.position_tier
    OR NEW.channel_scope_id IS DISTINCT FROM OLD.channel_scope_id
    OR NEW.open_to_outer IS DISTINCT FROM OLD.open_to_outer) EXECUTE FUNCTION br_agent_two_person();
CREATE TRIGGER agents_two_person_insert BEFORE INSERT ON agents
  FOR EACH ROW WHEN (NEW.position_tier IS NOT NULL OR NEW.kind = 'team') EXECUTE FUNCTION br_agent_two_person();
