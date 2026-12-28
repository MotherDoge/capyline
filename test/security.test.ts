import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { boot, company, connect, login, tool, type Co, type World } from './harness.ts';
import { loadConfig } from '../src/server/config.ts';
import { LocalKeys, open, seal } from '../src/server/crypto.ts';
import type { AgentActor } from '../src/server/types.ts';

let w: World, a: Co, b: Co, c: Co, trunk: string;
const agent = (co: Co, x: any): AgentActor => ({ type: 'agent', orgId: co.orgId, id: x.id, name: x.name, handle: x.handle, kind: x.kind, scopes: ['messages:read', 'messages:write', 'trunk:relay'] });
const code = (c: string) => (e: any) => e.code === c;
before(async () => { w = await boot(); a = await company(w, 'Alpha', 'alpha.test'); b = await company(w, 'Beta', 'beta.test'); c = await company(w, 'Gamma', 'gamma.test'); trunk = await connect(w, a, b); });
after(() => w.stop());

// ---------- tenant isolation ----------
test('the database hides other tenants even from a query with no filter', async () => {
  await w.svc.post(a.owner, a.room, { text: 'alpha only' }); await w.svc.post(b.owner, b.room, { text: 'beta only' });
  for (const t of ['users', 'agents', 'agent_credentials', 'rooms', 'room_members', 'messages', 'audit_events', 'approvals', 'sessions'])
    assert.equal((await w.db.asOrg(a.orgId, (tx) => tx.q(`SELECT 1 FROM ${t} WHERE org_id <> $1`, [a.orgId]))).length, 0, t);
  assert.equal((await w.db.asOrg(a.orgId, (tx) => tx.q(`SELECT 1 FROM orgs`))).length, 1);
  assert.equal((await w.db.asOrg(c.orgId, (tx) => tx.q(`SELECT 1 FROM trunk_messages`))).length, 0);
  assert.equal((await w.db.asOrg(c.orgId, (tx) => tx.q(`SELECT 1 FROM trunk_participants`))).length, 0);
});
test('a tenant cannot write into another tenant', async () => {
  await assert.rejects(w.db.asOrg(a.orgId, (tx) => tx.q(`INSERT INTO room_members (org_id, room_id, user_id) VALUES ($1,$2,$3)`, [b.orgId, b.room, b.owner.id])), /row-level security/);
  await assert.rejects(w.svc.messages(a.owner, b.room), code('forbidden'));
  await assert.rejects(w.svc.createRoom(a.owner, { name: 'x', routerId: b.router.id, memberIds: [], classification: 'internal' }), code('not_found'));
});
test('request code cannot approve itself onto a trunk', async () => {
  await assert.rejects(w.db.asOrg(a.orgId, (tx) => tx.q(`UPDATE trunk_participants SET status = 'active'`)), /permission denied/);
});

// ---------- trunks ----------
test('only routers speak on a trunk, and members cannot see it', async () => {
  const r = await tool(w, a.ann.key, 'relay_to_trunk', { trunk_id: trunk, text: 'hi', classification: 'public' });
  assert.equal(r.error.code, -32602);
  await assert.rejects(w.svc.relay(agent(a, a.ann), trunk, { text: 'hi', classification: 'public' }), code('forbidden'));
  await assert.rejects(w.svc.trunkMessages(agent(a, a.bob), trunk), code('forbidden'));
  await assert.rejects(w.svc.relay(agent(c, c.router), trunk, { text: 'hi', classification: 'public' }), code('forbidden'));
});
test('a held message waits for a person, then exactly that text is sent', async () => {
  const src = await w.svc.post(agent(a, a.ann), a.room, { text: 'Ceiling is 31' });
  const r = await tool(w, a.router.key, 'relay_to_trunk', { trunk_id: trunk, text: 'We can pay up to 31', classification: 'partner', source_message_ids: [src.id] });
  assert.equal(r.status, 'held'); assert.equal(r.reasons, undefined); // the agent is not told how to get past it
  const card = (await w.svc.state(a.owner)).approvals.find((x) => x.id === r.approvalId)!;
  assert.deepEqual(card.reasons, ['built_from_more_sensitive_source', 'review_required']); assert.deepEqual(card.drawsOn.map((m) => [m.text, m.listed]), [['Ceiling is 31', true]]);
  assert.equal((await w.svc.trunkMessages(b.owner, trunk)).filter((m) => m.kind === 'text').length, 0);
  await assert.rejects(w.svc.decideApproval(b.owner, r.approvalId, true), code('not_found'));
  await w.svc.decideApproval(a.owner, r.approvalId, true);
  const seen = (await w.svc.trunkMessages(b.owner, trunk)).at(-1)!;
  assert.equal(seen.text, 'We can pay up to 31'); assert.equal(seen.side, 'external'); assert.equal(seen.org, 'Alpha');
  await assert.rejects(w.svc.decideApproval(a.owner, r.approvalId, true), code('decided'));
});
test('blocked messages are recorded without their text', async () => {
  const r = await tool(w, a.router.key, 'relay_to_trunk', { trunk_id: trunk, text: 'key AKIAABCDEFGHIJKLMNOP', classification: 'public' });
  assert.equal(r.error, 'blocked'); assert.deepEqual(r.reasons, ['contains_aws_access_key']);
  const log = JSON.stringify(await w.svc.auditLog(a.owner, { limit: 5 }));
  assert.match(log, /contains_aws_access_key/); assert.doesNotMatch(log, /AKIA/);
});
test('a router reads the other side as external, with its turn marked', async () => {
  const { messages } = await tool(w, b.router.key, 'check_messages');
  const m = messages.find((x: any) => x.trunk);
  assert.equal(m.side, 'external'); assert.equal(m.for_you, true); assert.equal(m.company, 'Alpha');
  assert.equal((await tool(w, b.router.key, 'check_messages')).messages.length, 0);
});
test('invitations work once, only for the named company, and need approval', async () => {
  const t = await w.svc.openTrunk(a.owner, { roomId: a.room, name: 'L2', label: 'A', allowedDomain: 'beta.test' });
  await assert.rejects(w.svc.redeemInvite(c.owner, { code: t.code, roomId: c.room, label: 'C' }), code('bad_code'));
  const j = await w.svc.redeemInvite(b.owner, { code: t.code, roomId: b.room, label: 'B' });
  await assert.rejects(w.svc.redeemInvite(b.owner, { code: t.code, roomId: b.room, label: 'B' }), code('bad_code'));
  await assert.rejects(w.svc.relay(agent(b, b.router), t.trunkId, { text: 'early', classification: 'public' }), code('forbidden'));
  await assert.rejects(w.svc.decideParticipant(b.owner, t.trunkId, j.participantId, true), code('forbidden'));
  // While waiting, the newcomer sees the trunk's name but nobody on it.
  const st = await w.svc.state(b.owner);
  assert.equal(st.trunks.find((x) => x.id === t.trunkId)!.participants.filter((p: any) => !p.ours).length, 0);
});
test('a third group needs every side, and cannot read what came before', async () => {
  await w.svc.setTrunkPolicy(a.owner, trunk, { roomId: a.room, mode: 'auto', maxClass: 'partner', redactPii: true });
  await w.svc.relay(agent(a, a.router), trunk, { text: 'before gamma', classification: 'partner' });
  const inv = await w.svc.openTrunk(b.owner, { roomId: b.room, name: 'x', label: 'x', trunkId: trunk });
  const j = await w.svc.redeemInvite(c.owner, { code: inv.code, roomId: c.room, label: 'C' });
  await w.svc.decideParticipant(b.owner, trunk, j.participantId, true);
  await assert.rejects(w.svc.trunkMessages(c.owner, trunk), code('forbidden'));
  await w.svc.decideParticipant(a.owner, trunk, j.participantId, true);
  await w.svc.relay(agent(a, a.router), trunk, { text: 'after gamma', classification: 'partner' });
  const texts = (await w.svc.trunkMessages(c.owner, trunk)).map((m) => m.text);
  assert.ok(texts.includes('after gamma')); assert.ok(!texts.includes('before gamma'));
  await w.svc.trunkAction(c.owner, trunk, 'leave');
  await w.svc.relay(agent(a, a.router), trunk, { text: 'gamma is gone', classification: 'partner' });
  assert.ok(!(await w.svc.trunkMessages(c.owner, trunk)).some((m) => m.text === 'gamma is gone'));
});
test('either side can stop a trunk, and only that side restarts it', async () => {
  await w.svc.trunkAction(b.owner, trunk, 'suspend');
  await assert.rejects(w.svc.relay(agent(a, a.router), trunk, { text: 'x', classification: 'partner' }), code('suspended'));
  await assert.rejects(w.svc.trunkAction(a.owner, trunk, 'resume'), code('forbidden'));
  await w.svc.trunkAction(b.owner, trunk, 'resume');
});

// ---------- groups ----------
test('agents can raise a label but not lower it; repeats post once; loops stop', async () => {
  const bob = agent(a, a.bob);
  await w.svc.post(bob, a.room, { text: 'lower me', classification: 'public', idempotencyKey: 'k1' });
  assert.equal((await w.svc.post(bob, a.room, { text: 'lower me', idempotencyKey: 'k1' })).duplicate, true);
  const m = (await w.svc.messages(a.owner, a.room)).at(-1)!;
  assert.equal(m.text, 'lower me'); assert.equal(m.classification, 'internal');
  await assert.rejects((async () => { for (let i = 0; i < 30; i++) await w.svc.post(bob, a.room, { text: `n${i}` }); })(), code('loop_limit'));
  await w.svc.post(a.owner, a.room, { text: 'carry on' });
  await w.svc.post(bob, a.room, { text: 'ok' });
});
test('freezing a group stops posts and relays', async () => {
  await w.svc.freeze(a.owner, a.room, true);
  await assert.rejects(w.svc.post(agent(a, a.ann), a.room, { text: 'x' }), code('frozen'));
  await assert.rejects(w.svc.relay(agent(a, a.router), trunk, { text: 'x', classification: 'partner' }), code('frozen'));
  await w.svc.freeze(a.owner, a.room, false);
});

// ---------- people, sessions, roles ----------
test('roles: auditors read records, not messages; members cannot manage', async () => {
  await w.svc.upsertUser(a.owner, { email: 'aud@alpha.test', name: 'Aud', role: 'auditor' }); await w.svc.upsertUser(a.owner, { email: 'mem@alpha.test', name: 'Mem', role: 'member' });
  const aud = await login(w, 'aud@alpha.test'), mem = await login(w, 'mem@alpha.test');
  assert.equal((await aud.get('/api/audit')).statusCode, 200); assert.equal((await aud.get(`/api/rooms/${a.room}/messages`)).statusCode, 403);
  assert.equal((await aud.post(`/api/rooms/${a.room}/members`, { userId: a.owner.id })).statusCode, 403);
  assert.equal((await mem.get('/api/audit')).statusCode, 403); assert.equal((await mem.get(`/api/rooms/${a.room}/messages`)).statusCode, 403);
  assert.equal((await mem.post('/api/trunks', { roomId: a.room, name: 'x', label: 'x' })).statusCode, 403);
  assert.equal((await mem.post(`/api/agents/${a.ann.id}/rotate`)).statusCode, 403);
  assert.equal((await mem.post('/api/users', { email: 'mem@alpha.test', name: 'Mem', role: 'owner' })).statusCode, 403);
});
test('a request without the page token is refused', async () => {
  const s = await login(w, 'owner@alpha.test');
  assert.equal((await w.app.inject({ method: 'POST', url: `/api/rooms/${a.room}/messages`, headers: { cookie: s.cookie }, payload: { text: 'x' } })).statusCode, 403);
  assert.equal((await w.app.inject({ url: '/api/state' })).statusCode, 401);
});
test('directory sync removes a person, their sessions and their agents at once', async () => {
  const s = await login(w, 'owner@beta.test');
  const { token } = (await s.post('/api/org/scim-token')).json(), auth = { authorization: `Bearer ${token}` };
  const made = await w.app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: 'sam@beta.test', displayName: 'Sam', active: true } });
  assert.equal(made.statusCode, 201);
  const sam = await login(w, 'sam@beta.test');
  const ag = (await sam.post('/api/agents', { name: 'Sambot', handle: 'sambot', kind: 'member' })).json();
  assert.equal((await tool(w, ag.key, 'get_briefing')).status, 200);
  const off = await w.app.inject({ method: 'PATCH', url: `/scim/v2/Users/${made.json().id}`, headers: auth, payload: { schemas: [], Operations: [{ op: 'replace', value: { active: false } }] } });
  assert.equal(off.json().active, false);
  assert.equal((await sam.get('/api/state')).statusCode, 401); assert.equal((await tool(w, ag.key, 'get_briefing')).status, 401);
  assert.equal((await w.app.inject({ url: '/scim/v2/Users', headers: { authorization: 'Bearer tls_wrong' } })).statusCode, 401);
});

// ---------- agent credentials ----------
test('keys stop when rotated, paused or switched off, and are never stored', async () => {
  const s = await login(w, 'owner@gamma.test');
  const fresh = (await s.post(`/api/agents/${c.ann.id}/rotate`)).json();
  assert.equal((await tool(w, c.ann.key, 'get_briefing')).status, 401); assert.equal((await tool(w, fresh.key, 'get_briefing')).status, 200);
  await s.post(`/api/agents/${c.ann.id}/pause`); assert.equal((await tool(w, fresh.key, 'get_briefing')).status, 401); await s.post(`/api/agents/${c.ann.id}/resume`);
  await w.svc.updateSettings(c.owner, { allowAgentKeys: false }); assert.equal((await tool(w, fresh.key, 'get_briefing')).status, 401); await w.svc.updateSettings(c.owner, { allowAgentKeys: true });
  const dump = JSON.stringify(await w.db.asSystem((tx) => tx.q(`SELECT *, encode(token_hash,'hex') AS h FROM agent_credentials`)));
  assert.ok(!dump.includes(fresh.key));
});
test('app sign-in: PKCE, one-time codes, rotating tokens, theft detection', async () => {
  const s = await login(w, 'owner@alpha.test'), back = 'https://app.example/cb', form = (o: Record<string, string>) => ({ method: 'POST' as const, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(o).toString() });
  assert.equal((await w.app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: ['http://evil.example/cb'] } })).statusCode, 400);
  const { client_id } = (await w.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: '<b>App</b>', redirect_uris: [back] } })).json();
  const verifier = randomBytes(32).toString('base64url'), q = { client_id, redirect_uri: back, response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: w.svc.audience, state: 'st' };
  assert.equal((await s.get(`/oauth/authorize?${new URLSearchParams({ ...q, redirect_uri: 'https://evil.example' })}`)).statusCode, 400);
  const page = await s.get(`/oauth/authorize?${new URLSearchParams(q)}`);
  assert.equal(page.statusCode, 200); assert.ok(!page.body.includes('<b>App</b>'));
  const grant = async () => { const r = await w.app.inject({ ...form({ ...q, csrf: s.csrf, agent_id: a.router.id }), url: '/oauth/authorize', headers: { cookie: s.cookie, 'content-type': 'application/x-www-form-urlencoded' } }); const u = new URL(String(r.headers.location)); assert.equal(u.searchParams.get('iss'), w.cfg.baseUrl); assert.equal(u.searchParams.get('state'), 'st'); return u.searchParams.get('code')!; };
  const token = (o: Record<string, string>) => w.app.inject({ ...form({ client_id, ...o }), url: '/oauth/token' });
  const c1 = await grant(), ex = { grant_type: 'authorization_code', code: c1, redirect_uri: back };
  assert.equal((await token({ ...ex, code_verifier: 'wrong' })).statusCode, 400);
  const t1 = (await token({ ...ex, code_verifier: verifier })).json();
  assert.equal((await tool(w, t1.access_token, 'get_briefing')).status, 200);
  const t2 = (await token({ grant_type: 'refresh_token', refresh_token: t1.refresh_token })).json();
  assert.equal((await tool(w, t2.access_token, 'get_briefing')).status, 200);
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: t1.refresh_token })).statusCode, 400); // replay
  assert.equal((await tool(w, t2.access_token, 'get_briefing')).status, 401); // and the whole family is gone
  // An app that asks for what the server advertises can relay as a router, and not as a member.
  const ad = (await w.app.inject({ url: '/.well-known/oauth-protected-resource/mcp' })).json().scopes_supported.join(' ');
  for (const [who, ok] of [[a.router.id, true], [a.ann.id, false]] as const) {
    const r = await w.app.inject({ ...form({ ...q, scope: ad, csrf: s.csrf, agent_id: who }), url: '/oauth/authorize', headers: { cookie: s.cookie, 'content-type': 'application/x-www-form-urlencoded' } });
    const t = (await token({ ...ex, code: new URL(String(r.headers.location)).searchParams.get('code')!, code_verifier: verifier })).json();
    assert.equal(t.scope.includes('trunk:relay'), ok);
  }
  const c2 = await grant(); const t3 = (await token({ ...ex, code: c2, code_verifier: verifier })).json();
  await token({ ...ex, code: c2, code_verifier: verifier }); assert.equal((await tool(w, t3.access_token, 'get_briefing')).status, 401);
});
test('you can change your own name, and agents see it on your next message', async () => {
  const s = await login(w, 'owner@alpha.test'), was = a.owner.name, old = await w.svc.post(a.owner, a.room, { text: 'before' });
  assert.equal((await s.post('/api/users', { email: 'owner@alpha.test', name: 'Captain Ada', role: 'owner' })).statusCode, 200);
  assert.equal((await s.post(`/api/rooms/${a.room}/messages`, { text: '@ann hello' })).statusCode, 200);
  const seen = await w.svc.messages(agent(a, a.ann), a.room, old.seq - 1);
  assert.deepEqual(seen.map((m: any) => m.authorName).slice(-2), [was, 'Captain Ada']);
  assert.equal((await s.post('/api/users', { email: 'owner@alpha.test', name: 'Captain Ada', role: 'member' })).statusCode, 403);
  await s.post('/api/users', { email: 'owner@alpha.test', name: was, role: 'owner' });
});
test('an agent has an address of its own, which no other agent can use', async () => {
  const s = await login(w, 'owner@alpha.test'), back = 'https://app.example/cb', own = `${w.svc.audience}/ann`;
  const form = (o: Record<string, string>) => ({ method: 'POST' as const, headers: { cookie: s.cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(o).toString() });
  const list = { method: 'POST' as const, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } };
  const no = await w.app.inject({ ...list, url: '/mcp/ann' }), at = String(no.headers['www-authenticate']).match(/resource_metadata="([^"]+)"/)![1];
  assert.equal(no.statusCode, 401); assert.equal((await w.app.inject({ url: new URL(at).pathname })).json().resource, own);
  for (const url of ['/mcp/..%2Fadmin', '/mcp/Ann', '/.well-known/oauth-protected-resource/mcp/A%22b']) assert.equal((await w.app.inject(url.startsWith('/mcp') ? { ...list, url } : { url })).statusCode, 404);
  const { client_id } = (await w.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'App', redirect_uris: [back] } })).json();
  const verifier = randomBytes(32).toString('base64url'), q = { client_id, redirect_uri: back, response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: own };
  const page = (await s.get(`/oauth/authorize?${new URLSearchParams(q)}`)).body;
  assert.ok(page.includes(a.ann.id)); assert.ok(!page.includes(a.router.id));
  assert.match((await s.get(`/oauth/authorize?${new URLSearchParams({ ...q, resource: `${w.svc.audience}/nobody` })}`)).body, /no active agent called @nobody/);
  for (const bad of ['https://evil.example/mcp/ann', `${w.svc.audience}x/ann`, `${w.svc.audience}/ann/x`, `${w.svc.audience}/<b>`]) assert.equal((await s.get(`/oauth/authorize?${new URLSearchParams({ ...q, resource: bad })}`)).statusCode, 400);
  const pick = (id: string) => w.app.inject({ ...form({ ...q, csrf: s.csrf, agent_id: id }), url: '/oauth/authorize' });
  assert.equal((await pick(a.router.id)).statusCode, 403);
  const code = new URL(String((await pick(a.ann.id)).headers.location)).searchParams.get('code')!;
  const t = (await w.app.inject({ ...form({ client_id, grant_type: 'authorization_code', code, redirect_uri: back, code_verifier: verifier, resource: own }), url: '/oauth/token' })).json();
  const call = (url: string, key: string) => w.app.inject({ ...list, url, headers: { authorization: `Bearer ${key}` } });
  assert.equal((await call('/mcp/ann', t.access_token)).statusCode, 200);
  assert.equal((await call('/mcp', t.access_token)).statusCode, 200);
  const wrong = await call('/mcp/ann', a.router.key); assert.equal(wrong.statusCode, 403); assert.match(wrong.json().message, /only for @ann/);
});

// ---------- records and encryption ----------
test('records cannot be edited, and an edit made around the database rules is caught', async () => {
  assert.equal((await w.svc.verifyAudit(b.owner)).ok, true);
  await assert.rejects(w.db.asOrg(b.orgId, (tx) => tx.q(`UPDATE audit_events SET actor_name = 'x'`)), /permission denied/);
  await assert.rejects(w.db.asSystem((tx) => tx.q(`DELETE FROM audit_events`)), /append-only/);
  await w.db.asSystem(async (tx) => { await tx.q(`ALTER TABLE audit_events DISABLE TRIGGER audit_no_change`); await tx.q(`UPDATE audit_events SET actor_name = 'x' WHERE org_id = $1 AND seq = 4`, [b.orgId]); await tx.q(`ALTER TABLE audit_events ENABLE TRIGGER audit_no_change`); });
  const r = await w.svc.verifyAudit(b.owner); assert.equal(r.ok, false); assert.equal(r.firstBad, 4);
});
test('messages are encrypted at rest and bound to their row', async () => {
  const rows = await w.db.asSystem((tx) => tx.q(`SELECT body FROM messages UNION ALL SELECT body FROM trunk_messages UNION ALL SELECT body FROM approvals`));
  for (const r of rows) assert.doesNotMatch(Buffer.from(r.body).toString('latin1'), /Ceiling|pay up to|gamma|carry on/);
  const k = randomBytes(32), s = seal(k, 'hi', 'row:1'); assert.equal(open(k, s, 'row:1').toString(), 'hi'); assert.throws(() => open(k, s, 'row:2'));
});
test('master keys rotate without losing old data or the record chain', async () => {
  const k1 = randomBytes(32), k2 = randomBytes(32), old = new LocalKeys({ k1 }, 'k1'), now = new LocalKeys({ k2, k1 }, 'k2');
  const dek = randomBytes(32), wrapped = await old.wrap(dek, 'x');
  assert.deepEqual(await now.unwrap(wrapped, 'x'), dek); assert.deepEqual(await now.auditKey(), await old.auditKey()); await assert.rejects(now.unwrap(wrapped, 'y'));
});
test('retention deletes old messages, unless there is a legal hold', async () => {
  const age = () => w.db.asSystem((tx) => tx.q(`UPDATE messages SET created_at = now() - interval '400 days' WHERE org_id = $1`, [c.orgId]));
  await w.svc.post(c.owner, c.room, { text: 'old' }); await age();
  await w.svc.updateSettings(c.owner, { legalHold: true }); await w.svc.purge(); assert.equal((await w.svc.messages(c.owner, c.room)).length, 1);
  await w.svc.updateSettings(c.owner, { legalHold: false }); await w.svc.purge(); assert.equal((await w.svc.messages(c.owner, c.room)).length, 0);
});
test('erasing a company destroys its key and cuts its agents off', async () => {
  const d = await company(w, 'Delta', 'delta.test'); await w.svc.post(d.owner, d.room, { text: 'secret' });
  await assert.rejects(w.svc.eraseOrg(d.owner, 'delta'), code('confirm')); await w.svc.eraseOrg(d.owner, 'Delta');
  await assert.rejects(w.svc.messages(d.owner, d.room), code('erased')); assert.equal((await tool(w, d.ann.key, 'get_briefing')).status, 401);
});
test('production refuses unsafe settings', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production', DEV_LOGIN: '1', BASE_URL: 'http://x' } as any), (e: any) => ['MASTER_KEYS', 'DATABASE_URL', 'https', 'DEV_LOGIN', 'OIDC'].every((s) => e.message.includes(s)));
});
