import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { boot, company, connect, login, tool, type Co, type World } from './harness.ts';
import { checkWakeUrl, extraHeaders, isPublic, send, wakeBody, Waker } from '../src/server/wake.ts';
import { shouldRespond } from '../src/shared/policy.js';

let w: World, a: Co, b: Co, trunk: string, hook: http.Server, hookUrl: string, calls: { headers: http.IncomingHttpHeaders; body: string }[] = [], answer = 200, waker: Waker;
before(async () => {
  hook = http.createServer(async (q, r) => { let s = ''; for await (const c of q) s += c; calls.push({ headers: q.headers, body: s }); r.statusCode = answer; r.setHeader('location', 'http://127.0.0.1:1/'); r.end('ignored'); }).listen(0, '127.0.0.1');
  await new Promise((ok) => hook.once('listening', ok)); hookUrl = `http://127.0.0.1:${(hook.address() as any).port}/trigger`;
  w = await boot({ ALLOW_LOCAL_WAKES: '1' }); a = await company(w, 'Alpha', 'alpha.test'); b = await company(w, 'Beta', 'beta.test'); trunk = await connect(w, a, b); await w.svc.setRoomClass(a.owner, a.room, 'partner'); waker = new Waker(w.svc);
});
after(async () => { await w.stop(); hook.close(); });
const check = async (key: string, q = '') => { const r = await w.app.inject({ url: `/mcp/check${q}`, headers: { authorization: `Bearer ${key}` } }); return { status: r.statusCode, ...r.json() }; };
const agent = (c: Co, x: any): any => ({ type: 'agent', orgId: c.orgId, id: x.id, name: x.name, handle: x.handle, kind: x.kind, scopes: ['messages:read', 'messages:write', 'trunk:relay'] });
const later = () => w.db.asSystem((tx) => tx.q(`UPDATE agent_wakes SET last_sent_at = last_sent_at - interval '11 seconds'`));

test('the check says whose turn it is, matches the turn-taking rule, and marks nothing as read', async () => {
  for (const text of ['hello', '@ann hi', '@all hi', '@bob and @router', 'mail x@ann.com']) {
    for (const x of [a.router, a.ann, a.bob]) await tool(w, x.key, 'check_messages', { limit: 50 });
    await w.svc.post(a.owner, a.room, { text });
    const m = (await w.svc.messages(a.owner, a.room)).at(-1)!;
    for (const x of [a.router, a.ann, a.bob]) {
      const want = shouldRespond({ agent: x, message: m });
      assert.deepEqual(await check(x.key), { status: 200, waiting: want, count: want ? 1 : 0, tagged: text.includes(`@${x.handle} `) || text.endsWith(`@${x.handle}`) }, `${x.handle}: ${text}`);
      assert.equal((await check(x.key)).waiting, want);
    }
  }
  assert.equal((await check('tlk_' + 'x'.repeat(43))).status, 401);
});
test('a held check answers as soon as a trunk message lands, and gives up on time', async () => {
  await tool(w, b.router.key, 'check_messages');
  const t0 = Date.now(); assert.equal((await check(b.router.key, '?wait=1')).waiting, false); assert.ok(Date.now() - t0 >= 900);
  await w.svc.setTrunkPolicy(a.owner, trunk, { roomId: a.room, mode: 'auto', maxClass: 'partner', redactPii: true });
  const t1 = Date.now(), held = check(b.router.key, '?wait=20'), viaTool = tool(w, b.router.key, 'check_messages', { wait_seconds: 20 });
  await new Promise((r) => setTimeout(r, 300));
  await w.svc.relay(agent(a, a.router), trunk, { text: 'are you there?', classification: 'partner' });
  const [h, v] = await Promise.all([held, viaTool]);
  assert.ok(Date.now() - t1 < 5000); assert.equal(v.messages[0].content, 'are you there?'); assert.equal(typeof h.waiting, 'boolean');
});
test('an agent is woken once per burst, signed, with no message text, and not again once it has looked', async () => {
  const s = await login(w, 'owner@beta.test');
  const set = (await w.app.inject({ method: 'PUT', url: `/api/agents/${b.router.id}/wake`, headers: { cookie: s.cookie, 'x-csrf': s.csrf }, payload: { url: hookUrl, token: 'their-token' } })).json();
  calls = []; await waker.tick(); assert.equal(calls.length, 0);
  await w.svc.relay(agent(a, a.router), trunk, { text: 'secret plan one', classification: 'partner' }); await w.svc.relay(agent(a, a.router), trunk, { text: 'secret plan two', classification: 'partner' });
  await Promise.all([waker.tick(), new Waker(w.svc).tick()]); await waker.tick();
  assert.equal(calls.length, 1);
  const { headers: h, body } = calls[0];
  assert.equal(h.authorization, 'Bearer their-token'); assert.doesNotMatch(body, /secret|Alpha|Beta/); assert.equal(JSON.parse(body).type, 'your_turn');
  assert.equal(h['webhook-signature'], 'v1,' + createHmac('sha256', Buffer.from(set.signingSecret.slice(6), 'base64')).update(`${h['webhook-id']}.${h['webhook-timestamp']}.${body}`).digest('base64'));
  await tool(w, b.router.key, 'check_messages'); await later();
  await w.db.asSystem((tx) => tx.q(`UPDATE agent_wakes SET next_try_at = now()`)); await waker.tick(); assert.equal(calls.length, 1);
});
test('tagging an agent wakes it at once, even straight after another wake-up, and says so', async () => {
  await w.svc.setWake(a.owner, a.ann.id, { url: hookUrl }); await tool(w, a.ann.key, 'check_messages'); calls = [];
  await w.svc.post(a.owner, a.room, { text: 'for the router only' }); await waker.tick(); assert.equal(calls.length, 0);
  await w.svc.post(a.owner, a.room, { text: '@ann one' }); await waker.tick(); assert.equal(calls.length, 1);
  await w.svc.post(a.owner, a.room, { text: '@all anyone' }); await waker.tick(); assert.equal(calls.length, 1); // not by name: settles first
  await w.svc.post(a.owner, a.room, { text: '@ann two' }); await waker.tick(); assert.equal(calls.length, 2);
  await waker.tick(); assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[1].body).type, 'tagged'); await w.svc.setWake(a.owner, a.ann.id, { url: null });
});
test('a failing address is retried twice, reported to the owner, then left alone until something new', async () => {
  calls = []; answer = 302;
  await w.svc.relay(agent(a, a.router), trunk, { text: 'one more', classification: 'partner' });
  for (let i = 0; i < 6; i++) { await w.db.asSystem((tx) => tx.q(`UPDATE agent_wakes SET next_try_at = now()`)); await later(); await waker.tick(); }
  assert.equal(calls.length, 3);
  assert.match((await w.svc.state(b.owner)).agents.find((x) => x.id === b.router.id)!.wake_error, /302/);
  answer = 200; assert.equal((await w.svc.testWake(b.owner, b.router.id)).ok, true);
  assert.equal((await w.svc.state(b.owner)).agents.find((x) => x.id === b.router.id)!.wake_error, null);
});
test('paused agents are not woken, strangers cannot set an address, and it is encrypted', async () => {
  await w.svc.agentAction(b.owner, b.router.id, 'pause'); await later(); calls = [];
  await w.svc.relay(agent(a, a.router), trunk, { text: 'while paused', classification: 'partner' }); await waker.tick(); assert.equal(calls.length, 0);
  await w.svc.agentAction(b.owner, b.router.id, 'resume');
  await assert.rejects(w.svc.setWake(a.owner, b.router.id, { url: hookUrl }), (e: any) => e.code === 'not_found');
  assert.doesNotMatch(JSON.stringify(await w.db.asSystem((tx) => tx.q(`SELECT url, encode(token,'escape') t FROM agent_wakes`))), /127\.0\.0\.1|their-token/);
  await w.svc.setWake(b.owner, b.router.id, { url: null }); assert.equal((await w.svc.testWake(b.owner, b.router.id)).ok, false);
});
test('wake-ups cannot be aimed at internal systems', async () => {
  for (const u of ['http://example.com/', 'https://localhost/', 'https://127.0.0.1/', 'https://169.254.169.254/latest', 'https://[::1]/', 'https://[::ffff:10.0.0.1]/', 'https://10.1.2.3/', 'https://0x7f000001/', 'https://user:pw@example.com/', 'https://example.com:8443/', 'https://intranet/', 'file:///etc/passwd', 'nope'])
    assert.throws(() => checkWakeUrl(u), (e: any) => e.code === 'bad_wake_url', u);
  assert.equal(checkWakeUrl('https://hooks.example.com/a?b=1').host, 'hooks.example.com');
  for (const ip of ['10.0.0.1', '172.20.0.1', '192.168.1.1', '100.64.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1', '2001::1']) assert.equal(isPublic(ip), false, ip);
  for (const ip of ['8.8.8.8', '2606:4700::1111', '2001:4860:4860::8888']) assert.equal(isPublic(ip), true, ip);
  // A public-looking name that resolves to this machine is caught when connecting.
  await assert.rejects(send(new URL('https://localhost/'), {}, '{}'), /not a public address/);
});
test('a wake-up fits what Claude\'s task trigger expects, and only Claude gets its header', () => {
  const url = checkWakeUrl('https://api.anthropic.com/v1/claude_code/routines/x/fire');
  assert.deepEqual(extraHeaders(url), { 'anthropic-version': '2023-06-01' }); assert.deepEqual(extraHeaders(new URL('https://api.anthropic.com.evil.example/')), {});
  assert.match(JSON.parse(wakeBody('tagged', 'claude', 'm').body).text, /You were tagged/); // it reads the text field and ignores the rest
});
