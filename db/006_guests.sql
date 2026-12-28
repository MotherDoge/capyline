-- Guests: people from outside the company, invited by link into one group. They sign in with a personal code,
-- bring their own agents, and see nothing from before they joined.

ALTER TABLE users DROP CONSTRAINT users_role_check, ADD CONSTRAINT users_role_check CHECK (role IN ('owner','admin','member','auditor','guest')),
  ADD guest_code_hash bytea UNIQUE;
ALTER TABLE room_members ADD from_seq bigint NOT NULL DEFAULT 0; -- messages up to here are never shown to this member

CREATE TABLE guest_invites (
  code_hash bytea PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs, room_id uuid NOT NULL, created_by uuid NOT NULL,
  uses_left int NOT NULL CHECK (uses_left >= 0), expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, room_id) REFERENCES rooms (org_id, id), FOREIGN KEY (org_id, created_by) REFERENCES users (org_id, id)
);
CREATE INDEX ON guest_invites (room_id);
ALTER TABLE guest_invites ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON guest_invites TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE ON guest_invites TO trunkline_app;
