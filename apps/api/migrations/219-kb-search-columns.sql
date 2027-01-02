-- The two search columns of a document, search_text and grams, are ordinary columns that a trigger fills in. They are
-- worked out again when the title or the text changes, and keep what they have when anything else does. The documents
-- that are there keep what the database worked out for them.
--
-- The first change takes the whole table until this is committed, so the limit on the wait for it comes before
-- everything else: when somebody has the table for longer, nothing of this is done.
SET LOCAL lock_timeout = '5s';

ALTER TABLE kb_docs ALTER COLUMN search_text DROP EXPRESSION, ALTER COLUMN grams DROP EXPRESSION;

-- Nobody sets the two columns themselves: what a statement writes there is replaced. UPDATE OF goes by the columns a
-- statement names, so a trigger that runs before this one must not change the title or the text on its own. This one
-- comes last by its name.
CREATE FUNCTION br_kb_docs_search_columns() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    IF TG_OP = 'INSERT' OR NEW.title IS DISTINCT FROM OLD.title OR NEW.body IS DISTINCT FROM OLD.body THEN
      NEW.search_text := lower(NEW.title || E'\n' || NEW.body);
      NEW.grams := br_kb_bigrams(NEW.title || E'\n' || NEW.body);
    ELSE
      NEW.search_text := OLD.search_text;
      NEW.grams := OLD.grams;
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION br_kb_docs_search_columns() FROM PUBLIC;
CREATE TRIGGER kb_docs_search_insert BEFORE INSERT ON kb_docs
  FOR EACH ROW EXECUTE FUNCTION br_kb_docs_search_columns();
CREATE TRIGGER kb_docs_search_update BEFORE UPDATE OF title, body, search_text, grams ON kb_docs
  FOR EACH ROW EXECUTE FUNCTION br_kb_docs_search_columns();

-- No search uses it.
DROP INDEX kb_docs_grams;

-- The migrations after this one are in the same transaction and have no limit of this one.
SET LOCAL lock_timeout TO DEFAULT;
