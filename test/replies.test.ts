import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, company, login, tool, type Co, type World } from './harness.ts';

let w: World, a: Co, b: Co, s: Awaited<ReturnType<typeof login>>;
const post = async (x: any, o: any) => { const r = await tool(w, x.key, 'post_message', { room_id: a.room, ...o }); assert.ok(r.id, JSON.stringify(r)); return r; };
const check = (x: any) => tool(w, x.key, 'check_messages'), react = (x: any, message_id: string, emoji: string, o = {}) => tool(w, x.key, 'react', { room_id: a.room, message_id, emoji, ...o });
const say = async (text: string, replyTo?: string) => { const r = await s.post(`/api/rooms/${a.room}/messages`, { text, replyTo }); assert.equal(r.statusCode, 200, r.body); return r.json().id as string; };
const seen = async (id: string) => (await w.svc.messages(a.owner, a.room)).find((m: any) => m.id === id);
const open = async (x: any) => (await w.svc.state(a.owner)).turns.find((t: any) => t.agentId === x.id && !t.trunkId);
const settle = async () => { for (const x of [a.router, a.ann, a.bob]) { await check(x); await tool(w, x.key, 'mark_done', { room_id: a.room }); } };
before(async () => { w = await boot(); a = await company(w, 'Alpha', 'alpha.test'); b = await company(w, 'Beta', 'beta.test'); s = await login(w, 'owner@alpha.test'); });
after(() => w.stop());

test('a reply from a person gives that agent the turn, and shows what it answers', async () => {
  const from = await post(a.ann, { text: 'Three options:\n\nA, B or C' }); await settle();
  const id = await say('B please', from.id), m = (await check(a.ann)).messages.find((x: any) => x.id === id);
  assert.equal(m.for_you, true); assert.deepEqual(m.reply_to, { message_id: from.id, from: 'Ann', excerpt: 'Three options: A, B or C', yours: true });
  assert.equal((await check(a.router)).messages.find((x: any) => x.id === id).for_you, false); // not the router's job now
  assert.deepEqual((await seen(id))!.replyTo, { id: from.id, name: 'Ann', text: 'Three options: A, B or C' });
  const tagged = await say('@bob what do you think?', from.id); // a tag says who, the reply says about what
  assert.equal((await check(a.bob)).messages.find((x: any) => x.id === tagged).for_you, true); assert.equal((await check(a.ann)).messages.find((x: any) => x.id === tagged).for_you, false);
  await settle();
});
test('a reply from an agent links the messages without handing over the turn', async () => {
  const q = await post(a.ann, { text: '@bob ready?' }); await check(a.bob); const r = await post(a.bob, { text: 'Yes', reply_to: [q.id] });
  const m = (await check(a.ann)).messages.find((x: any) => x.id === r.id); assert.equal(m.for_you, false); assert.equal(m.reply_to.yours, true); await settle();
});
test('a reply must be to a message here, and long ones are cut', async () => {
  const other = (await w.svc.post(b.owner, b.room, { text: 'Beta secret' })).id;
  assert.equal((await s.post(`/api/rooms/${a.room}/messages`, { text: 'x', replyTo: other })).statusCode, 404);
  const r = await post(a.bob, { text: 'y', reply_to: [other] }); assert.equal((await seen(r.id))!.replyTo, undefined);
  const long = await say('🦫'.repeat(400)), q = (await seen(await say('ok', long)))!.replyTo; assert.equal([...q.text].length, 161);
  await w.db.asSystem((tx) => tx.q(`DELETE FROM messages WHERE id = $1`, [long])); assert.equal((await w.svc.messages(a.owner, a.room)).at(-1)!.replyTo.gone, true); await settle();
});
test('an agent can settle a message with a reaction, or say it is on it', async () => {
  const id = await say('@ann please file this'); await check(a.ann);
  await react(a.ann, id, '👀'); assert.equal((await open(a.ann))?.unanswered, 1); // still owed an answer
  assert.equal((await react(a.ann, id, '✅')).still_open, undefined); assert.equal(await open(a.ann), undefined);
  assert.deepEqual((await seen(id))!.reactions, [{ emoji: '👀', names: ['Ann'], mine: false }, { emoji: '✅', names: ['Ann'], mine: false }]);
  await react(a.ann, id, '👀', { remove: true }); assert.equal((await seen(id))!.reactions.length, 1);
  const [one, two] = [await say('@ann one'), await say('@ann two')]; await check(a.ann);
  assert.deepEqual((await react(a.ann, one, '👍')).still_open.map((m: any) => m.message_id), [two]);
  await react(a.ann, id, '🎉'); assert.equal((await open(a.ann))!.unanswered, 1); // reacting to something else settles nothing
  await settle();
});
test('a reaction reaches the author once, wakes nobody and approves nothing', async () => {
  const m = await post(a.ann, { text: 'Shall I book it?' }); await settle(); const p = await tool(w, a.ann.key, 'request_approval', { room_id: a.room, action: 'Book it' });
  for (const on of [true, true]) assert.equal((await s.post(`/api/rooms/${a.room}/react`, { messageId: m.id, emoji: '👍', on })).statusCode, 200);
  assert.equal((await w.app.inject({ url: '/mcp/check', headers: { authorization: `Bearer ${a.ann.key}` } })).json().waiting, false);
  const c = await check(a.ann); assert.deepEqual(c.reactions_to_you, [{ message_id: m.id, emoji: '👍', from: 'Alpha owner' }]); assert.equal((await check(a.ann)).reactions_to_you, undefined);
  assert.ok((await w.svc.state(a.owner)).approvals.some((x: any) => x.id === p.approvalId)); await w.svc.decideApproval(a.owner, p.approvalId, false); await settle();
});
test('reactions stay in the set, in the group, and off in a frozen one', async () => {
  const id = await say('hi'), r = (o: object, who = s) => who.post(`/api/rooms/${a.room}/react`, { messageId: id, emoji: '👍', on: true, ...o });
  assert.equal((await r({ emoji: '💥' })).statusCode, 400); assert.equal((await r({ emoji: '<b>' })).statusCode, 400);
  const other = (await w.svc.post(b.owner, b.room, { text: 'x' })).id; assert.equal((await r({ messageId: other })).statusCode, 404);
  const beta = await login(w, 'owner@beta.test'); assert.ok([403, 404].includes((await r({}, beta)).statusCode));
  await w.svc.freeze(a.owner, a.room, true); assert.equal((await r({})).statusCode, 423); await w.svc.freeze(a.owner, a.room, false);
  assert.equal((await w.svc.verifyAudit(a.owner)).ok, true);
});
