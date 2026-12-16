
-- The two new Bridge events are kept in the task's event log like action_request (masked payload).
-- 'agent_message' is from 119 (119-agent-messages.sql rebuilds this same CHECK). The file that runs last decides the
-- list: on a new database that is this one, but where this file was applied first it is 119. So each of the two must
-- list the other's types: 119 without 'takeover_request' and 'payment_request' would drop them again.
ALTER TABLE task_events DROP CONSTRAINT task_events_type_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_type_check CHECK (type IN (
  'text', 'step', 'usage', 'action_request', 'handoff_request', 'engine_changed', 'text_delta', 'level_raise_request',
  'decision_request', 'agent_message', 'takeover_request', 'payment_request'));

CREATE FUNCTION br_approval_expiry() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF NEW.action = 'payment.checkout' THEN
      IF TG_OP = 'INSERT' THEN
        NEW.expires_at := clock_timestamp() + interval '10 minutes';
      ELSIF OLD.status = 'pending' AND NEW.status = 'approved' THEN
        NEW.expires_at := clock_timestamp() + interval '10 minutes';
      ELSE
        NEW.expires_at := OLD.expires_at;
      END IF;
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_approval_expiry() FROM PUBLIC;
CREATE TRIGGER approvals_expiry BEFORE INSERT OR UPDATE ON approvals
  FOR EACH ROW EXECUTE FUNCTION br_approval_expiry();

-- ---- What a payment approval is bound to ----------------------------------------------------------------------------
-- The fields POST /api/bridge/payments/verify compares, written once with the card and never changed (no UPDATE or
-- DELETE grant). The card's match_hmac binds the same fields through paymentDetail; this row lets verify compare the
-- page's origin, frame and total without the Agent's text. Amounts in the currency's minor unit.
CREATE TABLE payment_bindings (
  tenant_id text NOT NULL REFERENCES tenants(id),
  approval_id text NOT NULL,
  task_id text NOT NULL,
  origin_user_id text NOT NULL,
  merchant_origin text NOT NULL CHECK (length(merchant_origin) <= 300 AND merchant_origin ~ '^https://[a-z0-9.-]+(:[0-9]{1,5})?$'),
  payment_origins text[] NOT NULL CHECK (cardinality(payment_origins) <= 5),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  total bigint NOT NULL CHECK (total >= 0 AND total <= 100000000000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, approval_id),
  FOREIGN KEY (tenant_id, approval_id) REFERENCES approvals (tenant_id, id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks (tenant_id, id)
);
ALTER TABLE payment_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_bindings FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON payment_bindings TO brain_ripple_app;
CREATE POLICY payment_binding_read ON payment_bindings FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND origin_user_id = br_user());
-- Only next to a pending payment.checkout card of the same person and task, made in the same transaction.
CREATE POLICY payment_binding_create ON payment_bindings FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user() AND EXISTS (SELECT FROM approvals a
    WHERE a.tenant_id = payment_bindings.tenant_id AND a.id = payment_bindings.approval_id
      AND a.task_id = payment_bindings.task_id AND a.origin_user_id = br_user()
      AND a.action = 'payment.checkout' AND a.status = 'pending'));

CREATE TABLE takeovers (
  id text NOT NULL CHECK (id ~ '^tko_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  task_id text NOT NULL,
  agent_id text NOT NULL,
  origin_user_id text NOT NULL,
  requested_by_bridge text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('sign_in', 'verification_code', 'passkey', 'captcha', 'card_security_code', 'other')),
  site_origin text NOT NULL CHECK (length(site_origin) <= 300 AND site_origin ~ '^https://[a-z0-9.-]+(:[0-9]{1,5})?$'),
  note text NOT NULL CHECK (length(note) <= 500),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'done', 'cancelled', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolved_by text,
  reopened_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES agent_tasks (tenant_id, id),
  CHECK ((state = 'waiting') = (resolved_at IS NULL)),
  CHECK (reopened_at IS NULL OR state = 'expired')
);
CREATE UNIQUE INDEX takeovers_one_waiting ON takeovers (tenant_id, task_id) WHERE state = 'waiting';
CREATE INDEX takeovers_asker ON takeovers (tenant_id, origin_user_id, created_at DESC);
ALTER TABLE takeovers ENABLE ROW LEVEL SECURITY;
ALTER TABLE takeovers FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON takeovers TO brain_ripple_app;
GRANT UPDATE (state, reopened_at) ON takeovers TO brain_ripple_app;
CREATE POLICY takeover_read ON takeovers FOR SELECT TO brain_ripple_app
  USING (tenant_id = br_tenant() AND origin_user_id = br_user());
CREATE POLICY takeover_create ON takeovers FOR INSERT TO brain_ripple_app
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user() AND EXISTS (SELECT FROM agent_tasks t
    WHERE t.tenant_id = takeovers.tenant_id AND t.id = takeovers.task_id AND t.origin_user_id = br_user()
      AND t.agent_id = takeovers.agent_id));
CREATE POLICY takeover_update ON takeovers FOR UPDATE TO brain_ripple_app
  USING (tenant_id = br_tenant() AND origin_user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND origin_user_id = br_user());

-- The times and who answered are the database's. A card starts waiting with 15 minutes (the API's values are
-- overwritten); it moves once: done or cancelled before it expires, expired only after; reopened only once, after it
-- expired. Not SECURITY DEFINER.
CREATE FUNCTION br_takeover_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.state := 'waiting';
      NEW.created_at := clock_timestamp();
      NEW.expires_at := NEW.created_at + interval '15 minutes';
      NEW.resolved_at := NULL;
      NEW.resolved_by := NULL;
      NEW.reopened_at := NULL;
      RETURN NEW;
    END IF;
    IF NEW.reopened_at IS DISTINCT FROM OLD.reopened_at THEN
      IF OLD.reopened_at IS NOT NULL OR OLD.state <> 'expired' OR NEW.state <> OLD.state THEN
        RAISE EXCEPTION 'takeover reopened once, after it expired' USING ERRCODE = '23514';
      END IF;
      NEW.reopened_at := clock_timestamp();
      RETURN NEW;
    END IF;
    IF NEW.state = OLD.state THEN
      RETURN NEW;
    END IF;
    IF OLD.state <> 'waiting'
      OR (NEW.state = 'done' AND clock_timestamp() >= OLD.expires_at)
      OR (NEW.state = 'cancelled' AND clock_timestamp() >= OLD.expires_at AND NOT EXISTS (SELECT FROM agent_tasks t
        WHERE t.tenant_id = OLD.tenant_id AND t.id = OLD.task_id
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')))
      OR (NEW.state = 'expired' AND clock_timestamp() < OLD.expires_at) THEN
      RAISE EXCEPTION 'takeover answered once, before it expires' USING ERRCODE = '23514';
    END IF;
    NEW.resolved_at := clock_timestamp();
    NEW.resolved_by := CASE WHEN NEW.state = 'expired' THEN NULL ELSE br_user() END;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_takeover_guard() FROM PUBLIC;
CREATE TRIGGER takeovers_guard BEFORE INSERT OR UPDATE ON takeovers
  FOR EACH ROW EXECUTE FUNCTION br_takeover_guard();

CREATE FUNCTION br_stop_takeovers(p_task_ids text[], p_tenant_scope boolean)
RETURNS TABLE (takeover_id text, task_id text, origin_user_id text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    WITH ended AS (
      SELECT k.id FROM takeovers k
      WHERE k.tenant_id = br_tenant() AND k.state = 'waiting' AND EXISTS (
        SELECT FROM agent_tasks t WHERE t.tenant_id = k.tenant_id AND t.id = k.task_id
          AND t.status IN ('blocked_policy', 'succeeded', 'failed', 'cancelled', 'stopped')
          AND ((p_tenant_scope AND br_is_admin()) OR
            (NOT p_tenant_scope AND k.task_id = ANY(p_task_ids)
              AND (t.origin_user_id = br_user() OR br_owns_agent(t.tenant_id, t.agent_id))))
      )
      ORDER BY k.id
      FOR UPDATE OF k
    )
    UPDATE takeovers k SET state = 'cancelled'
      FROM ended WHERE k.tenant_id = br_tenant() AND k.id = ended.id
      RETURNING k.id, k.task_id, k.origin_user_id
  $$;
REVOKE ALL ON FUNCTION br_stop_takeovers(text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_stop_takeovers(text[], boolean) TO brain_ripple_app;
