-- The default tier names changed. Saving one name used to store all four, so a workspace that kept a default has it
-- stored as if it were its own choice. Such a name is removed and follows the default again; any other name stays.
-- Display only: the tiers and what each may do are unchanged.
UPDATE tenant_settings SET tier_labels = (
  SELECT COALESCE(jsonb_object_agg(l.key, l.value), '{}'::jsonb) FROM jsonb_each(tier_labels) l
    WHERE (l.key, l.value) NOT IN (('core', '"核心圈"'::jsonb), ('inner', '"內圈"'::jsonb),
      ('outer', '"外圈"'::jsonb), ('guest', '"更外圈"'::jsonb)))
  WHERE tier_labels <> '{}'::jsonb;
