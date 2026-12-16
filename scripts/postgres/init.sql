-- These credentials belong to the local development and CI database only.
CREATE ROLE brain_ripple_app LOGIN PASSWORD 'brain_ripple_app' NOSUPERUSER NOBYPASSRLS;
-- Read-only role for later knowledge, capability and router services. It has no grants on dm_* tables.
CREATE ROLE brain_ripple_knowledge NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE brain_ripple_sync LOGIN PASSWORD 'brain_ripple_sync' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE brain_ripple_fixtures NOLOGIN NOSUPERUSER NOBYPASSRLS;
