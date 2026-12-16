
-- pg-boss (MIT) keeps its queue, job and schedule tables in its own schema. The app role owns only this schema,
-- so pg-boss can install and upgrade itself at startup without any rights on public. Job data carries ids only.
-- SECURITY DEFINER functions pin search_path to pg_catalog, public, pg_temp, so nothing here can shadow them.
CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION brain_ripple_app;
REVOKE ALL ON SCHEMA pgboss FROM PUBLIC;
