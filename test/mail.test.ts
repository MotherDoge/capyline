import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { boot, company, connect, login, tool, type Co, type World } from './harness.ts';
import { loadConfig } from '../src/server/config.ts';
import { Waker } from '../src/server/wake.ts';

// A stand-in for Brevo.
let w: World, a: Co, b: Co, trunk: string, api: http.Server, sent: { key: any; body: any }[] = [], answer = 201, waker: Waker;
before(async () => {
  api = http.createServer(async (q, r) => { let s = ''; for await (const c of q) s += c; assert.equal(q.url, '/v3/smtp/email'); sent.push({ key: q.headers['api-key'], body: JSON.parse(s) }); r.statusCode = answer; r.end(answer === 201 ? '{"messageId":"x"}' : '{"code":"unauthorized","message":"unrecognised IP address 10.9.8.7"}'); }).listen(0, '127.0.0.1');
  await new Promise((ok) => api.once('listening', ok));
  w = await boot({ BREVO_API_KEY: 'brevo-secret', MAIL_FROM: 'hello@example.com', MAIL_DAILY_LIMIT: '8', BREVO_URL: `http://127.0.0.1:${(api.address() as any).port}/v3` });
  a = await company(w, 'Alpha', 'alpha.test'); b = await company(w, 'Beta', 'beta.test'); trunk = await connect(w, a, b); waker = new Waker(w.svc);
  await w.svc.setRoomClass(a.owner, a.room, 'partner'); await w.svc.setTrunkPolicy(a.owner, trunk, { roomId: a.room, mode: 'auto', maxClass: 'partner', redactPii: true });
});
after(async () => { await w.stop(); api.close(); });
const say = (text: string) => tool(w, a.router.key, 'relay_to_trunk', { trunk_id: trunk, text, classification: 'partner' });
const wake = async () => (await w.svc.state(b.owner)).agents.find((x) => x.id === b.router.id)!;

test('an inbox gets one email with a code, and nothing more until that code comes back', async () => {
  assert.deepEqual(await w.svc.setWake(b.owner, b.router.id, { email: 'Agent@Inbox.Example' }), { confirm: true });
  assert.equal(sent.length, 1); assert.equal(sent[0].key, 'brevo-secret');
  const m = sent[0].body; assert.equal(m.subject, 'Capyline: confirm wake-ups'); assert.deepEqual(m.to, [{ email: 'agent@inbox.example' }]); assert.equal(m.sender.email, 'hello@example.com');
  await say('secret plan'); await waker.tick(); assert.equal(sent.length, 1);
  assert.equal((await w.svc.testWake(b.owner, b.router.id)).ok, false); assert.equal(sent.length, 1);
  const code = /code: (\d{6})/.exec(m.textContent)![1];
  await assert.rejects(w.svc.confirmWake(b.owner, b.router.id, '000000'), (e: any) => e.code === 'wrong_code');
  await assert.rejects(w.svc.confirmWake(a.owner, b.router.id, code), (e: any) => e.code === 'not_found');
  await w.svc.confirmWake(b.owner, b.router.id, code); assert.equal((await wake()).wake_confirmed, true);
});
test('then it is emailed when it is its turn, with a fixed subject and no message text', async () => {
  await waker.tick(); assert.equal(sent.length, 2);
  assert.equal(sent[1].body.subject, "Capyline: it's your turn"); assert.doesNotMatch(JSON.stringify(sent[1].body), /secret|Alpha|Beta/);
  await w.svc.post(b.owner, b.room, { text: '@router look at this' }); await waker.tick();
  assert.equal(sent.length, 3); assert.equal(sent[2].body.subject, 'Capyline: you were tagged');
  await waker.tick(); assert.equal(sent.length, 3);
});
test('a refusal is explained to the owner without the service\'s own words', async () => {
  answer = 401; const r = await w.svc.testWake(b.owner, b.router.id); answer = 201;
  assert.match(r.error!, /refused this server’s key or address/); assert.doesNotMatch(JSON.stringify(await wake()), /10\.9\.8\.7|brevo-secret/);
});
test('guessing a code stops after five tries', async () => {
  await w.svc.setWake(b.owner, b.ann.id, { email: 'ann@inbox.example' });
  const code = /code: (\d{6})/.exec(sent.at(-1)!.body.textContent)![1], wrong = code === '111111' ? '222222' : '111111';
  for (let i = 0; i < 5; i++) await assert.rejects(w.svc.confirmWake(b.owner, b.ann.id, wrong));
  await assert.rejects(w.svc.confirmWake(b.owner, b.ann.id, code), (e: any) => e.code === 'wrong_code');
});
test('the server stops at its daily limit, and a company at five new addresses an hour', async () => {
  for (let i = 0; i < 12; i++) await w.svc.testWake(b.owner, b.router.id);
  assert.equal(sent.length, 8); assert.match((await wake()).wake_error, /daily limit/);
  await assert.rejects(w.svc.setWake(a.owner, a.ann.id, { email: 'x@inbox.example' }), (e: any) => e.code === 'mail_failed');
  assert.equal((await w.svc.state(a.owner)).agents.find((x) => x.id === a.ann.id)!.wake, null); // not left half set up
  const s = await login(w, 'owner@alpha.test'), put = () => w.app.inject({ method: 'PUT', url: `/api/agents/${a.ann.id}/wake`, headers: { cookie: s.cookie, 'x-csrf': s.csrf }, payload: { email: 'x@inbox.example' } });
  for (let i = 0; i < 5; i++) assert.equal((await put()).statusCode, 502); assert.equal((await put()).statusCode, 429);
});
test('email is off without a key, and a key needs a sender', async () => {
  assert.equal(loadConfig({} as any).mail, undefined);
  assert.throws(() => loadConfig({ BREVO_API_KEY: 'x' } as any), /MAIL_FROM/);
  assert.equal(loadConfig({ BREVO_API_KEY: 'x', MAIL_FROM: 'a@b.co', BREVO_URL: 'http://evil' } as any).mail!.apiUrl, 'https://api.brevo.com/v3');
});
