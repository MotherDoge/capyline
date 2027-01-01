import { test } from 'node:test';
import assert from 'node:assert/strict';
import { about, handoffs, isOpen, span, today } from '../src/shared/handoffs.js';

const agents = [{ id: 'r', name: 'Router', handle: 'router', kind: 'router', status: 'active' }, { id: 'b', name: 'Bob', handle: 'bob', kind: 'member', status: 'active' }, { id: 'c', name: 'Cy', handle: 'cy', kind: 'member', status: 'active' }];
const at = (n: number) => new Date(Date.UTC(2027, 0, 1, 12, n)).toISOString();
const say = (seq: number, who: string, text: string, x: any = {}) => ({ id: `m${seq}`, seq, kind: 'text', authorType: who === 'you' ? 'user' : 'agent', authorId: who, authorName: who, text, mentions: [], at: at(seq), ...x });
const room = (seen: any[] = []) => ({ agent_ids: ['r', 'b', 'c'], agent_seen: seen });
const states = (messages: any[], seen: any[] = [], more: any = {}) => handoffs({ messages, agents, room: room(seen), ...more }).map((x: any) => `${x.from.name}>${x.to.name} ${x.state}`);

test('a person without a tag asks the router; a tag asks that agent; agents only hand over with a tag', () => {
  assert.deepEqual(states([say(1, 'you', 'hi'), say(2, 'you', '@bob look', { mentions: ['bob'] }), say(3, 'b', 'done'), say(4, 'b', '@cy check', { mentions: ['cy'] })]), ['you>Router waiting', 'you>Bob waiting', 'b>Cy waiting']);
  assert.equal(states([say(1, 'you', 'all of you', { mentions: ['all'] })]).length, 3);
});
test('each state comes from what the group recorded', () => {
  const ask = say(1, 'you', '@bob look', { mentions: ['bob'] }), one = (seen: any, more = {}, rest: any[] = [], m = ask) => states([m, ...rest], [{ id: 'b', ...seen }], more)[0]!.split(' ').at(-1);
  assert.equal(one({ read: 0, handled: 0 }), 'waiting');
  assert.equal(one({ read: 1, handled: 0 }), 'seen');
  assert.equal(one({ read: 1, handled: 0 }, { working: [{ agentId: 'b', steps: ['running the tests'] }] }), 'working');
  assert.equal(one({ read: 1, handled: 0 }, {}, [], { ...ask, reactions: [{ emoji: '👀', names: ['Bob'] }] }), 'working');
  assert.equal(one({ read: 1, handled: 0 }, {}, [], { ...ask, reactions: [{ emoji: '✅', names: ['Bob'] }] }), 'closed');
  assert.equal(one({ read: 1, handled: 0 }, { quiet: [{ agentId: 'b', trunkId: null }] }), 'quiet');
  assert.equal(one({ read: 1, handled: 1 }), 'closed');
  assert.equal(one({ read: 1, handled: 0, done: [1] }), 'closed');
  assert.equal(one({ read: 1, handled: 0 }, {}, [say(2, 'b', 'here', { replyTo: { id: 'm1' } })]), 'done');
  assert.equal(one({ read: 1, handled: 1 }, {}, [say(2, 'b', 'here')]), 'done');
  assert.equal(one({ read: 1, handled: 0 }, {}, [say(2, 'b', 'about something else', { replyTo: { id: 'm0' } })]), 'seen');
});
test('an agent with two things open works on the newest', () => {
  assert.deepEqual(states([say(1, 'you', '@bob a', { mentions: ['bob'] }), say(2, 'you', '@bob b', { mentions: ['bob'] })], [{ id: 'b', read: 2, handled: 0 }], { working: [{ agentId: 'b', steps: ['reading'] }] }), ['you>Bob seen', 'you>Bob working']);
});
test('an agent is not shown work from before it joined', () => {
  assert.deepEqual(states([say(1, 'you', '@bob look', { mentions: ['bob'] })], [{ id: 'b', read: 0, handled: 0, joined: at(5) }]), []);
});
test('the day adds up, and words stay short', () => {
  const list = handoffs({ messages: [say(1, 'you', '@bob a', { mentions: ['bob'] }), say(4, 'b', 'x', { replyTo: { id: 'm1' } }), say(5, 'you', '@bob b', { mentions: ['bob'] })], agents, room: room([{ id: 'b', read: 5, handled: 0 }]) });
  assert.deepEqual(today(list, Date.parse(at(30))).map((r: any) => [r.agent.name, r.done, r.open, r.usual]), [['Bob', 1, 1, 180_000]]);
  assert.equal(list.filter(isOpen).length, 1);
  assert.equal(about('@bob, **please** check\n@cy the  page'), 'Please check the page');
  assert.equal(about('On it. @bob find the prices. @cy check them', 'bob'), 'Find the prices.');
  assert.equal(about('thanks @bob', 'bob'), 'Thanks');
  assert.deepEqual([span(5e3), span(18e4), span(72e5), span(2e8)], ['under a minute', '3 min', '2 h', '2 d']);
});
