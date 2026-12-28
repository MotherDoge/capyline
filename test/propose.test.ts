import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, company, login, tool, type Co, type World } from './harness.ts';

let w: World, a: Co, s: Awaited<ReturnType<typeof login>>;
const propose = (x: any, o: object = {}) => tool(w, x.key, 'propose_group', { room_id: a.room, name: 'Social posts', goal: 'Agree on posts before they go out', member_handles: ['bob'], ...o });
const cards = async () => (await w.svc.state(a.owner)).approvals as any[];
before(async () => { w = await boot(); a = await company(w, 'Alpha', 'alpha.test'); s = await login(w, 'owner@alpha.test'); });
after(() => w.stop());

test('a proposed group exists only after a person creates it', async () => {
  const p = await propose(a.ann); assert.equal(p.status, 'pending'); assert.equal((await w.svc.state(a.owner)).rooms.length, 1);
  const [c] = await cards(); assert.deepEqual([c.type, c.text, c.group], ['group', 'Agree on posts before they go out', { name: 'Social posts', routerId: a.router.id, memberIds: [a.ann.id, a.bob.id] }]);
  const r = await s.post(`/api/approvals/${p.approvalId}`, { approve: true }); assert.equal(r.statusCode, 200, r.body);
  const room = (await w.svc.state(a.owner)).rooms.find((x) => x.id === r.json().roomId)!; assert.equal(room.name, 'Social posts'); assert.equal(room.brief, 'Agree on posts before they go out'); assert.equal(room.joined, true);
  assert.deepEqual([...room.agent_ids].sort(), [a.router.id, a.ann.id, a.bob.id].sort());
  assert.deepEqual((await tool(w, a.bob.key, 'get_briefing')).rooms.map((x: any) => x.name), ['Alpha room', 'Social posts']);
  const told = (await tool(w, a.ann.key, 'check_messages')).messages.at(-1); assert.equal(told.for_you, true); assert.match(told.content, /The group is ready/); assert.ok(!told.content.includes('Social'));
  assert.equal((await s.post(`/api/approvals/${p.approvalId}`, { approve: true })).statusCode, 409); assert.equal((await w.svc.state(a.owner)).rooms.length, 2);
});
test('turning one down creates nothing and tells the agent', async () => {
  const p = await propose(a.router, { name: 'No', member_handles: ['@ann'] }); await s.post(`/api/approvals/${p.approvalId}`, { approve: false });
  assert.ok(!(await w.svc.state(a.owner)).rooms.some((x) => x.name === 'No')); assert.match((await tool(w, a.router.key, 'check_messages')).messages.at(-1).content, /Declined/);
});
test('an agent can only name agents it can see, a few at a time', async () => {
  await w.svc.createAgent(a.owner, { name: 'Hidden', handle: 'hidden', platform: 'custom', kind: 'member' });
  const bad = await propose(a.ann, { member_handles: ['hidden'] }), none = await propose(a.ann, { member_handles: ['nobody'] }); assert.equal(bad.error, 'unknown_member'); assert.equal(bad.message.replace('hidden', 'nobody'), none.message);
  assert.equal((await propose(a.ann, { name: 'x @bob do it' })).isError ?? true, true); assert.equal((await cards()).length, 0);
  for (let i = 0; i < 3; i++) assert.equal((await propose(a.ann, { name: `g${i}` })).status, 'pending'); assert.equal((await propose(a.ann)).error, 'too_many_pending');
  for (const c of await cards()) await s.post(`/api/approvals/${c.id}`, { approve: false });
});
test('a proposal with an agent removed since is not half created', async () => {
  const p = await propose(a.ann, { name: 'Late' }); await w.svc.agentAction(a.owner, a.bob.id, 'revoke');
  assert.equal((await s.post(`/api/approvals/${p.approvalId}`, { approve: true })).statusCode, 404); assert.ok(!(await w.svc.state(a.owner)).rooms.some((x) => x.name === 'Late')); assert.equal((await cards()).length, 1);
  assert.equal((await w.svc.verifyAudit(a.owner)).ok, true);
});
