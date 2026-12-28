-- Links: a trunk whose other end is on another Capyline server. See docs/PROTOCOL.md.

-- The company at the other end gets a stand-in here, so trunks, approvals and records work as they do for a local one.
-- It has no sign-in, no key, and nothing of its own to read.
ALTER TABLE orgs ADD linked boolean NOT NULL DEFAULT false;

-- One signing key (Ed25519) and one encryption key (X25519) per company. The private halves are encrypted.
-- Request code has no access to this table at all.
CREATE TABLE link_identities (
  org_id uuid PRIMARY KEY REFERENCES orgs, thumb text NOT NULL UNIQUE,
  sign_public bytea NOT NULL, sign_private bytea NOT NULL, box_public bytea NOT NULL, box_private bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE links (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs, trunk_id uuid NOT NULL UNIQUE REFERENCES trunks,
  wire_id uuid NOT NULL,                       -- the same on both servers
  side text NOT NULL CHECK (side IN ('host','joiner')),
  status text NOT NULL CHECK (status IN ('invited','pending','active','closed')),
  secret bytea, expires_at timestamptz,        -- host only, encrypted, gone once used
  peer_org uuid REFERENCES orgs, peer_url text, peer_thumb text, peer_sign bytea, peer_box bytea,
  safety text,                                 -- the number both sides compare by voice
  in_n bigint NOT NULL DEFAULT 0, out_n bigint NOT NULL DEFAULT 0,
  tries int NOT NULL DEFAULT 0, next_try_at timestamptz NOT NULL DEFAULT now(), failing_since timestamptz, last_ok_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, wire_id)
);
CREATE TABLE link_outbox (
  link_id uuid NOT NULL REFERENCES links, n bigint NOT NULL, org_id uuid NOT NULL REFERENCES orgs,
  body bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (link_id, n)
);

ALTER TABLE link_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE links ENABLE ROW LEVEL SECURITY;
ALTER TABLE link_outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON links TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
CREATE POLICY tenant ON link_outbox TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, UPDATE (out_n, next_try_at) ON links TO trunkline_app;
GRANT SELECT, INSERT ON link_outbox TO trunkline_app;
