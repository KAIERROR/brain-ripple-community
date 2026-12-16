CREATE TABLE message_promotions (
  id text NOT NULL CHECK (id ~ '^prm_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  source_kind text NOT NULL CHECK (source_kind IN ('channel', 'dm')),
  channel_id text,
  dm_id text,
  message_ids text[] NOT NULL CHECK (cardinality(message_ids) BETWEEN 1 AND 20 AND array_position(message_ids, NULL) IS NULL),
  target_kind text NOT NULL CHECK (target_kind IN ('work_item', 'decision')),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 2000),
  space_id text,
  requested_by text NOT NULL,
  counterpart_id text,
  status text NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'withdrawn', 'expired')),
  expires_at timestamptz,
  decided_at timestamptz,
  result_object_id text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels(tenant_id, id),
  FOREIGN KEY (tenant_id, dm_id) REFERENCES dm_conversations(tenant_id, id),
  CHECK ((source_kind = 'channel') = (channel_id IS NOT NULL AND dm_id IS NULL)),
  CHECK ((source_kind = 'dm') = (dm_id IS NOT NULL AND channel_id IS NULL)),
  -- A channel promotion never waits for anyone.
  CHECK (source_kind = 'dm' OR (status = 'accepted' AND counterpart_id IS NULL AND expires_at IS NULL)),
  CHECK (source_kind = 'channel' OR (counterpart_id IS NOT NULL AND counterpart_id <> requested_by AND expires_at IS NOT NULL)),
  CHECK (source_kind = 'channel' OR target_kind = 'work_item'),
  CHECK ((status = 'accepted') = (result_object_id IS NOT NULL)),
  CHECK (result_object_id IS NULL OR result_object_id ~ '^(wi|dec)_[A-Za-z0-9_-]{1,64}$')
);
CREATE INDEX message_promotions_to_me ON message_promotions (tenant_id, counterpart_id, status);
CREATE INDEX message_promotions_by_me ON message_promotions (tenant_id, requested_by, status);
CREATE UNIQUE INDEX message_promotions_result ON message_promotions (tenant_id, result_object_id)
  WHERE result_object_id IS NOT NULL;

-- Stamps and the one-way status. For the app (not the table owner, not a superuser):
--   INSERT: requested_by is the signed-in user, created_at the server clock, a DM request expires 7 days later, and
--           decided_at is set only when the row starts decided (a channel promotion).
--   UPDATE: only a pending row changes, only to one of the four end states (past expires_at, a signed-in person only
--           to expired), and decided_at is the server clock.
-- The owner (migrations, fixtures) keeps what it writes, like 075. For everyone: on INSERT the message ids are of the
-- source's kind (msg_ for a channel, dmm_ for a DM) and none is named twice (a CHECK cannot hold a subquery); a row
-- that is no longer pending never changes again.
CREATE FUNCTION br_message_promotion_stamp() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'INSERT' AND (
        EXISTS (SELECT FROM unnest(NEW.message_ids) m WHERE m !~ CASE NEW.source_kind WHEN 'dm' THEN '^dmm_[A-Za-z0-9_-]{1,64}$'
          ELSE '^msg_[A-Za-z0-9_-]{1,64}$' END)
        OR (SELECT count(DISTINCT m) FROM unnest(NEW.message_ids) m) <> cardinality(NEW.message_ids)) THEN
      RAISE EXCEPTION 'message promotion % names a message twice or of another source', NEW.id USING ERRCODE = 'check_violation';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status <> 'pending' THEN
      RAISE EXCEPTION 'message promotion % is already %', OLD.id, OLD.status USING ERRCODE = 'check_violation';
    END IF;
    IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)
        OR coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
      NEW.requested_by := public.br_user();
      NEW.created_at := clock_timestamp();
      NEW.expires_at := CASE WHEN NEW.source_kind = 'dm' THEN NEW.created_at + interval '7 days' END;
      NEW.decided_at := CASE WHEN NEW.status = 'pending' THEN NULL ELSE NEW.created_at END;
      RETURN NEW;
    END IF;
    IF NEW.status = 'pending' THEN
      RAISE EXCEPTION 'message promotion % can only move on from pending', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status <> 'expired' AND public.br_user() IS NOT NULL AND OLD.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'message promotion % expired at %', OLD.id, OLD.expires_at USING ERRCODE = 'check_violation';
    END IF;
    NEW.decided_at := clock_timestamp();
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_message_promotion_stamp() FROM PUBLIC;
CREATE TRIGGER message_promotions_stamp BEFORE INSERT OR UPDATE ON message_promotions
  FOR EACH ROW EXECUTE FUNCTION br_message_promotion_stamp();

ALTER TABLE message_promotions ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_promotions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON message_promotions FROM PUBLIC;

CREATE POLICY promotion_read ON message_promotions FOR SELECT TO brain_ripple_app
-- (No CASE here: Postgres prints "AND" and a line break before CASE, and rls-catalog reads the company term by its spaces.)
  USING (tenant_id = br_tenant() AND (
    (source_kind = 'dm' AND ((br_user() IS NOT NULL AND br_user() IN (requested_by, counterpart_id))
      OR (br_user() IS NULL AND status IN ('pending', 'expired') AND expires_at <= clock_timestamp())))
    OR (source_kind = 'channel' AND br_can_read_channel(tenant_id, channel_id))));
-- Insert: only as yourself. A channel promotion is made decided, by a reader of the channel. A DM request starts
-- pending, from one person of the DM to the other one (dm_conversations is read with the caller's rights: 004's
-- dm_read policy shows a DM to its two people only).
CREATE POLICY promotion_insert ON message_promotions FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND br_user() IS NOT NULL AND requested_by = br_user() AND CASE source_kind
    WHEN 'dm' THEN status = 'pending' AND br_is_dm_member(tenant_id, dm_id) AND EXISTS (SELECT FROM dm_conversations d
      WHERE d.tenant_id = message_promotions.tenant_id AND d.id = message_promotions.dm_id
        AND counterpart_id IN (d.user_a, d.user_b) AND requested_by IN (d.user_a, d.user_b))
    ELSE status = 'accepted' AND br_can_read_channel(tenant_id, channel_id) END);
-- Decide a pending DM request: the other person accepts or declines, the asker withdraws, either of them (or the daily
-- sweep, once the 7 days are over) marks it expired. The trigger keeps a decided row as it is.
CREATE POLICY promotion_decide ON message_promotions FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND source_kind = 'dm' AND status = 'pending' AND (br_user() IN (requested_by, counterpart_id)
    OR (br_user() IS NULL AND expires_at <= clock_timestamp())))
  WITH CHECK (tenant_id = br_tenant() AND source_kind = 'dm' AND (
    (br_user() = counterpart_id AND status IN ('accepted', 'declined'))
    OR (br_user() = requested_by AND status = 'withdrawn')
    OR (br_user() IN (requested_by, counterpart_id) AND status = 'expired')
    OR (br_user() IS NULL AND status = 'expired' AND expires_at <= clock_timestamp())));

-- No DELETE. requested_by, created_at, expires_at and decided_at are the trigger's (so not granted for INSERT either);
-- UPDATE is the status and the object the acceptance made. The knowledge role gets nothing.
GRANT SELECT ON message_promotions TO brain_ripple_app;
GRANT INSERT (id, tenant_id, source_kind, channel_id, dm_id, message_ids, target_kind, title, note, space_id,
  counterpart_id, status, result_object_id) ON message_promotions TO brain_ripple_app;
GRANT UPDATE (status, result_object_id) ON message_promotions TO brain_ripple_app;

CREATE FUNCTION br_promotion_sweep_tenants() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT DISTINCT p.tenant_id FROM message_promotions p
    WHERE p.source_kind = 'dm' AND p.status = 'pending' AND p.expires_at <= clock_timestamp() $$;
REVOKE ALL ON FUNCTION br_promotion_sweep_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_promotion_sweep_tenants() TO brain_ripple_sync;
