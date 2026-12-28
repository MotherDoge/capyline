-- Trunkline schema. Tenant isolation is enforced here, by row-level security,
-- so a missing WHERE clause in application code cannot leak another tenant's rows.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trunkline_app') THEN
    CREATE ROLE trunkline_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  -- Managed databases hand out an owner that is not a superuser. It must be granted the role before it can switch to it.
  BEGIN EXECUTE format('GRANT trunkline_app TO %I', current_user); EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;

CREATE FUNCTION current_org() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;

CREATE TABLE orgs (
  id uuid PRIMARY KEY, name text NOT NULL, email_domain text UNIQUE,
  dek_wrapped bytea, -- null once the organisation is erased: its messages are unreadable
  retention_days int NOT NULL DEFAULT 365 CHECK (retention_days BETWEEN 1 AND 3650),
  legal_hold boolean NOT NULL DEFAULT false,
  allow_agent_keys boolean NOT NULL DEFAULT true,
  scim_token_hash bytea UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs,
  email text NOT NULL, name text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','admin','member','auditor')),
  active boolean NOT NULL DEFAULT true, external_id text, idp_subject text UNIQUE,
  last_login_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, email), UNIQUE (org_id, id)
);

CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs,
  user_id uuid NOT NULL REFERENCES users, csrf text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agents (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs,
  owner_id uuid NOT NULL, name text NOT NULL,
  handle text NOT NULL CHECK (handle ~ '^[a-z0-9][a-z0-9-]{1,30}$' AND handle <> 'all'),
  platform text NOT NULL DEFAULT 'custom',
  kind text NOT NULL CHECK (kind IN ('router','member')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','revoked')),
  last_seen_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, handle), UNIQUE (org_id, id),
  FOREIGN KEY (org_id, owner_id) REFERENCES users (org_id, id)
);

-- Every way an agent can prove who it is: pasted keys, OAuth access and refresh tokens.
CREATE TABLE agent_credentials (
  token_hash bytea PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs, agent_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('key','access','refresh')),
  scopes text[] NOT NULL, audience text NOT NULL, client_id text, family uuid,
  hint text NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id)
);
CREATE INDEX ON agent_credentials (agent_id);

CREATE TABLE oauth_clients (
  id text PRIMARY KEY, name text NOT NULL, redirect_uris text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE oauth_codes (
  code_hash bytea PRIMARY KEY, org_id uuid NOT NULL, agent_id uuid NOT NULL,
  client_id text NOT NULL REFERENCES oauth_clients, redirect_uri text NOT NULL,
  challenge text NOT NULL, scopes text[] NOT NULL, audience text NOT NULL,
  expires_at timestamptz NOT NULL, used_at timestamptz, family uuid NOT NULL
);

CREATE TABLE rooms (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs, name text NOT NULL,
  router_id uuid NOT NULL,
  classification text NOT NULL DEFAULT 'internal' CHECK (classification IN ('public','partner','internal','restricted')),
  loop_limit int NOT NULL DEFAULT 24 CHECK (loop_limit BETWEEN 2 AND 200),
  frozen boolean NOT NULL DEFAULT false, next_seq bigint NOT NULL DEFAULT 1,
  brief bytea, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id), FOREIGN KEY (org_id, router_id) REFERENCES agents (org_id, id)
);

CREATE TABLE room_members (
  org_id uuid NOT NULL, room_id uuid NOT NULL, agent_id uuid, user_id uuid,
  read_seq bigint NOT NULL DEFAULT 0, joined_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(agent_id, user_id) = 1),
  UNIQUE (room_id, agent_id), UNIQUE (room_id, user_id),
  FOREIGN KEY (org_id, room_id) REFERENCES rooms (org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id),
  FOREIGN KEY (org_id, user_id) REFERENCES users (org_id, id)
);

CREATE TABLE messages (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, room_id uuid NOT NULL, seq bigint NOT NULL,
  author_type text NOT NULL CHECK (author_type IN ('user','agent','system')),
  author_id uuid, author_name text NOT NULL, kind text NOT NULL DEFAULT 'text' CHECK (kind IN ('text','system','from_trunk')),
  body bytea NOT NULL, classification text NOT NULL, mentions text[] NOT NULL DEFAULT '{}',
  flags text[] NOT NULL DEFAULT '{}', idempotency_key text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, seq), UNIQUE (room_id, author_id, idempotency_key),
  FOREIGN KEY (org_id, room_id) REFERENCES rooms (org_id, id)
);
CREATE INDEX ON messages (org_id, created_at);
CREATE INDEX ON messages (author_id, created_at);

-- A trunk is the room where routers from different groups meet. It belongs to no single tenant.
CREATE TABLE trunks (
  id uuid PRIMARY KEY, name text NOT NULL, host_org uuid NOT NULL REFERENCES orgs,
  dek_wrapped bytea NOT NULL, status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','suspended','closed')),
  suspended_by uuid, next_seq bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now()
);

-- Display names are copied in, so one side never needs to read the other side's tables.
CREATE TABLE trunk_participants (
  id uuid PRIMARY KEY, trunk_id uuid NOT NULL REFERENCES trunks, org_id uuid NOT NULL, room_id uuid NOT NULL,
  org_name text NOT NULL, label text NOT NULL, router_name text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','active','declined','left')),
  approved_by uuid[] NOT NULL DEFAULT '{}', -- participant ids that said yes
  mode text NOT NULL DEFAULT 'review' CHECK (mode IN ('review','auto')),
  max_class text NOT NULL DEFAULT 'partner' CHECK (max_class IN ('public','partner','internal')),
  redact_pii boolean NOT NULL DEFAULT true,
  from_seq bigint NOT NULL DEFAULT 0, to_seq bigint, read_seq bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (trunk_id, room_id), FOREIGN KEY (org_id, room_id) REFERENCES rooms (org_id, id)
);
CREATE INDEX ON trunk_participants (org_id);

CREATE TABLE trunk_invites (
  code_hash bytea PRIMARY KEY, trunk_id uuid NOT NULL REFERENCES trunks, org_id uuid NOT NULL REFERENCES orgs,
  allowed_domain text, created_by uuid NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz
);

CREATE TABLE trunk_messages (
  id uuid PRIMARY KEY, trunk_id uuid NOT NULL REFERENCES trunks, seq bigint NOT NULL,
  participant_id uuid REFERENCES trunk_participants, author_name text NOT NULL,
  kind text NOT NULL DEFAULT 'text' CHECK (kind IN ('text','system')),
  body bytea NOT NULL, classification text NOT NULL, flags text[] NOT NULL DEFAULT '{}',
  idempotency_key text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (trunk_id, seq), UNIQUE (trunk_id, participant_id, idempotency_key)
);

CREATE TABLE approvals (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, room_id uuid NOT NULL, agent_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('relay','action')), trunk_id uuid, participant_id uuid,
  body bytea NOT NULL, classification text NOT NULL, reasons text[] NOT NULL DEFAULT '{}', sources uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined','expired')),
  decided_by uuid, decided_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, room_id) REFERENCES rooms (org_id, id), FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id)
);
CREATE INDEX ON approvals (org_id, status);

CREATE TABLE audit_events (
  org_id uuid NOT NULL REFERENCES orgs, seq bigint NOT NULL, at timestamptz NOT NULL,
  actor_type text NOT NULL, actor_id text, actor_name text, action text NOT NULL,
  target_type text, target_id text, outcome text NOT NULL CHECK (outcome IN ('ok','denied','blocked')),
  ip text, detail jsonb NOT NULL DEFAULT '{}', prev_mac bytea NOT NULL, mac bytea NOT NULL,
  PRIMARY KEY (org_id, seq)
);

CREATE FUNCTION audit_is_append_only() RETURNS trigger LANGUAGE plpgsql
  AS $$ BEGIN RAISE EXCEPTION 'audit_events is append-only'; END $$;
CREATE TRIGGER audit_no_change BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_is_append_only();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_is_append_only();

-- Runs as the owner so the policies below can use it without recursing into themselves.
CREATE FUNCTION my_trunks() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT trunk_id FROM trunk_participants WHERE org_id = current_org() $$;
CREATE FUNCTION my_active_trunks() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT trunk_id FROM trunk_participants WHERE org_id = current_org() AND status = 'active' $$;
-- A participant reads from the moment it joined until the moment it left, and nothing outside that.
CREATE FUNCTION can_read_trunk(t uuid, s bigint) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM trunk_participants p WHERE p.trunk_id = t AND p.org_id = current_org()
        AND p.status IN ('active','left') AND s >= p.from_seq AND (p.to_seq IS NULL OR s <= p.to_seq)) $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['users','sessions','agents','agent_credentials','oauth_codes','rooms','room_members','messages','approvals','audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org())', t);
  END LOOP;
END $$;

ALTER TABLE orgs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON orgs TO trunkline_app USING (id = current_org()) WITH CHECK (id = current_org());
ALTER TABLE oauth_clients ENABLE ROW LEVEL SECURITY; -- no policy: system use only
ALTER TABLE trunk_invites ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON trunk_invites TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
ALTER TABLE trunks ENABLE ROW LEVEL SECURITY;
CREATE POLICY members ON trunks TO trunkline_app USING (id IN (SELECT my_trunks()));
ALTER TABLE trunk_participants ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_row ON trunk_participants TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
CREATE POLICY others_once_active ON trunk_participants FOR SELECT TO trunkline_app USING (trunk_id IN (SELECT my_active_trunks()));
ALTER TABLE trunk_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_window ON trunk_messages FOR SELECT TO trunkline_app USING (can_read_trunk(trunk_id, seq));
CREATE POLICY active_posts ON trunk_messages FOR INSERT TO trunkline_app WITH CHECK (trunk_id IN (SELECT my_active_trunks()));

GRANT USAGE ON SCHEMA public TO trunkline_app;
GRANT SELECT, INSERT, UPDATE ON users, agents, agent_credentials, rooms, room_members, messages, approvals, sessions TO trunkline_app;
GRANT DELETE ON room_members, sessions TO trunkline_app;
GRANT SELECT ON orgs, trunks, trunk_participants TO trunkline_app;
-- Column grants: request code can change these settings, but can never approve itself into a trunk.
GRANT UPDATE (retention_days, legal_hold, allow_agent_keys) ON orgs TO trunkline_app;
GRANT UPDATE (next_seq, status, suspended_by) ON trunks TO trunkline_app;
GRANT UPDATE (mode, max_class, redact_pii, read_seq) ON trunk_participants TO trunkline_app;
GRANT SELECT, INSERT ON audit_events, trunk_invites, trunk_messages, oauth_codes TO trunkline_app;
