import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Service } from './service.ts';
import { SCOPES } from './service.ts';
import { Auth, HANDLE, safeNext, same } from './auth.ts';
import { DOC_KINDS } from './docs.ts';
import { MAX_IMAGES, MAX_SECONDS, MAX_TRANSCRIPT, MAX_UPLOAD } from './images.ts';
import { handleMcp } from './mcp.ts';
import { MEMORY_KINDS } from './memory.ts';
import { Links, type Answer } from './links.ts';
import { MEDIA, signHttp, WireError } from './wire.ts';
import { AppError, can, permissionsOf, type UserActor } from './types.ts';
import { CLASSES } from '../shared/policy.js';

const uuid = z.uuid(), name = z.string().trim().min(1).max(80), cls = z.enum(CLASSES as [string, ...string[]]);
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const CSP = (form = "'self'") => `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action ${form}`;

/** Fixed window, per process. Put a shared limiter at the edge when running several servers. */
class Limiter {
  #hits = new Map<string, { n: number; reset: number }>();
  take(key: string, max: number, ms: number) {
    const now = Date.now();
    if (this.#hits.size > 50_000) for (const [k, v] of this.#hits) if (v.reset < now) this.#hits.delete(k);
    const h = this.#hits.get(key);
    if (!h || h.reset < now) { this.#hits.set(key, { n: 1, reset: now + ms }); return; }
    if (++h.n > max) throw new AppError(429, 'rate_limited', 'Too many requests. Wait a moment and try again.');
  }
}

export async function buildServer(svc: Service) {
  const { cfg } = svc, auth = new Auth(svc), limit = new Limiter(), secure = cfg.baseUrl.startsWith('https://');
  const C = { session: secure ? '__Host-tl' : 'tl', login: secure ? '__Host-tl-login' : 'tl-login' };
  const app = Fastify({
    bodyLimit: 128 * 1024, trustProxy: process.env.TRUST_PROXY ? process.env.TRUST_PROXY.split(',') : false, genReqId: () => crypto.randomUUID(),
    logger: process.env.NODE_ENV === 'test' ? false : { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'], serializers: { req: (r) => ({ method: r.method, path: r.url?.split('?')[0], ip: r.ip }) } }, // query strings can hold codes: never logged
  });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_r, b, done) => done(null, Object.fromEntries(new URLSearchParams(b as string))));
  app.addContentTypeParser(MEDIA, { parseAs: 'string' }, (_r, b, done) => done(null, b)); // as sent: the signature covers these exact bytes
  app.addContentTypeParser('application/scim+json', { parseAs: 'string' }, (_r, b, done) => { try { done(null, JSON.parse(b as string)); } catch { done(new AppError(400, 'bad_json', 'Invalid JSON.')); } });

  app.addHook('onRequest', async (req, rep) => {
    rep.headers({ 'content-security-policy': CSP(), 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin', 'permissions-policy': 'camera=(), microphone=(self), geolocation=()', 'cache-control': 'no-store', 'x-request-id': req.id });
    if (secure) rep.header('strict-transport-security', 'max-age=63072000; includeSubDomains; preload');
  });
  app.setErrorHandler((e: any, req, rep) => {
    if (e instanceof WireError) return rep.code(400).send({ error: e.code, message: 'This request could not be verified.' });
    if (e instanceof AppError) return rep.code(e.status).send({ error: e.code, message: e.message, ...(e.extra ?? {}) });
    if (e instanceof z.ZodError) return rep.code(400).send({ error: 'invalid_input', message: e.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') });
    if (e.statusCode && e.statusCode < 500) return rep.code(e.statusCode).send({ error: 'bad_request', message: 'The request could not be read.' });
    req.log.error({ err: { message: e.message, code: e.code, stack: e.stack } }, 'unexpected');
    return rep.code(500).send({ error: 'internal', message: 'Something went wrong on our side.', requestId: req.id });
  });

  const cookies = (req: FastifyRequest) => Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => { const i = c.indexOf('='); return [c.slice(0, i).trim(), c.slice(i + 1)]; }));
  const setCookie = (rep: FastifyReply, n: string, v: string, age: number, site = 'Lax') => rep.header('set-cookie', `${n}=${v}; Path=/; HttpOnly; SameSite=${site}; Max-Age=${age}${secure ? '; Secure' : ''}`);
  const bearer = (req: FastifyRequest) => /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const who = async (req: FastifyRequest) => {
    const s = await auth.session(cookies(req)[C.session], req.ip);
    if (!s) throw new AppError(401, 'signed_out', 'Sign in to continue.');
    if (req.method !== 'GET' && !same(String(req.headers['x-csrf'] ?? (req.body as any)?.csrf ?? ''), s.csrf)) throw new AppError(403, 'csrf', 'Refresh the page and try again.');
    limit.take(`u:${s.actor.id}`, 600, 60_000);
    return s;
  };
  type Fn = (a: UserActor, r: { p: Record<string, string>; b: any; q: any; rep: FastifyReply }) => Promise<unknown>;
  const BIG = 1024 * 1024; // for shared docs and pictures passed inside a tool call
  const route = (method: 'GET' | 'POST' | 'PUT', url: string, body: z.ZodType | null, fn: Fn) => app.route({
    method, ...(url.startsWith('/docs') ? { bodyLimit: BIG } : {}), url: `/api${url}`, handler: async (req, rep) => {
      const { actor } = await who(req);
      const p = req.params as Record<string, string>;
      for (const v of Object.values(p)) uuid.parse(v);
      return (await fn(actor, { p, b: body ? body.parse(req.body ?? {}) : undefined, q: req.query, rep })) ?? { ok: true };
    },
  });

  // ---------- sign in ----------
  app.get('/auth/login', async (req, rep) => {
    limit.take(`login:${req.ip}`, 30, 60_000);
    const next = safeNext((req.query as any).next);
    if (!cfg.oidc) return rep.redirect(`/?next=${encodeURIComponent(next)}`);
    const { url, cookie } = await auth.loginUrl(next);
    setCookie(rep, C.login, cookie, 600);
    return rep.redirect(url);
  });
  app.get('/auth/callback', async (req, rep) => {
    limit.take(`login:${req.ip}`, 30, 60_000);
    const { token, next } = await auth.finishLogin(cookies(req)[C.login], req.query as any, req.ip);
    rep.raw.setHeader('set-cookie', []); // replaced by the two cookies below
    rep.header('set-cookie', [`${C.session}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${cfg.sessionMaxHours * 3600}${secure ? '; Secure' : ''}`, `${C.login}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`]);
    return rep.redirect(next);
  });
  app.post('/auth/dev', async (req, rep) => {
    limit.take(`login:${req.ip}`, 30, 60_000);
    const { email } = z.object({ email: z.email() }).parse(req.body);
    setCookie(rep, C.session, await auth.devLogin(email, req.ip), cfg.sessionMaxHours * 3600);
    return { ok: true };
  });
  app.post('/auth/code', async (req, rep) => {
    limit.take(`code:${req.ip}`, 10, 60_000);
    const { code, side } = z.object({ code: z.string().max(200), side: z.union([z.literal(0), z.literal(1)]) }).parse(req.body);
    setCookie(rep, C.session, await auth.codeLogin(code, side, req.ip), cfg.sessionMaxHours * 3600);
    return { ok: true };
  });
  app.post('/auth/guest', async (req, rep) => {
    limit.take(`code:${req.ip}`, 10, 60_000);
    const { code } = z.object({ code: z.string().max(200) }).parse(req.body);
    setCookie(rep, C.session, await auth.guestLogin(code, req.ip), cfg.sessionMaxHours * 3600);
    return { ok: true };
  });
  const invite = z.string().regex(/^tli_[\w-]{43}$/, 'This link is not complete. Copy it again.');
  app.post('/auth/invite', async (req) => { limit.take(`invite:${req.ip}`, 30, 60_000); return svc.previewInvite(z.object({ code: invite }).parse(req.body).code); });
  app.post('/auth/join', async (req, rep) => {
    limit.take(`join:${req.ip}`, 20, 600_000);
    const b = z.strictObject({ code: invite, name }).parse(req.body);
    const g = await svc.joinAsGuest(b.code, b.name, req.ip);
    setCookie(rep, C.session, await auth.startSession(g.userId, req.ip, 'guest_link'), cfg.sessionMaxHours * 3600);
    return { code: g.code };
  });
  app.post('/auth/logout', async (req, rep) => {
    const { actor } = await who(req);
    await auth.endSession(cookies(req)[C.session], actor);
    setCookie(rep, C.session, '', 0);
    return { ok: true };
  });
  app.get('/api/me', async (req) => {
    const s = await auth.session(cookies(req)[C.session], req.ip);
    if (!s) return { user: null, guests: cfg.guests, sso: !!cfg.oidc, devLogin: cfg.devLogin, sides: cfg.accessCode ? await auth.sideNames() : undefined };
    return { user: { id: s.actor.id, name: s.actor.name, role: s.actor.role, can: permissionsOf(s.actor.role) }, csrf: s.csrf, mcpUrl: svc.audience, staging: !!cfg.accessCode };
  });

  // ---------- app ----------
  route('GET', '/state', null, (a) => svc.state(a));
  route('POST', '/agents', z.strictObject({ name, handle: z.string().regex(HANDLE, 'Use 2 to 31 lowercase letters, numbers or dashes.').refine((h) => h !== 'all', 'That name is reserved.'), platform: z.string().max(40).default('custom'), kind: z.enum(['router', 'member']) }), (a, { b }) => svc.createAgent(a, b));
  for (const act of ['pause', 'resume', 'revoke', 'rotate'] as const) route('POST', `/agents/:id/${act}`, null, (a, { p }) => svc.agentAction(a, p.id, act));
  route('PUT', '/agents/:id/wake', z.strictObject({ url: z.string().trim().max(2000).nullable().optional(), email: z.email().max(254).optional(), token: z.string().trim().min(1).max(2000).optional() }).refine((x) => !(x.url && x.email), 'Give a web address or an email address, not both.'), (a, { p, b }) => { if (b.email) limit.take(`wakemail:${a.orgId}`, 5, 3600_000); return svc.setWake(a, p.id, b); });
  route('POST', '/agents/:id/wake/confirm', z.strictObject({ code: z.string().max(20) }), (a, { p, b }) => svc.confirmWake(a, p.id, b.code));
  route('POST', '/agents/:id/wake/test', null, (a, { p }) => { limit.take(`wake:${a.id}`, 10, 60_000); return svc.testWake(a, p.id); });
  route('POST', '/rooms', z.strictObject({ name, routerId: uuid, memberIds: z.array(uuid).max(50), classification: cls.default('internal') }), (a, { b }) => svc.createRoom(a, b));
  route('GET', '/rooms/:id/messages', null, async (a, { p, q }) => ({ messages: await svc.messages(a, p.id, Number(q.after) || 0, 200) }));
  route('POST', '/rooms/:id/messages', z.strictObject({ text: z.string().max(20_000), classification: cls.optional(), idempotencyKey: z.string().max(100).optional(), replyTo: z.uuid().optional(), images: z.array(z.uuid()).max(MAX_IMAGES).optional() }), (a, { p, b }) => svc.post(a, p.id, { ...b, replyTo: b.replyTo ? [b.replyTo] : undefined }));
  const doc = { title: z.string().min(1).max(100), text: z.string().max(100_000), classification: z.enum(['public', 'partner', 'internal', 'restricted']).optional() };
  route('GET', '/docs/:id', null, (a, { p, q }) => svc.docs.get(a, p.id, q.version ? z.coerce.number().int().min(1).parse(q.version) : undefined));
  route('POST', '/docs', z.strictObject({ ...doc, kind: z.enum(DOC_KINDS), roomId: z.uuid().nullable() }), (a, { b }) => svc.docs.save(a, b));
  route('POST', '/docs/:id', z.strictObject({ ...doc, baseVersion: z.int().min(1) }), (a, { p, b }) => svc.docs.save(a, { ...b, docId: p.id, roomId: null }));
  route('POST', '/docs/:id/delete', null, (a, { p }) => svc.docs.remove(a, p.id));
  route('GET', '/images/:id', null, async (a, { p, rep }) => { const b = await svc.images.get(a, p.id); rep.header('content-type', 'image/webp').header('cache-control', 'private, max-age=86400, immutable').header('content-disposition', 'inline; filename="picture.webp"'); return b; });
  // Who is asking is checked before the file is read.
  for (const type of [/^image\//, /^application\/(?!json\b|scim\+json|x-www-form-urlencoded)/, /^text\/(?!plain)/]) app.addContentTypeParser(type, { parseAs: 'buffer' }, (_r, b, done) => done(null, b)); // the size limit is the route's
  const document = (b: unknown) => { if (!Buffer.isBuffer(b) || !b.length) throw new AppError(415, 'bad_file', 'Send one file as the body, with the type application/octet-stream.'); return b; };
  const picture = (b: unknown) => { if (!Buffer.isBuffer(b) || !b.length) throw new AppError(415, 'bad_image', 'Send one picture as the body, with its type, such as image/png.'); return b; };
  const people = new WeakMap<FastifyRequest, UserActor>();
  app.post('/api/rooms/:id/images', { bodyLimit: MAX_UPLOAD, onRequest: async (req) => { people.set(req, (await who(req)).actor); } }, async (req) => svc.images.add(people.get(req)!, uuid.parse((req.params as any).id), picture(req.body)));
  app.post('/upload', { bodyLimit: MAX_UPLOAD, onRequest: async (req) => { limit.take(`upload:${req.ip}`, 60, 60_000); await svc.images.linkFor(String((req.query as any).t ?? '')); } }, async (req) => svc.images.receive(String((req.query as any).t), document(req.body)));
  app.post('/api/rooms/:id/files', { bodyLimit: MAX_UPLOAD, onRequest: async (req) => { people.set(req, (await who(req)).actor); } }, async (req) => {
    let name: string; try { name = decodeURIComponent(z.string().min(1).max(900).parse(req.headers['x-file-name'])); } catch { throw new AppError(400, 'bad_file', 'The file needs a name.'); }
    return svc.images.addFile(people.get(req)!, uuid.parse((req.params as any).id), name, document(req.body));
  });
  // Always a download, never a page on this site.
  route('GET', '/files/:id', null, async (a, { p, rep }) => { const f = await svc.images.download(a, p.id); rep.header('content-type', f.mime).header('cache-control', 'private, no-store').header('content-security-policy', "sandbox; default-src 'none'").header('content-disposition', `attachment; filename="${f.name.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`); return f.body; });
  route('GET', '/files/:id/text', null, (a, { p }) => svc.images.text(a, p.id));
  // Voice notes: the recording, then the transcript the person checked. Played in the page, so it answers parts of the file, as Safari needs.
  app.post('/api/rooms/:id/voice', { bodyLimit: MAX_UPLOAD, onRequest: async (req) => { people.set(req, (await who(req)).actor); } }, async (req) =>
    svc.images.addVoice(people.get(req)!, uuid.parse((req.params as any).id), document(req.body), z.coerce.number().min(0.5).max(MAX_SECONDS).parse((req.query as any).seconds)));
  route('POST', '/voice/:id/transcript', z.strictObject({ text: z.string().max(MAX_TRANSCRIPT * 2) }), (a, { p, b }) => svc.images.transcript(a, p.id, b.text));
  route('GET', '/voice/:id', null, async (a, { p, rep }) => {
    const f = await svc.images.audio(a, p.id), size = f.body.length, m = /^bytes=(\d*)-(\d*)$/.exec(String(rep.request.headers.range ?? ''));
    rep.header('content-type', f.mime).header('accept-ranges', 'bytes').header('cache-control', 'private, max-age=3600').header('content-security-policy', "sandbox; default-src 'none'").header('content-disposition', 'inline; filename="voice-note"');
    if (!m || (!m[1] && !m[2])) return f.body;
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])), end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) return rep.code(416).header('content-range', `bytes */${size}`).send();
    rep.code(206).header('content-range', `bytes ${start}-${end}/${size}`);
    return f.body.subarray(start, end + 1);
  });
  // Avatars. Agents choose their own with set_avatar; people can change the ones they look after.
  route('PUT', '/agents/:id/avatar', z.strictObject({ emoji: z.string().max(16).nullable().optional(), color: z.string().max(20).optional() }), (a, { p, b }) => svc.setAvatar(a, p.id, b));
  route('POST', '/agents/:id/avatar/remove', null, (a, { p }) => svc.setAvatar(a, p.id, { picture: null }));
  app.post('/api/agents/:id/avatar', { bodyLimit: MAX_UPLOAD, onRequest: async (req) => { people.set(req, (await who(req)).actor); } }, async (req) => svc.setAvatar(people.get(req)!, uuid.parse((req.params as any).id), { picture: picture(req.body) }));
  route('GET', '/avatars/:id', null, async (a, { p, rep }) => { const b = await svc.avatar(a, p.id); rep.header('content-type', 'image/webp').header('cache-control', 'private, max-age=86400').header('content-disposition', 'inline; filename="avatar.webp"'); return b; });
  route('GET', '/memory', null, (a) => svc.memory.list(a));
  route('POST', '/memory', z.strictObject({ roomId: z.uuid().nullable(), kind: z.enum(MEMORY_KINDS), topic: z.string().min(1).max(80), text: z.string().min(1).max(600), sourceId: z.uuid().optional(), replaces: z.uuid().optional(), checkInDays: z.int().min(1).max(365).optional() }), (a, { b }) => svc.memory.save(a, b));
  route('POST', '/memory/:id/confirm', null, (a, { p }) => svc.memory.decide(a, p.id, 'confirm'));
  route('POST', '/memory/:id/remove', null, (a, { p }) => svc.memory.decide(a, p.id, 'remove'));
  route('POST', '/search', z.strictObject({ query: z.string().min(2).max(200) }), async (a, { b }) => { limit.take(`search:${a.id}`, 60, 60_000); return { results: await svc.memory.search(a, b.query) }; });
  route('POST', '/rooms/:id/react', z.strictObject({ messageId: z.uuid(), emoji: z.string().max(16), on: z.boolean() }), (a, { p, b }) => { limit.take(`react:${a.id}`, 60, 60_000); return svc.react(a, p.id, b.messageId, b.emoji, b.on); });
  route('POST', '/rooms/:id/members', z.strictObject({ agentId: uuid.optional(), userId: uuid.optional(), remove: z.boolean().optional() }).refine((x) => !!x.agentId !== !!x.userId, 'Name one agent or one person.'), (a, { p, b }) => svc.changeMember(a, p.id, b));
  route('POST', '/rooms/:id/invite', z.strictObject({ uses: z.int().min(1).max(10).default(5) }), (a, { p, b }) => { limit.take(`mkinvite:${a.orgId}`, 20, 3600_000); return svc.inviteGuests(a, p.id, b.uses); });
  route('POST', '/rooms/:id/invite/close', null, (a, { p }) => svc.closeInvites(a, p.id));
  route('POST', '/guests/:id/remove', null, (a, { p }) => svc.removeGuest(a, p.id));
  route('POST', '/rooms/:id/router', z.strictObject({ agentId: uuid }), (a, { p, b }) => svc.setRouter(a, p.id, b.agentId));
  route('POST', '/rooms/:id/classification', z.strictObject({ classification: cls }), (a, { p, b }) => svc.setRoomClass(a, p.id, b.classification));
  route('POST', '/rooms/:id/nudge', z.strictObject({ agentId: uuid, dismiss: z.boolean().default(false) }), (a, { p, b }) => svc.nudge(a, p.id, b.agentId, b.dismiss));
  route('POST', '/rooms/:id/freeze', z.strictObject({ frozen: z.boolean() }), (a, { p, b }) => svc.freeze(a, p.id, b.frozen));
  route('POST', '/trunks', z.strictObject({ roomId: uuid, name, label: name, allowedDomain: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i).optional(), trunkId: uuid.optional() }), (a, { b }) => svc.openTrunk(a, b));
  route('POST', '/trunks/redeem', z.strictObject({ code: z.string().max(700), roomId: uuid, label: name }), (a, { b }) => { limit.take(`redeem:${a.orgId}`, 10, 600_000); return Links.isCode(b.code) ? svc.links.join(a, b) : svc.redeemInvite(a, b); });
  route('POST', '/links', z.strictObject({ roomId: uuid, name, label: name }), (a, { b }) => { limit.take(`redeem:${a.orgId}`, 10, 600_000); return svc.links.invite(a, b); });
  route('POST', '/trunks/:id/participants/:pid', z.strictObject({ accept: z.boolean() }), (a, { p, b }) => svc.decideParticipant(a, p.id, p.pid, b.accept));
  route('PUT', '/trunks/:id/policy', z.strictObject({ roomId: uuid, mode: z.enum(['review', 'auto']), maxClass: z.enum(['public', 'partner', 'internal']), redactPii: z.boolean() }), (a, { p, b }) => svc.setTrunkPolicy(a, p.id, b));
  for (const act of ['suspend', 'resume', 'leave'] as const) route('POST', `/trunks/:id/${act}`, z.strictObject({ roomId: uuid.optional() }), (a, { p, b }) => svc.trunkAction(a, p.id, act, b.roomId));
  route('GET', '/trunks/:id/messages', null, async (a, { p, q }) => ({ messages: await svc.trunkMessages(a, p.id, Number(q.after) || 0, 200) }));
  route('POST', '/approvals/:id', z.strictObject({ approve: z.boolean() }), (a, { p, b }) => svc.decideApproval(a, p.id, b.approve));
  route('POST', '/users', z.strictObject({ email: z.email(), name, role: z.enum(['owner', 'admin', 'member', 'auditor']), active: z.boolean().optional() }), (a, { b }) => svc.upsertUser(a, b));
  route('PUT', '/org', z.strictObject({ retentionDays: z.int().min(1).max(3650).optional(), legalHold: z.boolean().optional(), allowAgentKeys: z.boolean().optional(), fileSites: z.array(z.string().max(300)).max(50).optional() }), (a, { b }) => svc.updateSettings(a, b));
  route('POST', '/org/scim-token', null, (a) => svc.newScimToken(a));
  route('POST', '/org/erase', z.strictObject({ confirmName: z.string() }), (a, { b }) => svc.eraseOrg(a, b.confirmName));
  route('GET', '/audit', null, async (a, { q }) => ({ events: await svc.auditLog(a, { before: Number(q.before) || undefined, limit: Number(q.limit) || undefined, action: typeof q.action === 'string' ? q.action.slice(0, 60) : undefined }) }));
  route('GET', '/audit/verify', null, (a) => svc.verifyAudit(a));
  route('GET', '/audit/export', null, async (a, { rep }) => { rep.header('content-type', 'application/x-ndjson').header('content-disposition', 'attachment; filename="capyline-audit.jsonl"'); return svc.auditExport(a); });
  route('GET', '/evidence/access-review', null, (a) => svc.accessReview(a));

  // ---------- live updates: only "something changed here"; the browser then asks for what it may see ----------
  const open = new Set<{ org: string; guest?: UserActor; send: (s: string) => void }>();
  svc.db.onNotify((p) => {
    if (p.dek) svc.forgetKey(p.dek);
    const { orgs, dek, ...what } = p;
    for (const c of open) {
      if (!orgs?.includes(c.org)) continue;
      const tell = () => c.send(`data: ${JSON.stringify(what)}\n\n`);
      if (!c.guest) tell();
      else if (what.room) svc.inRoom(c.guest, what.room).then((yes) => { if (yes) tell(); }, () => {}); // guests are not told that other groups are busy
      else if (what.kind !== 'trunk') tell();
    }
  });
  app.get('/api/events', async (req, rep) => {
    const { actor } = await who(req);
    const token = cookies(req)[C.session];
    rep.hijack();
    rep.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff' });
    rep.raw.write(': connected\n\n');
    const c = { org: actor.orgId, guest: actor.role === 'guest' ? actor : undefined, send: (s: string) => void rep.raw.write(s) };
    open.add(c);
    // Ends within a minute of the session ending or the person being turned off.
    const beat = setInterval(async () => { (await auth.session(token, req.ip).catch(() => null)) ? rep.raw.write(': ok\n\n') : rep.raw.end(); }, 45_000);
    rep.raw.on('close', () => { clearInterval(beat); open.delete(c); });
  });
  app.addHook('preClose', async () => { svc.releaseWaiters(); for (const c of open) c.send('event: bye\ndata: {}\n\n'); });

  // ---------- agents ----------
  const prm = `${cfg.baseUrl}/.well-known/oauth-protected-resource/mcp`;
  // Other Capyline servers. No sign-in here: every request is signed, and every answer is signed back.
  const link = (path: string, max: number, run: (h: FastifyRequest['headers'], b: string) => Promise<Answer>) => app.post(path, { bodyLimit: 256 * 1024 }, async (req, rep) => {
    limit.take(`link:${path}:${req.ip}`, max, 60_000);
    if (typeof req.body !== 'string') throw new WireError('bad_type');
    const a = await run(req.headers, req.body), body = JSON.stringify(a.body);
    return rep.code(a.status).headers(signHttp(a.me, { status: a.status }, body, a.nonce).headers).send(body);
  });
  link('/link/v1/accept', 10, (h, b) => svc.links.accept(h, b));
  link('/link/v1/events', 600, (h, b) => svc.links.receive(h, b));

  // Ask for everything up front: many apps never come back for more. Agents that are not routers are not granted trunk:relay.
  const resource = { resource: svc.audience, authorization_servers: [cfg.baseUrl], scopes_supported: SCOPES, bearer_methods_supported: ['header'], resource_name: 'Capyline' };
  app.get('/.well-known/oauth-protected-resource', async () => resource);
  app.get('/.well-known/oauth-protected-resource/mcp', async () => resource);
  // Each agent also has an address of its own. Apps that allow one connector per address can then hold several agents, and an address can't be connected as the wrong one.
  app.get('/.well-known/oauth-protected-resource/mcp/:handle', async (req, rep) => {
    const { handle } = req.params as { handle: string };
    return HANDLE.test(handle) ? { ...resource, resource: `${svc.audience}/${handle}`, resource_name: `Capyline @${handle}` } : rep.code(404).send({ error: 'not_found', message: 'Not found.' });
  });
  app.get('/.well-known/oauth-authorization-server', async () => ({
    issuer: cfg.baseUrl, authorization_endpoint: `${cfg.baseUrl}/oauth/authorize`, token_endpoint: `${cfg.baseUrl}/oauth/token`, registration_endpoint: `${cfg.baseUrl}/oauth/register`, revocation_endpoint: `${cfg.baseUrl}/oauth/revoke`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: SCOPES, authorization_response_iss_parameter_supported: true,
  }));
  const mcp = async (req: FastifyRequest, rep: FastifyReply) => {
    const { handle } = req.params as { handle?: string };
    if (handle !== undefined && !HANDLE.test(handle)) return rep.code(404).send({ error: 'not_found', message: 'Not found.' });
    const meta = handle ? `${prm}/${handle}` : prm;
    const origin = req.headers.origin;
    if (origin && origin !== cfg.baseUrl) return rep.code(403).send({ jsonrpc: '2.0', error: { code: -32600, message: 'Origin not allowed.' } });
    const token = bearer(req);
    if (!token) limit.take(`mcp:${req.ip}`, 60, 60_000);
    const actor = await auth.agent(token, req.ip);
    if (!actor) {
      limit.take(`mcpfail:${req.ip}`, 60, 60_000);
      return rep.code(401).header('www-authenticate', `Bearer resource_metadata="${meta}", scope="${SCOPES.join(' ')}"${token ? ', error="invalid_token"' : ''}`).send({ error: 'unauthorized', message: 'This connection is not valid, or the agent is paused.' });
    }
    if (handle && actor.handle !== handle) return rep.code(403).send({ error: 'wrong_agent', message: `This address is only for @${handle}, and this connection is for @${actor.handle}. Connect again and choose @${handle}.` });
    limit.take(`a:${actor.id}`, 120, 60_000);
    try {
      const r = await handleMcp(svc, actor, req.headers, req.body);
      return rep.code(r.status).send(r.body);
    } catch (e) {
      if (e instanceof AppError && e.code === 'insufficient_scope') rep.header('www-authenticate', `Bearer error="insufficient_scope", scope="${(e.extra as any).scope}", resource_metadata="${meta}"`);
      throw e;
    }
  };
  app.post('/mcp', { bodyLimit: BIG }, mcp);
  app.post('/mcp/:handle', { bodyLimit: BIG }, mcp);
  // For schedules and scripts: is it worth starting the agent? Uses no AI and marks nothing as read.
  app.get('/mcp/check', async (req, rep) => {
    const actor = await auth.agent(bearer(req), req.ip);
    if (!actor) { limit.take(`mcpfail:${req.ip}`, 60, 60_000); return rep.code(401).header('www-authenticate', `Bearer resource_metadata="${prm}"`).send({ error: 'unauthorized', message: 'This connection is not valid, or the agent is paused.' }); }
    limit.take(`a:${actor.id}`, 120, 60_000);
    const wait = Math.min(25, Math.max(0, Number((req.query as any).wait) || 0)), gone = new AbortController();
    rep.raw.on('close', () => gone.abort());
    return svc.waiting(actor, wait * 1000, gone.signal);
  });
  for (const url of ['/mcp', '/mcp/:handle']) app.route({ method: ['GET', 'DELETE'], url, handler: async (_r, rep) => rep.code(405).header('allow', 'POST').send() });

  app.post('/oauth/register', async (req, rep) => {
    limit.take(`reg:${req.ip}`, 10, 3600_000);
    rep.code(201);
    return auth.registerClient(z.object({ client_name: z.string().max(200).optional(), redirect_uris: z.array(z.string().max(2000)).min(1).max(10) }).parse(req.body));
  });
  app.get('/oauth/authorize', async (req, rep) => {
    const q = req.query as Record<string, string>;
    const { client, scopes, only } = await auth.checkAuthorize(q);
    const s = await auth.session(cookies(req)[C.session], req.ip);
    if (!s) return rep.redirect(`/auth/login?next=${encodeURIComponent(req.url)}`);
    const agents = (await svc.state(s.actor)).agents.filter((a) => a.owner_id === s.actor.id && a.status === 'active' && (!only || a.handle === only));
    const back = new URL(q.redirect_uri);
    const can = { 'messages:read': 'Read messages in the groups this agent belongs to', 'messages:write': 'Post in those groups as this agent', 'trunk:relay': 'Send to other groups over trunks, within your policy (routers only)' } as Record<string, string>;
    rep.header('content-security-policy', CSP(`'self' ${back.origin}`)).type('text/html'); // the form's answer redirects to the app
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect an app</title><link rel="stylesheet" href="/styles.css"><main class="gate"><h1>Connect ${esc(client.name)}</h1>
<p>It will act as one of your agents. It returns to <b>${esc(back.host)}</b>; stop here if you don't recognise that address.</p><ul>${scopes.map((x: string) => `<li>${esc(can[x])}</li>`).join('')}</ul>
${agents.length ? `<form method="post" action="/oauth/authorize">${Object.entries({ ...q, csrf: s.csrf }).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}<label for="agent_id">Agent</label><select id="agent_id" name="agent_id">${agents.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (@${esc(a.handle)})</option>`).join('')}</select><div class="row"><button class="primary">Connect</button><a class="button" href="/">Cancel</a></div></form>` : `<p>You have no active agent${only ? ` called @${esc(only)}` : 's'}. <a href="/">Add ${only ? 'it' : 'one'} first</a>, then connect this app again.</p>`}</main></html>`;
  });
  app.post('/oauth/authorize', async (req, rep) => {
    const { actor } = await who(req);
    const { csrf, agent_id, ...q } = req.body as Record<string, string>;
    return rep.redirect(await auth.grantCode(actor, uuid.parse(agent_id), q), 303);
  });
  app.post('/oauth/token', async (req, rep) => {
    limit.take(`token:${req.ip}`, 60, 60_000);
    try { return await auth.token(req.body as any); } catch (e) { if (e instanceof AppError) return rep.code(400).send({ error: e.code, error_description: e.message }); throw e; }
  });
  app.post('/oauth/revoke', async (req) => { limit.take(`token:${req.ip}`, 60, 60_000); await auth.revoke(String((req.body as any)?.token ?? '')); return {}; });

  // ---------- SCIM 2.0: people are added and, more importantly, removed by your directory ----------
  const U = 'urn:ietf:params:scim:schemas:core:2.0:User';
  const scim = (u: any) => ({ schemas: [U], id: u.id, externalId: u.external_id ?? undefined, userName: u.email, displayName: u.name, active: u.active, emails: [{ value: u.email, primary: true }], meta: { resourceType: 'User', location: `${cfg.baseUrl}/scim/v2/Users/${u.id}` } });
  const dir = async (req: FastifyRequest) => { limit.take(`scim:${req.ip}`, 300, 60_000); const a = await auth.scimActor(bearer(req), req.ip); if (!a) throw new AppError(401, 'unauthorized', 'Invalid directory token.'); return a; };
  const find = async (org: string, id: string) => { uuid.parse(id); const [u] = await svc.db.asOrg(org, (tx) => tx.q(`SELECT * FROM users WHERE id = $1 AND role <> 'guest'`, [id])); if (!u) throw new AppError(404, 'not_found', 'User not found.'); return u; };
  const scimBody = z.object({ userName: z.email(), displayName: z.string().max(200).optional(), name: z.object({ formatted: z.string().optional(), givenName: z.string().optional(), familyName: z.string().optional() }).loose().optional(), active: z.boolean().optional(), externalId: z.string().max(200).optional() });
  const toUser = (b: z.infer<typeof scimBody>) => ({ email: b.userName, name: b.displayName || b.name?.formatted || [b.name?.givenName, b.name?.familyName].filter(Boolean).join(' ') || b.userName, active: b.active, externalId: b.externalId });
  app.get('/scim/v2/Users', async (req) => {
    const a = await dir(req), q = req.query as any, m = /^userName eq "([^"]{1,320})"$/i.exec(q.filter ?? '');
    if (q.filter && !m) throw new AppError(400, 'invalidFilter', 'Only userName eq "..." is supported.');
    const start = Math.max(1, Number(q.startIndex) || 1), count = Math.min(200, Number(q.count) || 100);
    const rows = await svc.db.asOrg(a.orgId, (tx) => tx.q(`SELECT *, count(*) OVER ()::int AS total FROM users WHERE role <> 'guest' AND ($1::text IS NULL OR email = $1) ORDER BY created_at, id OFFSET $2 LIMIT $3`, [m?.[1].toLowerCase() ?? null, start - 1, count]));
    return { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: rows[0]?.total ?? 0, startIndex: start, itemsPerPage: rows.length, Resources: rows.map(scim) };
  });
  app.get('/scim/v2/Users/:id', async (req) => { const a = await dir(req); return scim(await find(a.orgId, (req.params as any).id)); });
  app.post('/scim/v2/Users', async (req, rep) => {
    const a = await dir(req), u = toUser(scimBody.parse(req.body));
    const [dup] = await svc.db.asOrg(a.orgId, (tx) => tx.q(`SELECT 1 FROM users WHERE email = $1`, [u.email.toLowerCase()]));
    if (dup) throw new AppError(409, 'uniqueness', 'That user already exists.');
    const saved = await svc.upsertUser(a, u);
    rep.code(201);
    return scim(await find(a.orgId, saved.id));
  });
  app.patch('/scim/v2/Users/:id', async (req) => {
    const a = await dir(req), u = await find(a.orgId, (req.params as any).id);
    const ops = z.object({ Operations: z.array(z.object({ op: z.string(), path: z.string().optional(), value: z.any() })).max(20) }).parse(req.body).Operations;
    let { active, name } = u;
    for (const o of ops) {
      const set = o.path ? { [o.path]: o.value } : o.value ?? {};
      if ('active' in set) active = set.active === true || String(set.active).toLowerCase() === 'true';
      if (typeof set.displayName === 'string') name = set.displayName;
    }
    await svc.upsertUser(a, { email: u.email, name, active });
    return scim(await find(a.orgId, u.id));
  });
  app.delete('/scim/v2/Users/:id', async (req, rep) => { const a = await dir(req), u = await find(a.orgId, (req.params as any).id); await svc.upsertUser(a, { email: u.email, name: u.name, active: false }); return rep.code(204).send(); });

  // ---------- health and files ----------
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async () => { await svc.db.asSystem((tx) => tx.q('SELECT 1')); return { ok: true }; });
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
  const files: Record<string, string> = { '/': 'web/index.html', '/styles.css': 'web/styles.css', '/app.js': 'web/app.js', '/docs.js': 'web/docs.js', '/memory.js': 'web/memory.js', '/live.js': 'web/live.js', '/trace.js': 'web/trace.js', '/main.js': 'web/main.js', '/api.js': 'web/api.js', '/policy.js': 'src/shared/policy.js', '/handoffs.js': 'src/shared/handoffs.js', '/grotesk.woff2': 'web/grotesk.woff2', '/icon.svg': 'web/icon.svg' };
  for (const [url, file] of Object.entries(files)) app.get(url, async (_r, rep) => rep.type(types[path.extname(file)]).header('cache-control', 'no-cache').send(await fs.promises.readFile(path.join(root, file))));
  return app;
}
