-- Agent names and titles: the rule of the contracts (readableText and agentNameReserved), also in the database.
--
-- Postgres has no \p{Cf}, so the code points are listed. agents.integration.ts compares every code point with the
-- contracts, so a newer Unicode version in Node shows there. The bodies are parsed now (RETURN), so no caller's
-- search_path changes what they mean, and they read no table: every role that writes agents may run them.

-- Without control and format characters (Cc, Cf) and U+2028 and U+2029, which end a line. U+200D stays: emoji are
-- joined with it.
CREATE FUNCTION br_text_without_controls(p_text text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN pg_catalog.regexp_replace(p_text, '[\u0001-\u001F\u007F-\u009F\u00AD\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u180E\u200B-\u200C\u200E-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB\U000110BD\U000110CD\U00013430-\U0001343F\U0001BCA0-\U0001BCA3\U0001D173-\U0001D17A\U000E0001\U000E0020-\U000E007F]', '', 'g');

-- Without what leaves nothing to see: Default_Ignorable_Code_Point, the spaces that JavaScript trims, and what shows as
-- one: U+2800, U+13441, U+13442, U+16FE4, U+1D159.
CREATE FUNCTION br_text_without_blanks(p_text text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN pg_catalog.regexp_replace(p_text, '[\u0009-\u000D\u0020\u00A0\u00AD\u034F\u061C\u115F-\u1160\u1680\u17B4-\u17B5\u180B-\u180F\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFF8\U00013441-\U00013442\U00016FE4\U0001BCA0-\U0001BCA3\U0001D159\U0001D173-\U0001D17A\U000E0000-\U000E0FFF]', '', 'g');

CREATE FUNCTION br_text_readable(p_text text) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN br_text_without_controls(p_text) = p_text AND br_text_without_blanks(p_text) <> '';

-- What of a name counts when it is compared with the reserved ones. COLLATE "C": the same answer in every database;
-- the reserved names have no letters other than A to Z that have a lower case.
CREATE FUNCTION br_agent_name_key(p_name text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN br_text_without_blanks(pg_catalog.lower(normalize(br_text_without_blanks(p_name), NFKC) COLLATE "C"));

CREATE FUNCTION br_agent_name_reserved(p_name text) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN br_agent_name_key(p_name) IN ('我的幕僚', '幕僚agent', '幕僚');

-- Once: rows from before the rule. Only rows that break it change; the server log says how many, never which text.
DO $$
DECLARE
  edge constant text := '[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028-\u2029\u202F\u205F\u3000\uFEFF]+';
  names integer;
  titles integer;
  reserved integer;
BEGIN
  UPDATE agents a SET name = CASE
      WHEN NOT br_text_readable(c.cleaned) OR lower(c.cleaned) = 'agent' THEN '未命名 Agent' ELSE c.cleaned END
    FROM (SELECT o.id, o.tenant_id, regexp_replace(br_text_without_controls(o.name), '^' || edge || '|' || edge || '$', '', 'g') AS cleaned
      FROM agents o WHERE NOT br_text_readable(o.name)) c
    WHERE a.tenant_id = c.tenant_id AND a.id = c.id;
  GET DIAGNOSTICS names = ROW_COUNT;

  UPDATE agents a SET title = CASE WHEN br_text_readable(c.cleaned) THEN c.cleaned END
    FROM (SELECT o.id, o.tenant_id, regexp_replace(br_text_without_controls(o.title), '^' || edge || '|' || edge || '$', '', 'g') AS cleaned
      FROM agents o WHERE NOT br_text_readable(o.title)) c
    WHERE a.tenant_id = c.tenant_id AND a.id = c.id;
  GET DIAGNOSTICS titles = ROW_COUNT;

  UPDATE agents SET name = '未命名 Agent' WHERE kind <> 'staff' AND br_agent_name_reserved(name);
  GET DIAGNOSTICS reserved = ROW_COUNT;

  RAISE LOG 'agent text: % names and % titles cleaned, % reserved names replaced', names, titles, reserved;
END
$$;

ALTER TABLE agents ADD CONSTRAINT agents_name_visible CHECK (br_text_readable(name));
ALTER TABLE agents ADD CONSTRAINT agents_title_visible CHECK (br_text_readable(title));
ALTER TABLE agents ADD CONSTRAINT agents_name_reserved CHECK (kind = 'staff' OR NOT br_agent_name_reserved(name));

