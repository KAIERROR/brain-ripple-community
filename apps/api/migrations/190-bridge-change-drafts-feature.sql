-- A Bridge may also say that it has the tools that prepare changes to people (contracts bridge.ts bridgeFeature). Still only
-- names the contract knows, and it grants nothing: the claim and every call are checked by the service.
ALTER TABLE bridges
  DROP CONSTRAINT bridges_features_check,
  ADD CONSTRAINT bridges_features_check
    CHECK (cardinality(features) <= 8 AND features <@ ARRAY['staff_plan_v1', 'change_drafts_v1']::text[]);
