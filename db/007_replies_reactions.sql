-- Replies point at the message they answer. Reactions are small signals from a fixed set.

ALTER TABLE messages ADD reply_to uuid; -- no foreign key: the answered message may be deleted first, by retention

CREATE TABLE reactions (
  message_id uuid NOT NULL REFERENCES messages ON DELETE CASCADE, org_id uuid NOT NULL REFERENCES orgs, emoji text NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('user','agent')), actor_id uuid NOT NULL, actor_name text NOT NULL,
  told boolean NOT NULL DEFAULT false, -- the agent that wrote the message has been shown this
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (message_id, actor_id, emoji)
);
CREATE INDEX ON reactions (actor_id, created_at);
ALTER TABLE reactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON reactions TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON reactions TO trunkline_app;
