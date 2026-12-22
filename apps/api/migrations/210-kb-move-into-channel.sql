-- A document moved into a channel's folder follows the channel's own rules, as a share to the company does
-- (br_kb_can_share_to, 158): nothing goes in while the channel is archived, and nothing above the channel's own level.
-- Any other space answers true here; br_kb_can_add and the space's ceiling still apply to every space.
-- A channel folder without its channel (a space waiting for its setting) takes nothing.
CREATE FUNCTION br_kb_channel_takes(p_tenant text, p_space text, p_level text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce((SELECT sp.kind <> 'channel'
        OR (c.id IS NOT NULL AND NOT c.archived AND br_kb_level_rank(p_level) <= br_kb_level_rank(c.data_level))
      FROM kb_spaces sp
      LEFT JOIN channels c ON c.tenant_id = sp.tenant_id AND c.id = sp.channel_id
      WHERE sp.tenant_id = p_tenant AND sp.id = p_space AND p_tenant = br_tenant()), false) $$;
REVOKE ALL ON FUNCTION br_kb_channel_takes(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION br_kb_channel_takes(text, text, text) TO brain_ripple_app;

-- The database says the same to the person's role whatever the API does. Only a change of space is checked: a rename
-- keeps its space, and the level of a document already there is the sync's (098 br_kb_docs_organize_guard).
CREATE FUNCTION br_kb_docs_move_channel_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NEW.space_id IS DISTINCT FROM OLD.space_id
       AND NOT br_kb_channel_takes(NEW.tenant_id, NEW.space_id, NEW.data_level) THEN
      RAISE EXCEPTION 'kb_docs: a channel''s folder takes nothing while the channel is archived or above the channel''s level'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_kb_docs_move_channel_guard() FROM PUBLIC;
CREATE TRIGGER kb_docs_move_channel_guard BEFORE UPDATE ON kb_docs
  FOR EACH ROW WHEN (current_user = 'brain_ripple_app') EXECUTE FUNCTION br_kb_docs_move_channel_guard();
