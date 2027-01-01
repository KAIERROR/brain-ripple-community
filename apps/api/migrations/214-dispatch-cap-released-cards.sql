-- An automatic dispatch card that was never released takes no slot of the caps when it is cancelled or stopped. One sent
-- without waiting for its asker keeps its slot, however it ends. The caps themselves stay as they are.
-- The card's own records say which it was. In the transaction that makes the card, the server writes 'created' for one
-- sent at that moment and 'needs_confirm' for one that waits for its asker. A record's type never changes and no record is
-- removed. An automatic card that is stopped counts unless it has a 'needs_confirm' record and no 'created' one.
-- br_dispatch_card_guard keeps the rest: a waiting card goes only to pending, by its asker and no longer automatic (such a
-- card is not counted, as before), or to stopped, which is final. auto changes nowhere else.
-- The first part of the function has the new condition. Work sent on to another Agent and the caps are counted as before.
-- CREATE OR REPLACE keeps the function's owner and who may run it.
CREATE OR REPLACE FUNCTION br_dispatch_cap_hit(p_tenant text, p_origin text, p_assignee_kind text, p_assignee_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ WITH given AS (
          SELECT c.handler_ids[1] AS assignee, c.created_at
          FROM dispatch_cards c
          WHERE c.tenant_id = p_tenant AND c.origin_user_id = p_origin AND c.auto AND c.status <> 'needs_confirm'
            AND NOT (
              c.status = 'stopped'
              AND EXISTS (SELECT FROM dispatch_card_events e
                WHERE e.tenant_id = c.tenant_id
                  AND e.card_id = c.id
                  AND e.type = 'needs_confirm')
              AND NOT EXISTS (SELECT FROM dispatch_card_events e
                WHERE e.tenant_id = c.tenant_id
                  AND e.card_id = c.id
                  AND e.type = 'created')
            )
          UNION ALL
          SELECT 'agent:' || t.agent_id, min(t.created_at)
          FROM agent_tasks t JOIN dispatch_cards c ON c.tenant_id = t.tenant_id AND c.id = t.dispatch_card_id
          WHERE t.tenant_id = p_tenant AND t.origin_user_id = p_origin AND c.auto AND 'agent:' || t.agent_id <> c.handler_ids[1]
          GROUP BY c.id, t.agent_id),
        sent AS (
          SELECT given.assignee, (given.created_at AT TIME ZONE 'Asia/Taipei') AS at FROM given
          WHERE given.created_at >= (date_trunc('day', clock_timestamp() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei'))
        SELECT CASE
          WHEN p_tenant IS DISTINCT FROM br_tenant() OR p_origin IS DISTINCT FROM br_user() THEN 'denied'
          WHEN (SELECT count(*) FROM sent) >= 10 THEN 'day'
          WHEN (SELECT count(*) FROM sent WHERE at >= date_trunc('hour', clock_timestamp() AT TIME ZONE 'Asia/Taipei')) >= 3 THEN 'hour'
          WHEN (SELECT count(*) FROM sent WHERE assignee = p_assignee_kind || ':' || p_assignee_id) >= 3 THEN 'assignee'
          END $$;

