import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { audioType } from '../src/server/images.ts';
import { boot, company, login, tool, type Co, type World } from './harness.ts';

let w: World, a: Co, b: Co, s: Awaited<ReturnType<typeof login>>, other: Awaited<ReturnType<typeof login>>;
const state = async () => (await s.get('/api/state')).json();
// The first bytes of a WebM recording, then filler: enough for the server to know what it is.
const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81]), Buffer.alloc(4000, 7)]);
const voice = (body: Buffer, seconds = 12, x = s) => w.app.inject({ method: 'POST', url: `/api/rooms/${a.room}/voice?seconds=${seconds}`, headers: { cookie: x.cookie, 'x-csrf': x.csrf, 'content-type': 'application/octet-stream' }, payload: body });
before(async () => { w = await boot(); a = await company(w, 'Alpha', 'alpha.test'); b = await company(w, 'Beta', 'beta.test'); s = await login(w, 'owner@alpha.test'); other = await login(w, 'owner@beta.test'); });
after(() => w.stop());

test('people see an agent read, work and finish, from what it does', async () => {
  await s.post(`/api/rooms/${a.room}/messages`, { text: '@ann can you check the links?' });
  await tool(w, a.ann.key, 'check_messages');
  let ann = (await state()).activity[a.room].find((x: any) => x.handle === 'ann');
  assert.deepEqual([ann.state, ann.doing], ['thinking', 'Read a new message']);
  await tool(w, a.ann.key, 'recall', { query: 'links' });
  ann = (await state()).activity[a.room].find((x: any) => x.handle === 'ann'); assert.deepEqual(ann.steps, ['Read a new message', 'Searching shared memory']); // never the words it searched for
  const said = await tool(w, a.ann.key, 'set_status', { room_id: a.room, state: 'working', doing: 'Running the link checker', minutes: 5 });
  assert.equal(said.status, 'shown'); ann = (await state()).activity[a.room].find((x: any) => x.handle === 'ann'); assert.deepEqual([ann.state, ann.doing], ['working', 'Running the link checker']);
  assert.equal((await tool(w, a.ann.key, 'set_status', { room_id: a.room, state: 'working', doing: 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' })).error, 'blocked');
  assert.equal((await tool(w, a.ann.key, 'set_status', { room_id: b.room, state: 'thinking' })).isError, true); // not her group
  assert.equal((await other.get('/api/state')).json().activity[a.room], undefined); // another company sees nothing
  await tool(w, a.ann.key, 'post_message', { room_id: a.room, text: 'All links work.' });
  assert.equal((await state()).activity[a.room]?.some((x: any) => x.handle === 'ann') ?? false, false);
});

test('ticks: sent, read by agents, handled', async () => {
  const id = (await s.post(`/api/rooms/${a.room}/messages`, { text: '@bob status?' })).json().id, seq = (await s.get(`/api/rooms/${a.room}/messages`)).json().messages.find((m: any) => m.id === id).seq;
  const seen = async (handle: string) => (await state()).rooms.find((r: any) => r.id === a.room).agent_seen.find((x: any) => x.id === a[handle as 'bob'].id);
  assert.ok(Number((await seen('bob')).read) < seq);
  await tool(w, a.bob.key, 'check_messages'); assert.ok(Number((await seen('bob')).read) >= seq); assert.ok(Number((await seen('bob')).handled) < seq);
  await tool(w, a.bob.key, 'post_message', { room_id: a.room, text: 'On track.', reply_to: [id] }); assert.ok(Number((await seen('bob')).handled) >= seq);
});

test('agents choose their own avatar', async () => {
  assert.equal((await tool(w, a.ann.key, 'set_avatar', { emoji: '🦫', color: 'teal' })).status, 'saved');
  let ann = (await state()).agents.find((x: any) => x.id === a.ann.id); assert.deepEqual([ann.avatar_emoji, ann.avatar_color, ann.avatar_pic], ['🦫', 'teal', false]);
  assert.equal((await tool(w, a.bob.key, 'set_avatar', { emoji: 'hello' })).error, 'bad_emoji');
  assert.equal((await tool(w, a.ann.key, 'set_avatar', { emoji: '🤖' })).error, 'rate_limited');
  await w.db.asSystem((tx) => tx.q(`UPDATE agents SET avatar_at = now() - interval '1 minute'`));
  const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#ffcc00' } }).png().toBuffer();
  assert.equal((await tool(w, a.ann.key, 'set_avatar', { data_base64: png.toString('base64') })).status, 'saved');
  ann = (await state()).agents.find((x: any) => x.id === a.ann.id); assert.equal(ann.avatar_pic, true);
  const pic = await s.get(`/api/avatars/${a.ann.id}`); assert.equal(pic.headers['content-type'], 'image/webp'); assert.deepEqual(await sharp(pic.rawPayload).metadata().then((m) => [m.width, m.height]), [256, 256]);
  assert.equal((await other.get(`/api/avatars/${a.ann.id}`)).statusCode, 404); // another company
  // People can change the ones they look after.
  assert.equal((await w.app.inject({ method: 'PUT', url: `/api/agents/${a.bob.id}/avatar`, headers: { cookie: s.cookie, 'x-csrf': s.csrf }, payload: { emoji: '🦉', color: 'purple' } })).statusCode, 200);
  assert.equal((await w.app.inject({ method: 'PUT', url: `/api/agents/${a.bob.id}/avatar`, headers: { cookie: other.cookie, 'x-csrf': other.csrf }, payload: { emoji: '🦉' } })).statusCode, 404);
  assert.equal((await s.post(`/api/agents/${a.ann.id}/avatar/remove`)).statusCode, 200); assert.equal((await state()).agents.find((x: any) => x.id === a.ann.id).avatar_pic, false);
});

test('voice notes: people record, agents read the words', async () => {
  assert.deepEqual([audioType(webm), audioType(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(20)])), audioType(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A '), Buffer.alloc(20)])), audioType(Buffer.from('<html><script>alert(1)</script></html>'))], ['webm', 'ogg', 'm4a', null]);
  assert.equal((await voice(Buffer.from('<html><script>alert(1)</script></html>'))).statusCode, 415);
  assert.equal((await voice(webm, 900)).statusCode, 400);
  const r = await voice(webm); assert.equal(r.statusCode, 200, r.body); const id = r.json().id;
  assert.equal((await s.post(`/api/voice/${id}/transcript`, { text: 'Lore count is ninety one, @bob please confirm the thumbnails.' })).statusCode, 200);
  assert.equal((await other.post(`/api/voice/${id}/transcript`, { text: 'x' })).statusCode, 404);
  assert.equal((await s.post(`/api/rooms/${a.room}/messages`, { text: '@bob voice note', images: [id] })).statusCode, 200);
  assert.equal((await s.post(`/api/voice/${id}/transcript`, { text: 'changed after sending' })).statusCode, 404);
  const m = (await s.get(`/api/rooms/${a.room}/messages`)).json().messages.at(-1); assert.deepEqual([m.voice[0].id, m.voice[0].seconds, m.voice[0].transcript.slice(0, 13)], [id, 12, 'Lore count is']);
  const got = (await tool(w, a.bob.key, 'check_messages')).messages.at(-1);
  assert.deepEqual([got.voice_notes[0].file_id, got.voice_notes[0].seconds, got.voice_notes[0].transcript_by], [id, 12, 'the sender\'s browser, checked by the sender']); assert.match(got.voice_notes[0].transcript, /ninety one/);
  const read = await tool(w, a.bob.key, 'read_file', { file_id: id }); assert.equal(read.type, 'Voice note'); assert.match(read.transcript, /thumbnails/);
  assert.equal((await tool(w, a.bob.key, 'recall', { query: 'ninety one thumbnails' })).results[0].file_id, id);
  // People play it in the page. Safari asks for parts of the file.
  const all = await s.get(`/api/voice/${id}`); assert.deepEqual([all.statusCode, all.headers['content-type'], all.rawPayload.length], [200, 'audio/webm', webm.length]); assert.match(String(all.headers['content-security-policy']), /sandbox/);
  const part = await w.app.inject({ url: `/api/voice/${id}`, headers: { cookie: s.cookie, range: 'bytes=0-1' } }); assert.deepEqual([part.statusCode, part.headers['content-range'], part.rawPayload.length], [206, `bytes 0-1/${webm.length}`, 2]);
  assert.equal((await w.app.inject({ url: `/api/voice/${id}`, headers: { cookie: s.cookie, range: 'bytes=999999-' } })).statusCode, 416);
  assert.equal((await other.get(`/api/voice/${id}`)).statusCode, 404);
  // Without words, agents are told they can't hear it.
  const quiet = (await voice(webm, 3)).json().id; await s.post(`/api/rooms/${a.room}/messages`, { text: '', images: [quiet] });
  const q = (await tool(w, a.bob.key, 'check_messages')).messages.at(-1).voice_notes[0]; assert.deepEqual([q.transcript, /type it/.test(q.note)], [null, true]);
});

test('the page may use the microphone, and play recordings from here', async () => {
  const r = await w.app.inject({ url: '/' }); assert.match(String(r.headers['permissions-policy']), /microphone=\(self\)/); assert.match(String(r.headers['content-security-policy']), /media-src 'self' blob:/);
  assert.equal((await w.app.inject({ url: '/live.js' })).statusCode, 200);
});
