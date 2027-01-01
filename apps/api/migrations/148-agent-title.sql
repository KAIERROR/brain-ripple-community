ALTER TABLE agents ADD COLUMN title text CONSTRAINT agents_title_check
  CHECK (char_length(title) BETWEEN 1 AND 40 AND title = btrim(title) AND title !~ '[][\r\n]');

-- Once: an Agent made from a built-in template showed the template's name there, so it keeps it (packages/agent-templates).
UPDATE agents a SET title = t.name
FROM (VALUES
  ('agency-product-sprint-prioritizer', '產品經理'),
  ('agency-engineering-code-reviewer', '程式審查員'),
  ('agency-marketing-content-creator', '內容與社群行銷')
) AS t (id, name)
WHERE a.template_id = t.id AND a.kind <> 'staff';

GRANT UPDATE (title) ON agents TO brain_ripple_app;

