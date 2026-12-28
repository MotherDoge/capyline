-- Shared memory: one short note per decision, fact or lesson, each with where it came from.
-- Without a room, a note is for every group of the company.

CREATE TABLE memories (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs, room_id uuid, kind text NOT NULL CHECK (kind IN ('decision','fact','status','lesson','question')),
  body bytea NOT NULL, -- topic and text, encrypted
  classification text NOT NULL DEFAULT 'internal' CHECK (classification IN ('public','partner','internal','restricted')), flags text[] NOT NULL DEFAULT '{}',
  by_type text NOT NULL CHECK (by_type IN ('user','agent')), by_id uuid NOT NULL, by_name text NOT NULL,
  source_id uuid, source_room uuid, said_by text, said_at timestamptz,  -- set only when the source is a message from one of our people
  confirmed_by text, confirmed_at timestamptz, check_after timestamptz,
  room_seq bigint NOT NULL DEFAULT 0, -- the group's last message when this was written, so a later guest does not see it
  created_at timestamptz NOT NULL DEFAULT now(), replaced_by uuid, gone_at timestamptz, gone_by text,
  UNIQUE (org_id, id), FOREIGN KEY (org_id, room_id) REFERENCES rooms (org_id, id)
);
CREATE INDEX ON memories (org_id, created_at) WHERE gone_at IS NULL;
CREATE INDEX ON memories (by_id, created_at);
ALTER TABLE agents ADD memory_seen_at timestamptz, ADD memory_read_at timestamptz, ADD memory_read_class text;
ALTER TABLE rooms ADD memory_review_seq bigint NOT NULL DEFAULT 0, ADD memory_review_at timestamptz;
-- Sites the company lets its agents load pictures and files from.
ALTER TABLE orgs ADD file_sites text[] NOT NULL DEFAULT '{}';
GRANT UPDATE (file_sites) ON orgs TO trunkline_app;

ALTER TABLE memories ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON memories TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE ON memories TO trunkline_app;
