CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE kb_chunks (
  tenant_id text NOT NULL,
  doc_id text NOT NULL,
  ord int NOT NULL CHECK (ord BETWEEN 0 AND 1999),
  text text NOT NULL CHECK (length(text) BETWEEN 1 AND 4000),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  model text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  embedding vector(384) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, doc_id, ord),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES kb_docs(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX kb_chunks_model ON kb_chunks (tenant_id, model);

ALTER TABLE kb_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_chunks FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON kb_chunks TO brain_ripple_knowledge;
-- Same shape as kb_docs: a person reads chunks of documents they may read; only the sync writer writes. The app role
-- gets nothing: vector search runs in the knowledge role (withKb), like full-text search.
CREATE POLICY kb_read ON kb_chunks FOR SELECT TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND (br_kb_writer() OR br_kb_can_read(tenant_id, doc_id)));
CREATE POLICY kb_write ON kb_chunks FOR ALL TO brain_ripple_knowledge
  USING (tenant_id = br_tenant() AND br_kb_writer()) WITH CHECK (tenant_id = br_tenant() AND br_kb_writer());
