ALTER TABLE work_items
  ADD COLUMN claimed_by_user_id text,
  ADD COLUMN claimed_agent_id text,
  ADD COLUMN claimed_at timestamptz,
  ADD COLUMN claim_source text CHECK (claim_source IN ('self')),
  ADD CONSTRAINT work_items_claim_together CHECK ((claimed_by_user_id IS NULL) = (claimed_at IS NULL)
    AND (claimed_at IS NULL) = (claim_source IS NULL)),
  ADD CONSTRAINT work_items_claim_agent CHECK (claimed_agent_id IS NULL OR claimed_by_user_id IS NOT NULL),
  ADD CONSTRAINT work_items_claimed_agent FOREIGN KEY (tenant_id, claimed_agent_id) REFERENCES agents (tenant_id, id)
    ON DELETE SET NULL (claimed_agent_id);
CREATE INDEX work_items_claimable ON work_items (tenant_id, status, claimed_by_user_id, id);

CREATE FUNCTION br_work_item_claim_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF num_nonnulls(NEW.claimed_by_user_id, NEW.claimed_agent_id, NEW.claimed_at, NEW.claim_source) > 0 THEN
        RAISE EXCEPTION 'a new work item starts unclaimed' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.claimed_by_user_id IS NULL THEN
      IF NEW.claimed_by_user_id IS NULL THEN
        RETURN NEW;  -- still unclaimed; work_items_claim_together and work_items_claim_agent refuse half a claim
      END IF;
      -- A claim: the signed-in user, now.
      IF public.br_user() IS NULL THEN
        RAISE EXCEPTION 'only a signed-in person claims a work item' USING ERRCODE = '23514';
      END IF;
      NEW.claimed_by_user_id := public.br_user();
      NEW.claimed_at := clock_timestamp();
      RETURN NEW;
    END IF;
    IF NEW.claimed_by_user_id IS NULL THEN
      -- A release: the claimer or the owner; every claim column goes.
      IF public.br_user() IS NULL OR public.br_user() NOT IN (OLD.claimed_by_user_id, OLD.owner_id) THEN
        RAISE EXCEPTION 'only the claimer or the owner releases a work item' USING ERRCODE = '23514';
      END IF;
      NEW.claimed_agent_id := NULL;
      NEW.claimed_at := NULL;
      NEW.claim_source := NULL;
      RETURN NEW;
    END IF;
    -- Still claimed: the claim stays as it is (a status change keeps it; another claimer releases first).
    IF (NEW.claimed_by_user_id, NEW.claimed_agent_id, NEW.claimed_at, NEW.claim_source)
        IS DISTINCT FROM (OLD.claimed_by_user_id, OLD.claimed_agent_id, OLD.claimed_at, OLD.claim_source) THEN
      RAISE EXCEPTION 'a claimed work item is released before anyone else claims it' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_work_item_claim_guard() FROM PUBLIC;
CREATE TRIGGER work_items_claim_guard BEFORE INSERT OR UPDATE ON work_items
  FOR EACH ROW EXECUTE FUNCTION br_work_item_claim_guard();

REVOKE UPDATE ON work_items FROM brain_ripple_app;
GRANT UPDATE (status, updated_at, claimed_by_user_id, claimed_agent_id, claimed_at, claim_source) ON work_items
  TO brain_ripple_app;
