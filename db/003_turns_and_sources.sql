-- Messages wait until they are answered, and a router's recent reading counts as its sources.

ALTER TABLE room_members
  ADD handled_seq bigint NOT NULL DEFAULT 0, -- answered, or marked as needing no answer, up to here
  ADD offered_at timestamptz,                -- when unanswered messages were last handed over
  ADD offers int NOT NULL DEFAULT 0;
ALTER TABLE trunk_participants
  ADD handled_seq bigint NOT NULL DEFAULT 0, ADD offered_at timestamptz, ADD offers int NOT NULL DEFAULT 0,
  ADD heard_at timestamptz;                  -- when this router last read something another group said here
ALTER TABLE messages ADD router_read_at timestamptz;
ALTER TABLE approvals ADD uncited uuid[] NOT NULL DEFAULT '{}';
CREATE INDEX ON messages (room_id, router_read_at) WHERE router_read_at IS NOT NULL;
GRANT UPDATE (handled_seq, offered_at, offers, heard_at) ON trunk_participants TO trunkline_app;

-- What was read before today counts as answered, and as read.
UPDATE room_members SET handled_seq = read_seq;
UPDATE trunk_participants SET handled_seq = read_seq;
UPDATE messages m SET router_read_at = m.created_at
  FROM rooms r JOIN room_members rm ON rm.room_id = r.id AND rm.agent_id = r.router_id
 WHERE m.room_id = r.id AND m.seq <= rm.read_seq;

-- Everything open for one agent, per group and per trunk. The same rule as shouldRespond() in policy.js, without
-- decrypting anything. Frozen groups are left out: the agent could not act there. Runs as the caller, so tenant
-- isolation still applies.
CREATE FUNCTION agent_open(a uuid) RETURNS TABLE (kind text, id uuid, unread int, tagged_at timestamptz, unanswered int, newest timestamptz, offered_at timestamptz, offers int, due boolean)
LANGUAGE sql STABLE AS $$
  SELECT w.kind, w.id, w.unread, w.tagged_at, w.unanswered, w.newest, w.offered_at, w.offers,
         -- Handed over again after 5 minutes, then after 20 more. After three times it is for a person to look at.
         w.unanswered > 0 AND w.offers < 3 AND (w.offered_at IS NULL OR w.offers = 0 OR w.offered_at <= now() - interval '5 minutes' * w.offers * w.offers)
    FROM (
      SELECT 'room' AS kind, r.id, count(*) FILTER (WHERE m.seq > rm.read_seq)::int AS unread,
             max(m.created_at) FILTER (WHERE m.seq > rm.read_seq AND g.handle = ANY (m.mentions)) AS tagged_at,
             count(*) FILTER (WHERE m.seq <= rm.read_seq)::int AS unanswered, max(m.created_at) AS newest, rm.offered_at, rm.offers
        FROM agents g JOIN room_members rm ON rm.agent_id = g.id JOIN rooms r ON r.id = rm.room_id AND NOT r.frozen
        JOIN messages m ON m.room_id = r.id AND m.seq > rm.handled_seq
       WHERE g.id = a AND m.kind <> 'system' AND m.author_id IS DISTINCT FROM g.id
         AND (g.handle = ANY (m.mentions) OR 'all' = ANY (m.mentions) OR (g.kind = 'router' AND cardinality(m.mentions) = 0))
       GROUP BY r.id, rm.offered_at, rm.offers
      UNION ALL
      SELECT 'trunk', p.trunk_id, count(*) FILTER (WHERE t.seq > p.read_seq)::int, NULL,
             count(*) FILTER (WHERE t.seq <= p.read_seq)::int, max(t.created_at), p.offered_at, p.offers
        FROM rooms r JOIN trunk_participants p ON p.room_id = r.id AND p.status = 'active'
        JOIN trunk_messages t ON t.trunk_id = p.trunk_id AND t.seq > p.handled_seq
       WHERE r.router_id = a AND NOT r.frozen AND t.kind = 'text' AND t.participant_id <> p.id
       GROUP BY p.trunk_id, p.offered_at, p.offers
    ) w $$;

CREATE OR REPLACE FUNCTION agent_waiting(a uuid) RETURNS TABLE (n int, newest timestamptz, tagged_at timestamptz) LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(unread + CASE WHEN due THEN unanswered ELSE 0 END), 0)::int, max(newest) FILTER (WHERE unread > 0 OR due), max(o.tagged_at) FROM agent_open(a) o $$;
