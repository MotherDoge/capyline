// Trunks to other Capyline servers. The other company gets a stand-in here (a company, a router and a group that nobody can
// sign in to), so everything a local trunk does, such as holds, approvals, records and suspending, works the same.
// What goes over the network is in wire.ts, and docs/PROTOCOL.md describes it.
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Service } from './service.ts';
import type { Tx } from './db.ts';
import { AppError, type Actor, type UserActor } from './types.ts';
import { checkWakeUrl, exchange } from './wake.ts';
import { box, b64, claimed, loadPrivate, newIdentity, PREFIX, proof, PROTOCOL, readInvite, safetyNumber, sameProof, signHttp, thumbOf, unb64, unbox, verifyHttp, WireError, writeInvite, type Identity } from './wire.ts';
import { cleanText } from '../shared/policy.js';

const INVITE_HOURS = 24, GIVE_UP_DAYS = 7, MAX_TEXT = 20_000, WAITS = [5, 15, 60, 300, 900, 1800];
const key32 = z.string().regex(/^[\w-]{43}$/), sealed = { epk: key32, box: z.string().regex(/^[\w-]{38,240000}$/) };
const Accept = z.strictObject({ v: z.literal(1), link: z.uuid(), to: key32, sign: key32, box_key: key32, url: z.string().max(300), proof: key32, ...sealed });
const Envelope = z.strictObject({ v: z.literal(1), link: z.uuid(), from: key32, to: key32, n: z.int().min(1), ...sealed });
const Details = z.object({ company: z.string().max(200), group: z.string().max(200), router: z.string().max(200) });
const Event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('message'), id: z.uuid(), author: z.string().max(200), classification: z.enum(['public', 'partner', 'internal']), text: z.string().min(1).max(MAX_TEXT) }),
  ...(['approved', 'declined', 'suspended', 'resumed', 'left'] as const).map((t) => z.object({ type: z.literal(t) })),
] as any) as z.ZodType<{ type: 'message'; id: string; author: string; classification: string; text: string } | { type: 'approved' | 'declined' | 'suspended' | 'resumed' | 'left' }>;
type Heads = Record<string, string | string[] | undefined>;
type Out = { type: string; [k: string]: unknown };
export type Answer = { me: Identity; nonce: string; status: number; body: object };

const label = (s: string) => { const t = cleanText(s).text.replace(/\s+/g, ' ').trim().slice(0, 80); if (!t) throw new WireError('bad_name'); return t; };
const gone = () => new AppError(404, 'not_found', 'Not found.');
const eventContext = (e: { link: string; from: string; to: string; n: number }) => [PROTOCOL, 'event', e.link, e.from, e.to, e.n].join('|');

export class Links {
  svc: Service; #timer?: NodeJS.Timeout; #busy = false; #again = false;
  constructor(svc: Service) { this.svc = svc; }
  get #local() { return this.svc.cfg.allowLocalWakes; }
  #on() { if (!this.svc.cfg.links) throw new AppError(404, 'not_found', 'This server does not connect to other servers.'); }

  /** The keys of one company here, made the first time they are needed. Only ever read outside a tenant's own connection. */
  async #identity(tx: Tx, orgId: string): Promise<Identity> {
    const find = () => tx.q(`SELECT * FROM link_identities WHERE org_id = $1`, [orgId]), { keys } = this.svc;
    let [r] = await find();
    if (!r) {
      const i = newIdentity();
      await tx.q(`INSERT INTO link_identities (org_id, thumb, sign_public, sign_private, box_public, box_private) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (org_id) DO NOTHING`,
        [orgId, i.thumb, i.signPublic, await keys.wrap(i.signPrivateDer, `link-sign:${orgId}`), i.boxPublic, await keys.wrap(i.boxPrivateDer, `link-box:${orgId}`)]);
      [r] = await find();
    }
    return { thumb: r.thumb, signPublic: Buffer.from(r.sign_public), boxPublic: Buffer.from(r.box_public), signPrivate: loadPrivate(await keys.unwrap(r.sign_private, `link-sign:${orgId}`)), boxPrivate: loadPrivate(await keys.unwrap(r.box_private, `link-box:${orgId}`)) };
  }
  #system(orgId: string): Actor { return { type: 'system', orgId, id: 'link', name: 'Capyline link' }; }
  async #standIn(tx: Tx, p: { company: string; group: string; router: string; host: string }) {
    const org = randomUUID(), user = randomUUID(), agent = randomUUID(), room = randomUUID(), name = `${p.company} (${p.host})`;
    await tx.q(`INSERT INTO orgs (id, name, linked, retention_days) VALUES ($1,$2,true,3650)`, [org, name]);
    await tx.q(`INSERT INTO users (id, org_id, email, name, role, active) VALUES ($1,$2,$3,$4,'auditor',false)`, [user, org, `link@${org}.invalid`, name]);
    await tx.q(`INSERT INTO agents (id, org_id, owner_id, name, handle, platform, kind, status) VALUES ($1,$2,$3,$4,'router','link','router','paused')`, [agent, org, user, p.router]);
    await tx.q(`INSERT INTO rooms (id, org_id, name, router_id, classification) VALUES ($1,$2,$3,$4,'partner')`, [room, org, p.group, agent]);
    return { org, room, name };
  }
  async #trunk(tx: Tx, name: string, hostOrg: string) {
    const id = randomUUID();
    await tx.q(`INSERT INTO trunks (id, name, host_org, dek_wrapped) VALUES ($1,$2,$3,$4)`, [id, name, hostOrg, await this.svc.keys.wrap(randomBytes(32), `trunks:${id}`)]);
    return id;
  }
  async #participant(tx: Tx, p: { trunk: string; org: string; room: string; orgName: string; label: string; router: string; status: string; approved?: boolean }) {
    const id = randomUUID();
    await tx.q(`INSERT INTO trunk_participants (id, trunk_id, org_id, room_id, org_name, label, router_name, status, approved_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, p.trunk, p.org, p.room, p.orgName, p.label, p.router, p.status, p.approved ? [id] : []]);
    return id;
  }

  // ---------- people: make a code, use a code ----------
  async invite(actor: UserActor, t: { roomId: string; name: string; label: string }) {
    this.svc.need(actor, 'trunk.manage'); this.#on();
    const secret = randomBytes(32), wire = randomUUID();
    const out = await this.svc.db.asSystem(async (tx) => {
      const src = await this.svc.kit.trunkSource(tx, actor, t.roomId), me = await this.#identity(tx, actor.orgId), trunkId = await this.#trunk(tx, t.name, actor.orgId);
      await this.#participant(tx, { trunk: trunkId, org: actor.orgId, room: t.roomId, orgName: src.org_name, label: t.label, router: src.router_name, status: 'active', approved: true });
      await tx.q(`INSERT INTO links (id, org_id, trunk_id, wire_id, side, status, secret, expires_at) VALUES ($1,$2,$3,$4,'host','invited',$5, now() + make_interval(hours => $6))`, [randomUUID(), actor.orgId, trunkId, wire, await this.svc.keys.wrap(secret, `link-secret:${wire}`), INVITE_HOURS]);
      await this.svc.log(tx, actor, { action: 'link.invited', targetType: 'trunk', targetId: trunkId });
      return { trunkId, code: writeInvite({ url: this.svc.cfg.baseUrl, wire, secret, signPublic: me.signPublic, boxPublic: me.boxPublic }) };
    });
    await this.svc.kit.tell(actor.orgId);
    return out;
  }
  static isCode = (code: string) => code.trim().startsWith(PREFIX);

  async join(actor: UserActor, j: { code: string; roomId: string; label: string }) {
    this.svc.need(actor, 'trunk.manage'); this.#on();
    const bad = (m: string) => new AppError(400, 'bad_code', m);
    let i; try { i = readInvite(j.code); } catch { throw bad('That code is not complete. Copy all of it and try again.'); }
    const url = this.#peerUrl(i.url), host = thumbOf(i.signPublic);
    const { me, src } = await this.svc.db.asSystem(async (tx) => {
      const src = await this.svc.kit.trunkSource(tx, actor, j.roomId), me = await this.#identity(tx, actor.orgId);
      if (me.thumb === host) throw bad('That is your own code. Send it to the other side.');
      if ((await tx.q(`SELECT 1 FROM links WHERE org_id = $1 AND wire_id = $2`, [actor.orgId, i.wire])).length) throw bad('You already used that code.');
      return { me, src };
    });
    const keys = { sign: b64(me.signPublic), box: b64(me.boxPublic), url: this.svc.cfg.baseUrl }, ctx = [PROTOCOL, 'accept', i.wire, me.thumb, host].join('|');
    const r = await this.#call(me, i.signPublic, url, '/link/v1/accept', { v: 1, link: i.wire, to: host, sign: keys.sign, box_key: keys.box, url: keys.url, proof: proof(i.secret, { wire: i.wire, host, ...keys }), ...box(i.boxPublic, { company: src.org_name, group: j.label, router: src.router_name }, ctx) })
      .catch((e) => { throw new AppError(502, 'unreachable', `Could not reach ${new URL(url).host}: ${e instanceof WireError ? 'its answer could not be verified, so nothing was connected.' : 'it did not answer.'} Check that the code is current, then try again.`); });
    if (r.status !== 200) throw bad('Their server did not accept that code. It may be used or expired. Ask for a new one.');
    const them = Details.parse(unbox(me, r.body as any, `${ctx}|answer`)), peer = { company: label(them.company), group: label(them.group), router: label(them.router), host: new URL(url).host };
    const safety = safetyNumber(i.wire, host, me.thumb);
    const trunkId = await this.svc.db.asSystem(async (tx) => {
      const s = await this.#standIn(tx, peer), trunk = await this.#trunk(tx, `${peer.company} and ${src.org_name}`.slice(0, 80), actor.orgId);
      await this.#participant(tx, { trunk, org: s.org, room: s.room, orgName: s.name, label: peer.group, router: peer.router, status: 'active', approved: true });
      await this.#participant(tx, { trunk, org: actor.orgId, room: j.roomId, orgName: src.org_name, label: j.label, router: src.router_name, status: 'pending' });
      await tx.q(`INSERT INTO links (id, org_id, trunk_id, wire_id, side, status, peer_org, peer_url, peer_thumb, peer_sign, peer_box, safety, last_ok_at) VALUES ($1,$2,$3,$4,'joiner','pending',$5,$6,$7,$8,$9,$10,now())`, [randomUUID(), actor.orgId, trunk, i.wire, s.org, url, host, i.signPublic, i.boxPublic, safety]);
      await this.svc.log(tx, actor, { action: 'link.requested', targetType: 'trunk', targetId: trunk, detail: { server: peer.host, organisation: peer.company } });
      return trunk;
    });
    await this.svc.kit.tell(actor.orgId);
    return { trunkId, status: 'pending', safety };
  }
  #peerUrl(raw: string) {
    const u = checkWakeUrl(raw, this.#local);
    if (u.origin !== raw) throw new AppError(400, 'bad_code', 'That code does not hold a server address.');
    return u.origin;
  }

  // ---------- other servers ----------
  /** One signed request, and only an answer signed by the company we meant to reach. */
  async #call(me: Identity, peerSign: Uint8Array, url: string, path: string, value: object) {
    const body = JSON.stringify(value), at = url + path, s = signHttp(me, { method: 'POST', url: at }, body);
    const r = await exchange(new URL(at), s.headers, body, 256 * 1024, this.#local);
    verifyHttp(peerSign, { status: r.status }, r.body, r.headers, s.nonce);
    return { status: r.status, body: JSON.parse(r.body) as Record<string, unknown> };
  }
  #read<T>(shape: z.ZodType<T>, body: string): T {
    try { return shape.parse(JSON.parse(body)); } catch { throw new WireError('bad_message'); }
  }

  async accept(heads: Heads, body: string): Promise<Answer> {
    this.#on();
    const m = this.#read(Accept, body), sign = unb64(m.sign, 32), from = thumbOf(sign);
    const { nonce } = verifyHttp(sign, { method: 'POST', url: `${this.svc.cfg.baseUrl}/link/v1/accept` }, body, heads);
    let tell: string | undefined;
    const out = await this.svc.db.asSystem(async (tx): Promise<Answer> => {
      const [l] = await tx.q(`SELECT l.*, l.expires_at > now() AS fresh, t.name AS trunk_name FROM links l JOIN link_identities i ON i.org_id = l.org_id JOIN trunks t ON t.id = l.trunk_id WHERE l.wire_id = $1 AND i.thumb = $2 AND l.side = 'host' FOR UPDATE OF l`, [m.link, m.to]);
      if (!l) throw gone();
      const again = l.status === 'pending' && l.peer_thumb === from; // our answer was lost, and they ask again
      if (!again) {
        if (l.status !== 'invited' || !l.fresh || !l.secret) throw gone();
        const secret = await this.svc.keys.unwrap(l.secret, `link-secret:${m.link}`);
        if (!sameProof(m.proof, proof(secret, { wire: m.link, host: m.to, sign: m.sign, box: m.box_key, url: m.url }))) throw gone();
      }
      const me = await this.#identity(tx, l.org_id), ctx = [PROTOCOL, 'accept', m.link, from, m.to].join('|');
      if (!again) {
        const url = this.#peerUrl(m.url), d = Details.parse(unbox(me, m, ctx)), peer = { company: label(d.company), group: label(d.group), router: label(d.router), host: new URL(url).host };
        const s = await this.#standIn(tx, peer);
        const pid = await this.#participant(tx, { trunk: l.trunk_id, org: s.org, room: s.room, orgName: s.name, label: peer.group, router: peer.router, status: 'pending' });
        await tx.q(`UPDATE links SET status = 'pending', secret = NULL, peer_org = $2, peer_url = $3, peer_thumb = $4, peer_sign = $5, peer_box = $6, safety = $7, last_ok_at = now() WHERE id = $1`, [l.id, s.org, url, from, sign, unb64(m.box_key, 32), safetyNumber(m.link, m.to, from)]);
        await this.svc.log(tx, this.#system(l.org_id), { action: 'trunk.join_requested', targetType: 'trunk', targetId: l.trunk_id, detail: { participant: pid, organisation: s.name, server: peer.host } });
        tell = l.org_id;
      }
      const [mine] = await tx.q(`SELECT org_name, label, router_name FROM trunk_participants WHERE trunk_id = $1 AND org_id = $2`, [l.trunk_id, l.org_id]);
      return { me, nonce, status: 200, body: box(unb64(m.box_key, 32), { company: mine.org_name, group: mine.label, router: mine.router_name }, `${ctx}|answer`) };
    });
    if (tell) await this.svc.kit.tell(tell);
    return out;
  }

  /** One thing that happened on the other server. Each has a number, is applied once, and in order. */
  async receive(heads: Heads, body: string): Promise<Answer> {
    this.#on();
    const m = this.#read(Envelope, body), says = claimed(heads);
    const { l, me } = await this.svc.db.asSystem(async (tx) => {
      const [l] = await tx.q(`SELECT l.* FROM links l JOIN link_identities i ON i.org_id = l.org_id WHERE l.wire_id = $1 AND i.thumb = $2 AND l.peer_thumb = $3`, [m.link, m.to, m.from]);
      if (!l || says.keyid !== m.from) throw gone();
      return { l, me: await this.#identity(tx, l.org_id) };
    });
    verifyHttp(l.peer_sign, { method: 'POST', url: `${this.svc.cfg.baseUrl}/link/v1/events` }, body, heads);
    const answer = (status: number, b: object): Answer => ({ me, nonce: says.nonce, status, body: b });
    let e: z.infer<typeof Event> | null = null;
    try { e = Event.parse(unbox(me, m, eventContext(m))); } catch { /* handled below, in its turn */ }
    const quiet: { kind?: string } = {};
    let out: Answer;
    try {
      out = await this.svc.db.asSystem(async (tx) => {
        const [now] = await tx.q(`SELECT * FROM links WHERE id = $1 FOR UPDATE`, [l.id]), last = Number(now.in_n);
        if (m.n <= last) return answer(200, { ok: true, n: last });
        if (now.status === 'closed') return answer(410, { error: 'closed' });
        if (m.n !== last + 1) return answer(409, { error: 'out_of_order', expect: last + 1 });
        const ok = e ? await this.#apply(tx, now, e, m.n) : false;
        await tx.q(`UPDATE links SET in_n = $2, last_ok_at = now() WHERE id = $1`, [l.id, m.n]);
        quiet.kind = 'trunk';
        if (!ok) await this.svc.log(tx, this.#system(l.org_id), { action: 'link.refused', targetType: 'trunk', targetId: l.trunk_id, outcome: 'blocked', detail: { n: m.n, type: e?.type ?? 'unreadable' } });
        return ok ? answer(200, { ok: true, n: m.n }) : answer(422, { error: 'refused', n: m.n });
      });
    } catch (err) {
      // Paused or over the hourly limit: they keep it and send it again later.
      if (err instanceof AppError && (err.status === 423 || err.status === 429)) return answer(err.status, { error: err.code });
      throw err;
    }
    if (quiet.kind) await this.svc.db.notify({ orgs: [l.org_id], kind: e?.type === 'message' ? 'trunk' : 'state', trunk: l.trunk_id });
    return out;
  }
  async #apply(tx: Tx, l: any, e: z.infer<typeof Event>, n: number): Promise<boolean> {
    const parts = await tx.q(`SELECT * FROM trunk_participants WHERE trunk_id = $1`, [l.trunk_id]), them = parts.find((p) => p.org_id === l.peer_org), us = parts.find((p) => p.org_id === l.org_id);
    const [t] = await tx.q(`SELECT * FROM trunks WHERE id = $1 FOR UPDATE`, [l.trunk_id]), who = `${them.router_name} (${them.org_name})`;
    const note = (s: string) => this.svc.kit.trunkNote(tx, t, s), log = (action: string) => this.svc.log(tx, this.#system(l.org_id), { action, targetType: 'trunk', targetId: l.trunk_id, detail: { organisation: them.org_name } });
    if (e.type === 'message') {
      if (l.status !== 'active' || them.status !== 'active') return false;
      const text = cleanText(e.text).text;
      if (!text.trim()) return false;
      const author = cleanText(e.author).text.replace(/\s+/g, ' ').trim().slice(0, 80) || them.router_name;
      const s = await this.svc.kit.trunkSend(tx, them, l.trunk_id, author, text, e.classification, `link:${n}`);
      await this.svc.log(tx, this.#system(l.org_id), { action: 'link.received', targetType: 'trunk', targetId: l.trunk_id, detail: { message: s.id, classification: e.classification, organisation: them.org_name } });
      return true;
    }
    if (e.type === 'approved') {
      if (l.side !== 'joiner' || l.status !== 'pending' || us.status !== 'pending') return false;
      const from = Number(t.next_seq);
      await tx.q(`UPDATE trunk_participants SET status = 'active', approved_by = $2::uuid[], from_seq = $3, read_seq = $4, handled_seq = $4 WHERE id = $1`, [us.id, [us.id, them.id], from, from - 1]);
      await tx.q(`UPDATE links SET status = 'active' WHERE id = $1`, [l.id]);
      await note(`${who} approved the connection.`); await log('trunk.join_approved');
      return true;
    }
    if (e.type === 'declined') {
      if (l.side !== 'joiner' || l.status !== 'pending') return false;
      await tx.q(`UPDATE trunk_participants SET status = 'declined' WHERE id = $1`, [us.id]);
      await this.#close(tx, l.id, l.trunk_id); await log('trunk.join_declined');
      return true;
    }
    if (e.type === 'left') {
      await tx.q(`UPDATE trunk_participants SET status = 'left', to_seq = $2 WHERE id = $1`, [them.id, Number(t.next_seq) - 1]);
      await tx.q(`UPDATE links SET status = 'closed' WHERE id = $1`, [l.id]); await tx.q(`DELETE FROM link_outbox WHERE link_id = $1`, [l.id]);
      await note(`${who} left.`); await log('trunk.leave');
      return true;
    }
    if (l.status !== 'active') return false;
    const stop = e.type === 'suspended';
    if (stop ? t.status === 'open' : t.status === 'suspended' && t.suspended_by === l.peer_org) {
      await tx.q(`UPDATE trunks SET status = $2, suspended_by = $3 WHERE id = $1`, [l.trunk_id, stop ? 'suspended' : 'open', stop ? l.peer_org : null]);
      await note(`${them.org_name} ${stop ? 'suspended' : 'resumed'} this trunk.`); await log(stop ? 'trunk.suspend' : 'trunk.resume');
    }
    return true;
  }
  async #close(tx: Tx, linkId: string, trunkId: string) {
    await tx.q(`UPDATE links SET status = 'closed' WHERE id = $1`, [linkId]); await tx.q(`DELETE FROM link_outbox WHERE link_id = $1`, [linkId]);
    await tx.q(`UPDATE trunks SET status = 'closed' WHERE id = $1`, [trunkId]);
  }

  // ---------- sending ----------
  /** Puts something in line for the other server, in the same transaction as what happened here. Does nothing for a local trunk. */
  async queue(tx: Tx, orgId: string, trunkId: string, e: Out) {
    const [l] = await tx.q(`UPDATE links SET out_n = out_n + 1, next_try_at = CASE WHEN tries = 0 THEN now() ELSE next_try_at END WHERE trunk_id = $1 AND org_id = $2 AND status = ANY($3) RETURNING id, out_n`, [trunkId, orgId, e.type === 'message' ? ['active'] : ['pending', 'active']]);
    if (!l) return;
    await tx.q(`INSERT INTO link_outbox (link_id, n, org_id, body) VALUES ($1,$2,$3,$4)`, [l.id, l.out_n, orgId, await this.svc.kit.sealFor(tx, orgId, JSON.stringify(e), `link-out:${l.id}:${l.out_n}`)]);
  }
  /** A person here said yes or no to the group at the other end. */
  async decided(tx: Tx, trunkId: string, orgId: string, peerOrg: string, accept: boolean) {
    const [l] = await tx.q(`SELECT id FROM links WHERE trunk_id = $1 AND org_id = $2 AND peer_org = $3 AND status = 'pending'`, [trunkId, orgId, peerOrg]);
    if (!l) return;
    if (accept) await tx.q(`UPDATE links SET status = 'active' WHERE id = $1`, [l.id]);
    await this.queue(tx, orgId, trunkId, { type: accept ? 'approved' : 'declined' });
    if (!accept) await tx.q(`UPDATE links SET status = 'closed' WHERE id = $1`, [l.id]); // the outbox still goes out
  }
  async acted(tx: Tx, orgId: string, trunkId: string, action: 'suspend' | 'resume' | 'leave') {
    await this.queue(tx, orgId, trunkId, { type: { suspend: 'suspended', resume: 'resumed', leave: 'left' }[action] });
    if (action === 'leave') await tx.q(`UPDATE links SET status = 'closed', secret = NULL WHERE trunk_id = $1 AND org_id = $2`, [trunkId, orgId]);
  }

  start(log: (m: string) => void) {
    if (!this.svc.cfg.links) return;
    const go = () => this.tick().catch((e) => log(e.message));
    this.#timer = setInterval(go, 5000);
    this.svc.db.onNotify((p) => { if (p.kind === 'trunk' || p.kind === 'state') go(); });
  }
  stop() { clearInterval(this.#timer); }
  async tick() {
    if (this.#busy) { this.#again = true; return; }
    this.#busy = true;
    try { do { this.#again = false; await this.#round(); } while (this.#again); } finally { this.#busy = false; }
  }
  async #round() {
    // Taken for a minute at a time, so several servers can share the work and a crash loses nothing.
    const due = await this.svc.db.asSystem((tx) => tx.q(`UPDATE links SET next_try_at = now() + interval '60 seconds' WHERE id IN (SELECT l.id FROM links l WHERE l.next_try_at <= now() AND EXISTS (SELECT 1 FROM link_outbox o WHERE o.link_id = l.id) LIMIT 20 FOR UPDATE SKIP LOCKED) RETURNING id`));
    await Promise.all(due.map((d) => this.#deliver(d.id).catch(() => {})));
  }
  async #deliver(id: string) {
    for (let i = 0; i < 50; i++) {
      const job = await this.svc.db.asSystem(async (tx) => {
        const [l] = await tx.q(`SELECT * FROM links WHERE id = $1`, [id]), [o] = await tx.q(`SELECT *, created_at < now() - make_interval(days => $2) AS old FROM link_outbox WHERE link_id = $1 ORDER BY n LIMIT 1`, [id, GIVE_UP_DAYS]);
        return l && o ? { l, o, me: await this.#identity(tx, l.org_id), event: JSON.parse((await this.svc.kit.openFor(tx, l.org_id, o.body, `link-out:${id}:${o.n}`)).toString()) } : null;
      });
      if (!job) { await this.svc.db.asSystem((tx) => tx.q(`UPDATE links SET next_try_at = now() WHERE id = $1`, [id])); return; }
      const { l, o, me } = job, n = Number(o.n), env = { link: l.wire_id as string, from: me.thumb, to: l.peer_thumb as string, n };
      let status = 0, answer: any = {};
      try { const r = await this.#call(me, l.peer_sign, l.peer_url, '/link/v1/events', { v: 1, ...env, ...box(l.peer_box, job.event, eventContext(env)) }); status = r.status; answer = r.body; } catch { /* no answer we can trust: try again later */ }
      const more = await this.svc.db.asSystem(async (tx) => {
        const drop = (upTo: number) => tx.q(`DELETE FROM link_outbox WHERE link_id = $1 AND n <= $2`, [id, upTo]), [t] = await tx.q(`SELECT * FROM trunks WHERE id = $1 FOR UPDATE`, [l.trunk_id]);
        const got = status === 200 ? n : status === 409 && answer.expect > n ? answer.expect - 1 : status === 422 ? n : 0;
        if (got) {
          await drop(got); await tx.q(`UPDATE links SET tries = 0, failing_since = NULL, last_ok_at = now(), next_try_at = now() + interval '60 seconds' WHERE id = $1`, [id]);
          if (status === 422 && job.event.type === 'message') await this.svc.kit.trunkNote(tx, t, 'The other server refused one message, so nobody there saw it.');
          return true;
        }
        if (status === 410 || o.old) {
          await drop(Number.MAX_SAFE_INTEGER);
          if (l.status !== 'closed') {
            await tx.q(`UPDATE links SET status = 'closed' WHERE id = $1`, [id]);
            await tx.q(`UPDATE trunk_participants SET status = 'left', to_seq = $3 WHERE trunk_id = $1 AND org_id = $2`, [l.trunk_id, l.peer_org, Number(t.next_seq) - 1]);
            await this.svc.kit.trunkNote(tx, t, o.old ? `Their server did not answer for ${GIVE_UP_DAYS} days, so this connection has ended.` : 'The other side has ended this connection.');
          }
          return false;
        }
        await tx.q(`UPDATE links SET tries = tries + 1, failing_since = coalesce(failing_since, now()), next_try_at = now() + make_interval(secs => $2) WHERE id = $1`, [id, WAITS[Math.min(l.tries, WAITS.length - 1)]]);
        return false;
      });
      if (!more) { await this.svc.kit.tell(l.org_id); return; }
    }
    await this.svc.db.asSystem((tx) => tx.q(`UPDATE links SET next_try_at = now() WHERE id = $1`, [id])); // more is waiting: next round
    this.#again = true;
  }
}
