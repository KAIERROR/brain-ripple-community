SELECT 'CREATE ROLE brain_ripple_sync NOSUPERUSER NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'brain_ripple_sync')\gexec
ALTER ROLE brain_ripple_sync WITH LOGIN PASSWORD 'brain_ripple_sync';
SELECT 'CREATE ROLE brain_ripple_fixtures NOLOGIN NOSUPERUSER NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'brain_ripple_fixtures')\gexec
