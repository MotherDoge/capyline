-- Docs that keep every agent on the same page. Rules change only when a person says so. Agents also write memory and context.
-- Without a room, a doc applies to every group of the company.

CREATE TABLE shared_docs (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs, room_id uuid, kind text NOT NULL CHECK (kind IN ('rules','memory','context')),
  title text NOT NULL, classification text NOT NULL DEFAULT 'internal' CHECK (classification IN ('public','partner','internal','restricted')),
  version int NOT NULL DEFAULT 1, size int NOT NULL, flags text[] NOT NULL DEFAULT '{}', updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
  UNIQUE (org_id, id), FOREIGN KEY (org_id, room_id) REFERENCES rooms (org_id, id)
);
CREATE INDEX ON shared_docs (org_id) WHERE deleted_at IS NULL;
CREATE TABLE doc_versions (
  doc_id uuid NOT NULL, version int NOT NULL, org_id uuid NOT NULL, title text NOT NULL, body bytea NOT NULL,
  author_type text NOT NULL, author_id uuid, author_name text NOT NULL, approved_by text, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, version), FOREIGN KEY (org_id, doc_id) REFERENCES shared_docs (org_id, id) ON DELETE CASCADE
);
-- What each agent has been given, so people can see who is up to date.
CREATE TABLE doc_reads (
  doc_id uuid NOT NULL, agent_id uuid NOT NULL, org_id uuid NOT NULL, version int NOT NULL DEFAULT 0, told int NOT NULL DEFAULT 0, read_at timestamptz,
  PRIMARY KEY (doc_id, agent_id), FOREIGN KEY (org_id, doc_id) REFERENCES shared_docs (org_id, id) ON DELETE CASCADE, FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id)
);

ALTER TABLE approvals DROP CONSTRAINT approvals_type_check, ADD CONSTRAINT approvals_type_check CHECK (type IN ('relay','action','group','rules')),
  ADD docs uuid[] NOT NULL DEFAULT '{}'; -- shared docs a held message may draw on

ALTER TABLE shared_docs ENABLE ROW LEVEL SECURITY; ALTER TABLE doc_versions ENABLE ROW LEVEL SECURITY; ALTER TABLE doc_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON shared_docs TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
CREATE POLICY tenant ON doc_versions TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
CREATE POLICY tenant ON doc_reads TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE ON shared_docs, doc_reads TO trunkline_app;
GRANT SELECT, INSERT ON doc_versions TO trunkline_app; -- history is never rewritten
