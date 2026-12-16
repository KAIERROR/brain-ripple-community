ALTER TABLE tenant_settings ADD COLUMN admin_user_id text REFERENCES "user"(id) ON DELETE SET NULL;
