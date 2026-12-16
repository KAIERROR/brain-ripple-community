ALTER TABLE agents
  ADD COLUMN reasoning_effort text CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  ADD COLUMN fallback_models jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(fallback_models) = 'array' AND jsonb_array_length(fallback_models) <= 2
      AND NOT jsonb_path_exists(fallback_models, 'strict $[*] ? (@.type() != "object" || @.engine.type() != "string"
        || @.model.type() != "string" || !(@.engine == "claude" || @.engine == "codex"))')
      AND NOT jsonb_path_exists(fallback_models, 'lax $[*] ? (!exists(@.engine) || !exists(@.model))'));
GRANT UPDATE (reasoning_effort, fallback_models) ON agents TO brain_ripple_app;
