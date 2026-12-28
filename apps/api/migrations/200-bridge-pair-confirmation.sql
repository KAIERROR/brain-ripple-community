-- Pairing a Brain Bridge: the person confirms who they are first, is told about every new pairing, and the token of a
-- Bridge has an end and is renewed.

-- ---- One pairing the person is asked to confirm in a browser ----------------------------------------
-- One row = one pairing: the API deletes it in the transaction that adds the Bridge. signed_in_at: the sign-in provider
-- just answered for this request and the account is its own person. confirmed_at: that person then pressed the button on
-- the page that names the device. Only the hash of the secret is kept; the secret stays with the window that asked.
CREATE TABLE bridge_pair_requests (
  id text NOT NULL CHECK (id ~ '^bpr_[A-Za-z0-9_-]{1,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  device_name text NOT NULL CHECK (length(device_name) BETWEEN 1 AND 60),
  desktop_key text CHECK (desktop_key ~ '^[A-Za-z0-9_-]{43}$'),
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  signed_in_at timestamptz,
  confirmed_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK (expires_at <= created_at + interval '20 minutes'),
  CHECK (confirmed_at IS NULL OR signed_in_at IS NOT NULL)
);
ALTER TABLE bridge_pair_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE bridge_pair_requests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON bridge_pair_requests FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON bridge_pair_requests TO brain_ripple_app;
GRANT UPDATE (signed_in_at, confirmed_at, expires_at) ON bridge_pair_requests TO brain_ripple_app;
CREATE POLICY bridge_pair_request_own ON bridge_pair_requests TO brain_ripple_app
  USING (tenant_id = br_tenant() AND user_id = br_user())
  WITH CHECK (tenant_id = br_tenant() AND user_id = br_user());

-- ---- The notice of a new pairing -------------------------------------------------------------------
-- NULL: the owner has not said 「知道了」 yet. The Bridges paired before this migration need no notice.
ALTER TABLE bridges ADD COLUMN pairing_seen_at timestamptz;
UPDATE bridges SET pairing_seen_at = now();
GRANT UPDATE (pairing_seen_at) ON bridges TO brain_ripple_app;

-- ---- The token of a Bridge ends, and is renewed before that ------------------------------------------
-- A token works for 30 days. The API gives a next one after 7 (orchestration-routes.ts), and the old one works until the
-- next one is used for the first time: a Bridge that never got the answer, or could not store it, goes on with the old one
-- and asks again. Every next token waits here, so none that a Mac stored stops working because another one was given.
-- A Bridge paired before this migration gets 30 days from now.
ALTER TABLE bridges ADD COLUMN token_issued_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE bridge_next_tokens (
  tenant_id text NOT NULL,
  bridge_id text NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bridge_id, token_hash),
  FOREIGN KEY (tenant_id, bridge_id) REFERENCES bridges (tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE bridge_next_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE bridge_next_tokens FORCE ROW LEVEL SECURITY;
REVOKE ALL ON bridge_next_tokens FROM PUBLIC;
GRANT SELECT, INSERT ON bridge_next_tokens TO brain_ripple_app;
-- The policy of bridges applies inside: only the owner's own Bridge is there.
CREATE POLICY bridge_next_token_own ON bridge_next_tokens TO brain_ripple_app
  USING (tenant_id = br_tenant() AND EXISTS (SELECT FROM bridges b
    WHERE b.tenant_id = bridge_next_tokens.tenant_id AND b.id = bridge_next_tokens.bridge_id AND b.owner_id = br_user()))
  WITH CHECK (tenant_id = br_tenant() AND EXISTS (SELECT FROM bridges b
    WHERE b.tenant_id = bridge_next_tokens.tenant_id AND b.id = bridge_next_tokens.bridge_id AND b.owner_id = br_user()
      AND b.revoked_at IS NULL));

-- Bridge authentication (008). The current token within its 30 days; else a waiting next token, which from this moment is
-- the current one. VOLATILE for that write. CREATE OR REPLACE keeps the owner of the function and who may run it.
CREATE OR REPLACE FUNCTION br_bridge_by_token(p_hash text) RETURNS TABLE (id text, tenant_id text, owner_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  #variable_conflict use_column
  DECLARE v_tenant text; v_bridge text; v_created timestamptz;
  BEGIN
    RETURN QUERY SELECT b.id, b.tenant_id, b.owner_id FROM bridges b
      WHERE b.token_hash = p_hash AND b.revoked_at IS NULL AND b.token_issued_at > now() - interval '30 days';
    IF FOUND THEN RETURN; END IF;
    SELECT n.tenant_id, n.bridge_id INTO v_tenant, v_bridge FROM bridge_next_tokens n WHERE n.token_hash = p_hash;
    IF NOT FOUND THEN RETURN; END IF;
    -- One request at a time from here; the row is read again under the lock.
    PERFORM 1 FROM bridges b WHERE b.tenant_id = v_tenant AND b.id = v_bridge AND b.revoked_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT n.created_at INTO v_created FROM bridge_next_tokens n
      WHERE n.token_hash = p_hash AND n.created_at > now() - interval '30 days';
    IF FOUND THEN
      UPDATE bridges b SET token_hash = p_hash, token_issued_at = v_created
        WHERE b.tenant_id = v_tenant AND b.id = v_bridge;
      DELETE FROM bridge_next_tokens n WHERE n.tenant_id = v_tenant AND n.bridge_id = v_bridge;
    END IF;
    -- Also for the request that waited while another one with the same token made it the current one.
    RETURN QUERY SELECT b.id, b.tenant_id, b.owner_id FROM bridges b
      WHERE b.token_hash = p_hash AND b.revoked_at IS NULL AND b.token_issued_at > now() - interval '30 days';
  END $$;

-- 044, also for a next token that was not used before the person left.
CREATE OR REPLACE FUNCTION br_bridge_left_member(p_hash text) RETURNS TABLE (tenant_id text, owner_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT b.tenant_id, b.owner_id FROM bridges b
    WHERE (b.token_hash = p_hash OR EXISTS (SELECT FROM bridge_next_tokens n
        WHERE n.tenant_id = b.tenant_id AND n.bridge_id = b.id AND n.token_hash = p_hash))
      AND b.revoked_at IS NOT NULL
      AND NOT EXISTS (SELECT FROM "member" m WHERE m."organizationId" = b.tenant_id AND m."userId" = b.owner_id) $$;
