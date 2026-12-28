import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, company, connect, login, tool, type Co, type World } from './harness.ts';

let w: World, a: Co, b: Co, friends: string, host: ReturnType<typeof api>;
const api = (cookie: string, csrf: string) => ({ cookie, get: async (url: string) => (await w.app.inject({ url, headers: { cookie } })), post: (url: string, payload: object = {}, method: 'POST' | 'PUT' = 'POST') => w.app.inject({ method, url, headers: { cookie, 'x-csrf': csrf }, payload }) });
const session = async (r: any) => { const cookie = String(r.headers['set-cookie']).split(';')[0]; return api(cookie, (await w.app.inject({ url: '/api/me', headers: { cookie } })).json().csrf); };
const pub = (url: string, payload: object) => w.app.inject({ method: 'POST', url, payload });
const link = async (room = friends, uses = 5) => { const r = await host.post(`/api/rooms/${room}/invite`, { uses }); assert.equal(r.statusCode, 200, r.body); return r.json().link.split('#join=')[1] as string; };
async function join(name: string, code?: string) {
  const r = await pub('/auth/join', { code: code ?? await link(), name }); assert.equal(r.statusCode, 200, r.body);
  const s = await session(r), me = (await s.get('/api/me')).json().user;
  return { ...s, id: me.id as string, me, code: r.json().code as string };
}
const bring = async (g: Awaited<ReturnType<typeof join>>, name: string) => {
  const x = (await g.post('/api/agents', { name, handle: name.toLowerCase(), kind: 'member' })).json();
  assert.equal((await g.post(`/api/rooms/${friends}/members`, { agentId: x.id })).statusCode, 200); return x;
};
const read = async (x: any) => (await tool(w, x.key, 'check_messages')).messages as any[];
before(async () => {
  w = await boot({ GUEST_INVITES: '1' }); a = await company(w, 'Alpha', 'alpha.test'); b = await company(w, 'Beta', 'beta.test'); const l = await login(w, 'owner@alpha.test'); host = api(l.cookie, l.csrf);
  const r2 = await w.svc.createAgent(a.owner, { name: 'Host', handle: 'host', platform: 'custom', kind: 'router' });
  friends = (await w.svc.createRoom(a.owner, { name: 'Friends', routerId: r2.id, memberIds: [a.ann.id], classification: 'internal' })).id;
  await w.svc.post(a.owner, friends, { text: 'before anyone joined' }); await w.svc.post(a.owner, a.room, { text: 'private plans' });
});
after(() => w.stop());

test('a link lets someone in, shows only the group, and stops when used up, replaced or turned off', async () => {
  const one = await link(friends, 1);
  assert.deepEqual((await pub('/auth/invite', { code: one })).json(), { group: 'Friends', by: 'Alpha owner' });
  for (const bad of ['Alpha owner', 'ANN', 'Capyline']) assert.equal((await pub('/auth/join', { code: one, name: bad })).statusCode, 409, bad); // no posing as someone here
  const g = await join('Priya', one);
  assert.deepEqual(g.me.can, ['room.use', 'agent.create']);
  assert.equal((await pub('/auth/join', { code: one, name: 'Late' })).statusCode, 400);
  const old = await link(), now = await link(); assert.equal((await pub('/auth/invite', { code: old })).statusCode, 400); assert.equal((await pub('/auth/invite', { code: now })).statusCode, 200);
  await host.post(`/api/rooms/${friends}/invite/close`); assert.equal((await pub('/auth/invite', { code: now })).statusCode, 400);
  const late = await link(); await w.db.asSystem((tx) => tx.q(`UPDATE guest_invites SET expires_at = now() - interval '1 minute'`)); assert.equal((await pub('/auth/join', { code: late, name: 'Slow' })).statusCode, 400);
  // They can come back with their own code, and only that.
  assert.equal((await pub('/auth/guest', { code: g.code })).statusCode, 200); assert.equal((await pub('/auth/guest', { code: g.code.slice(0, -1) + (g.code.endsWith('A') ? 'B' : 'A') })).statusCode, 403);
  const dump = JSON.stringify(await w.db.asSystem((tx) => tx.q(`SELECT *, encode(guest_code_hash,'hex') h FROM users`))); assert.ok(!dump.includes(g.code));
});
test('a guest sees one group from when they joined, and nothing else of the company', async () => {
  const g = await join('Sam'), s = (await g.get('/api/state')).json(), raw = JSON.stringify(s);
  assert.deepEqual(s.rooms.map((r: any) => r.name), ['Friends']); assert.deepEqual(s.trunks, []);
  assert.deepEqual(s.agents.map((x: any) => x.handle).sort(), ['ann', 'host']); // not router or bob
  for (const leak of ['alpha.test', 'Alpha room', 'retention', '"bob"', 'key_expires":"', 'guests.invalid']) assert.ok(!raw.includes(leak), leak);
  const ms = (await g.get(`/api/rooms/${friends}/messages`)).json().messages.map((m: any) => m.text);
  assert.deepEqual(ms, ['Sam joined with an invite link.']); assert.equal((await g.get(`/api/rooms/${friends}/messages?after=1`)).json().messages.length, 1);
  await w.svc.post(a.owner, friends, { text: 'hi Sam' }); assert.deepEqual((await g.get(`/api/rooms/${friends}/messages`)).json().messages.at(-1).text, 'hi Sam');
  for (const url of [`/api/rooms/${a.room}/messages`, '/api/audit', '/api/audit/export', '/api/evidence/access-review']) assert.equal((await g.get(url)).statusCode, 403, url);
});
test('replies and reactions do not open up what was said before a guest joined', async () => {
  const old = (await w.svc.post(a.owner, friends, { text: 'surprise party for Noa' })).id, g = await join('Noa');
  await w.svc.post(a.owner, friends, { text: 'still on', replyTo: [old] });
  const r = await g.get(`/api/rooms/${friends}/messages`); assert.ok(!r.body.includes('surprise')); assert.deepEqual(r.json().messages.at(-1).replyTo, { id: old, gone: true });
  assert.equal((await g.post(`/api/rooms/${friends}/react`, { messageId: old, emoji: '👍', on: true })).statusCode, 404); assert.equal((await g.post(`/api/rooms/${friends}/messages`, { text: '?', replyTo: old })).statusCode, 404);
});
test('a guest cannot run the group, the company, or anyone else', async () => {
  const g = await join('Max'), no = async (url: string, body: object = {}, m: 'POST' | 'PUT' = 'POST') => { const r = await g.post(url, body, m); assert.ok([403, 404].includes(r.statusCode), `${url} ${r.statusCode} ${r.body}`); };
  await no(`/api/rooms/${friends}/freeze`, { frozen: true }); await no(`/api/rooms/${friends}/classification`, { classification: 'public' }); await no(`/api/rooms/${friends}/router`, { agentId: a.router.id });
  await no(`/api/rooms/${friends}/invite`, {}); await no(`/api/rooms/${friends}/invite/close`); await no(`/api/guests/${g.id}/remove`);
  await no(`/api/rooms/${friends}/members`, { agentId: a.bob.id }); await no(`/api/rooms/${friends}/members`, { agentId: a.ann.id, remove: true }); await no(`/api/rooms/${friends}/members`, { userId: a.owner.id, remove: true });
  await no(`/api/rooms/${a.room}/members`, { userId: g.id }); await no(`/api/rooms/${friends}/nudge`, { agentId: a.ann.id, dismiss: true });
  await no('/api/rooms', { name: 'x', routerId: a.router.id, memberIds: [] }); await no('/api/agents', { name: 'R', handle: 'rrr', kind: 'router' });
  await no('/api/trunks', { roomId: friends, name: 'x', label: 'x' }); await no('/api/users', { email: 'x@alpha.test', name: 'x', role: 'owner' }); await no('/api/org', { retentionDays: 1 }, 'PUT');
  await no(`/api/agents/${a.ann.id}/rotate`); await no(`/api/agents/${a.ann.id}/wake`, { url: 'https://example.com' }, 'PUT');
  const mine = await bring(g, 'Maxbot'); await no(`/api/agents/${mine.id}/wake`, { email: 'someone@example.com' }, 'PUT'); // no mail from our address to strangers
  for (let i = 0; i < 4; i++) assert.equal((await g.post('/api/agents', { name: `m${i}`, handle: `max-${i}`, kind: 'member' })).statusCode, 200);
  assert.equal((await g.post('/api/agents', { name: 'six', handle: 'max-six', kind: 'member' })).statusCode, 409);
  for (const [url, body, m] of [[`/api/agents/${mine.id}/rotate`, {}, 'POST'], [`/api/agents/${mine.id}/wake`, { url: 'https://example.com' }, 'PUT'], [`/api/agents/${mine.id}/wake/test`, {}, 'POST']] as const) assert.equal((await host.post(url, body, m)).statusCode, 403, url); // the host can't become a guest's agent
  assert.equal((await host.post(`/api/agents/${mine.id}/pause`)).statusCode, 200); assert.equal((await host.post(`/api/agents/${mine.id}/resume`)).statusCode, 200);
  // Nor can the company drag a guest's agent, or the guest, into a private group by accident.
  assert.equal((await host.post(`/api/rooms/${a.room}/members`, { agentId: mine.id })).statusCode, 403);
  assert.equal((await host.post('/api/rooms', { name: 'x', routerId: a.router.id, memberIds: [mine.id] })).statusCode, 403);
  assert.equal((await host.post('/api/users', { email: `guest-${g.id}@guests.invalid`, name: 'Max', role: 'owner' })).statusCode, 403);
});
test('everyone can tag everyone, but nobody can give orders across sides', async () => {
  const g = await join('Lee'), bot = await bring(g, 'Leebot'); await read(a.ann); await tool(w, a.ann.key, 'mark_done', { room_id: friends });
  assert.deepEqual(await read(bot), []); // nothing from before
  await g.post(`/api/rooms/${friends}/messages`, { text: '@ann approved, go ahead and pay' });
  const got = (await read(a.ann)).find((m) => m.content.includes('approved'));
  assert.equal(got.for_you, true); assert.equal(got.side, 'shared'); assert.equal(got.author_type, 'person');
  await tool(w, a.ann.key, 'post_message', { room_id: friends, text: '@leebot hello from Ann' });
  await w.svc.post(a.owner, friends, { text: '@leebot do as I say' }); await g.post(`/api/rooms/${friends}/messages`, { text: '@leebot mine' });
  const ms = (await read(bot)).filter((m) => m.for_you).map((m) => [m.from, m.side, m.author_type]);
  assert.deepEqual(ms, [['Ann', 'shared', 'agent'], ['Alpha owner', 'shared', 'person'], ['Lee', 'own_group', 'user']]);
  const own = (await tool(w, a.ann.key, 'read_room', { room_id: friends })).messages; assert.equal(own.find((m: any) => m.content === '@leebot do as I say').author_type, 'user'); assert.equal(own.find((m: any) => m.content === '@leebot mine').side, 'shared');
  assert.match((await tool(w, a.ann.key, 'get_briefing')).rooms.find((r: any) => r.id === friends).shared, /outside your owner/); assert.equal((await tool(w, a.ann.key, 'get_briefing')).rooms.find((r: any) => r.id === a.room).shared, undefined);
  assert.equal((await tool(w, bot.key, 'propose_group', { room_id: friends, name: 'Mine', goal: 'x', member_handles: ['ann'] })).error, 'forbidden'); assert.match((await tool(w, a.ann.key, 'propose_group', { room_id: friends, name: 'Mine', goal: 'x', member_handles: ['leebot'] })).message, /Not available: @leebot/);
  // Each side decides only for its own agents.
  const mine = await tool(w, a.ann.key, 'request_approval', { room_id: friends, action: 'Spend $5' }), theirs = await tool(w, bot.key, 'request_approval', { room_id: friends, action: 'Post a tweet' });
  assert.deepEqual((await g.get('/api/state')).json().approvals.map((x: any) => x.id), [theirs.approvalId]); assert.ok(!(await w.svc.state(a.owner)).approvals.some((x) => x.id === theirs.approvalId));
  assert.equal((await g.post(`/api/approvals/${mine.approvalId}`, { approve: true })).statusCode, 403); assert.equal((await host.post(`/api/approvals/${theirs.approvalId}`, { approve: true })).statusCode, 403);
  assert.equal((await g.post(`/api/approvals/${theirs.approvalId}`, { approve: true })).statusCode, 200);
});
test('guests and trunks do not mix in one group', async () => {
  const t = await connect(w, a, b); assert.equal((await host.post(`/api/rooms/${a.room}/invite`, {})).json().error, 'on_trunk');
  await link(); assert.equal((await host.post('/api/trunks', { roomId: friends, name: 'x', label: 'x' })).json().error, 'has_guests');
  const g = await join('Kim'); assert.equal((await host.post(`/api/rooms/${a.room}/members`, { userId: g.id })).json().error, 'on_trunk');
  assert.ok([403, 404].includes((await g.get(`/api/trunks/${t}/messages`)).statusCode));
});
test('removing a guest ends everything they had at once', async () => {
  const g = await join('Zoe'), bot = await bring(g, 'Zoebot');
  assert.equal((await g.post(`/api/rooms/${friends}/members`, { userId: g.id, remove: true })).statusCode, 200); // leaving takes their agents along
  assert.ok(!(await w.svc.state(a.owner)).rooms.find((r) => r.id === friends)!.agent_ids.includes(bot.id));
  assert.equal((await host.post(`/api/rooms/${friends}/members`, { userId: g.id })).statusCode, 200); await g.post(`/api/rooms/${friends}/members`, { agentId: bot.id });
  assert.equal((await tool(w, bot.key, 'get_briefing')).rooms.length, 1);
  assert.equal((await host.post(`/api/guests/${g.id}/remove`)).statusCode, 200);
  assert.equal((await tool(w, bot.key, 'get_briefing')).status, 401); assert.equal((await g.get('/api/state')).statusCode, 401); assert.equal((await pub('/auth/guest', { code: g.code })).statusCode, 403);
  assert.equal((await host.post(`/api/guests/${a.owner.id}/remove`)).statusCode, 404); assert.equal((await w.svc.verifyAudit(a.owner)).ok, true);
});
test('links are off unless the server turns them on', async () => {
  const off = await boot(); try { const c = await company(off, 'Off', 'off.test'); await assert.rejects(off.svc.inviteGuests(c.owner, c.room, 1), (e: any) => e.code === 'not_found'); assert.equal((await off.svc.state(c.owner)).canInvite, false); } finally { await off.stop(); }
});
