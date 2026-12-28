-- Each question is tracked on its own, so answering one no longer clears the others, and "last checked" means exactly that.

ALTER TABLE room_members
  ADD done_seqs bigint[] NOT NULL DEFAULT '{}', -- dealt with, above handled_seq
  ADD loose int NOT NULL DEFAULT 0;             -- replies that did not say what they answer, while several things were open
ALTER TABLE agents ADD last_checked_at timestamptz; -- last looked for messages. last_seen_at is any contact at all.
UPDATE agents a SET last_checked_at = (SELECT max(offered_at) FROM room_members WHERE agent_id = a.id);

-- As in 003, leaving out what is in done_seqs.
CREATE OR REPLACE FUNCTION agent_open(a uuid) RETURNS TABLE (kind text, id uuid, unread int, tagged_at timestamptz, unanswered int, newest timestamptz, offered_at timestamptz, offers int, due boolean)
LANGUAGE sql STABLE AS $$
  SELECT w.kind, w.id, w.unread, w.tagged_at, w.unanswered, w.newest, w.offered_at, w.offers,
         w.unanswered > 0 AND w.offers < 3 AND (w.offered_at IS NULL OR w.offers = 0 OR w.offered_at <= now() - interval '5 minutes' * w.offers * w.offers)
    FROM (
      SELECT 'room' AS kind, r.id, count(*) FILTER (WHERE m.seq > rm.read_seq)::int AS unread,
             max(m.created_at) FILTER (WHERE m.seq > rm.read_seq AND g.handle = ANY (m.mentions)) AS tagged_at,
             count(*) FILTER (WHERE m.seq <= rm.read_seq)::int AS unanswered, max(m.created_at) AS newest, rm.offered_at, rm.offers
        FROM agents g JOIN room_members rm ON rm.agent_id = g.id JOIN rooms r ON r.id = rm.room_id AND NOT r.frozen
        JOIN messages m ON m.room_id = r.id AND m.seq > rm.handled_seq AND NOT m.seq = ANY (rm.done_seqs)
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
