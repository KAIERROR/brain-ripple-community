ALTER TABLE task_events DROP CONSTRAINT task_events_type_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_type_check CHECK (type IN (
  'text', 'step', 'usage', 'action_request', 'handoff_request', 'engine_changed', 'text_delta', 'level_raise_request',
  'decision_request', 'agent_message', 'takeover_request', 'payment_request',
  'dispatch_request', 'dispatch_accept', 'dispatch_return', 'dispatch_transfer', 'dispatch_submit', 'dispatch_redispatch',
  'dispatch_review', 'dispatch_rollup_note', 'dispatch_update'));

ALTER TABLE dispatch_card_events ADD COLUMN from_local boolean NOT NULL DEFAULT false;

CREATE FUNCTION br_dispatch_confirm_owner() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ BEGIN
    UPDATE public.work_items
      SET owner_id = CASE NEW.assignee_kind WHEN 'user' THEN NEW.assignee_id
          ELSE (SELECT a.owner_id FROM public.agents a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.assignee_id) END
      WHERE (tenant_id, id) = (NEW.tenant_id, NEW.work_item_id) AND owner_id = NEW.origin_user_id;
    RETURN NULL;
  END $$;
REVOKE ALL ON FUNCTION br_dispatch_confirm_owner() FROM PUBLIC;
CREATE TRIGGER dispatch_cards_confirm_owner AFTER UPDATE OF status ON dispatch_cards
  FOR EACH ROW WHEN (OLD.status = 'needs_confirm' AND NEW.status = 'pending')
  EXECUTE FUNCTION br_dispatch_confirm_owner();
