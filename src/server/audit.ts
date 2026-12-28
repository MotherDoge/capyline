import type { Tx } from './db.ts';
import type { Actor } from './types.ts';
import { mac } from './crypto.ts';

export interface AuditInput { action: string; targetType?: string; targetId?: string; outcome?: 'ok' | 'denied' | 'blocked'; detail?: Record<string, unknown> }
const GENESIS = Buffer.alloc(32);

const covered = (r: any) => ({
  seq: Number(r.seq), at: new Date(r.at).toISOString(), actor_type: r.actor_type, actor_id: r.actor_id, actor_name: r.actor_name,
  action: r.action, target_type: r.target_type, target_id: r.target_id, outcome: r.outcome, ip: r.ip, detail: r.detail,
});

/**
 * Adds one event to the tenant's chain, in the same transaction as the change it records.
 * Never pass message text here: ids, types and counts only.
 * Call it last, after row locks, so that every path takes its locks in the same order.
 */
export async function audit(tx: Tx, key: Buffer, orgId: string, actor: Actor, e: AuditInput) {
  await tx.q(`SELECT pg_advisory_xact_lock(hashtextextended($1, 7))`, [orgId]);
  const [last] = await tx.q(`SELECT seq, mac FROM audit_events WHERE org_id = $1 ORDER BY seq DESC LIMIT 1`, [orgId]);
  // What a counterparty's own people are called is their business: cross-tenant events name the organisation only.
  const own = actor.orgId === orgId;
  const row = {
    seq: last ? Number(last.seq) + 1 : 1, at: new Date(), actor_type: own ? actor.type : 'external', actor_id: own ? actor.id : null,
    actor_name: own ? actor.name : null, action: e.action, target_type: e.targetType ?? null, target_id: e.targetId ?? null,
    outcome: e.outcome ?? 'ok', ip: own ? actor.ip ?? null : null, detail: JSON.parse(JSON.stringify(e.detail ?? {})),
  };
  const prev = last ? Buffer.from(last.mac) : GENESIS;
  await tx.q(
    `INSERT INTO audit_events (org_id, seq, at, actor_type, actor_id, actor_name, action, target_type, target_id, outcome, ip, detail, prev_mac, mac)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)`,
    [orgId, row.seq, row.at, row.actor_type, row.actor_id, row.actor_name, row.action, row.target_type, row.target_id, row.outcome, row.ip, JSON.stringify(row.detail), prev, mac(key, prev, covered(row))],
  );
}

/** Walks the chain. A changed, missing or reordered event shows up as the first bad sequence number. */
export async function verifyChain(tx: Tx, key: Buffer, orgId: string) {
  let prev: Buffer = GENESIS, seq = 0;
  for (;;) {
    const rows = await tx.q(`SELECT * FROM audit_events WHERE org_id = $1 AND seq > $2 ORDER BY seq LIMIT 1000`, [orgId, seq]);
    for (const r of rows) {
      const ok = Number(r.seq) === seq + 1 && prev.equals(Buffer.from(r.prev_mac)) && mac(key, prev, covered(r)).equals(Buffer.from(r.mac));
      if (!ok) return { ok: false, checked: seq, firstBad: Number(r.seq), head: null };
      prev = Buffer.from(r.mac); seq = Number(r.seq);
    }
    // The head lets an auditor pin the chain's end elsewhere: a truncated tail then shows as a different head.
    if (rows.length < 1000) return { ok: true, checked: seq, firstBad: null, head: prev.toString('hex') };
  }
}
