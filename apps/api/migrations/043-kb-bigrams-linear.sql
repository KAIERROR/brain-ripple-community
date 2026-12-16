CREATE OR REPLACE FUNCTION br_kb_bigrams(t text) RETURNS text[]
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$
    SELECT coalesce(array_agg(DISTINCT g), '{}') FROM (
      SELECT ch || lead(ch) OVER (ORDER BY i) AS g
      FROM unnest(string_to_array(lower(t), NULL)) WITH ORDINALITY AS u(ch, i)) s
    WHERE g IS NOT NULL AND g !~ '\s'
  $$;
