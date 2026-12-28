-- Telling agents when it is their turn.

CREATE TABLE agent_wakes (
  agent_id uuid PRIMARY KEY, org_id uuid NOT NULL,
  url text NOT NULL, signing_secret bytea NOT NULL, token bytea, -- both encrypted with the company's key
  woken_for timestamptz,            -- the newest waiting message already announced
  sent int NOT NULL DEFAULT 0,      -- how many times it was announced
  last_sent_at timestamptz, next_try_at timestamptz NOT NULL DEFAULT now(),
  last_ok_at timestamptz, last_error text,
  FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id)
);
ALTER TABLE agent_wakes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON agent_wakes TO trunkline_app USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_wakes TO trunkline_app;

-- What is waiting for this agent to answer. The same rule as shouldRespond() in policy.js, without decrypting anything.
-- Frozen groups are left out: the agent could not act there. Runs as the caller, so tenant isolation still applies.
CREATE FUNCTION agent_waiting(a uuid) RETURNS TABLE (n int, newest timestamptz, tagged_at timestamptz) LANGUAGE sql STABLE AS $$
  SELECT count(*)::int, max(at), max(at) FILTER (WHERE tagged) FROM (
    SELECT m.created_at AS at, g.handle = ANY (m.mentions) AS tagged
      FROM agents g JOIN room_members rm ON rm.agent_id = g.id JOIN rooms r ON r.id = rm.room_id AND NOT r.frozen
      JOIN messages m ON m.room_id = r.id AND m.seq > rm.read_seq
     WHERE g.id = a AND m.kind <> 'system' AND m.author_id IS DISTINCT FROM g.id
       AND (g.handle = ANY (m.mentions) OR 'all' = ANY (m.mentions) OR (g.kind = 'router' AND cardinality(m.mentions) = 0))
    UNION ALL
    SELECT t.created_at, false
      FROM rooms r JOIN trunk_participants p ON p.room_id = r.id AND p.status = 'active'
      JOIN trunk_messages t ON t.trunk_id = p.trunk_id AND t.seq > p.read_seq
     WHERE r.router_id = a AND NOT r.frozen AND t.kind = 'text' AND t.participant_id <> p.id
  ) w $$;
