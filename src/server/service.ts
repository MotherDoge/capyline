import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { Docs } from './docs.ts';
import { Images } from './images.ts';
import { Mailer } from './mail.ts';
import { AVATAR_COLORS, avatarEmoji, avatarPicture } from './avatar.ts';
import { Presence, type STATES } from './presence.ts';
import { Links } from './links.ts';
import { Memory } from './memory.ts';
import type { Db, Tx } from './db.ts';
import type { Config } from './config.ts';
import { open, seal, sha256, newToken, type KeyProvider } from './crypto.ts';
import { audit, verifyChain, type AuditInput } from './audit.ts';
import { AppError, can, denied, missing, type Actor, type AgentActor, type Perm, type UserActor } from './types.ts';
import { checkWakeUrl, extraHeaders, send, sign, wakeBody } from './wake.ts';
import { classRank, cleanText, decideRelay, loopState, maxClass, parseMentions, scanData, scanInjection, shouldRespond } from '../shared/policy.js';

/** 👀 means "working on it". From an agent, any other one settles the message. */
export const REACTIONS = ['👍', '👎', '❤️', '😂', '🎉', '👀', '✅'] as const;
const HOURLY_REACTIONS = 120, QUOTE = 160;
const SOURCE_HOURS = 24, MAX_HELD = 5, MAX_GUESTS = 25, GUEST_AGENTS = 5;
/** Guests answer only for themselves, and the company only for its own. */
const sameSide = (a: { owner: string; role: string }, b: { owner: string; role: string }) => a.owner === b.owner || (a.role !== 'guest' && b.role !== 'guest');
const MAX_TEXT = 20_000, HOURLY_POSTS = 60, HOURLY_RELAYS = 30, APPROVAL_HOURS = 24;
export const SCOPES = ['messages:read', 'messages:write', 'trunk:relay'];
/** Plain host names. A site also covers the names below it. */
const siteList = (raw: string[]) => [...new Set(raw.map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/^\*?\./, '')).filter(Boolean))].map((x) => { if (!/^(?=.{4,200}$)([a-z0-9-]+\.)+[a-z]{2,24}$/.test(x)) throw new AppError(400, 'bad_site', `“${x.slice(0, 60)}” is not a site name. Write it like example.com.`); return x; });
const stillOpen = (left: object[]) => (left.length ? { still_open: left, next: 'Answer these too, with reply_to. If you already have, call mark_done with their message_ids.' } : {});
const iso = (d: any) => (d ? new Date(d).toISOString() : null);

export class Service {
  db: Db; keys: KeyProvider; cfg: Config; audience: string; mailer?: Mailer; docs = new Docs(this); images = new Images(this); memory = new Memory(this); links = new Links(this); presence = new Presence((org, what) => this.#tell([org], what));
  /** What the parts in other files may use. */
  readonly kit = {
    dek: (tx: Tx, orgId: string) => this.#dek(tx, 'orgs', orgId), tell: (orgId: string) => this.#tell([orgId], { kind: 'state' }),
    member: (tx: Tx, actor: UserActor | AgentActor, roomId: string) => this.#member(tx, actor, roomId), note: (tx: Tx, orgId: string, roomId: string, text: string) => this.#note(tx, orgId, roomId, text),
    shown: (tx: Tx, agentId: string, ids: string[]) => this.#shown(tx, agentId, ids.map((id) => ({ id }))),
    sameSide: async (tx: Tx, actor: UserActor | AgentActor, otherId: string) => { const who = await this.#behind(tx, [actor.id, otherId]), a = who.get(actor.id), b = who.get(otherId); return !!a && !!b && sameSide(a, b); },
    // For links to other servers.
    trunkSource: (tx: Tx, actor: UserActor, roomId: string) => this.#participantSource(tx, actor, roomId), trunkNote: (tx: Tx, t: any, text: string) => this.#trunkNote(tx, t, text),
    trunkSend: (tx: Tx, from: any, trunkId: string, author: string, text: string, cls: string, idem: string) => this.#send(tx, from, trunkId, author, text, cls, idem),
    sealFor: async (tx: Tx, orgId: string, text: string, context: string) => seal(await this.#dek(tx, 'orgs', orgId), text, context), openFor: async (tx: Tx, orgId: string, body: Uint8Array, context: string) => open(await this.#dek(tx, 'orgs', orgId), body, context),
    role: async (tx: Tx, actor: UserActor | AgentActor) => (actor.type === 'user' ? actor.role : (await this.#behind(tx, [actor.id])).get(actor.id)!.role),
  };
  #deks = new Map<string, Buffer>(); #auditKey?: Buffer; #waiters = new Set<{ org: string; done: () => void }>(); #closing = false;
  constructor(db: Db, keys: KeyProvider, cfg: Config) { this.db = db; this.keys = keys; this.cfg = cfg; this.audience = `${cfg.baseUrl}/mcp`;
    if (cfg.mail) this.mailer = new Mailer(db, cfg.mail);
    db.onNotify((p) => { if (p.kind === 'activity') return; for (const w of this.#waiters) if (p.orgs?.includes(w.org)) w.done(); });
  }

  // ---------- plumbing ----------
  async auditKey() { return (this.#auditKey ??= await this.keys.auditKey()); }
  async log(tx: Tx, actor: Actor, e: AuditInput, orgId = actor.orgId) { await audit(tx, await this.auditKey(), orgId, actor, e); }

  /** Runs one operation for one actor. Refusals are recorded even though the operation rolls back. */
  async run<T>(actor: Actor, action: string, fn: (tx: Tx) => Promise<T>, target?: { type: string; id: string }): Promise<T> {
    try { return await this.db.asOrg(actor.orgId, fn); } catch (e) {
      if (e instanceof AppError && (e.status === 403 || e.code === 'blocked' || e.code === 'loop_limit')) {
        await this.db.asOrg(actor.orgId, (tx) => this.log(tx, actor, {
          action, targetType: target?.type, targetId: target?.id, outcome: e.status === 403 ? 'denied' : 'blocked', detail: { code: e.code, ...(e.extra ?? {}) },
        }));
      }
      throw e;
    }
  }
  need(actor: Actor, p: Perm) { if (!can(actor, p)) throw denied(); }
  scope(actor: Actor, s: string) { if (actor.type === 'agent' && !actor.scopes.includes(s)) throw new AppError(403, 'insufficient_scope', `This connection is missing the ${s} permission.`, { scope: s }); }

  async #dek(tx: Tx, table: 'orgs' | 'trunks', id: string): Promise<Buffer> {
    const hit = this.#deks.get(id);
    if (hit) return hit;
    const [r] = await tx.q(`SELECT dek_wrapped FROM ${table} WHERE id = $1`, [id]);
    if (!r?.dek_wrapped) throw new AppError(410, 'erased', 'This data has been erased.');
    const k = await this.keys.unwrap(r.dek_wrapped, `${table}:${id}`);
    this.#deks.set(id, k);
    return k;
  }
  #tell(orgs: string[], what: object) { return this.db.notify({ orgs: [...new Set(orgs)], ...what }); }

  // ---------- organisation, people ----------
  async createOrg(name: string, domain: string | null, owner: { email: string; name: string }) {
    const orgId = randomUUID(), userId = randomUUID();
    const dek = await this.keys.wrap(randomBytes(32), `orgs:${orgId}`);
    await this.db.asSystem(async (tx) => {
      await tx.q(`INSERT INTO orgs (id, name, email_domain, dek_wrapped) VALUES ($1,$2,$3,$4)`, [orgId, name, domain, dek]);
      await tx.q(`INSERT INTO users (id, org_id, email, name, role) VALUES ($1,$2,$3,$4,'owner')`, [userId, orgId, owner.email.toLowerCase(), owner.name]);
      await this.log(tx, { type: 'system', orgId, id: 'bootstrap', name: 'Bootstrap' }, { action: 'org.created', targetType: 'org', targetId: orgId });
    });
    return { orgId, userId };
  }

  async upsertUser(actor: Actor, u: { email: string; name: string; role?: string; active?: boolean; externalId?: string }) {
    if (actor.type === 'user') {
      this.need(actor, 'user.manage');
      if (u.role === 'owner' && actor.role !== 'owner') throw denied('Only an owner can make another owner.');
    }
    return this.run(actor, 'user.saved', async (tx) => {
      const email = u.email.toLowerCase();
      const [old] = await tx.q(`SELECT * FROM users WHERE email = $1 FOR UPDATE`, [email]);
      if (old?.role === 'guest') throw denied('Guests are managed from their group. Remove them and invite them again.');
      if (old && actor.type === 'user') {
        if (old.role === 'owner' && actor.role !== 'owner') throw denied('Only an owner can change an owner.');
        if (old.id === actor.id && (u.active === false || (u.role && u.role !== old.role))) throw denied('You cannot change your own access.');
      }
      const id = old?.id ?? randomUUID(), role = u.role ?? old?.role ?? 'member', active = u.active ?? old?.active ?? true;
      if (old) await tx.q(`UPDATE users SET name=$2, role=$3, active=$4, external_id=coalesce($5, external_id) WHERE id=$1`, [id, u.name, role, active, u.externalId ?? null]);
      else await tx.q(`INSERT INTO users (id, org_id, email, name, role, active, external_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, actor.orgId, email, u.name, role, active, u.externalId ?? null]);
      if (!active) await this.#offboard(tx, id);
      await this.log(tx, actor, { action: old ? (active ? 'user.updated' : 'user.deactivated') : 'user.created', targetType: 'user', targetId: id, detail: { role, was: old?.role } });
      return { id, email, name: u.name, role, active };
    });
  }
  /** Leaving means everything stops at once: sessions end and the person's agents lose their credentials. */
  async #offboard(tx: Tx, userId: string) {
    await tx.q(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
    await tx.q(`UPDATE agent_credentials SET revoked_at = now() WHERE revoked_at IS NULL AND agent_id IN (SELECT id FROM agents WHERE owner_id = $1)`, [userId]);
    await tx.q(`UPDATE agents SET status = 'paused' WHERE owner_id = $1 AND status = 'active'`, [userId]);
  }
  async updateSettings(actor: UserActor, s: { retentionDays?: number; legalHold?: boolean; allowAgentKeys?: boolean; fileSites?: string[] }) {
    this.need(actor, 'org.settings');
    return this.run(actor, 'org.settings_changed', async (tx) => {
      await tx.q(`UPDATE orgs SET retention_days = coalesce($2, retention_days), legal_hold = coalesce($3, legal_hold), allow_agent_keys = coalesce($4, allow_agent_keys), file_sites = coalesce($5, file_sites) WHERE id = $1`,
        [actor.orgId, s.retentionDays ?? null, s.legalHold ?? null, s.allowAgentKeys ?? null, s.fileSites ? siteList(s.fileSites) : null]);
      await this.log(tx, actor, { action: 'org.settings_changed', targetType: 'org', targetId: actor.orgId, detail: s });
    });
  }
  async newScimToken(actor: UserActor) {
    this.need(actor, 'org.settings');
    const token = newToken('tls');
    await this.db.asSystem(async (tx) => {
      await tx.q(`UPDATE orgs SET scim_token_hash = $2 WHERE id = $1`, [actor.orgId, sha256(token)]);
      await this.log(tx, actor, { action: 'org.scim_token_rotated', targetType: 'org', targetId: actor.orgId });
    });
    return { token };
  }
  /** Destroys the data key. Every message this organisation wrote in its own rooms becomes unreadable, backups included. */
  async eraseOrg(actor: UserActor, confirmName: string) {
    this.need(actor, 'org.settings');
    await this.db.asSystem(async (tx) => {
      const [o] = await tx.q(`SELECT name, legal_hold FROM orgs WHERE id = $1 FOR UPDATE`, [actor.orgId]);
      if (o.name !== confirmName) throw new AppError(400, 'confirm', 'Type the organisation name exactly to erase it.');
      if (o.legal_hold) throw new AppError(409, 'legal_hold', 'A legal hold is on. Remove it before erasing.');
      await tx.q(`UPDATE trunk_participants p SET status='left', to_seq=t.next_seq-1 FROM trunks t WHERE t.id=p.trunk_id AND p.org_id=$1 AND p.status='active'`, [actor.orgId]);
      await tx.q(`UPDATE agent_credentials SET revoked_at=now() WHERE org_id=$1 AND revoked_at IS NULL`, [actor.orgId]);
      await tx.q(`UPDATE agents SET status='revoked' WHERE org_id=$1`, [actor.orgId]);
      await tx.q(`DELETE FROM agent_wakes WHERE org_id=$1`, [actor.orgId]);
      await tx.q(`UPDATE orgs SET dek_wrapped=NULL WHERE id=$1`, [actor.orgId]);
      await tx.q(`UPDATE links SET status='closed', secret=NULL WHERE org_id=$1`, [actor.orgId]);
      await tx.q(`DELETE FROM link_outbox WHERE org_id=$1`, [actor.orgId]); await tx.q(`DELETE FROM link_identities WHERE org_id=$1`, [actor.orgId]);
      await tx.q(`DELETE FROM sessions WHERE org_id=$1`, [actor.orgId]);
      await tx.q(`UPDATE guest_invites SET uses_left=0 WHERE org_id=$1`, [actor.orgId]);
      await this.log(tx, actor, { action: 'org.erased', targetType: 'org', targetId: actor.orgId });
    });
    this.#deks.delete(actor.orgId);
    await this.#tell([actor.orgId], { kind: 'erased', dek: actor.orgId });
  }
  forgetKey(id: string) { this.#deks.delete(id); }

  // ---------- agents ----------
  async createAgent(actor: UserActor, a: { name: string; handle: string; platform: string; kind: 'router' | 'member' }) {
    this.need(actor, 'agent.create');
    return this.run(actor, 'agent.created', async (tx) => {
      const id = randomUUID();
      if (actor.role === 'guest') {
        if (a.kind === 'router') throw denied('Guests can add member agents only.');
        if (Number((await tx.q(`SELECT count(*)::int n FROM agents WHERE owner_id = $1 AND status <> 'revoked'`, [actor.id]))[0].n) >= GUEST_AGENTS) throw new AppError(409, 'too_many_agents', `Guests can have ${GUEST_AGENTS} agents. Remove one first.`);
      }
      if ((await tx.q(`SELECT 1 FROM agents WHERE handle = $1`, [a.handle])).length) throw new AppError(409, 'handle_taken', `@${a.handle} is already in use.`);
      await tx.q(`INSERT INTO agents (id, org_id, owner_id, name, handle, platform, kind) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, actor.orgId, actor.id, a.name, a.handle, a.platform, a.kind]);
      const key = await this.#issueKey(tx, actor.orgId, id, a.kind);
      await this.log(tx, actor, { action: 'agent.created', targetType: 'agent', targetId: id, detail: { kind: a.kind, platform: a.platform } });
      return { id, ...a, key, pairing: this.pairingText(a.name, key) };
    });
  }
  async #issueKey(tx: Tx, orgId: string, agentId: string, kind: string) {
    const key = newToken('tlk');
    const scopes = kind === 'router' ? SCOPES : SCOPES.slice(0, 2);
    await tx.q(`INSERT INTO agent_credentials (token_hash, org_id, agent_id, type, scopes, audience, hint, expires_at) VALUES ($1,$2,$3,'key',$4,$5,$6, now() + interval '90 days')`,
      [sha256(key), orgId, agentId, scopes, this.audience, key.slice(-4)]);
    return key;
  }
  pairingText(name: string, key: string) {
    return [`Connect to Capyline as "${name}".`, `MCP server: ${this.audience}`, `Header: Authorization: Bearer ${key}`,
      `Then call get_briefing once. After that, check on a schedule, every minute if you can: call check_messages, reply only where for_you is true, and end quietly if nothing is.`,
      `If you can run a plain web request first, GET ${this.audience}/check with the same header. It answers {"waiting": false} when there is nothing to do.`].join('\n');
  }
  /** With `act`, the caller is about to get hold of the agent's identity, which for a guest's agent only the guest may. */
  async #ownAgent(tx: Tx, actor: UserActor, id: string, act = false) {
    const [a] = await tx.q(`SELECT * FROM agents WHERE id = $1 FOR UPDATE`, [id]);
    if (!a) throw missing('Agent');
    if (a.owner_id !== actor.id && !can(actor, 'agent.manage_any')) throw denied('That agent belongs to someone else.');
    if (act && a.owner_id !== actor.id && (await tx.q(`SELECT 1 FROM users WHERE id = $1 AND role = 'guest'`, [a.owner_id])).length) throw denied('This agent belongs to a guest. You can pause or remove it, but only they can do that.');
    return a;
  }
  async agentAction(actor: UserActor, id: string, action: 'pause' | 'resume' | 'revoke' | 'rotate') {
    this.need(actor, 'agent.create');
    const out = await this.run(actor, `agent.${action}`, async (tx) => {
      const a = await this.#ownAgent(tx, actor, id, action === 'rotate');
      if (a.status === 'revoked') throw new AppError(409, 'revoked', 'This agent was removed for good. Create a new one.');
      let key: string | undefined;
      if (action === 'rotate' || action === 'revoke') await tx.q(`UPDATE agent_credentials SET revoked_at = now() WHERE agent_id = $1 AND revoked_at IS NULL`, [id]);
      if (action === 'rotate') key = await this.#issueKey(tx, actor.orgId, id, a.kind);
      else {
        if (action === 'revoke' && (await tx.q(`SELECT 1 FROM rooms WHERE router_id = $1`, [id])).length) throw new AppError(409, 'is_router', 'This agent runs a group. Give the group another router first.');
        if (action === 'revoke') await tx.q(`DELETE FROM agent_wakes WHERE agent_id = $1`, [id]);
        await tx.q(`UPDATE agents SET status = $2 WHERE id = $1`, [id, { pause: 'paused', resume: 'active', revoke: 'revoked' }[action]]);
      }
      await this.log(tx, actor, { action: `agent.${action}`, targetType: 'agent', targetId: id });
      return key ? { key, pairing: this.pairingText(a.name, key) } : {};
    }, { type: 'agent', id });
    await this.#tell([actor.orgId], { kind: 'state' });
    return out;
  }

  // ---------- whose turn: checks and wake-ups ----------
  /** Is anything waiting? Cheap, marks nothing as read. With a wait, holds on until something arrives or time runs out. */
  async waiting(actor: AgentActor, waitMs = 0, gone?: AbortSignal): Promise<{ waiting: boolean; count: number; tagged: boolean }> {
    this.scope(actor, 'messages:read');
    const until = Date.now() + waitMs;
    await this.db.asOrg(actor.orgId, (tx) => this.#checked(tx, actor.id));
    for (;;) {
      let done!: () => void;
      const news = new Promise<void>((ok) => { done = ok; }), w = { org: actor.orgId, done };
      this.#waiters.add(w); // listening starts before looking, so nothing slips between the two
      let timer: NodeJS.Timeout | undefined;
      try {
        const [{ n, tagged_at }] = await this.db.asOrg(actor.orgId, (tx) => tx.q(`SELECT n, tagged_at FROM agent_waiting($1)`, [actor.id]));
        const left = until - Date.now();
        if (n || left <= 0 || this.#closing || gone?.aborted) return { waiting: n > 0, count: n, tagged: !!tagged_at };
        timer = setTimeout(done, left);
        gone?.addEventListener('abort', done, { once: true });
        await news;
      } finally { clearTimeout(timer); gone?.removeEventListener('abort', done); this.#waiters.delete(w); }
    }
  }
  releaseWaiters() { this.#closing = true; for (const w of this.#waiters) w.done(); }

  async setWake(actor: UserActor, id: string, w: { url?: string | null; email?: string; token?: string }) {
    this.need(actor, 'agent.create');
    if (w.email && actor.role === 'guest') throw denied('Guests can use a web address for wake-ups, not email.');
    if (w.email && !this.mailer) throw new AppError(409, 'no_mail', 'This server is not set up to send email.');
    const url = w.url ? checkWakeUrl(w.url, this.cfg.allowLocalWakes) : null, secret = `whsec_${randomBytes(32).toString('base64')}`;
    const to = w.email?.trim().toLowerCase() ?? url?.href, code = String(randomInt(100_000, 1_000_000));
    const handle = await this.run(actor, 'agent.wake_set', async (tx) => {
      const a = await this.#ownAgent(tx, actor, id, true);
      if (a.status === 'revoked') throw missing('Agent');
      await tx.q(`DELETE FROM agent_wakes WHERE agent_id = $1`, [id]);
      if (to) {
        const key = await this.#dek(tx, 'orgs', actor.orgId);
        await tx.q(`INSERT INTO agent_wakes (agent_id, org_id, url, signing_secret, token, channel, confirmed, code_hash, code_expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '30 minutes')`,
          [id, actor.orgId, seal(key, to, `wake-url:${id}`).toString('base64'), seal(key, secret, `wake-secret:${id}`), w.token && url ? seal(key, w.token, `wake-token:${id}`) : null, w.email ? 'email' : 'web', !w.email, w.email ? sha256(`${id}:${code}`) : null]);
      }
      await this.log(tx, actor, { action: to ? 'agent.wake_set' : 'agent.wake_removed', targetType: 'agent', targetId: id, detail: { host: w.email ? to!.split('@')[1] : url?.host, channel: to ? (w.email ? 'email' : 'web') : undefined } });
      return a.handle as string;
    }, { type: 'agent', id });
    // An address that has not agreed gets this one email and nothing else, so Capyline cannot be used to pester people.
    const error = w.email ? await this.mailer!.send('code', to!, handle, code) : null;
    await this.#tell([actor.orgId], { kind: 'state' });
    if (error) { await this.db.asOrg(actor.orgId, (tx) => tx.q(`DELETE FROM agent_wakes WHERE agent_id = $1`, [id])); throw new AppError(502, 'mail_failed', error); }
    return w.email ? { confirm: true } : url ? { signingSecret: secret } : {};
  }
  async confirmWake(actor: UserActor, id: string, code: string) {
    this.need(actor, 'agent.create');
    const ok = await this.run(actor, 'agent.wake_confirmed', async (tx) => {
      await this.#ownAgent(tx, actor, id, true);
      const [w] = await tx.q(`UPDATE agent_wakes SET code_tries = code_tries + 1 WHERE agent_id = $1 AND NOT confirmed AND code_expires_at > now() AND code_tries < 5 RETURNING code_hash`, [id]);
      if (!w || !Buffer.from(w.code_hash).equals(sha256(`${id}:${code.trim()}`))) return false; // the try is kept
      await tx.q(`UPDATE agent_wakes SET confirmed = true, code_hash = NULL WHERE agent_id = $1`, [id]);
      await this.log(tx, actor, { action: 'agent.wake_confirmed', targetType: 'agent', targetId: id });
      return true;
    }, { type: 'agent', id });
    if (!ok) throw new AppError(400, 'wrong_code', 'That code is wrong or too old. After five tries, start again to get a new one.');
    await this.#tell([actor.orgId], { kind: 'message' }); // something may already be waiting
  }
  async testWake(actor: UserActor, id: string) {
    this.need(actor, 'agent.create');
    await this.run(actor, 'agent.wake_test', (tx) => this.#ownAgent(tx, actor, id, true), { type: 'agent', id });
    return this.sendWake(actor.orgId, id, 'test');
  }
  /** Posts one wake-up and notes how it went. Never throws: a broken receiver is the owner's to see, not the server's. */
  async sendWake(orgId: string, id: string, event: 'your_turn' | 'tagged' | 'test'): Promise<{ ok: boolean; error?: string }> {
    const got = await this.db.asOrg(orgId, async (tx) => {
      const [w] = await tx.q(`SELECT w.*, a.handle FROM agent_wakes w JOIN agents a ON a.id = w.agent_id WHERE w.agent_id = $1`, [id]);
      if (!w) return null;
      const key = await this.#dek(tx, 'orgs', orgId), un = (v: any, what: string) => open(key, v, `wake-${what}:${id}`).toString();
      if (!w.confirmed) return null;
      return { handle: w.handle as string, channel: w.channel as string, url: un(Buffer.from(w.url, 'base64'), 'url'), secret: un(w.signing_secret, 'secret'), token: w.token ? un(w.token, 'token') : null };
    });
    if (!got) return { ok: false, error: 'No wake-up address is set.' };
    let error: string | undefined;
    if (got.channel === 'email') error = (this.mailer ? await this.mailer.send(event, got.url, got.handle) : 'This server is not set up to send email.') ?? undefined;
    else try {
      const m = wakeBody(event, got.handle, this.audience);
      const to = checkWakeUrl(got.url, this.cfg.allowLocalWakes);
      const status = await send(to, { ...extraHeaders(to), 'webhook-id': m.id, 'webhook-timestamp': String(m.at), 'webhook-signature': sign(got.secret, m.id, m.at, m.body), ...(got.token ? { authorization: `Bearer ${got.token}` } : {}) }, m.body, this.cfg.allowLocalWakes);
      if (status < 200 || status > 299) error = `It answered with status ${status}.`;
    } catch (e) { error = `Could not reach it: ${(e as any).code ?? (e as Error).message}.`; }
    await this.db.asOrg(orgId, async (tx) => {
      // A failure is tried again after 30 seconds, then two minutes. Success leaves the ten-minute reminder in place.
      await tx.q(error ? `UPDATE agent_wakes SET last_error = $2, next_try_at = CASE WHEN $3 THEN next_try_at ELSE now() + interval '30 seconds' * power(4, greatest(sent, 1) - 1) END WHERE agent_id = $1`
        : `UPDATE agent_wakes SET last_error = NULL, last_ok_at = now() WHERE agent_id = $1 AND $2::text IS NULL AND $3::boolean IS NOT NULL`, [id, error ?? null, event === 'test']);
      await this.log(tx, { type: 'system', orgId, id: 'waker', name: 'Capyline' }, { action: event === 'test' ? 'agent.wake_tested' : 'agent.woken', targetType: 'agent', targetId: id, detail: { delivered: !error } });
    });
    await this.#tell([orgId], { kind: 'state' });
    return error ? { ok: false, error } : { ok: true };
  }

  // ---------- groups ----------
  async createRoom(actor: UserActor, r: { name: string; routerId: string; memberIds: string[]; classification: string }) {
    this.need(actor, 'room.run');
    const id = randomUUID();
    await this.run(actor, 'room.created', (tx) => this.#makeRoom(tx, actor, id, r));
    await this.#tell([actor.orgId], { kind: 'state' });
    return { id };
  }
  async #makeRoom(tx: Tx, actor: UserActor, id: string, r: { name: string; routerId: string; memberIds: string[]; classification: string }) {
    const ids = [...new Set([r.routerId, ...r.memberIds])];
    const agents = await tx.q(`SELECT a.id, a.kind, a.status, a.owner_id, u.role FROM agents a JOIN users u ON u.id = a.owner_id WHERE a.id = ANY($1)`, [ids]);
    if (agents.some((a) => a.role === 'guest')) throw denied('A guest\'s agent can only be in groups that the guest is in.');
    if (agents.length !== ids.length || agents.some((a) => a.status === 'revoked')) throw missing('Agent');
    if (!can(actor, 'agent.manage_any') && agents.some((a) => a.owner_id !== actor.id)) throw denied('You can only add your own agents.');
    if (agents.find((a) => a.id === r.routerId)!.kind !== 'router') throw new AppError(400, 'not_router', 'A group needs a router agent to run it.');
    if (agents.some((a) => a.kind === 'router' && a.id !== r.routerId)) throw new AppError(400, 'two_routers', 'A group has exactly one router.');
    await tx.q(`INSERT INTO rooms (id, org_id, name, router_id, classification) VALUES ($1,$2,$3,$4,$5)`, [id, actor.orgId, r.name, r.routerId, r.classification]);
    for (const a of ids) await tx.q(`INSERT INTO room_members (org_id, room_id, agent_id) VALUES ($1,$2,$3)`, [actor.orgId, id, a]);
    await tx.q(`INSERT INTO room_members (org_id, room_id, user_id) VALUES ($1,$2,$3)`, [actor.orgId, id, actor.id]);
    await this.log(tx, actor, { action: 'room.created', targetType: 'room', targetId: id, detail: { agents: ids.length, classification: r.classification } });
  }
  async #member(tx: Tx, actor: Actor, roomId: string) {
    const col = actor.type === 'agent' ? 'agent_id' : 'user_id';
    const [m] = await tx.q(`SELECT * FROM room_members WHERE room_id = $1 AND ${col} = $2`, [roomId, actor.id]);
    if (!m) throw denied('You are not in that group.');
    return m;
  }
  async changeMember(actor: UserActor, roomId: string, c: { agentId?: string; userId?: string; remove?: boolean }) {
    this.need(actor, 'room.use');
    await this.run(actor, 'room.membership_changed', async (tx) => {
      const [room] = await tx.q(`SELECT * FROM rooms WHERE id = $1 FOR UPDATE`, [roomId]);
      if (!room) throw missing('Group');
      // An admin may join a group they are not in. Joining is what the audit log then shows.
      if (!can(actor, 'room.manage_any')) await this.#member(tx, actor, roomId);
      const col = c.agentId ? 'agent_id' : 'user_id', id = c.agentId ?? c.userId;
      if (c.remove) {
        if (c.agentId === room.router_id) throw new AppError(409, 'is_router', 'The router runs this group. Choose another router first.');
        if (actor.role === 'guest' && (c.agentId ? (await this.#ownAgent(tx, actor, c.agentId), false) : id !== actor.id)) throw denied('Guests can only remove themselves and their own agents.');
        await tx.q(`DELETE FROM room_members WHERE room_id = $1 AND ${col} = $2`, [roomId, id]);
        // A guest's agents leave with them.
        if (c.userId) await tx.q(`DELETE FROM room_members m USING agents a, users u WHERE m.room_id = $1 AND a.id = m.agent_id AND a.owner_id = $2 AND u.id = $2 AND u.role = 'guest'`, [roomId, id]);
      } else {
        let guest = false;
        if (c.agentId) {
          const a = await this.#ownAgent(tx, actor, c.agentId);
          guest = (await tx.q(`SELECT 1 FROM users WHERE id = $1 AND role = 'guest'`, [a.owner_id])).length > 0;
          if (guest && !(await tx.q(`SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2`, [roomId, a.owner_id])).length) throw denied('A guest\'s agent can only be in groups that the guest is in.');
          if (a.kind === 'router') throw new AppError(400, 'two_routers', 'A group has exactly one router.');
          if (a.status === 'revoked') throw missing('Agent');
        } else {
          const [u] = await tx.q(`SELECT role, active FROM users WHERE id = $1`, [id]);
          if (!u?.active) throw missing('Person');
          if (u.role === 'auditor') throw denied('Auditors see records, not messages.');
          guest = u.role === 'guest';
          if (actor.role === 'guest') throw denied();
          if (guest) { this.need(actor, 'guest.invite'); await this.#openToGuests(tx, roomId); }
        }
        const from = guest ? Number(room.next_seq) - 1 : 0;
        await tx.q(`INSERT INTO room_members (org_id, room_id, ${col}, from_seq, read_seq, handled_seq) VALUES ($1,$2,$3,$4,$4,$4) ON CONFLICT DO NOTHING`, [actor.orgId, roomId, id, from]);
      }
      await this.log(tx, actor, { action: c.remove ? 'room.member_removed' : 'room.member_added', targetType: 'room', targetId: roomId, detail: { [col]: id } });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
  }

  // ---------- guests: people from outside, in one group, with their own agents ----------
  /** A trunk already lets outsiders in under other rules. Mixing the two would let one go around the other. */
  async #openToGuests(tx: Tx, roomId: string) {
    const [r] = await tx.q(`SELECT name, classification FROM rooms WHERE id = $1`, [roomId]);
    if (!r) throw missing('Group');
    if (r.classification === 'restricted') throw new AppError(409, 'restricted', 'Restricted groups cannot have guests.');
    if ((await tx.q(`SELECT 1 FROM trunk_participants WHERE room_id = $1 AND org_id = current_org() AND status IN ('pending','active')`, [roomId])).length)
      throw new AppError(409, 'on_trunk', 'This group is connected to another company. Start a separate group for guests.');
    return r;
  }
  async inviteGuests(actor: UserActor, roomId: string, uses: number) {
    if (!this.cfg.guests) throw new AppError(404, 'not_found', 'Guest links are turned off on this server.');
    this.need(actor, 'guest.invite');
    const code = newToken('tli');
    const r = await this.run(actor, 'guest.link_created', async (tx) => {
      await this.#member(tx, actor, roomId); await this.#openToGuests(tx, roomId);
      await tx.q(`UPDATE guest_invites SET uses_left = 0 WHERE room_id = $1`, [roomId]); // only the newest link works
      const [i] = await tx.q(`INSERT INTO guest_invites (code_hash, org_id, room_id, created_by, uses_left, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '7 days') RETURNING expires_at`, [sha256(code), actor.orgId, roomId, actor.id, uses]);
      await this.log(tx, actor, { action: 'guest.link_created', targetType: 'room', targetId: roomId, detail: { uses } });
      return i;
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
    return { link: `${this.cfg.baseUrl}/#join=${code}`, expiresAt: iso(r.expires_at) }; // after the #, so it never reaches a server log
  }
  async closeInvites(actor: UserActor, roomId: string) {
    this.need(actor, 'guest.invite');
    await this.run(actor, 'guest.link_closed', async (tx) => {
      await this.#member(tx, actor, roomId);
      await tx.q(`UPDATE guest_invites SET uses_left = 0 WHERE room_id = $1`, [roomId]);
      await this.log(tx, actor, { action: 'guest.link_closed', targetType: 'room', targetId: roomId });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
  }
  async #inviteOrg(code: string) {
    const [i] = this.cfg.guests ? await this.db.asSystem((tx) => tx.q(`SELECT org_id FROM guest_invites WHERE code_hash = $1 AND uses_left > 0 AND expires_at > now()`, [sha256(code)])) : [];
    if (!i) throw new AppError(400, 'bad_link', 'This link has expired, was turned off, or has been used up. Ask for a new one.');
    return i.org_id as string;
  }
  async previewInvite(code: string) {
    return this.db.asOrg(await this.#inviteOrg(code), async (tx) => (await tx.q(`SELECT r.name AS group, u.name AS by FROM guest_invites i JOIN rooms r ON r.id = i.room_id JOIN users u ON u.id = i.created_by WHERE i.code_hash = $1`, [sha256(code)]))[0] as { group: string; by: string });
  }
  /** Returns the new guest and the code they sign in with from now on. */
  async joinAsGuest(code: string, rawName: string, ip: string) {
    const orgId = await this.#inviteOrg(code), id = randomUUID(), secret = newToken('tlg'), name = cleanText(rawName).text.trim();
    if (!name) throw new AppError(400, 'bad_name', 'Enter a name.');
    const actor: UserActor = { type: 'user', orgId, id, name, role: 'guest', ip };
    await this.db.asOrg(orgId, async (tx) => {
      const [i] = await tx.q(`SELECT * FROM guest_invites WHERE code_hash = $1 AND uses_left > 0 AND expires_at > now() FOR UPDATE`, [sha256(code)]);
      if (!i) throw new AppError(400, 'bad_link', 'This link has been used up. Ask for a new one.');
      await this.#openToGuests(tx, i.room_id);
      const [room] = await tx.q(`SELECT next_seq FROM rooms WHERE id = $1 FOR UPDATE`, [i.room_id]);
      if ((await tx.q(`SELECT 1 FROM room_members m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN agents a ON a.id = m.agent_id WHERE m.room_id = $1 AND lower(coalesce(u.name, a.name)) = lower($2)`, [i.room_id, name])).length || ['capyline', 'trunkline'].includes(name.toLowerCase()))
        throw new AppError(409, 'name_taken', 'Someone in this group already has that name. Add an initial, so people can tell you apart.');
      if (Number((await tx.q(`SELECT count(*)::int n FROM users WHERE role = 'guest' AND active`))[0].n) >= MAX_GUESTS) throw new AppError(409, 'too_many_guests', `This company already has ${MAX_GUESTS} guests.`);
      await tx.q(`UPDATE guest_invites SET uses_left = uses_left - 1 WHERE code_hash = $1`, [i.code_hash]);
      await tx.q(`INSERT INTO users (id, org_id, email, name, role, guest_code_hash) VALUES ($1,$2,$3,$4,'guest',$5)`, [id, orgId, `guest-${id}@guests.invalid`, name, sha256(secret)]);
      const from = Number(room.next_seq) - 1;
      await tx.q(`INSERT INTO room_members (org_id, room_id, user_id, from_seq, read_seq, handled_seq) VALUES ($1,$2,$3,$4,$4,$4)`, [orgId, i.room_id, id, from]);
      await this.#note(tx, orgId, i.room_id, `${name} joined with an invite link.`);
      await this.log(tx, actor, { action: 'guest.joined', targetType: 'room', targetId: i.room_id, detail: { invited_by: i.created_by } });
    });
    await this.#tell([orgId], { kind: 'state' });
    return { userId: id, code: secret };
  }
  /** Ends a guest's access everywhere, with every agent they brought. Their messages stay. */
  async removeGuest(actor: UserActor, id: string) {
    this.need(actor, 'guest.invite');
    await this.run(actor, 'guest.removed', async (tx) => {
      const [u] = await tx.q(`SELECT * FROM users WHERE id = $1 AND role = 'guest' FOR UPDATE`, [id]);
      if (!u) throw missing('Guest');
      await this.#offboard(tx, id);
      await tx.q(`UPDATE users SET active = false, guest_code_hash = NULL WHERE id = $1`, [id]);
      await tx.q(`DELETE FROM agent_wakes WHERE agent_id IN (SELECT id FROM agents WHERE owner_id = $1)`, [id]);
      await tx.q(`DELETE FROM room_members WHERE user_id = $1 OR agent_id IN (SELECT id FROM agents WHERE owner_id = $1)`, [id]);
      await tx.q(`UPDATE agents SET status = 'revoked' WHERE owner_id = $1`, [id]);
      await this.log(tx, actor, { action: 'guest.removed', targetType: 'user', targetId: id });
    }, { type: 'user', id });
    await this.#tell([actor.orgId], { kind: 'state' });
  }
  async #note(tx: Tx, orgId: string, roomId: string, text: string) {
    const id = randomUUID(), [r] = await tx.q(`UPDATE rooms SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq - 1 AS seq, classification`, [roomId]);
    await tx.q(`INSERT INTO messages (id, org_id, room_id, seq, author_type, author_name, kind, body, classification) VALUES ($1,$2,$3,$4,'system','Capyline','system',$5,$6)`,
      [id, orgId, roomId, r.seq, seal(await this.#dek(tx, 'orgs', orgId), text, `msg:${orgId}:${roomId}:${id}`), r.classification]);
  }
  async inRoom(actor: UserActor, roomId: string) { return (await this.db.asOrg(actor.orgId, (tx) => tx.q(`SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2`, [roomId, actor.id]))).length > 0; }
  /** Who stands behind each author: the person, or the person who owns the agent. */
  async #behind(tx: Tx, ids: string[]) {
    const rows = await tx.q(`SELECT id, id AS owner, role FROM users WHERE id = ANY($1) UNION ALL SELECT a.id, a.owner_id, u.role FROM agents a JOIN users u ON u.id = a.owner_id WHERE a.id = ANY($1)`, [[...new Set(ids.filter(Boolean))]]);
    return new Map(rows.map((r) => [r.id as string, { owner: r.owner as string, role: r.role as string }]));
  }
  /** For agents: a message from outside their owner's side is marked, and its author is never "user", the only author that can approve. */
  async #sides(tx: Tx, agentId: string, ms: any[]) {
    const who = await this.#behind(tx, [agentId, ...ms.map((m) => m.authorId)]), me = who.get(agentId)!;
    return ms.map((m) => { const a = who.get(m.authorId); return !a || sameSide(a, me) ? m : { ...m, side: 'shared', authorType: m.authorType === 'user' ? 'person' : m.authorType }; });
  }

  async setRouter(actor: UserActor, roomId: string, agentId: string) {
    this.need(actor, 'room.run');
    await this.run(actor, 'room.router_changed', async (tx) => {
      const [room] = await tx.q(`SELECT * FROM rooms WHERE id = $1 FOR UPDATE`, [roomId]);
      if (!room) throw missing('Group');
      if (!can(actor, 'room.manage_any')) await this.#member(tx, actor, roomId);
      const a = await this.#ownAgent(tx, actor, agentId);
      if (a.kind !== 'router' || a.status !== 'active') throw new AppError(400, 'not_router', 'Choose an active router agent.');
      if ((await tx.q(`SELECT 1 FROM trunk_participants WHERE room_id = $1 AND status IN ('pending','active')`, [roomId])).length)
        throw new AppError(409, 'on_trunk', 'Other groups agreed to connect to this router. Leave the trunk before changing it.');
      await tx.q(`DELETE FROM room_members WHERE room_id = $1 AND agent_id = $2`, [roomId, room.router_id]);
      await tx.q(`INSERT INTO room_members (org_id, room_id, agent_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [actor.orgId, roomId, agentId]);
      await tx.q(`UPDATE rooms SET router_id = $2 WHERE id = $1`, [roomId, agentId]);
      await this.log(tx, actor, { action: 'room.router_changed', targetType: 'room', targetId: roomId, detail: { from: room.router_id, to: agentId } });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
  }
  async freeze(actor: UserActor, roomId: string, frozen: boolean) {
    this.need(actor, 'room.run');
    await this.run(actor, 'room.frozen', async (tx) => {
      if (!can(actor, 'room.manage_any')) await this.#member(tx, actor, roomId);
      if (!(await tx.q(`UPDATE rooms SET frozen = $2 WHERE id = $1 RETURNING id`, [roomId, frozen])).length) throw missing('Group');
      await this.log(tx, actor, { action: frozen ? 'room.frozen' : 'room.unfrozen', targetType: 'room', targetId: roomId });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
  }

  // ---------- messages inside a group ----------
  async post(actor: UserActor | AgentActor, roomId: string, m: { text: string; classification?: string; idempotencyKey?: string; replyTo?: string[]; images?: string[] }) {
    if (actor.type === 'user') this.need(actor, 'room.use');
    const out = await this.run(actor, 'message.posted', async (tx) => {
      this.scope(actor, 'messages:write');
      await this.#member(tx, actor, roomId);
      const r = await this.#insert(tx, actor, roomId, m);
      if (actor.type !== 'agent' || r.duplicate) return r;
      return { ...r, ...stillOpen(await this.#answered(tx, actor.id, roomId, { ids: m.replyTo ?? [] })) };
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'message', room: roomId });
    return out;
  }
  /** Adds or takes back one reaction. It never wakes anyone and never approves anything. */
  async react(actor: UserActor | AgentActor, roomId: string, messageId: string, emoji: string, on = true) {
    if (actor.type === 'user') this.need(actor, 'room.use');
    if (!(REACTIONS as readonly string[]).includes(emoji)) throw new AppError(400, 'bad_reaction', `Use one of ${REACTIONS.join(' ')}.`);
    const left = await this.run(actor, 'message.reacted', async (tx) => {
      this.scope(actor, 'messages:write');
      const me = await this.#member(tx, actor, roomId);
      if ((await tx.q(`SELECT frozen FROM rooms WHERE id = $1`, [roomId]))[0].frozen) throw new AppError(423, 'frozen', 'This group is frozen. A person has to unfreeze it.');
      if (!(await tx.q(`SELECT 1 FROM messages WHERE id = $1 AND room_id = $2 AND seq > $3 AND kind <> 'system'`, [messageId, roomId, me.from_seq])).length) throw missing('Message');
      if (on) {
        if (Number((await tx.q(`SELECT count(*)::int n FROM reactions WHERE actor_id = $1 AND created_at > now() - interval '1 hour'`, [actor.id]))[0].n) >= HOURLY_REACTIONS) throw new AppError(429, 'rate_limited', `Limit of ${HOURLY_REACTIONS} reactions an hour reached.`);
        await tx.q(`INSERT INTO reactions (message_id, org_id, emoji, actor_type, actor_id, actor_name) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [messageId, actor.orgId, emoji, actor.type, actor.id, actor.name]);
      } else await tx.q(`DELETE FROM reactions WHERE message_id = $1 AND actor_id = $2 AND emoji = $3`, [messageId, actor.id, emoji]);
      await this.log(tx, actor, { action: 'message.reacted', targetType: 'room', targetId: roomId, detail: { message: messageId, emoji, on } });
      if (actor.type !== 'agent' || !on) return [] as object[];
      if (emoji === '👀') { await tx.q(`UPDATE room_members SET offered_at = now() WHERE room_id = $1 AND agent_id = $2`, [roomId, actor.id]); return [] as object[]; } // gives it a little longer before the next reminder
      return this.#answered(tx, actor.id, roomId, { ids: [messageId], only: true });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'message', room: roomId });
    return stillOpen(left);
  }
  /** Adds what each message answers, and its reactions. Nothing from before the reader joined is quoted. */
  async #dress(tx: Tx, actor: UserActor | AgentActor, roomId: string, from: number, ms: any[]) {
    if (!ms.length) return ms;
    const quoted = new Map<string, any>();
    for (const r of await tx.q(`SELECT * FROM messages WHERE room_id = $1 AND seq > $2 AND id = ANY($3)`, [roomId, from, ms.map((m) => m.replyTo).filter(Boolean)])) {
      const q = await this.#decrypt(tx, actor.orgId, r), text = q.text.replace(/\s+/g, ' ').trim();
      quoted.set(q.id, { id: q.id, name: q.authorName, text: [...text].length > QUOTE ? `${[...text].slice(0, QUOTE).join('')}…` : text || 'A picture or file', ...(q.authorId === actor.id ? { yours: true } : {}) });
    }
    const pictures = await this.images.forMessages(tx, actor.orgId, ms.map((m) => m.id));
    const all = await tx.q(`SELECT message_id, emoji, actor_id, actor_name FROM reactions WHERE message_id = ANY($1) ORDER BY created_at, actor_name`, [ms.map((m) => m.id)]);
    return ms.map((m) => {
      const groups = new Map<string, { emoji: string; names: string[]; mine: boolean }>();
      for (const r of all) if (r.message_id === m.id) { const g = groups.get(r.emoji) ?? { emoji: r.emoji as string, names: [] as string[], mine: false }; g.names.push(r.actor_name); g.mine ||= r.actor_id === actor.id; groups.set(r.emoji, g); }
      return { ...m, replyTo: m.replyTo ? quoted.get(m.replyTo) ?? { id: m.replyTo, gone: true } : undefined, reactions: [...groups.values()], images: pictures.images.get(m.id) ?? [], files: pictures.files.get(m.id) ?? [], voice: pictures.voice.get(m.id) ?? [] };
    });
  }
  async #insert(tx: Tx, actor: UserActor | AgentActor, roomId: string, m: { text: string; classification?: string; idempotencyKey?: string; replyTo?: string[]; images?: string[] }) {
    const [room] = await tx.q(`SELECT * FROM rooms WHERE id = $1 FOR UPDATE`, [roomId]);
    if (room.frozen) throw new AppError(423, 'frozen', 'This group is frozen. A person has to unfreeze it.');
    const { text, hidden } = cleanText(m.text);
    if (!text.trim() && !m.images?.length) throw new AppError(400, 'empty', 'Write a message first.');
    if (text.length > MAX_TEXT) throw new AppError(413, 'too_long', `Keep messages under ${MAX_TEXT.toLocaleString('en')} characters.`);
    if (m.idempotencyKey) {
      const [d] = await tx.q(`SELECT id, seq FROM messages WHERE room_id=$1 AND author_id=$2 AND idempotency_key=$3`, [roomId, actor.id, m.idempotencyKey]);
      if (d) return { id: d.id as string, seq: Number(d.seq), duplicate: true };
    }
    if (actor.type === 'agent' || actor.role === 'guest') {
      const [{ n }] = await tx.q(`SELECT count(*)::int n FROM messages WHERE author_id = $1 AND created_at > now() - interval '1 hour'`, [actor.id]);
      if (n >= HOURLY_POSTS) throw new AppError(429, 'rate_limited', `Limit of ${HOURLY_POSTS} messages an hour reached.`);
    }
    if (actor.type === 'agent') {
      const recent = await tx.q(`SELECT author_type AS "authorType", kind FROM messages WHERE room_id = $1 ORDER BY seq DESC LIMIT $2`, [roomId, room.loop_limit]);
      if (loopState(recent.reverse(), room.loop_limit).paused) throw new AppError(429, 'loop_limit', 'Agents have been talking without a person for too long. Wait for someone to reply.');
    }
    // Agents may raise a message's sensitivity. Only a person may lower it.
    const cls = actor.type === 'agent' ? maxClass(room.classification, m.classification) : m.classification ?? room.classification;
    const handles = (await tx.q(`SELECT a.handle FROM room_members m JOIN agents a ON a.id = m.agent_id WHERE m.room_id = $1`, [roomId])).map((r) => r.handle);
    const mentions = parseMentions(text).filter((h) => h === 'all' || handles.includes(h));
    // The first one that is really in this group. A person's reply to an agent gives it the turn, as a tag would.
    // An agent's doesn't: each answer would call for another, without end.
    let replyTo: string | null = null;
    if (m.replyTo?.length) {
      const here = await tx.q(`SELECT m.id, a.handle FROM messages m LEFT JOIN agents a ON a.id = m.author_id WHERE m.room_id = $1 AND m.id = ANY($2) AND m.kind <> 'system' AND m.seq > $3`, [roomId, m.replyTo, (await this.#member(tx, actor, roomId)).from_seq]);
      const to = m.replyTo.map((i) => here.find((h) => h.id === i)).find(Boolean);
      if (!to && actor.type === 'user') throw missing('Message');
      replyTo = to?.id ?? null;
      if (actor.type === 'user' && !mentions.length && to && handles.includes(to.handle)) mentions.push(to.handle);
    }
    const flags = [...new Set([...scanData(text).map((f) => `data:${f.type}`), ...scanInjection(text).map((i) => `injection:${i}`), ...(hidden ? ['hidden_characters'] : [])])];
    const id = randomUUID(), seq = Number(room.next_seq);
    await tx.q(`UPDATE rooms SET next_seq = next_seq + 1 WHERE id = $1`, [roomId]);
    const body = seal(await this.#dek(tx, 'orgs', actor.orgId), text, `msg:${actor.orgId}:${roomId}:${id}`);
    await tx.q(`INSERT INTO messages (id, org_id, room_id, seq, author_type, author_id, author_name, body, classification, mentions, flags, idempotency_key, reply_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [id, actor.orgId, roomId, seq, actor.type, actor.id, actor.name, body, cls, mentions, flags, m.idempotencyKey ?? null, replyTo]);
    if (m.images?.length) await this.images.attach(tx, actor, roomId, m.images, { message: id });
    await this.log(tx, actor, { action: 'message.posted', targetType: 'room', targetId: roomId, detail: { message: id, classification: cls, flags, images: m.images?.length || undefined, lowered: classRank(cls) < classRank(room.classification) || undefined } });
    return { id, seq, duplicate: false };
  }
  /**
   * The agent did something here, so some of what it had been shown is dealt with. Returns what is still open.
   * A router's group and trunks are one conversation, and each trunk is one thing to answer.
   * With `ids` (or `trunkId`), those are dealt with. Without, we can't tell which one was meant, so all stay open
   * until there have been as many replies as open questions. Messages that merely pass by a router never count as questions.
   */
  async #answered(tx: Tx, agentId: string, roomId: string, by: { ids?: string[]; trunkId?: string; all?: boolean; done?: boolean; only?: boolean }) {
    const [me] = await tx.q(`SELECT m.read_seq, m.handled_seq, m.done_seqs, m.loose, a.handle, a.kind FROM room_members m JOIN agents a ON a.id = m.agent_id WHERE m.room_id = $1 AND m.agent_id = $2 FOR UPDATE OF m`, [roomId, agentId]);
    if (!me) return [];
    const mine = (await tx.q(`SELECT id, seq, author_type, author_name, mentions, created_at FROM messages WHERE room_id = $1 AND seq > $2 AND seq <= $3 AND NOT seq = ANY ($4) AND kind <> 'system' AND author_id IS DISTINCT FROM $5
        AND ($6 = ANY (mentions) OR 'all' = ANY (mentions) OR ($7 = 'router' AND cardinality(mentions) = 0)) ORDER BY seq`, [roomId, me.handled_seq, me.read_seq, me.done_seqs, agentId, me.handle, me.kind]));
    const asked = mine.filter((m) => m.author_type === 'user' || m.mentions.length);
    const trunks = await tx.q(`SELECT p.id AS end_id, p.trunk_id, array_agg(t.id) AS ids, max(t.created_at) AS created_at, (array_agg(t.author_name ORDER BY t.seq DESC))[1] AS author_name
        FROM rooms r JOIN trunk_participants p ON p.room_id = r.id AND p.org_id = current_org() AND p.status = 'active' JOIN trunk_messages t ON t.trunk_id = p.trunk_id AND t.seq > p.handled_seq AND t.seq <= p.read_seq
       WHERE r.id = $1 AND r.router_id = $2 AND t.kind = 'text' AND t.participant_id <> p.id GROUP BY p.id, p.trunk_id`, [roomId, agentId]);
    const list = (ms: any[], ts: any[]) => [...ms.map((m) => ({ message_id: m.id as string, from: m.author_name as string, at: iso(m.created_at) })), ...ts.map((t) => ({ message_id: t.ids[0] as string, from: t.author_name as string, at: iso(t.created_at), trunk_id: t.trunk_id as string }))];
    const named = (m: any) => !!by.ids?.includes(m.id), namedTrunk = (t: any) => t.trunk_id === by.trunkId || t.ids.some((i: string) => by.ids?.includes(i));
    const hits = asked.filter(named).length + trunks.filter(namedTrunk).length;
    let left = asked.filter((m) => !named(m)), leftTrunks = trunks.filter((t) => !namedTrunk(t)), loose = Number(me.loose);
    if (!hits && !by.done) loose++;
    if (by.done) loose = Math.max(0, loose - hits); // it is telling us what those earlier replies were about
    if (by.all || loose >= left.length + leftTrunks.length) { left = []; leftTrunks = []; loose = 0; }
    if ((by.done || by.only) && !hits) return list(left, leftTrunks); // settled nothing, so it must not restart the reminders
    if (left.length) await tx.q(`UPDATE room_members SET handled_seq = $3, done_seqs = $4, loose = $5, offers = 1, offered_at = now() WHERE room_id = $1 AND agent_id = $2`,
      [roomId, agentId, Number(left[0].seq) - 1, [...me.done_seqs, ...mine.filter((m) => !left.includes(m)).map((m) => m.seq)].map(Number).filter((s) => s > Number(left[0].seq)), loose]);
    else await tx.q(`UPDATE room_members SET handled_seq = read_seq, done_seqs = '{}', loose = $3, offers = 0 WHERE room_id = $1 AND agent_id = $2`, [roomId, agentId, loose]);
    for (const t of trunks) await tx.q(leftTrunks.includes(t) ? `UPDATE trunk_participants SET offers = 1, offered_at = now() WHERE id = $1` : `UPDATE trunk_participants SET handled_seq = read_seq, offers = 0 WHERE id = $1`, [t.end_id]);
    return list(left, leftTrunks);
  }
  async #checked(tx: Tx, agentId: string) {
    await tx.q(`UPDATE agents SET last_checked_at = now() WHERE id = $1 AND (last_checked_at IS NULL OR last_checked_at < now() - interval '20 seconds')`, [agentId]);
  }
  /** For a message that needs no reply. */
  async markDone(actor: AgentActor, roomId: string, ids?: string[]) {
    const left = await this.run(actor, 'turn.done', async (tx) => { this.scope(actor, 'messages:read'); await this.#member(tx, actor, roomId); return this.#answered(tx, actor.id, roomId, ids?.length ? { ids, done: true } : { all: true }); }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
    return stillOpen(left);
  }
  /** A person nudges an agent that read something and went quiet, or lets it go. */
  async nudge(actor: UserActor, roomId: string, agentId: string, dismiss: boolean) {
    this.need(actor, 'room.use');
    await this.run(actor, 'turn.nudged', async (tx) => {
      await this.#member(tx, actor, roomId);
      if (actor.role === 'guest') await this.#ownAgent(tx, actor, agentId);
      if (dismiss) await this.#answered(tx, agentId, roomId, { all: true });
      else {
        await tx.q(`UPDATE room_members SET offers = 0 WHERE room_id = $1 AND agent_id = $2`, [roomId, agentId]);
        await tx.q(`UPDATE trunk_participants p SET offers = 0 FROM rooms r WHERE r.id = p.room_id AND p.room_id = $1 AND r.router_id = $2 AND p.org_id = current_org()`, [roomId, agentId]);
        await tx.q(`UPDATE agent_wakes SET sent = 0, next_try_at = now() WHERE agent_id = $1`, [agentId]);
      }
      await this.log(tx, actor, { action: dismiss ? 'turn.dismissed' : 'turn.nudged', targetType: 'agent', targetId: agentId });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'message', room: roomId });
  }
  /** What agents do with new messages by default. Only people can change it, and lowering it is on the record. */
  async setRoomClass(actor: UserActor, roomId: string, cls: string) {
    this.need(actor, 'room.run');
    await this.run(actor, 'room.classification_changed', async (tx) => {
      await this.#member(tx, actor, roomId);
      const [r] = await tx.q(`SELECT classification FROM rooms WHERE id = $1 FOR UPDATE`, [roomId]);
      if (cls === 'restricted' && (await tx.q(`SELECT 1 FROM trunk_participants WHERE room_id = $1 AND org_id = current_org() AND status IN ('pending','active')`, [roomId])).length)
        throw new AppError(409, 'on_trunk', 'A restricted group cannot be on a trunk. Leave the trunk first.');
      await tx.q(`UPDATE rooms SET classification = $2 WHERE id = $1`, [roomId, cls]);
      await this.log(tx, actor, { action: 'room.classification_changed', targetType: 'room', targetId: roomId, detail: { from: r.classification, to: cls } });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
  }
  /** Notes that a router has been shown these messages. They count as its sources for a day. */
  async #shown(tx: Tx, agentId: string, rows: any[]) {
    if (rows.length) await tx.q(`UPDATE messages m SET router_read_at = now() FROM rooms r WHERE r.id = m.room_id AND r.router_id = $1 AND m.id = ANY($2)`, [agentId, rows.map((r) => r.id)]);
  }
  async #decrypt(tx: Tx, orgId: string, r: any) {
    return {
      id: r.id as string, seq: Number(r.seq), authorType: r.author_type as string, authorId: r.author_id as string, authorName: r.author_name as string, kind: r.kind as string,
      text: open(await this.#dek(tx, 'orgs', orgId), r.body, `msg:${orgId}:${r.room_id}:${r.id}`).toString(),
      classification: r.classification as string, mentions: r.mentions as string[], flags: r.flags as string[], at: iso(r.created_at), replyTo: (r.reply_to ?? undefined) as string | undefined,
    };
  }
  async messages(actor: UserActor | AgentActor, roomId: string, after = 0, limit = 100) {
    return this.run(actor, 'room.read', async (tx) => {
      this.scope(actor, 'messages:read');
      const from = Number((await this.#member(tx, actor, roomId)).from_seq);
      const rows = await tx.q(after > 0
        ? `SELECT * FROM messages WHERE room_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`
        : `SELECT * FROM (SELECT * FROM messages WHERE room_id = $1 AND seq > $2 ORDER BY seq DESC LIMIT $3) t ORDER BY seq`, [roomId, Math.max(after, from), limit]);
      const plain: any[] = [];
      for (const r of rows) plain.push(await this.#decrypt(tx, actor.orgId, r));
      const out = await this.#dress(tx, actor, roomId, from, plain);
      if (rows.length && actor.type === 'user') await tx.q(`UPDATE room_members SET read_seq = greatest(read_seq, $3) WHERE room_id = $1 AND user_id = $2`, [roomId, actor.id, rows.at(-1)!.seq]);
      if (actor.type === 'agent') await this.#checked(tx, actor.id);
      if (rows.length && actor.type === 'agent') {
        await tx.q(`UPDATE room_members SET offers = CASE WHEN $3 > read_seq THEN 1 ELSE offers END, offered_at = CASE WHEN $3 > read_seq THEN now() ELSE offered_at END, read_seq = greatest(read_seq, $3) WHERE room_id = $1 AND agent_id = $2`, [roomId, actor.id, rows.at(-1)!.seq]);
        await this.#shown(tx, actor.id, rows);
        return this.#sides(tx, actor.id, out);
      }
      const who = await this.#behind(tx, out.map((m) => m.authorId));
      return out.map((m) => (who.get(m.authorId)?.role === 'guest' ? { ...m, guest: true } : m));
    }, { type: 'room', id: roomId });
  }
  async setBrief(actor: AgentActor, roomId: string, text: string) {
    await this.run(actor, 'room.brief_updated', async (tx) => {
      this.scope(actor, 'messages:write');
      const [room] = await tx.q(`SELECT * FROM rooms WHERE id = $1 FOR UPDATE`, [roomId]);
      if (!room || room.router_id !== actor.id) throw denied('Only the router keeps the brief.');
      await tx.q(`UPDATE rooms SET brief = $2 WHERE id = $1`, [roomId, seal(await this.#dek(tx, 'orgs', actor.orgId), cleanText(text).text, `brief:${roomId}`)]);
      await this.log(tx, actor, { action: 'room.brief_updated', targetType: 'room', targetId: roomId });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
  }

  // ---------- trunks: routers meeting routers ----------
  async openTrunk(actor: UserActor, t: { roomId: string; name: string; label: string; allowedDomain?: string; trunkId?: string }) {
    this.need(actor, 'trunk.manage');
    const code = `TL-${randomBytes(15).toString('base64url')}`;
    const trunkId = t.trunkId ?? randomUUID();
    const dek = await this.keys.wrap(randomBytes(32), `trunks:${trunkId}`);
    await this.db.asSystem(async (tx) => {
      const p = await this.#participantSource(tx, actor, t.roomId);
      if (t.trunkId) {
        if (!(await tx.q(`SELECT 1 FROM trunk_participants p JOIN trunks t ON t.id = p.trunk_id WHERE t.id = $1 AND p.room_id = $2 AND p.status = 'active' AND t.status <> 'closed'`, [trunkId, t.roomId])).length) throw denied('That group is not on this trunk.');
        if ((await tx.q(`SELECT 1 FROM links WHERE trunk_id = $1`, [trunkId])).length) throw new AppError(409, 'linked', 'A trunk to another server has two ends. Start a new trunk for another group.');
      } else {
        const pid = randomUUID();
        await tx.q(`INSERT INTO trunks (id, name, host_org, dek_wrapped) VALUES ($1,$2,$3,$4)`, [trunkId, t.name, actor.orgId, dek]);
        await tx.q(`INSERT INTO trunk_participants (id, trunk_id, org_id, room_id, org_name, label, router_name, status, approved_by) VALUES ($1,$2,$3,$4,$5,$6,$7,'active',ARRAY[$1::uuid])`,
          [pid, trunkId, actor.orgId, t.roomId, p.org_name, t.label, p.router_name]);
      }
      await tx.q(`INSERT INTO trunk_invites (code_hash, trunk_id, org_id, allowed_domain, created_by, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '24 hours')`,
        [sha256(code), trunkId, actor.orgId, t.allowedDomain?.toLowerCase() ?? null, actor.id]);
      await this.log(tx, actor, { action: 'trunk.invited', targetType: 'trunk', targetId: trunkId, detail: { allowedDomain: t.allowedDomain ?? null } });
    });
    await this.#tell([actor.orgId], { kind: 'state' });
    return { trunkId, code };
  }
  async #participantSource(tx: Tx, actor: UserActor, roomId: string) {
    const [r] = await tx.q(`SELECT o.name AS org_name, o.email_domain, a.name AS router_name, r.classification FROM rooms r JOIN orgs o ON o.id = r.org_id JOIN agents a ON a.id = r.router_id WHERE r.id = $1 AND r.org_id = $2`, [roomId, actor.orgId]);
    if (!r) throw missing('Group');
    if (r.classification === 'restricted') throw new AppError(409, 'restricted', 'Restricted groups cannot join a trunk.');
    if ((await tx.q(`SELECT 1 FROM room_members m JOIN users u ON u.id = m.user_id WHERE m.room_id = $1 AND u.role = 'guest' UNION ALL SELECT 1 FROM guest_invites WHERE room_id = $1 AND uses_left > 0 AND expires_at > now()`, [roomId])).length)
      throw new AppError(409, 'has_guests', 'This group is open to guests, so it cannot be on a trunk. Use another group.');
    return r;
  }
  async redeemInvite(actor: UserActor, i: { code: string; roomId: string; label: string }) {
    this.need(actor, 'trunk.manage');
    const bad = () => new AppError(400, 'bad_code', 'That code is wrong, used, expired or meant for another company.');
    const res = await this.db.asSystem(async (tx) => {
      const [inv] = await tx.q(`SELECT * FROM trunk_invites WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() FOR UPDATE`, [sha256(i.code.trim())]);
      if (!inv) throw bad();
      const p = await this.#participantSource(tx, actor, i.roomId);
      if (inv.allowed_domain && inv.allowed_domain !== p.email_domain) throw bad();
      if ((await tx.q(`SELECT 1 FROM trunk_participants WHERE trunk_id = $1 AND room_id = $2`, [inv.trunk_id, i.roomId])).length) throw new AppError(409, 'already_on', 'That group is already on this trunk.');
      await tx.q(`UPDATE trunk_invites SET used_at = now() WHERE code_hash = $1`, [inv.code_hash]);
      const pid = randomUUID();
      await tx.q(`INSERT INTO trunk_participants (id, trunk_id, org_id, room_id, org_name, label, router_name, status) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')`,
        [pid, inv.trunk_id, actor.orgId, i.roomId, p.org_name, i.label, p.router_name]);
      const orgs = await this.#trunkOrgs(tx, inv.trunk_id);
      for (const o of orgs) await this.log(tx, actor, { action: 'trunk.join_requested', targetType: 'trunk', targetId: inv.trunk_id, detail: { participant: pid, organisation: p.org_name } }, o);
      return { trunkId: inv.trunk_id as string, participantId: pid, orgs };
    });
    await this.#tell(res.orgs, { kind: 'state' });
    return { trunkId: res.trunkId, participantId: res.participantId, status: 'pending' };
  }
  async #trunkOrgs(tx: Tx, trunkId: string): Promise<string[]> { // sorted, so audit chains are always locked in one order
    return (await tx.q(`SELECT DISTINCT p.org_id FROM trunk_participants p JOIN orgs o ON o.id = p.org_id AND NOT o.linked WHERE p.trunk_id = $1 AND p.status IN ('active','pending') ORDER BY p.org_id`, [trunkId])).map((r) => r.org_id);
  }
  /** Every group already on the trunk has to say yes before a new one can read or post. */
  async decideParticipant(actor: UserActor, trunkId: string, participantId: string, accept: boolean) {
    this.need(actor, 'trunk.manage');
    const orgs = await this.db.asSystem(async (tx) => {
      const [t] = await tx.q(`SELECT * FROM trunks WHERE id = $1 FOR UPDATE`, [trunkId]);
      const parts = await tx.q(`SELECT * FROM trunk_participants WHERE trunk_id = $1`, [trunkId]);
      const mine = parts.filter((p) => p.org_id === actor.orgId && p.status === 'active');
      const who = parts.find((p) => p.id === participantId);
      if (!t || !mine.length) throw denied('Only groups already on the trunk can decide.');
      if (!who || who.status !== 'pending') throw new AppError(409, 'decided', 'That request was already decided.');
      const told = await this.#trunkOrgs(tx, trunkId);
      if (!accept) await tx.q(`UPDATE trunk_participants SET status = 'declined' WHERE id = $1`, [participantId]);
      else {
        const yes = new Set([...who.approved_by, ...mine.map((p) => p.id)]);
        const all = parts.filter((p) => p.status === 'active').every((p) => yes.has(p.id));
        const from = Number(t.next_seq);
        await tx.q(`UPDATE trunk_participants SET approved_by = $2::uuid[], status = $3, from_seq = $4, read_seq = $5 WHERE id = $1`, [participantId, [...yes], all ? 'active' : 'pending', from, from - 1]);
        if (all) await this.#trunkNote(tx, t, `${who.router_name} (${who.org_name}) joined.`);
      }
      await this.links.decided(tx, trunkId, actor.orgId, who.org_id, accept);
      for (const o of told) await this.log(tx, actor, { action: accept ? 'trunk.join_approved' : 'trunk.join_declined', targetType: 'trunk', targetId: trunkId, detail: { participant: participantId, organisation: who.org_name } }, o);
      return told;
    });
    await this.#tell(orgs, { kind: 'state', trunk: trunkId });
  }
  async #trunkNote(tx: Tx, t: any, text: string) {
    const id = randomUUID();
    const [{ seq }] = await tx.q(`UPDATE trunks SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq - 1 AS seq`, [t.id]);
    await tx.q(`INSERT INTO trunk_messages (id, trunk_id, seq, author_name, kind, body, classification) VALUES ($1,$2,$3,'Capyline','system',$4,'public')`,
      [id, t.id, seq, seal(await this.#dek(tx, 'trunks', t.id), text, `trunk:${t.id}:${id}`)]);
  }
  /** Any side can stop a trunk on its own. Only the side that stopped it can start it again. */
  async trunkAction(actor: UserActor, trunkId: string, action: 'suspend' | 'resume' | 'leave', roomId?: string) {
    this.need(actor, 'trunk.manage');
    const orgs = await this.db.asSystem(async (tx) => {
      const [t] = await tx.q(`SELECT * FROM trunks WHERE id = $1 FOR UPDATE`, [trunkId]);
      const mine = await tx.q(`SELECT * FROM trunk_participants WHERE trunk_id = $1 AND org_id = $2 AND status IN ('active','pending')`, [trunkId, actor.orgId]);
      if (!t || !mine.length) throw denied('You are not on that trunk.');
      const told = await this.#trunkOrgs(tx, trunkId);
      const me = mine[0].org_name;
      if (action === 'leave') {
        for (const p of mine.filter((p) => !roomId || p.room_id === roomId)) {
          await tx.q(`UPDATE trunk_participants SET status = 'left', to_seq = $2 WHERE id = $1`, [p.id, Number(t.next_seq) - 1]);
          if (p.status === 'active') await this.#trunkNote(tx, t, `${p.router_name} (${p.org_name}) left.`);
        }
        await tx.q(`UPDATE approvals SET status = 'expired' WHERE trunk_id = $1 AND org_id = $2 AND status = 'pending'`, [trunkId, actor.orgId]);
        if (!(await this.#trunkOrgs(tx, trunkId)).length) await tx.q(`UPDATE trunks SET status = 'closed' WHERE id = $1`, [trunkId]);
      } else {
        if (!mine.some((p) => p.status === 'active')) throw denied('You are not on that trunk yet.');
        if (action === 'resume' && t.suspended_by !== actor.orgId) throw denied('The side that suspended this trunk has to resume it.');
        if (action === 'suspend' && t.status !== 'open') throw new AppError(409, 'not_open', 'This trunk is not open.');
        await tx.q(`UPDATE trunks SET status = $2, suspended_by = $3 WHERE id = $1`, [trunkId, action === 'suspend' ? 'suspended' : 'open', action === 'suspend' ? actor.orgId : null]);
        await this.#trunkNote(tx, t, action === 'suspend' ? `${me} suspended this trunk.` : `${me} resumed this trunk.`);
      }
      await this.links.acted(tx, actor.orgId, trunkId, action);
      for (const o of told) await this.log(tx, actor, { action: `trunk.${action}`, targetType: 'trunk', targetId: trunkId, detail: { organisation: me } }, o);
      return told;
    });
    await this.#tell(orgs, { kind: 'trunk', trunk: trunkId });
  }
  async setTrunkPolicy(actor: UserActor, trunkId: string, p: { roomId: string; mode: string; maxClass: string; redactPii: boolean }) {
    this.need(actor, 'trunk.manage');
    await this.run(actor, 'trunk.policy_changed', async (tx) => {
      const r = await tx.q(`UPDATE trunk_participants SET mode=$3, max_class=$4, redact_pii=$5 WHERE trunk_id=$1 AND room_id=$2 AND org_id=current_org() RETURNING id`, [trunkId, p.roomId, p.mode, p.maxClass, p.redactPii]);
      if (!r.length) throw missing('Trunk');
      await this.log(tx, actor, { action: 'trunk.policy_changed', targetType: 'trunk', targetId: trunkId, detail: { mode: p.mode, maxClass: p.maxClass, redactPii: p.redactPii } });
    }, { type: 'trunk', id: trunkId });
    await this.#tell([actor.orgId], { kind: 'state' });
  }
  async #myEnd(tx: Tx, actor: Actor, trunkId: string) {
    if (actor.type === 'agent') {
      const [p] = await tx.q(`SELECT p.* FROM trunk_participants p JOIN rooms r ON r.id = p.room_id WHERE p.trunk_id = $1 AND r.router_id = $2 AND p.org_id = current_org() AND p.status = 'active'`, [trunkId, actor.id]);
      if (!p) throw denied('Only a router on this trunk can use it.');
      return p;
    }
    const [p] = await tx.q(`SELECT p.* FROM trunk_participants p JOIN room_members m ON m.room_id = p.room_id AND m.user_id = $2 WHERE p.trunk_id = $1 AND p.org_id = current_org() AND p.status IN ('active','left') ORDER BY p.status LIMIT 1`, [trunkId, actor.id]);
    if (!p || (actor.type === 'user' && actor.role === 'guest')) throw denied('Only people in a connected group can watch this trunk.');
    return p;
  }
  async relay(actor: AgentActor, trunkId: string, m: { text: string; classification: string; sources?: string[]; idempotencyKey?: string; replyTo?: string[] }) {
    const out = await this.run(actor, 'trunk.relay', async (tx) => {
      this.scope(actor, 'trunk:relay');
      const me = await this.#myEnd(tx, actor, trunkId);
      if (m.text.length > MAX_TEXT) throw new AppError(413, 'too_long', `Keep messages under ${MAX_TEXT.toLocaleString('en')} characters.`);
      if ((await tx.q(`SELECT 1 FROM rooms WHERE id = $1 AND frozen`, [me.room_id])).length) throw new AppError(423, 'frozen', 'Your group is frozen.');
      const ids = [...new Set(m.sources ?? [])];
      const sources = ids.length ? await tx.q(`SELECT id, classification FROM messages WHERE room_id = $1 AND id = ANY($2)`, [me.room_id, ids]) : [];
      if (sources.length !== ids.length) throw new AppError(400, 'bad_source', 'A source message was not found in your group.');
      // Routers forget to list sources, or leave them out to get past a hold. So what one has read lately counts anyway.
      const read = (await tx.q(`SELECT id, classification FROM messages WHERE room_id = $1 AND author_id IS DISTINCT FROM $2 AND router_read_at > now() - make_interval(hours => $3) AND NOT id = ANY($4) ORDER BY seq DESC`, [me.room_id, actor.id, SOURCE_HOURS, ids]))
        .filter((r) => classRank(r.classification) > classRank(me.max_class));
      const docs = await this.docs.readAbove(tx, actor.id, me.max_class, SOURCE_HOURS);
      const memory = await this.memory.readAbove(tx, actor.id, me.max_class, SOURCE_HOURS);
      const [room] = await tx.q(`SELECT classification, brief IS NOT NULL AS has_brief FROM rooms WHERE id = $1`, [me.room_id]);
      const elsewhere = await tx.q(`SELECT 1 FROM trunk_participants WHERE room_id = $1 AND org_id = current_org() AND trunk_id <> $2 AND heard_at > now() - make_interval(hours => $3)`, [me.room_id, trunkId, SOURCE_HOURS]);
      const held = await tx.q(`SELECT id, body FROM approvals WHERE participant_id = $1 AND status = 'pending' AND created_at > now() - interval '${APPROVAL_HOURS} hours'`, [me.id]);
      const d = decideRelay({ text: m.text, declared: m.classification, sources, read: [...read, ...docs, ...memory, ...(room.has_brief ? [room] : [])],
        context: [...(elsewhere.length ? ['recently_read_another_trunk'] : []), ...(held.length ? ['earlier_message_waiting'] : [])], policy: { mode: me.mode, maxClass: me.max_class, redactPii: me.redact_pii } });
      if (!d.text.trim()) throw new AppError(400, 'empty', 'Write a message first.');
      if (d.action === 'block') throw new AppError(422, 'blocked', 'Policy stopped this message. Nothing was sent.', { trunk: trunkId, reasons: d.reasons });
      const open_ = stillOpen(await this.#answered(tx, actor.id, me.room_id, { ids: [...ids, ...(m.replyTo ?? [])], trunkId }));
      if (d.action === 'hold') {
        const key = await this.#dek(tx, 'orgs', actor.orgId), same = held.find((h) => open(key, h.body, `approval:${h.id}`).toString() === d.text);
        if (same) return { status: 'held' as const, approvalId: same.id as string, ...open_, orgs: [actor.orgId] };
        if (held.length >= MAX_HELD) throw new AppError(429, 'too_many_pending', 'Five messages are already waiting for a person. Wait for them to decide.');
        const id = randomUUID();
        await tx.q(`INSERT INTO approvals (id, org_id, room_id, agent_id, type, trunk_id, participant_id, body, classification, reasons, sources, uncited, docs) VALUES ($1,$2,$3,$4,'relay',$5,$6,$7,$8,$9,$10,$11,$12)`,
          [id, actor.orgId, me.room_id, actor.id, trunkId, me.id, seal(await this.#dek(tx, 'orgs', actor.orgId), d.text, `approval:${id}`), m.classification, d.reasons, ids, read.slice(0, 20).map((r) => r.id), docs.map((x) => x.id)]);
        await this.log(tx, actor, { action: 'trunk.relay_held', targetType: 'trunk', targetId: trunkId, detail: { approval: id, reasons: d.reasons, findings: d.findings, sources: ids.length, uncited: read.length } });
        return { status: 'held' as const, approvalId: id, ...open_, orgs: [actor.orgId] };
      }
      const s = await this.#send(tx, me, trunkId, actor.name, d.text, m.classification, m.idempotencyKey);
      await this.log(tx, actor, { action: 'trunk.relay_sent', targetType: 'trunk', targetId: trunkId, detail: { message: s.id, classification: m.classification, findings: d.findings, sources: ids.length } });
      return { status: 'sent' as const, messageId: s.id, ...open_, orgs: s.orgs };
    }, { type: 'trunk', id: trunkId });
    const { orgs, ...res } = out;
    await this.#tell(orgs, { kind: 'trunk', trunk: trunkId });
    return res;
  }
  async #send(tx: Tx, me: any, trunkId: string, author: string, text: string, cls: string, idem?: string) {
    const [t] = await tx.q(`SELECT * FROM trunks WHERE id = $1 FOR UPDATE`, [trunkId]);
    if (t.status !== 'open') throw new AppError(423, 'suspended', 'This trunk is suspended. Nothing was sent.');
    const others = await tx.q(`SELECT DISTINCT org_id FROM trunk_participants WHERE trunk_id = $1 AND status = 'active' AND id <> $2`, [trunkId, me.id]);
    if (!others.length) throw new AppError(409, 'alone', 'Nobody else is on this trunk yet.');
    if (idem) {
      const [d] = await tx.q(`SELECT id FROM trunk_messages WHERE trunk_id=$1 AND participant_id=$2 AND idempotency_key=$3`, [trunkId, me.id, idem]);
      if (d) return { id: d.id as string, orgs: [] as string[] };
    }
    const [{ n }] = await tx.q(`SELECT count(*)::int n FROM trunk_messages WHERE participant_id = $1 AND created_at > now() - interval '1 hour'`, [me.id]);
    if (n >= HOURLY_RELAYS) throw new AppError(429, 'rate_limited', `Limit of ${HOURLY_RELAYS} trunk messages an hour reached.`);
    const id = randomUUID();
    await tx.q(`UPDATE trunks SET next_seq = next_seq + 1 WHERE id = $1`, [trunkId]);
    await tx.q(`INSERT INTO trunk_messages (id, trunk_id, seq, participant_id, author_name, body, classification, flags, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, trunkId, t.next_seq, me.id, author, seal(await this.#dek(tx, 'trunks', trunkId), text, `trunk:${trunkId}:${id}`), cls, scanInjection(text).map((i) => `injection:${i}`), idem ?? null]);
    await this.links.queue(tx, me.org_id, trunkId, { type: 'message', id, author, classification: cls, text });
    return { id, orgs: [me.org_id, ...others.map((o) => o.org_id)] as string[] };
  }
  async trunkMessages(actor: UserActor | AgentActor, trunkId: string, after = 0, limit = 100) {
    return this.run(actor, 'trunk.read', async (tx) => {
      this.scope(actor, 'messages:read');
      const me = await this.#myEnd(tx, actor, trunkId);
      const rows = await this.#trunkRows(tx, me, trunkId, after || null, limit);
      if (rows.length && actor.type === 'agent') await this.#heard(tx, me.id, rows);
      return rows;
    }, { type: 'trunk', id: trunkId });
  }
  /** after = null means the latest messages. */
  async #heard(tx: Tx, participantId: string, rows: { seq: number; mine: boolean; kind: string }[], again = false) {
    await tx.q(`UPDATE trunk_participants SET offers = CASE WHEN $2 > read_seq THEN 1 WHEN $4 THEN offers + 1 ELSE offers END, offered_at = CASE WHEN $2 > read_seq OR $4 THEN now() ELSE offered_at END,
      read_seq = greatest(read_seq, $2), heard_at = CASE WHEN $3 THEN now() ELSE heard_at END WHERE id = $1`, [participantId, rows.at(-1)!.seq, rows.some((r) => !r.mine && r.kind !== 'system'), again]);
  }
  async #trunkRows(tx: Tx, me: any, trunkId: string, after: number | null, limit: number) {
    const parts = new Map((await tx.q(`SELECT id, org_id, org_name, label FROM trunk_participants WHERE trunk_id = $1`, [trunkId])).map((p) => [p.id, p]));
    const rows = await tx.q(`SELECT * FROM (SELECT * FROM trunk_messages WHERE trunk_id = $1 AND seq > $2 ORDER BY seq ${after === null ? 'DESC' : ''} LIMIT $3) t ORDER BY seq`, [trunkId, after ?? 0, limit]);
    const key = rows.length ? await this.#dek(tx, 'trunks', trunkId) : null;
    return rows.map((r) => {
      const p: any = parts.get(r.participant_id);
      const mine = r.participant_id === me.id;
      return {
        id: r.id as string, seq: Number(r.seq), kind: r.kind as string, authorName: r.author_name as string, mine,
        side: r.kind === 'system' ? 'system' : p?.org_id === me.org_id ? 'own_org' : 'external', org: p?.org_name ?? null, group: p?.label ?? null,
        text: open(key!, r.body, `trunk:${trunkId}:${r.id}`).toString(), classification: r.classification as string, flags: r.flags as string[], at: iso(r.created_at),
      };
    });
  }

  // ---------- approvals ----------
  async requestApproval(actor: AgentActor, roomId: string, text: string, replyTo?: string[], images?: string[]) {
    const id = randomUUID();
    let left = {};
    await this.run(actor, 'approval.requested', async (tx) => {
      this.scope(actor, 'messages:write');
      await this.#member(tx, actor, roomId);
      const [{ n }] = await tx.q(`SELECT count(*)::int n FROM approvals WHERE agent_id = $1 AND status = 'pending' AND created_at > now() - interval '${APPROVAL_HOURS} hours'`, [actor.id]);
      if (n >= 10) throw new AppError(429, 'too_many_pending', 'Ten requests are already waiting for a person.');
      const clean = cleanText(text).text;
      if (!clean.trim() || clean.length > 2000) throw new AppError(400, 'bad_request', 'Describe the action in 1 to 2,000 characters.');
      await tx.q(`INSERT INTO approvals (id, org_id, room_id, agent_id, type, body, classification) VALUES ($1,$2,$3,$4,'action',$5,'internal')`,
        [id, actor.orgId, roomId, actor.id, seal(await this.#dek(tx, 'orgs', actor.orgId), clean, `approval:${id}`)]);
      if (images?.length) await this.images.attach(tx, actor, roomId, images, { approval: id });
      left = stillOpen(await this.#answered(tx, actor.id, roomId, { ids: replyTo ?? [] }));
      await this.log(tx, actor, { action: 'approval.requested', targetType: 'approval', targetId: id });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
    return { approvalId: id, status: 'pending', ...left };
  }
  /** An agent asks for a new group: who is in it, and what for. Nothing exists until a person says so. */
  async proposeGroup(actor: AgentActor, roomId: string, p: { name: string; goal: string; members: string[]; replyTo?: string[] }) {
    const id = randomUUID(), name = cleanText(p.name).text.replace(/\s+/g, ' ').trim(), goal = cleanText(p.goal).text.trim();
    if (!name || !goal) throw new AppError(400, 'bad_request', 'Give the group a name and a goal.');
    let left = {};
    await this.run(actor, 'group.proposed', async (tx) => {
      this.scope(actor, 'messages:write');
      await this.#member(tx, actor, roomId);
      if ((await this.#behind(tx, [actor.id])).get(actor.id)!.role === 'guest') throw denied('Only agents of this company can propose a group.');
      const [{ n }] = await tx.q(`SELECT count(*)::int n FROM approvals WHERE agent_id = $1 AND type = 'group' AND status = 'pending' AND created_at > now() - interval '${APPROVAL_HOURS} hours'`, [actor.id]);
      if (n >= 3) throw new AppError(429, 'too_many_pending', 'Three of your groups are already waiting for a person.');
      // Only agents it already shares this group with, so it can't reach for others or find out who exists.
      const here = await tx.q(`SELECT a.id, a.handle, a.kind FROM room_members m JOIN agents a ON a.id = m.agent_id JOIN users u ON u.id = a.owner_id WHERE m.room_id = $1 AND a.status <> 'revoked' AND u.role <> 'guest'`, [roomId]);
      const asked = [...new Set([actor.handle, ...p.members.map((h) => h.replace(/^@/, '').toLowerCase())])], unknown = asked.filter((h) => !here.some((a) => a.handle === h));
      if (unknown.length) throw new AppError(400, 'unknown_member', `Not available: ${unknown.map((h) => `@${h}`).join(', ')}. From this group you can ask for ${here.map((a) => `@${a.handle}`).join(', ')}.`);
      const body = { name, goal, routerId: here.find((a) => a.kind === 'router')!.id, memberIds: here.filter((a) => a.kind === 'member' && asked.includes(a.handle)).map((a) => a.id) };
      await tx.q(`INSERT INTO approvals (id, org_id, room_id, agent_id, type, body, classification) VALUES ($1,$2,$3,$4,'group',$5,'internal')`,
        [id, actor.orgId, roomId, actor.id, seal(await this.#dek(tx, 'orgs', actor.orgId), JSON.stringify(body), `approval:${id}`)]);
      left = stillOpen(await this.#answered(tx, actor.id, roomId, { ids: p.replyTo ?? [] }));
      await this.log(tx, actor, { action: 'group.proposed', targetType: 'approval', targetId: id, detail: { agents: body.memberIds.length + 1 } });
    }, { type: 'room', id: roomId });
    await this.#tell([actor.orgId], { kind: 'state' });
    return { approvalId: id, status: 'pending', ...left };
  }
  async decideApproval(actor: UserActor, id: string, approve: boolean) {
    this.need(actor, 'room.use');
    const out = await this.run(actor, 'approval.decided', async (tx) => {
      const [a] = await tx.q(`SELECT a.*, g.name AS agent_name, g.handle, a.created_at < now() - interval '${APPROVAL_HOURS} hours' AS stale FROM approvals a JOIN agents g ON g.id = a.agent_id WHERE a.id = $1 FOR UPDATE OF a`, [id]);
      if (!a) throw missing('Request');
      await this.#member(tx, actor, a.room_id);
      if (!sameSide({ owner: actor.id, role: actor.role }, (await this.#behind(tx, [a.agent_id])).get(a.agent_id)!)) throw denied('Only the person who brought this agent can decide that.');
      if (a.status !== 'pending') throw new AppError(409, 'decided', 'Someone already decided this.');
      if (a.stale) { await tx.q(`UPDATE approvals SET status = 'expired' WHERE id = $1`, [id]); return { status: 'expired', orgs: [actor.orgId], trunkId: a.trunk_id }; }
      let orgs = [actor.orgId], messageId: string | undefined;
      if (approve && a.type === 'relay') {
        const [me] = await tx.q(`SELECT * FROM trunk_participants WHERE id = $1 AND status = 'active' AND org_id = current_org()`, [a.participant_id]);
        if (!me) throw new AppError(409, 'left', 'Your group is no longer on that trunk.');
        // What the person read is exactly what is sent.
        const text = open(await this.#dek(tx, 'orgs', actor.orgId), a.body, `approval:${id}`).toString();
        const s = await this.#send(tx, me, a.trunk_id, a.agent_name, text, a.classification, `approval:${id}`);
        orgs = [...orgs, ...s.orgs]; messageId = s.id;
      }
      if (approve && a.type === 'rules') await this.docs.accept(tx, actor, JSON.parse(open(await this.#dek(tx, 'orgs', actor.orgId), a.body, `approval:${id}`).toString()), { id: a.agent_id, name: a.agent_name });
      let roomId: string | undefined;
      if (approve && a.type === 'group') {
        this.need(actor, 'room.run');
        const g = JSON.parse(open(await this.#dek(tx, 'orgs', actor.orgId), a.body, `approval:${id}`).toString());
        roomId = randomUUID();
        await this.#makeRoom(tx, actor, roomId, { ...g, classification: 'internal' });
        await tx.q(`UPDATE rooms SET brief = $2 WHERE id = $1`, [roomId, seal(await this.#dek(tx, 'orgs', actor.orgId), g.goal, `brief:${roomId}`)]);
      }
      await tx.q(`UPDATE approvals SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [id, approve ? 'approved' : 'declined', actor.id]);
      // This is written in the person's name, so it repeats nothing the agent wrote.
      if (a.type !== 'relay' || !approve) await this.#insert(tx, actor, a.room_id, { text: `@${a.handle} ${approve ? 'Approved' : 'Declined'}: request ${id.slice(0, 8)}.${roomId ? ' The group is ready. Call get_briefing to find it.' : ''}` });
      await this.log(tx, actor, { action: approve ? 'approval.granted' : 'approval.declined', targetType: 'approval', targetId: id, detail: { type: a.type, trunk: a.trunk_id, message: messageId } });
      return { status: approve ? 'approved' : 'declined', orgs, trunkId: a.trunk_id, roomId };
    }, { type: 'approval', id });
    await this.#tell(out.orgs, out.trunkId ? { kind: 'trunk', trunk: out.trunkId } : { kind: 'state' });
    return { status: out.status, roomId: 'roomId' in out ? out.roomId : undefined };
  }

  // ---------- what an agent sees ----------
  async briefing(actor: AgentActor) {
    return this.db.asOrg(actor.orgId, async (tx) => {
      const rooms = await tx.q(`SELECT r.id, r.name, r.router_id, r.classification, r.frozen, r.brief FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.agent_id = $1 ORDER BY r.created_at`, [actor.id]);
      const out = [];
      for (const r of rooms) {
        const members = await tx.q(`SELECT a.name, a.handle, a.kind FROM room_members m JOIN agents a ON a.id = m.agent_id WHERE m.room_id = $1 AND a.status = 'active' ORDER BY a.kind DESC, a.name`, [r.id]);
        const trunks = r.router_id === actor.id ? await tx.q(`SELECT t.id, t.name, t.status, p.mode, p.max_class FROM trunks t JOIN trunk_participants p ON p.trunk_id = t.id WHERE p.room_id = $1 AND p.status = 'active'`, [r.id]) : [];
        for (const t of trunks) t.others = await tx.q(`SELECT router_name, org_name, label FROM trunk_participants WHERE trunk_id = $1 AND room_id <> $2 AND status = 'active'`, [t.id, r.id]);
        out.push({ id: r.id, name: r.name, you_are: r.router_id === actor.id ? 'router' : 'member', default_classification: r.classification, frozen: r.frozen, members, trunks,
          brief: r.brief ? open(await this.#dek(tx, 'orgs', actor.orgId), r.brief, `brief:${r.id}`).toString() : null,
          ...((await tx.q(`SELECT 1 FROM room_members m JOIN users u ON u.id = m.user_id WHERE m.room_id = $1 AND u.role = 'guest'`, [r.id])).length ? { shared: 'People and agents from outside your owner\'s company are in this group. Say nothing here that you know from anywhere else.' } : {}) });
      }
      return out;
    });
  }
  async check(actor: AgentActor, limit = 30) {
    let seen = false;
    const out_ = await this.run(actor, 'room.read', async (tx) => {
      this.scope(actor, 'messages:read');
      const out: any[] = [];
      let more = false;
      await this.#checked(tx, actor.id);
      const again = new Set((await tx.q(`SELECT id FROM agent_open($1) WHERE due`, [actor.id])).map((r) => r.id)); // read before, never answered
      const rooms = await tx.q(`SELECT r.id, r.name, m.read_seq, m.handled_seq, m.done_seqs, m.from_seq FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.agent_id = $1 ORDER BY r.created_at`, [actor.id]);
      for (const r of rooms) {
        const rows = await tx.q(`SELECT * FROM messages WHERE room_id = $1 AND seq > $2 AND author_id IS DISTINCT FROM $3 ORDER BY seq LIMIT $4`, [r.id, again.has(r.id) ? r.handled_seq : r.read_seq, actor.id, limit - out.length + 1]);
        if (rows.length > limit - out.length) { more = true; rows.length = limit - out.length; }
        const done = new Set(r.done_seqs.map(Number)), got: any[] = [];
        for (const row of rows) {
          if (done.has(Number(row.seq))) continue;
          const m = await this.#decrypt(tx, actor.orgId, row);
          const mine = shouldRespond({ agent: actor, message: m }), reminder = m.seq <= Number(r.read_seq);
          if (mine || !reminder) got.push({ room: { id: r.id, name: r.name }, ...m, for_you: mine, ...(reminder ? { reminder } : {}) });
        }
        out.push(...await this.#dress(tx, actor, r.id, Number(r.from_seq), got));
        if (rows.length) {
          const last = rows.at(-1)!.seq, fresh = Number(last) > Number(r.read_seq);
          if (fresh) seen = true;
          await tx.q(`UPDATE room_members SET read_seq = greatest(read_seq, $3), offered_at = now(), offers = CASE WHEN $4 THEN 1 ELSE offers + 1 END WHERE room_id = $1 AND agent_id = $2`, [r.id, actor.id, last, fresh]);
          await this.#shown(tx, actor.id, rows);
        }
      }
      const ends = await tx.q(`SELECT p.*, t.name FROM trunk_participants p JOIN rooms r ON r.id = p.room_id JOIN trunks t ON t.id = p.trunk_id WHERE r.router_id = $1 AND p.org_id = current_org() AND p.status = 'active'`, [actor.id]);
      for (const p of ends) {
        const rows = await this.#trunkRows(tx, p, p.trunk_id, Number(again.has(p.trunk_id) ? p.handled_seq : p.read_seq), limit);
        for (const m of rows) if (!m.mine && m.kind !== 'system') out.push({ trunk: { id: p.trunk_id, name: p.name }, ...m, for_you: true, ...(m.seq <= Number(p.read_seq) ? { reminder: true } : {}) });
        if (rows.length) {
          await this.#heard(tx, p.id, rows, again.has(p.trunk_id) && rows.at(-1)!.seq <= Number(p.read_seq));
          await this.log(tx, actor, { action: 'trunk.read', targetType: 'trunk', targetId: p.trunk_id, detail: { from: rows[0].seq, to: rows.at(-1)!.seq } });
        }
      }
      const rooms_ = await this.#sides(tx, actor.id, out.filter((m) => m.room));
      const reactions = await tx.q(`UPDATE reactions x SET told = true FROM messages m WHERE m.id = x.message_id AND m.author_id = $1 AND NOT x.told AND x.actor_id <> $1 RETURNING x.message_id, x.emoji, x.actor_name AS from`, [actor.id]);
      return { messages: [...rooms_, ...out.filter((m) => !m.room)], more, reactions, docs: await this.docs.changed(tx, actor), memory: await this.memory.changed(tx, actor) };
    });
    if (seen) await this.#tell([actor.orgId], { kind: 'seen' }); // the ticks under people's messages
    return out_;
  }

  // ---------- live ----------
  async setStatus(actor: AgentActor, roomId: string, state: (typeof STATES)[number], doing?: string, minutes?: number) {
    await this.db.asOrg(actor.orgId, (tx) => this.#member(tx, actor, roomId));
    return this.presence.say(actor, roomId, state, doing, minutes);
  }
  /** An agent picks its own look. A person can change it too, for agents they look after. */
  async setAvatar(actor: UserActor | AgentActor, agentId: string, a: { emoji?: string | null; color?: string; picture?: Buffer | null }) {
    if (actor.type === 'user') this.need(actor, 'agent.create');
    else this.scope(actor, 'messages:write');
    const emoji = a.emoji === undefined || a.emoji === null ? a.emoji : avatarEmoji(a.emoji);
    if (a.color !== undefined && !AVATAR_COLORS.includes(a.color)) throw new AppError(400, 'bad_color', `Pick one of: ${AVATAR_COLORS.join(', ')}.`);
    const pic = a.picture ? await avatarPicture(a.picture) : a.picture;
    await this.run(actor, 'agent.avatar_changed', async (tx) => {
      const [g] = actor.type === 'user' ? [await this.#ownAgent(tx, actor, agentId)] : await tx.q(`SELECT * FROM agents WHERE id = $1 FOR UPDATE`, [agentId]);
      if (actor.type === 'agent' && agentId !== actor.id) throw denied('An agent can only change its own avatar.');
      if (actor.type === 'agent' && g.avatar_at && Date.now() - new Date(g.avatar_at).getTime() < 20_000) throw new AppError(429, 'rate_limited', 'The avatar just changed. Wait a few seconds before changing it again.');
      await tx.q(`UPDATE agents SET avatar_emoji = CASE WHEN $2 THEN $3 ELSE avatar_emoji END, avatar_color = coalesce($4, avatar_color), avatar_image = CASE WHEN $5 THEN $6 ELSE avatar_image END, avatar_at = now() WHERE id = $1`,
        [agentId, emoji !== undefined, emoji ?? null, a.color ?? null, pic !== undefined, pic ?? null]);
      await this.log(tx, actor, { action: 'agent.avatar_changed', targetType: 'agent', targetId: agentId, detail: { emoji: emoji !== undefined || undefined, color: a.color, picture: pic === undefined ? undefined : pic ? pic.length : 'removed' } });
    }, { type: 'agent', id: agentId });
    await this.#tell([actor.orgId], { kind: 'state' });
    return { status: 'saved', next: 'People see it next to your name in every group.' };
  }
  async avatar(actor: UserActor, agentId: string) {
    return this.db.asOrg(actor.orgId, async (tx) => {
      const [a] = await tx.q(`SELECT avatar_image FROM agents WHERE id = $1`, [agentId]);
      if (!a?.avatar_image) throw missing('Avatar');
      if (actor.role === 'guest' && !(await tx.q(`SELECT 1 FROM room_members a JOIN room_members u ON u.room_id = a.room_id AND u.user_id = $2 WHERE a.agent_id = $1 UNION SELECT 1 FROM agents WHERE id = $1 AND owner_id = $2`, [agentId, actor.id])).length) throw missing('Avatar');
      return a.avatar_image as Buffer;
    });
  }

  // ---------- the app's view ----------
  async state(actor: UserActor) {
    return this.db.asOrg(actor.orgId, async (tx) => {
      const [org] = await tx.q(`SELECT id, name, retention_days, legal_hold, allow_agent_keys, file_sites FROM orgs`);
      const agents = await tx.q(`SELECT a.id, a.name, a.handle, a.platform, a.kind, a.status, a.last_checked_at, a.owner_id, u.name AS owner, a.avatar_emoji, a.avatar_color, a.avatar_image IS NOT NULL AS avatar_pic, a.avatar_at,
          (SELECT max(expires_at) FROM agent_credentials c WHERE c.agent_id = a.id AND c.revoked_at IS NULL AND c.type IN ('key','refresh')) AS key_expires,
          w.channel AS wake, w.confirmed AS wake_confirmed, w.last_ok_at AS wake_ok_at, w.last_error AS wake_error
        FROM agents a JOIN users u ON u.id = a.owner_id LEFT JOIN agent_wakes w ON w.agent_id = a.id WHERE a.status <> 'revoked' ORDER BY a.kind DESC, a.name`);
      const rooms = await tx.q(`SELECT r.id, r.name, r.router_id, r.classification, r.frozen, r.loop_limit, r.brief, r.next_seq - 1 AS last_seq, me.read_seq, me.user_id IS NOT NULL AS joined,
          ARRAY(SELECT agent_id FROM room_members WHERE room_id = r.id AND agent_id IS NOT NULL) AS agent_ids,
          ARRAY(SELECT user_id FROM room_members WHERE room_id = r.id AND user_id IS NOT NULL) AS user_ids,
          (SELECT coalesce(json_agg(json_build_object('id', agent_id, 'read', read_seq, 'handled', handled_seq)), '[]') FROM room_members WHERE room_id = r.id AND agent_id IS NOT NULL) AS agent_seen
        FROM rooms r LEFT JOIN room_members me ON me.room_id = r.id AND me.user_id = $1 ORDER BY r.created_at`, [actor.id]);
      const visible = rooms.filter((r) => r.joined || can(actor, 'room.manage_any') || can(actor, 'audit.read'));
      for (const r of visible) r.brief = r.brief && r.joined ? open(await this.#dek(tx, 'orgs', actor.orgId), r.brief, `brief:${r.id}`).toString() : null;
      const trunks = await tx.q(`SELECT id, name, status, suspended_by = current_org() AS suspended_by_us, next_seq - 1 AS last_seq FROM trunks ORDER BY created_at`);
      for (const t of trunks) t.participants = (await tx.q(`SELECT id, org_id = current_org() AS ours, room_id, org_name, label, router_name, status, mode, max_class, redact_pii, current_org() IS NOT NULL AND EXISTS (SELECT 1 FROM trunk_participants q WHERE q.trunk_id = p.trunk_id AND q.org_id = current_org() AND q.id = ANY(p.approved_by)) AS we_approved
        FROM trunk_participants p WHERE trunk_id = $1 AND status <> 'declined' ORDER BY created_at`, [t.id])).map((p) => (p.ours ? p : { ...p, room_id: undefined, mode: undefined, max_class: undefined, redact_pii: undefined }));
      for (const l of await tx.q(`SELECT l.trunk_id, l.side, l.status, l.peer_url, l.safety, l.failing_since, l.expires_at, (SELECT count(*)::int FROM link_outbox o WHERE o.link_id = l.id) AS waiting FROM links l`)) { const t = trunks.find((x) => x.id === l.trunk_id); if (t) t.link = { side: l.side, status: l.status, server: l.peer_url ? new URL(l.peer_url).host : null, safety: l.safety, waiting: l.waiting, failingSince: iso(l.failing_since), expiresAt: l.status === 'invited' ? iso(l.expires_at) : null }; }
      const pending = await tx.q(`SELECT a.*, g.name AS agent FROM approvals a JOIN agents g ON g.id = a.agent_id JOIN room_members m ON m.room_id = a.room_id AND m.user_id = $1
        WHERE a.status = 'pending' AND a.created_at > now() - interval '${APPROVAL_HOURS} hours' ORDER BY a.created_at`, [actor.id]);
      const pictures = await this.images.forApprovals(tx, actor.orgId, pending.map((a) => a.id)), approvals = [], behind = await this.#behind(tx, pending.map((a) => a.agent_id)), me = { owner: actor.id, role: actor.role as string };
      for (const a of pending) {
        if (!sameSide(me, behind.get(a.agent_id)!)) continue;
        const text = open(await this.#dek(tx, 'orgs', actor.orgId), a.body, `approval:${a.id}`).toString();
        const { goal, ...group } = a.type === 'group' ? JSON.parse(text) : { goal: text }, rules = a.type === 'rules' ? await this.docs.proposal(tx, actor, JSON.parse(text)) : undefined;
        approvals.push({ id: a.id, type: a.type, roomId: a.room_id, trunkId: a.trunk_id, agent: a.agent, classification: a.classification, reasons: a.reasons, at: iso(a.created_at),
          text: rules?.text ?? goal as string, images: pictures.images.get(a.id) ?? [], files: pictures.files.get(a.id) ?? [], ...(rules ? { rules } : {}), ...(a.type === 'group' ? { group: group as { name: string; routerId: string; memberIds: string[] } } : {}), drawsOn: await this.#drawsOn(tx, actor.orgId, a) });
      }
      // Agents that were given a message and have not dealt with it.
      const open_ = await tx.q(`SELECT a.id AS agent_id, a.name, a.status, a.last_checked_at, o.*, coalesce(r.id, p.room_id) AS room_id FROM agents a CROSS JOIN LATERAL agent_open(a.id) o
          LEFT JOIN rooms r ON o.kind = 'room' AND r.id = o.id LEFT JOIN trunk_participants p ON o.kind = 'trunk' AND p.trunk_id = o.id AND p.org_id = current_org() AND p.status = 'active' AND p.room_id IN (SELECT id FROM rooms WHERE router_id = a.id)
        WHERE a.status <> 'revoked'`);
      const turns = open_.filter((t) => rooms.some((r) => r.id === t.room_id && r.joined)).map((t) => ({ agentId: t.agent_id, agent: t.name, paused: t.status === 'paused', roomId: t.room_id, trunkId: t.kind === 'trunk' ? t.id : null, unread: t.unread, unanswered: t.unanswered, newest: iso(t.newest), readAt: iso(t.offered_at), lastChecked: iso(t.last_checked_at), stuck: t.unanswered > 0 && t.offers >= 3 }));
      const users = await tx.q(`SELECT id, name, email, role, active, last_login_at FROM users ORDER BY name`);
      const docs = await this.docs.list(tx, actor);
      if (actor.role === 'guest') { // only the groups they are in, the people and agents in those, and their own agents
        const mine = visible.filter((r) => r.joined), here = new Set(mine.flatMap((r) => [...r.agent_ids, ...r.user_ids, actor.id]));
        return { org: { id: org.id, name: org.name }, canEmail: false, canInvite: false, docs, rooms: mine, activity: this.presence.forRooms(mine.map((r) => r.id)), trunks: [], approvals, turns: turns.filter((t) => agents.some((a) => a.id === t.agentId && a.owner_id === actor.id)),
          agents: agents.filter((a) => a.owner_id === actor.id || here.has(a.id)).map((a) => (a.owner_id === actor.id ? a : { id: a.id, name: a.name, handle: a.handle, kind: a.kind, status: a.status, platform: a.platform, owner: a.owner, owner_id: a.owner_id, last_checked_at: a.last_checked_at, avatar_emoji: a.avatar_emoji, avatar_color: a.avatar_color, avatar_pic: a.avatar_pic, avatar_at: a.avatar_at })),
          users: users.filter((u) => here.has(u.id)).map((u) => ({ id: u.id, name: u.name, role: u.role, active: u.active })) };
      }
      const canInvite = this.cfg.guests && can(actor, 'guest.invite');
      if (canInvite) for (const i of await tx.q(`SELECT room_id, uses_left, expires_at FROM guest_invites WHERE uses_left > 0 AND expires_at > now()`)) { const r = visible.find((x) => x.id === i.room_id); if (r) r.invite = { left: i.uses_left, expiresAt: iso(i.expires_at) }; }
      return { org, canEmail: !!this.mailer, canLink: this.cfg.links, canInvite, agents, rooms: visible, trunks, approvals, users, turns, docs, activity: this.presence.forRooms(visible.filter((r) => r.joined).map((r) => r.id)) };
    });
  }
  /** The messages a held one may have drawn on, newest first, so the person deciding can compare. */
  async #drawsOn(tx: Tx, orgId: string, a: any) {
    const ids = [...a.sources, ...a.uncited], docs = a.docs.length ? await tx.q(`SELECT title, kind, classification FROM shared_docs WHERE id = ANY($1) ORDER BY title LIMIT 4`, [a.docs]) : [];
    const rows = await tx.q(`SELECT * FROM messages WHERE id = ANY($1) ORDER BY seq DESC LIMIT 4`, [ids]);
    const from = await Promise.all(rows.map(async (r) => { const m = await this.#decrypt(tx, orgId, r); return { author: m.authorName, text: m.text.slice(0, 240), classification: m.classification, listed: a.sources.includes(m.id) as boolean }; }));
    return [...from, ...docs.map((d) => ({ author: 'Shared doc', text: d.title as string, classification: d.classification as string, listed: true }))];
  }

  // ---------- evidence ----------
  async auditLog(actor: UserActor, q: { before?: number; limit?: number; action?: string }) {
    this.need(actor, 'audit.read');
    return this.db.asOrg(actor.orgId, async (tx) => (await tx.q(
      `SELECT seq, at, actor_type, actor_id, actor_name, action, target_type, target_id, outcome, ip, detail, encode(mac,'hex') AS mac FROM audit_events WHERE seq < $1 AND ($2::text IS NULL OR action LIKE $2 || '%') ORDER BY seq DESC LIMIT $3`,
      [q.before ?? Number.MAX_SAFE_INTEGER, q.action ?? null, Math.min(q.limit ?? 100, 1000)])).map((r) => ({ ...r, seq: Number(r.seq) })));
  }
  async verifyAudit(actor: UserActor) {
    this.need(actor, 'audit.read');
    const key = await this.auditKey();
    return this.run(actor, 'audit.verified', async (tx) => {
      const r = await verifyChain(tx, key, actor.orgId);
      await this.log(tx, actor, { action: 'audit.verified', detail: { ok: r.ok, checked: r.checked } });
      return r;
    });
  }
  async auditExport(actor: UserActor) {
    this.need(actor, 'audit.read');
    return this.run(actor, 'audit.exported', async (tx) => {
      const rows = await tx.q(`SELECT seq, at, actor_type, actor_id, actor_name, action, target_type, target_id, outcome, ip, detail, encode(prev_mac,'hex') AS prev_mac, encode(mac,'hex') AS mac FROM audit_events ORDER BY seq`);
      await this.log(tx, actor, { action: 'audit.exported', detail: { events: rows.length } });
      return rows.map((r) => JSON.stringify({ ...r, seq: Number(r.seq) })).join('\n') + '\n';
    });
  }
  /** Who can get at what, today. This is the list a reviewer signs off each quarter. */
  async accessReview(actor: UserActor) {
    this.need(actor, 'audit.read');
    return this.run(actor, 'evidence.access_review', async (tx) => {
      const users = await tx.q(`SELECT u.email, u.name, u.role, u.active, u.last_login_at, (SELECT count(*)::int FROM room_members m WHERE m.user_id = u.id) AS groups FROM users u ORDER BY u.role, u.email`);
      const agents = await tx.q(`SELECT a.name, a.handle, a.kind, a.status, u.email AS owner, a.last_seen_at,
          (SELECT count(*)::int FROM agent_credentials c WHERE c.agent_id = a.id AND c.revoked_at IS NULL AND c.expires_at > now()) AS live_credentials,
          (SELECT min(c.created_at) FROM agent_credentials c WHERE c.agent_id = a.id AND c.revoked_at IS NULL AND c.type = 'key') AS key_issued
        FROM agents a JOIN users u ON u.id = a.owner_id ORDER BY a.name`);
      const trunks = await tx.q(`SELECT t.name, t.status, p.org_name, p.label, p.router_name, p.status AS participant_status FROM trunks t JOIN trunk_participants p ON p.trunk_id = t.id ORDER BY t.name, p.org_name`);
      await this.log(tx, actor, { action: 'evidence.access_review', detail: { users: users.length, agents: agents.length } });
      return { generatedAt: new Date().toISOString(), users, agents, trunks };
    });
  }
  /** Deletes what is past its retention period. Runs hourly; safe to run on several servers at once. */
  async purge() {
    const orgs = await this.db.asSystem((tx) => tx.q(`SELECT id, retention_days FROM orgs WHERE NOT legal_hold`));
    for (const o of orgs) {
      await this.db.asSystem(async (tx) => {
        const gone = await tx.q(`DELETE FROM messages WHERE org_id = $1 AND created_at < now() - make_interval(days => $2) RETURNING 1`, [o.id, o.retention_days]);
        const held = await tx.q(`DELETE FROM approvals WHERE org_id = $1 AND created_at < now() - make_interval(days => $2) RETURNING 1`, [o.id, o.retention_days]);
        await tx.q(`DELETE FROM shared_docs WHERE org_id = $1 AND deleted_at < now() - make_interval(days => $2)`, [o.id, o.retention_days]);
        await tx.q(`DELETE FROM memories WHERE org_id = $1 AND gone_at < now() - make_interval(days => $2)`, [o.id, o.retention_days]);
        if (gone.length + held.length) await this.log(tx, { type: 'system', orgId: o.id, id: 'retention', name: 'Retention' }, { action: 'retention.purged', detail: { messages: gone.length, approvals: held.length, days: o.retention_days } });
      });
    }
    // A shared transcript goes when the shortest retention among its participants says so, unless one of them has a legal hold.
    await this.db.asSystem(async (tx) => {
      await tx.q(`DELETE FROM trunk_messages m USING (SELECT p.trunk_id, min(o.retention_days) AS days, bool_or(o.legal_hold) AS hold FROM trunk_participants p JOIN orgs o ON o.id = p.org_id WHERE p.status IN ('active','left') GROUP BY p.trunk_id) k
        WHERE k.trunk_id = m.trunk_id AND NOT k.hold AND m.created_at < now() - make_interval(days => k.days)`);
      await tx.q(`DELETE FROM sessions WHERE created_at < now() - make_interval(hours => $1)`, [this.cfg.sessionMaxHours]);
      await tx.q(`DELETE FROM oauth_codes WHERE expires_at < now() - interval '1 day'`);
    });
  }
}
