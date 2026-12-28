import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, company, connect, tool, type Co, type World } from './harness.ts';

let w: World, a: Co, b: Co, c: Co, trunk: string, second: string;
const check = async (x: any) => (await tool(w, x.key, 'check_messages')).messages as any[];
const waiting = async (x: any) => (await w.app.inject({ url: '/mcp/check', headers: { authorization: `Bearer ${x.key}` } })).json().waiting;
const relay = (x: any, text: string, o: any = {}) => tool(w, x.key, 'relay_to_trunk', { trunk_id: trunk, text, classification: 'partner', ...o });
const pass = (min: number) => w.db.asSystem(async (tx) => { for (const t of ['room_members', 'trunk_participants']) await tx.q(`UPDATE ${t} SET offered_at = offered_at - make_interval(mins => $1)`, [min]); });
const turn = async (co: Co, x: any) => (await w.svc.state(co.owner)).turns.find((t) => t.agentId === x.id);
const clear = async () => { for (const p of (await w.svc.state(a.owner)).approvals) await w.svc.decideApproval(a.owner, p.id, true); };
before(async () => {
  w = await boot(); a = await company(w, 'Alpha', 'alpha.test'); b = await company(w, 'Beta', 'beta.test'); c = await company(w, 'Gamma', 'gamma.test'); trunk = await connect(w, a, b);
  for (const x of [a, b]) await w.svc.setTrunkPolicy(x.owner, trunk, { roomId: x.room, mode: 'auto', maxClass: 'partner', redactPii: true });
});
after(() => w.stop());

// ---------- waiting until answered ----------
test('reading is not answering: a quiet agent is reminded twice, then the person is told', async () => {
  await w.svc.post(a.owner, a.room, { text: '@ann are you there?' });
  assert.equal((await check(a.ann)).length, 1); assert.equal(await waiting(a.ann), false); // not nagged at once
  assert.deepEqual(await check(a.ann), []);
  let t = await turn(a, a.ann); assert.equal(t!.unanswered, 1); assert.equal(t!.stuck, false);
  await pass(6); assert.equal(await waiting(a.ann), true);
  const again = await check(a.ann); assert.equal(again[0].content, '@ann are you there?'); assert.ok(again[0].reminder);
  await pass(6); assert.equal(await waiting(a.ann), false); await pass(15); assert.equal((await check(a.ann)).length, 1);
  await pass(600); assert.equal(await waiting(a.ann), false); // three times is enough
  t = await turn(a, a.ann); assert.equal(t!.stuck, true);
  await w.svc.nudge(a.owner, a.room, a.ann.id, false); assert.equal(await waiting(a.ann), true);
  await check(a.ann); await tool(w, a.ann.key, 'post_message', { room_id: a.room, text: 'Here.' });
  assert.equal(await turn(a, a.ann), undefined); await pass(600); assert.equal(await waiting(a.ann), false);
});
test('an agent can say no reply is needed, a person can let it go, and other people cannot', async () => {
  await w.svc.post(a.owner, a.room, { text: '@bob thanks' }); await check(a.bob);
  await tool(w, a.bob.key, 'mark_done', { room_id: a.room }); assert.equal(await turn(a, a.bob), undefined);
  await w.svc.post(a.owner, a.room, { text: '@bob thanks again' });
  await tool(w, a.bob.key, 'mark_done', { room_id: a.room }); assert.equal(await waiting(a.bob), true); // not read yet, so not done
  await check(a.bob); await w.svc.nudge(a.owner, a.room, a.bob.id, true); assert.equal(await turn(a, a.bob), undefined);
  await assert.rejects(w.svc.nudge(b.owner, a.room, a.bob.id, true), (e: any) => e.code === 'forbidden');
});
test('answering one question leaves the others open', async () => {
  const say = (o: any) => tool(w, a.bob.key, 'post_message', { room_id: a.room, text: 'ok', ...o }), open = async () => (await turn(a, a.bob))?.unanswered ?? 0;
  const ask = async (...t: string[]) => { const ids = []; for (const x of t) ids.push((await w.svc.post(a.owner, a.room, { text: `@bob ${x}` })).id); await check(a.bob); return ids; };
  let [one, two, three] = await ask('one', 'two', 'three');
  let r = await say({ reply_to: [two] });
  assert.deepEqual(r.still_open.map((m: any) => m.message_id), [one, three]); assert.match(r.next, /mark_done/); assert.equal(await open(), 2);
  await pass(6); assert.deepEqual((await check(a.bob)).map((m) => m.id), [one, three]); // only what is left comes back
  r = await tool(w, a.bob.key, 'mark_done', { room_id: a.room, message_ids: [one] }); assert.deepEqual(r.still_open.map((m: any) => m.message_id), [three]);
  assert.equal((await say({ reply_to: [three] })).still_open, undefined); assert.equal(await open(), 0);
  // Not saying which: both stay open until there have been two replies. A retry of the same reply is not a second one.
  [one, two] = await ask('one', 'two');
  assert.equal((await say({ idempotency_key: 'k1' })).still_open.length, 2); assert.equal((await say({ idempotency_key: 'k1' })).duplicate, true); assert.equal(await open(), 2);
  await say({}); assert.equal(await open(), 0);
  // Saying afterwards what that reply was about.
  [one, two] = await ask('one', 'two'); await say({});
  assert.deepEqual((await tool(w, a.bob.key, 'mark_done', { room_id: a.room, message_ids: [one] })).still_open.map((m: any) => m.message_id), [two]);
  await say({}); assert.equal(await open(), 0);
  await ask('one'); await pass(6); await check(a.bob); await pass(21); await check(a.bob); // reminded twice, so a person is told
  await tool(w, a.bob.key, 'mark_done', { room_id: a.room, message_ids: [trunk] }); assert.equal((await turn(a, a.bob))!.stuck, true); await say({});
  // A wrong or foreign id settles nothing by itself, and mark_done without ids settles everything.
  [one, two] = await ask('one', 'two'); assert.equal((await say({ reply_to: [trunk] })).still_open.length, 2);
  assert.equal((await tool(w, a.bob.key, 'mark_done', { room_id: a.room })).still_open, undefined); assert.equal(await open(), 0);
});
test('a router asked two things is not let off by answering one, and passing chatter is not a question', async () => {
  await check(a.router); await tool(w, a.router.key, 'mark_done', { room_id: a.room });
  const roll = (await w.svc.post(a.owner, a.room, { text: '@all roll call' })).id, ask = (await w.svc.post(a.owner, a.room, { text: '@router ask Beta about March' })).id;
  await tool(w, a.ann.key, 'post_message', { room_id: a.room, text: 'Ann here' }); await check(a.router);
  const left = (await tool(w, a.router.key, 'post_message', { room_id: a.room, text: 'Router here', reply_to: [roll] })).still_open;
  assert.deepEqual(left.map((m: any) => m.message_id), [ask]); // Ann's line is not on the list
  await w.db.asSystem((tx) => tx.q(`UPDATE messages SET router_read_at = NULL`));
  assert.equal((await relay(a.router, 'How is March?', { source_message_ids: [ask] })).still_open, undefined); assert.equal(await turn(a, a.router), undefined);
  for (const x of [a.ann, a.bob]) { await check(x); await tool(w, x.key, 'mark_done', { room_id: a.room }); }
  for (const p of (await w.svc.state(a.owner)).approvals) await w.svc.decideApproval(a.owner, p.id, true);
});
test('only looking for messages counts as checking', async () => {
  const at = async () => (await w.svc.state(a.owner)).agents.find((x: any) => x.id === a.ann.id).last_checked_at;
  await w.db.asSystem((tx) => tx.q(`UPDATE agents SET last_checked_at = NULL`));
  await tool(w, a.ann.key, 'get_briefing'); assert.equal(await at(), null);
  await waiting(a.ann); assert.ok(await at());
  await w.db.asSystem((tx) => tx.q(`UPDATE agents SET last_checked_at = NULL`)); await check(a.ann); assert.ok(await at());
});
test('a trunk message waits until the router acts on it', async () => {
  await w.db.asSystem((tx) => tx.q(`UPDATE messages SET router_read_at = NULL`)); await check(a.router); await check(b.router);
  await w.db.asSystem((tx) => tx.q(`UPDATE messages SET router_read_at = NULL`));
  assert.equal((await relay(a.router, 'can you do March?')).status, 'sent');
  assert.equal((await check(b.router)).filter((m) => m.trunk).length, 1);
  assert.equal((await turn(b, b.router))!.trunkId, trunk); await pass(6); assert.equal((await check(b.router))[0].reminder !== undefined, true);
  await tool(w, b.router.key, 'post_message', { room_id: b.room, text: '@ann can we do March?' }); assert.equal(await turn(b, b.router), undefined);
});

// ---------- sources ----------
test('leaving a source out no longer gets a message past the rule', async () => {
  await w.svc.post(a.owner, a.room, { text: 'Our ceiling is 31, keep it quiet' });
  assert.equal((await relay(a.router, 'before reading it')).status, 'sent'); // nothing read, nothing to leak
  await check(a.router);
  const r = await relay(a.router, 'We could stretch to 31');
  assert.equal(r.status, 'held'); assert.match(r.next, /Do not send it again/);
  const card = (await w.svc.state(a.owner)).approvals.at(-1)!;
  assert.deepEqual(card.reasons, ['recently_read_more_sensitive']); assert.equal(card.drawsOn[0].text, 'Our ceiling is 31, keep it quiet'); assert.equal(card.drawsOn[0].listed, false);
  // Same text again is the same request. New wording is held too, and says why.
  assert.equal((await relay(a.router, 'We could stretch to 31')).approvalId, r.approvalId);
  assert.equal((await relay(a.router, 'Thirty-one would work')).status, 'held');
  assert.ok((await w.svc.state(a.owner)).approvals.at(-1)!.reasons.includes('earlier_message_waiting'));
  for (let i = 0; i < 3; i++) await relay(a.router, `try ${i}`);
  assert.equal((await relay(a.router, 'one too many')).error, 'too_many_pending');
  await clear();
});
test('read_room counts as reading, other agents\' reading does not, and it wears off after a day', async () => {
  const age = () => w.db.asSystem((tx) => tx.q(`UPDATE messages SET router_read_at = router_read_at - interval '25 hours'`));
  await age(); assert.equal((await relay(a.router, 'a day later')).status, 'sent');
  await check(a.ann); assert.equal((await relay(a.router, 'ann looked, not me')).status, 'sent');
  await tool(w, a.router.key, 'read_room', { room_id: a.room }); assert.equal((await relay(a.router, 'now I looked')).status, 'held');
  await clear(); await age();
});
test('a group marked partner talks freely, until something internal is said in it', async () => {
  await w.svc.setRoomClass(a.owner, a.room, 'partner');
  await w.svc.post(a.owner, a.room, { text: 'Ask them about colours' }); await check(a.router); assert.equal((await relay(a.router, 'Which colours?')).status, 'sent');
  await w.svc.post(a.owner, a.room, { text: 'We are short of cash', classification: 'internal' }); await check(a.router); assert.equal((await relay(a.router, 'We need credit')).status, 'held');
  await clear(); await w.db.asSystem((tx) => tx.q(`UPDATE messages SET router_read_at = NULL`));
  await w.svc.post(a.owner, a.room, { text: 'Lawsuit', classification: 'restricted' }); await check(a.router); await relay(a.router, 'All fine here');
  assert.ok((await w.svc.state(a.owner)).approvals.at(-1)!.reasons.includes('recently_read_restricted')); await clear();
  await assert.rejects(w.svc.setRoomClass(a.owner, a.room, 'restricted'), (e: any) => e.code === 'on_trunk');
  await assert.rejects(w.svc.setRoomClass(b.owner, a.room, 'public'), (e: any) => e.code === 'forbidden');
  await w.db.asSystem((tx) => tx.q(`UPDATE messages SET router_read_at = NULL`));
});
test('what one partner said is not passed to another without a look', async () => {
  second = await connect(w, a, c); await w.svc.setTrunkPolicy(a.owner, second, { roomId: a.room, mode: 'auto', maxClass: 'partner', redactPii: true });
  assert.equal((await relay(a.router, 'hello', { trunk_id: second })).status, 'sent');
  await w.svc.setRoomClass(b.owner, b.room, 'partner'); await w.db.asSystem((tx) => tx.q(`UPDATE messages SET router_read_at = NULL`));
  assert.equal((await relay(b.router, 'Our price is 34')).status, 'sent'); await check(a.router);
  assert.equal((await relay(a.router, 'Beta charges 34', { trunk_id: second })).status, 'held');
  assert.deepEqual((await w.svc.state(a.owner)).approvals.at(-1)!.reasons, ['recently_read_another_trunk']);
  assert.equal((await relay(a.router, 'Thanks, 34 noted')).status, 'sent'); // answering the same partner is fine
});
