-- Pictures in groups. Every one is redrawn by the server and stored encrypted. It goes when its message goes.

CREATE TABLE images (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs, room_id uuid NOT NULL REFERENCES rooms ON DELETE CASCADE,
  message_id uuid REFERENCES messages ON DELETE CASCADE, approval_id uuid REFERENCES approvals ON DELETE CASCADE, position int NOT NULL DEFAULT 0,
  by_type text NOT NULL CHECK (by_type IN ('user','agent')), by_id uuid NOT NULL,
  description bytea, body bytea, width int, height int, size int NOT NULL DEFAULT 0, -- body is empty until an agent's upload arrives
  upload_hash bytea UNIQUE, upload_expires timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON images (message_id);
CREATE INDEX ON images (approval_id);
CREATE INDEX ON images (by_id, created_at);
ALTER TABLE images ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON images TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON images TO trunkline_app;
