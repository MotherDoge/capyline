import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Service } from './service.ts';
import { SCOPES } from './service.ts';
import { newToken, sha256 } from './crypto.ts';
import { AppError, type AgentActor, type Role, type UserActor } from './types.ts';

/** What an @handle may look like. Also the last part of an agent's own address, /mcp/<handle>. */
export const HANDLE = /^[a-z0-9][a-z0-9-]{1,30}$/;
const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');
export const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
/** Only ever send a browser to a path on this site after sign-in. */
export const safeNext = (n: unknown) => (typeof n === 'string' && /^\/(?![/\\])[^\s\\]*$/.test(n) ? n : '/');

export class Auth {
  svc: Service; #oidc?: Promise<any>; #jwks?: ReturnType<typeof createRemoteJWKSet>;
  constructor(svc: Service) { this.svc = svc; }

  // ---------- people ----------
  async startSession(userId: string, ip: string, how: string) {
    const token = newToken('tlu');
    await this.svc.db.asSystem(async (tx) => {
      const [u] = await tx.q(`UPDATE users SET last_login_at = now() WHERE id = $1 AND active RETURNING *`, [userId]);
      if (!u) throw new AppError(403, 'inactive', 'This account is turned off.');
      await tx.q(`INSERT INTO sessions (token_hash, org_id, user_id, csrf) VALUES ($1,$2,$3,$4)`, [sha256(token), u.org_id, u.id, randomBytes(24).toString('base64url')]);
      await this.svc.log(tx, { type: 'user', orgId: u.org_id, id: u.id, name: u.name, role: u.role, ip }, { action: 'session.started', targetType: 'user', targetId: u.id, detail: { how } });
    });
    return token;
  }
  async session(token: string | undefined, ip: string): Promise<{ actor: UserActor; csrf: string } | null> {
    if (!token?.startsWith('tlu_')) return null;
    const { sessionIdleMin, sessionMaxHours } = this.svc.cfg;
    return this.svc.db.asSystem(async (tx) => {
      const [r] = await tx.q<{ org_id: string; user_id: string; csrf: string; name: string; role: Role }>(
        `UPDATE sessions s SET last_seen_at = now() FROM users u WHERE s.token_hash = $1 AND u.id = s.user_id AND u.active
           AND s.last_seen_at > now() - make_interval(mins => $2) AND s.created_at > now() - make_interval(hours => $3)
         RETURNING s.org_id, s.user_id, s.csrf, u.name, u.role`, [sha256(token), sessionIdleMin, sessionMaxHours]);
      return r ? { actor: { type: 'user', orgId: r.org_id, id: r.user_id, name: r.name, role: r.role, ip }, csrf: r.csrf } : null;
    });
  }
  async endSession(token: string, actor: UserActor) {
    await this.svc.db.asOrg(actor.orgId, async (tx) => {
      await tx.q(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(token)]);
      await this.svc.log(tx, actor, { action: 'session.ended', targetType: 'user', targetId: actor.id });
    });
  }

  async #provider() {
    const { issuer } = this.svc.cfg.oidc!;
    const meta = await (this.#oidc ??= fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(8000) }).then((r) => {
      if (!r.ok) throw new Error(`OIDC discovery returned ${r.status}`);
      return r.json();
    }).catch((e) => { this.#oidc = undefined; throw e; }));
    this.#jwks ??= createRemoteJWKSet(new URL(meta.jwks_uri));
    return meta;
  }
  async loginUrl(next: string) {
    const meta = await this.#provider(), { clientId } = this.svc.cfg.oidc!;
    const st = { state: randomBytes(16).toString('base64url'), nonce: randomBytes(16).toString('base64url'), verifier: randomBytes(32).toString('base64url'), next: safeNext(next), exp: Date.now() + 600_000 };
    const url = new URL(meta.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: `${this.svc.cfg.baseUrl}/auth/callback`, scope: 'openid email profile', state: st.state, nonce: st.nonce, code_challenge: s256(st.verifier), code_challenge_method: 'S256' })) url.searchParams.set(k, v);
    return { url: url.href, cookie: (await this.svc.keys.wrap(Buffer.from(JSON.stringify(st)), 'login')).toString('base64url') };
  }
  async finishLogin(cookie: string | undefined, q: { code?: string; state?: string }, ip: string) {
    const fail = (m: string) => new AppError(400, 'login_failed', m);
    if (!cookie || !q.code || !q.state) throw fail('Sign-in did not finish. Try again.');
    const st = JSON.parse((await this.svc.keys.unwrap(Buffer.from(cookie, 'base64url'), 'login')).toString());
    if (st.exp < Date.now() || !same(st.state, q.state)) throw fail('Sign-in took too long. Try again.');
    const meta = await this.#provider(), o = this.svc.cfg.oidc!;
    const res = await fetch(meta.token_endpoint, {
      method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(o.clientId)}:${encodeURIComponent(o.clientSecret)}`).toString('base64') },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: q.code, redirect_uri: `${this.svc.cfg.baseUrl}/auth/callback`, code_verifier: st.verifier }),
    });
    if (!res.ok) throw fail('Your identity provider refused the sign-in.');
    const { id_token } = (await res.json()) as any;
    const { payload: c } = await jwtVerify(id_token, this.#jwks!, { issuer: meta.issuer, audience: o.clientId, algorithms: ['RS256', 'PS256', 'ES256', 'EdDSA'], requiredClaims: ['sub', 'exp', 'iat'] });
    if (c.nonce !== st.nonce) throw fail('Sign-in could not be verified. Try again.');
    if (o.requireMfa && !((c.amr as string[]) ?? []).some((m) => ['mfa', 'otp', 'hwk', 'swk', 'fido', 'sms', 'phr', 'phrh'].includes(m))) throw new AppError(403, 'mfa_required', 'Your company requires two-step sign-in. Turn it on with your identity provider, then try again.');
    if (c.email_verified !== true || typeof c.email !== 'string') throw new AppError(403, 'email_unverified', 'Your identity provider has not verified your email address.');
    const email = c.email.toLowerCase();
    const userId = await this.svc.db.asSystem(async (tx) => {
      const [known] = await tx.q(`SELECT id FROM users WHERE idp_subject = $1`, [c.sub]);
      if (known) return known.id as string;
      const domain = email.split('@')[1];
      const invited = await tx.q(`SELECT u.id FROM users u WHERE u.email = $1 AND u.idp_subject IS NULL`, [email]);
      if (invited.length > 1) throw new AppError(409, 'ambiguous', 'Your email belongs to more than one organisation. Ask an admin to sort this out.');
      if (invited[0]) { await tx.q(`UPDATE users SET idp_subject = $2 WHERE id = $1`, [invited[0].id, c.sub]); return invited[0].id as string; }
      const [org] = await tx.q(`SELECT id FROM orgs WHERE email_domain = $1 AND dek_wrapped IS NOT NULL`, [domain]);
      if (!org) throw new AppError(403, 'no_org', 'No organisation here uses your email domain. Ask an admin to add you.');
      const id = randomUUID();
      await tx.q(`INSERT INTO users (id, org_id, email, name, role, idp_subject) VALUES ($1,$2,$3,$4,'member',$5)`, [id, org.id, email, String(c.name ?? email), c.sub]);
      await this.svc.log(tx, { type: 'system', orgId: org.id, id: 'sso', name: 'Single sign-on' }, { action: 'user.created', targetType: 'user', targetId: id, detail: { role: 'member' } });
      return id;
    });
    return { token: await this.startSession(userId, ip, 'sso'), next: safeNext(st.next) };
  }
  /** Local development only. The server refuses to start with this on in production. */
  async devLogin(email: string, ip: string) {
    if (!this.svc.cfg.devLogin) throw new AppError(404, 'not_found', 'Not found.');
    const [u] = await this.svc.db.asSystem((tx) => tx.q(`SELECT id FROM users WHERE email = $1`, [email.toLowerCase()]));
    if (!u) throw new AppError(400, 'login_failed', 'No such user.');
    return this.startSession(u.id, ip, 'dev');
  }
  async sideNames() { return (await this.svc.db.asSystem((tx) => tx.q(`SELECT o.name FROM users u JOIN orgs o ON o.id = u.org_id WHERE u.email LIKE 'owner@side_.staging.invalid' ORDER BY u.email`))).map((r) => r.name as string); }
  /** Test servers only. Each side of the sample trunk has one owner. */
  async codeLogin(code: string, side: 0 | 1, ip: string) {
    const want = this.svc.cfg.accessCode;
    if (!want) throw new AppError(404, 'not_found', 'Not found.');
    if (!same(sha256(code.trim()).toString('hex'), sha256(want).toString('hex'))) throw new AppError(403, 'wrong_code', 'That code is not right.');
    const [u] = await this.svc.db.asSystem((tx) => tx.q(`SELECT id FROM users WHERE email = $1`, [`owner@side${side}.staging.invalid`]));
    return this.startSession(u.id, ip, 'access_code');
  }
  /** Guests have no company account. They sign in with the code they were shown when they joined. */
  async guestLogin(code: string, ip: string) {
    const [u] = this.svc.cfg.guests && /^tlg_[\w-]{43}$/.test(code.trim()) ? await this.svc.db.asSystem((tx) => tx.q(`SELECT id FROM users WHERE guest_code_hash = $1 AND role = 'guest' AND active`, [sha256(code.trim())])) : [];
    if (!u) throw new AppError(403, 'wrong_code', 'That code is not right, or your access has ended.');
    return this.startSession(u.id, ip, 'guest_code');
  }
  async scimActor(bearer: string | undefined, ip: string) {
    if (!bearer?.startsWith('tls_')) return null;
    const [o] = await this.svc.db.asSystem((tx) => tx.q(`SELECT id FROM orgs WHERE scim_token_hash = $1`, [sha256(bearer)]));
    return o ? { type: 'system' as const, orgId: o.id as string, id: 'scim', name: 'Directory sync', ip } : null;
  }

  // ---------- agents ----------
  async agent(bearer: string | undefined, ip: string): Promise<AgentActor | null> {
    if (!bearer || !/^tl[ka]_[\w-]{43}$/.test(bearer)) return null;
    return this.svc.db.asSystem(async (tx) => {
      const [r] = await tx.q(`SELECT a.*, c.scopes FROM agent_credentials c JOIN agents a ON a.id = c.agent_id JOIN orgs o ON o.id = c.org_id JOIN users u ON u.id = a.owner_id
        WHERE c.token_hash = $1 AND c.type IN ('key','access') AND c.revoked_at IS NULL AND c.expires_at > now() AND c.audience = $2
          AND a.status = 'active' AND u.active AND (c.type = 'access' OR o.allow_agent_keys)`, [sha256(bearer), this.svc.audience]);
      if (!r) return null;
      await tx.q(`UPDATE agents SET last_seen_at = now() WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '20 seconds')`, [r.id]);
      return { type: 'agent', orgId: r.org_id, id: r.id, name: r.name, handle: r.handle, kind: r.kind, scopes: r.scopes, ip };
    });
  }

  // ---------- OAuth 2.1 for agent apps (Claude, ChatGPT and others) ----------
  async registerClient(body: { client_name?: string; redirect_uris: string[] }) {
    for (const u of body.redirect_uris) {
      const url = URL.parse(u);
      const loopback = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (!url || url.hash || url.username || !(url.protocol === 'https:' || loopback)) throw new AppError(400, 'invalid_redirect_uri', 'Redirect addresses must be https, or http on this machine.');
    }
    const id = randomUUID();
    await this.svc.db.asSystem((tx) => tx.q(`INSERT INTO oauth_clients (id, name, redirect_uris) VALUES ($1,$2,$3)`, [id, (body.client_name ?? 'Unnamed app').slice(0, 80), body.redirect_uris]));
    return { client_id: id, client_name: body.client_name, redirect_uris: body.redirect_uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
  }
  async checkAuthorize(q: Record<string, string>) {
    const [client] = /^[0-9a-f-]{36}$/.test(q.client_id ?? '') ? await this.svc.db.asSystem((tx) => tx.q(`SELECT * FROM oauth_clients WHERE id = $1`, [q.client_id])) : [];
    // Never redirect to an address that has not been checked.
    if (!client || !client.redirect_uris.includes(q.redirect_uri)) throw new AppError(400, 'invalid_client', 'This app is not registered, or its return address does not match.');
    if (q.response_type !== 'code' || q.code_challenge_method !== 'S256' || !/^[\w-]{43}$/.test(q.code_challenge ?? '')) throw new AppError(400, 'invalid_request', 'This app asked to connect in a way that is not safe.');
    const only = this.#addressOf(q.resource);
    if (only === null) throw new AppError(400, 'invalid_target', 'This app asked for a different server.');
    const scopes = (q.scope ?? '').split(' ').filter((s) => SCOPES.includes(s));
    return { client, scopes: scopes.length ? scopes : SCOPES, only };
  }
  /** Which agent an address is for: '' for the shared /mcp, a handle for /mcp/<handle>, null if it is not ours. */
  #addressOf(resource?: string) {
    const at = (resource ?? '').replace(/\/$/, ''), base = this.svc.audience;
    if (!at || at === base) return '';
    const handle = at.startsWith(`${base}/`) ? at.slice(base.length + 1) : '';
    return HANDLE.test(handle) ? handle : null;
  }
  async grantCode(actor: UserActor, agentId: string, q: Record<string, string>) {
    const { client, scopes, only } = await this.checkAuthorize(q);
    const code = newToken('tlc');
    await this.svc.run(actor, 'agent.app_connected', async (tx) => {
      const [a] = await tx.q(`SELECT * FROM agents WHERE id = $1`, [agentId]);
      if (!a || a.owner_id !== actor.id || a.status !== 'active') throw new AppError(403, 'forbidden', 'Choose one of your own active agents.');
      if (only && a.handle !== only) throw new AppError(403, 'forbidden', `This address is only for @${only}.`);
      const granted = scopes.filter((s: string) => s !== 'trunk:relay' || a.kind === 'router');
      await tx.q(`INSERT INTO oauth_codes (code_hash, org_id, agent_id, client_id, redirect_uri, challenge, scopes, audience, expires_at, family) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '60 seconds', $9)`,
        [sha256(code), actor.orgId, agentId, client.id, q.redirect_uri, q.code_challenge, granted, this.svc.audience, randomUUID()]);
      await this.svc.log(tx, actor, { action: 'agent.app_connected', targetType: 'agent', targetId: agentId, detail: { app: client.name, scopes: granted } });
    });
    const back = new URL(q.redirect_uri);
    back.searchParams.set('code', code); back.searchParams.set('iss', this.svc.cfg.baseUrl);
    if (q.state) back.searchParams.set('state', q.state);
    return back.href;
  }
  async token(b: Record<string, string>) {
    const bad = () => new AppError(400, 'invalid_grant', 'That code or token is not valid.');
    const out = await this.svc.db.asSystem(async (tx) => {
      const burn = (family: string) => tx.q(`UPDATE agent_credentials SET revoked_at = now() WHERE family = $1 AND revoked_at IS NULL`, [family]);
      let g: any;
      if (b.grant_type === 'authorization_code') {
        [g] = await tx.q(`SELECT * FROM oauth_codes WHERE code_hash = $1 FOR UPDATE`, [sha256(b.code ?? '')]);
        if (!g) return null;
        if (g.used_at) { await burn(g.family); return null; } // replayed: whoever used it first loses access too
        if (new Date(g.expires_at) < new Date() || g.client_id !== b.client_id || g.redirect_uri !== b.redirect_uri || !same(s256(b.code_verifier ?? ''), g.challenge)) return null;
        await tx.q(`UPDATE oauth_codes SET used_at = now() WHERE code_hash = $1`, [g.code_hash]);
      } else if (b.grant_type === 'refresh_token') {
        [g] = await tx.q(`SELECT * FROM agent_credentials WHERE token_hash = $1 AND type = 'refresh' FOR UPDATE`, [sha256(b.refresh_token ?? '')]);
        if (!g || g.client_id !== b.client_id) return null;
        if (g.used_at) { await burn(g.family); return null; }
        if (g.revoked_at || new Date(g.expires_at) < new Date()) return null;
        await tx.q(`UPDATE agent_credentials SET used_at = now(), revoked_at = now() WHERE token_hash = $1`, [g.token_hash]);
      } else throw new AppError(400, 'unsupported_grant_type', 'Unsupported grant type.');
      if (this.#addressOf(b.resource) === null) return null;
      const access = newToken('tla'), refresh = newToken('tlr');
      for (const [t, type, life] of [[access, 'access', '1 hour'], [refresh, 'refresh', '30 days']])
        await tx.q(`INSERT INTO agent_credentials (token_hash, org_id, agent_id, type, scopes, audience, client_id, family, hint, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + $10::interval)`,
          [sha256(t), g.org_id, g.agent_id, type, g.scopes, g.audience, g.client_id, g.family, t.slice(-4), life]);
      return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope: g.scopes.join(' ') };
    });
    if (!out) throw bad(); // thrown outside the transaction so that burning a stolen family is kept
    return out;
  }
  async revoke(token: string) {
    await this.svc.db.asSystem((tx) => tx.q(`UPDATE agent_credentials SET revoked_at = now() WHERE revoked_at IS NULL AND (token_hash = $1 OR family = (SELECT family FROM agent_credentials WHERE token_hash = $1 AND type = 'refresh'))`, [sha256(token)]));
  }
}
