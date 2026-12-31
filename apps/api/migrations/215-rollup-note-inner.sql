-- Who writes the rollup note of a parent work item: inner and core only (br_read_rank, 107), the tiers that the API asks for
-- before a person claims a work item, releases it or changes its status (changesWork). A person writes as themselves, and an
-- Agent for the person the session acts for. No tier counts as not allowed. A write that leaves the note without a named
-- writer is refused, also when it clears the note. The rest of br_dispatch_rollup_guard is as in 104, also that the table's owner
-- and superusers pass. CREATE OR REPLACE keeps the owner of the function, who may run it and the trigger.
CREATE OR REPLACE FUNCTION br_dispatch_rollup_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ DECLARE
    me text := public.br_user();
  BEGIN
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF me IS NULL THEN
      RAISE EXCEPTION 'only a signed-in session writes a rollup note' USING ERRCODE = '42501';
    END IF;
    IF ((NEW.note_by_kind = 'user' AND NEW.note_by_id = me AND coalesce(public.br_read_rank() >= 3, false) AND (
          EXISTS (SELECT FROM work_items w WHERE w.tenant_id = OLD.tenant_id AND w.id = OLD.parent_work_item_id AND w.owner_id = me)
          OR EXISTS (SELECT FROM dispatch_cards c WHERE c.tenant_id = OLD.tenant_id AND c.parent_work_item_id = OLD.parent_work_item_id
            AND c.dispatcher_kind = 'user' AND c.dispatcher_id = me)))
        OR (NEW.note_by_kind = 'agent' AND coalesce(public.br_read_rank() >= 3, false) AND EXISTS (
          SELECT FROM dispatch_cards c WHERE c.tenant_id = OLD.tenant_id
          AND c.parent_work_item_id = OLD.parent_work_item_id AND c.dispatcher_kind = 'agent' AND c.dispatcher_id = NEW.note_by_id
          AND (c.origin_user_id = me OR EXISTS (SELECT FROM agents a WHERE a.tenant_id = c.tenant_id AND a.id = c.dispatcher_id
            AND a.owner_id = me))))) IS NOT TRUE THEN
      RAISE EXCEPTION 'only the parent work''s owner or a dispatcher of its work writes the rollup note' USING ERRCODE = '42501';
    END IF;
    NEW.version := OLD.version + 1;
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
  END $$;
