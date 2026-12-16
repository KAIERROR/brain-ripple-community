REVOKE ALL ON tenants, goals, spaces, work_items, waits, decisions, sources, run_records, events,
  channels, channel_members, messages, message_edits, message_mentions, agents, agent_cards FROM brain_ripple_knowledge;
DROP POLICY knowledge_read ON tenants;
DROP POLICY knowledge_read ON events;
DROP POLICY knowledge_read ON channels;
DROP POLICY knowledge_read ON channel_members;
DROP POLICY knowledge_read ON messages;
DROP POLICY knowledge_read ON message_edits;
DROP POLICY knowledge_read ON message_mentions;
DROP POLICY knowledge_read ON agents;
ALTER POLICY work_graph_read ON goals TO brain_ripple_app;
ALTER POLICY work_graph_read ON spaces TO brain_ripple_app;
ALTER POLICY work_graph_read ON work_items TO brain_ripple_app;
ALTER POLICY work_graph_read ON waits TO brain_ripple_app;
ALTER POLICY work_graph_read ON decisions TO brain_ripple_app;
ALTER POLICY work_graph_read ON sources TO brain_ripple_app;
ALTER POLICY work_graph_read ON run_records TO brain_ripple_app;
REVOKE EXECUTE ON FUNCTION br_read_rank(), br_reads_level(text), br_data_level_rank(text),
  br_reads_work_item(text, text, boolean), br_reads_space(text, text) FROM brain_ripple_knowledge;
