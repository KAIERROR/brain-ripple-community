ALTER TABLE messages ADD COLUMN origin text CHECK (origin IN ('staff', 'direct'));
ALTER TABLE messages ADD CONSTRAINT messages_origin_summary_only CHECK (origin IS NULL OR kind = 'agent_summary');
