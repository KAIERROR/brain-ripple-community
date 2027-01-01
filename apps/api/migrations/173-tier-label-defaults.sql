-- The default tier names changed. Saving one name used to store all four, so a workspace that kept a default has it
-- stored as if it were its own choice. Such a name is removed and follows the default again; any other name stays.
-- Where the workspace gave another tier what is now this tier's default, the name it has been reading is stored instead,
-- so no two tiers start to read the same.
-- Display only: the tiers and what each may do are unchanged.
WITH names (tier, was, now) AS (VALUES ('core', '核心圈', '管理員'), ('inner', '內圈', '主管'),
  ('outer', '外圈', '同事'), ('guest', '更外圈', '外部人員'))
UPDATE tenant_settings s SET tier_labels = (
  SELECT COALESCE(jsonb_object_agg(n.tier, COALESCE(s.tier_labels->>n.tier, n.was)), '{}'::jsonb) FROM names n
    WHERE COALESCE(s.tier_labels->>n.tier, n.was) <> n.was
      OR EXISTS (SELECT FROM names o WHERE o.tier <> n.tier AND s.tier_labels->>o.tier = n.now))
  WHERE tier_labels <> '{}'::jsonb;

