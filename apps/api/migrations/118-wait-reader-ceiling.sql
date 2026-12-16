CREATE OR REPLACE FUNCTION br_reads_work_item(p_tenant text, p_item text, p_via_waits boolean) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT p_tenant = br_tenant() AND EXISTS (SELECT FROM work_items w WHERE w.tenant_id = p_tenant AND w.id = p_item
    AND (br_reads_level(w.data_level) OR w.owner_id = br_user() OR w.created_by = br_user())) $$;
