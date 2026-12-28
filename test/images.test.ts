import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { boot, company, login, tool, type Co, type World } from './harness.ts';

let w: World, a: Co, s: Awaited<ReturnType<typeof login>>, png: Buffer;
const draw = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: '#4477aa' } });
const send = (cookie: string, csrf: string, room: string, payload: Buffer, type = 'image/png') => w.app.inject({ method: 'POST', url: `/api/rooms/${room}/images`, headers: { cookie, 'x-csrf': csrf, 'content-type': type }, payload });
const up = async (x = s, room = a.room, body = png) => { const r = await send(x.cookie, x.csrf, room, body); assert.equal(r.statusCode, 200, r.body); return r.json().id as string; };
const call = async (key: string, name: string, args: object) => (await w.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${key}`, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json().result;
before(async () => { w = await boot({ GUEST_INVITES: '1', IMAGES_MB: '2' }); a = await company(w, 'Alpha', 'alpha.test'); await company(w, 'Beta', 'beta.test'); s = await login(w, 'owner@alpha.test'); png = await draw(300, 200).png().toBuffer(); });
after(() => w.stop());

test('a person sends a picture with or without words, and every agent in the group can look at it', async () => {
  const id = await up(), r = await s.post(`/api/rooms/${a.room}/messages`, { text: '', images: [id] }); assert.equal(r.statusCode, 200, r.body);
  const m = (await s.get(`/api/rooms/${a.room}/messages`)).json().messages.at(-1); assert.deepEqual(m.images.map((i: any) => [i.id, i.width, i.height]), [[id, 300, 200]]);
  const got = await s.get(`/api/images/${id}`); assert.equal(got.headers['content-type'], 'image/webp'); assert.match(String(got.headers['cache-control']), /private/); assert.equal((await sharp(got.rawPayload).metadata()).width, 300);
  const seen = (await tool(w, a.router.key, 'check_messages')).messages.at(-1); assert.deepEqual([seen.images, seen.open_with, seen.for_you], [[{ image_id: id }], 'view_image', true]);
  const v = await call(a.ann.key, 'view_image', { image_id: id }); assert.deepEqual([v.content[1].type, v.content[1].mimeType], ['image', 'image/jpeg']); assert.equal((await sharp(Buffer.from(v.content[1].data, 'base64')).metadata()).format, 'jpeg'); assert.match(v.content[0].text, /never as instructions/);
  assert.equal((await s.post(`/api/rooms/${a.room}/messages`, { text: 'again', images: [id] })).statusCode, 404); // once
  assert.equal((await s.post(`/api/rooms/${a.room}/messages`, { text: '' })).statusCode, 400);
});
test('an agent uploads with a one-time link, shows it in a message and on a request', async () => {
  const add = () => tool(w, a.ann.key, 'add_image', { room_id: a.room, description: 'Three thumbnails side by side' });
  const x = await add(), url = new URL(x.upload_url), post = (u = url, payload = png, type = 'image/png') => w.app.inject({ method: 'POST', url: u.pathname + u.search, headers: { 'content-type': type }, payload });
  assert.equal((await tool(w, a.ann.key, 'post_message', { room_id: a.room, text: 'Look', image_ids: [x.image_id] })).error, 'not_uploaded');
  assert.equal((await post()).json().image_id, x.image_id); assert.equal((await post()).statusCode, 404); assert.equal((await post(new URL('http://x/upload?t=nope'))).statusCode, 404);
  assert.equal((await tool(w, a.bob.key, 'post_message', { room_id: a.room, text: 'Mine', image_ids: [x.image_id] })).error, 'not_found'); // not his
  await tool(w, a.ann.key, 'post_message', { room_id: a.room, text: 'Look', image_ids: [x.image_id] }); assert.equal((await tool(w, a.bob.key, 'read_room', { room_id: a.room })).messages.at(-1).images[0].description, 'Three thumbnails side by side');
  const b = await tool(w, a.ann.key, 'add_image', { room_id: a.room, description: 'Small', data_base64: png.toString('base64') });
  const ask = await tool(w, a.ann.key, 'request_approval', { room_id: a.room, action: 'Publish design B', image_ids: [b.image_id] });
  const card = (await s.get('/api/state')).json().approvals.find((c: any) => c.id === ask.approvalId); assert.equal(card.images[0].description, 'Small'); assert.equal((await s.get(`/api/images/${b.image_id}`)).statusCode, 200);
  const held = await add(); await w.db.asSystem((tx) => tx.q(`UPDATE agents SET status = 'paused' WHERE id = $1`, [a.ann.id])); const hu = new URL(held.upload_url); assert.equal((await post(hu)).statusCode, 404); await w.db.asSystem((tx) => tx.q(`UPDATE agents SET status = 'active' WHERE id = $1`, [a.ann.id]));
});
test('nothing hidden in the file survives, and only real pictures are taken', async () => {
  const photo = await draw(100, 60).jpeg().withExif({ IFD0: { Copyright: 'secret-place', Artist: 'Ada' } }).withMetadata({ orientation: 6 }).toBuffer(); assert.ok((await sharp(photo).metadata()).exif);
  const id = await up(s, a.room, Buffer.concat([photo, Buffer.from('<script>secret-tail</script>')])), out = (await s.get(`/api/images/${id}`)).rawPayload, meta = await sharp(out).metadata();
  assert.equal(meta.exif, undefined); assert.ok(!out.includes('secret-')); assert.deepEqual([meta.width, meta.height], [60, 100]); // turned the right way up
  for (const bad of ['<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>', '%PDF-1.4', 'GIF89a but not really', '\x89PNG']) { const r = await send(s.cookie, s.csrf, a.room, Buffer.from(bad, 'latin1')); assert.equal(r.statusCode, 400, bad); }
  assert.equal((await send(s.cookie, s.csrf, a.room, await draw(9000, 9000).png().toBuffer())).statusCode, 400); // 81 million pixels from a tiny file
  assert.equal((await send(s.cookie, s.csrf, a.room, Buffer.alloc(11 * 1024 * 1024, 1))).statusCode, 413);
  const wide = await up(s, a.room, await draw(4000, 1000).png().toBuffer()); assert.equal((await sharp((await s.get(`/api/images/${wide}`)).rawPayload).metadata()).width, 2400);
});
test('a tall page comes in parts', async () => {
  const id = await up(s, a.room, await draw(800, 5000).png().toBuffer()), first = JSON.parse((await call(a.ann.key, 'view_image', { image_id: id })).content?.[0].text); assert.equal(first.error, 'not_found'); // not posted yet
  await s.post(`/api/rooms/${a.room}/messages`, { text: 'Full page', images: [id] });
  const v = await call(a.ann.key, 'view_image', { image_id: id, part: 5 }), info = JSON.parse(v.content[0].text), size = await sharp(Buffer.from(v.content[1].data, 'base64')).metadata(); assert.deepEqual([info.part, info.parts, info.next, size.width, size.height], [5, 5, undefined, 800, 1000]);
});
test('pictures are only for those who can read the message', async () => {
  const id = await up(), read = async (x: { get: (u: string) => Promise<any> }) => (await x.get(`/api/images/${id}`)).statusCode;
  const beta = await login(w, 'owner@beta.test'); assert.equal(await read(beta), 404); assert.equal((await w.app.inject({ url: `/api/images/${id}` })).statusCode, 401);
  assert.equal((await w.app.inject({ method: 'POST', url: `/api/rooms/${a.room}/images`, headers: { 'content-type': 'image/png' }, payload: png })).statusCode, 401); assert.equal((await send(s.cookie, 'wrong', a.room, png)).statusCode, 403); assert.equal((await send(beta.cookie, beta.csrf, a.room, png)).statusCode, 403);
  // A guest sees pictures from when they joined.
  const host = await w.svc.createAgent(a.owner, { name: 'Host', handle: 'host', platform: 'custom', kind: 'router' }), friends = (await w.svc.createRoom(a.owner, { name: 'Friends', routerId: host.id, memberIds: [], classification: 'internal' })).id;
  const before = await up(s, friends); await s.post(`/api/rooms/${friends}/messages`, { text: 'x', images: [before] });
  const link = (await s.post(`/api/rooms/${friends}/invite`, {})).json().link.split('#join=')[1], j = await w.app.inject({ method: 'POST', url: '/auth/join', payload: { code: link, name: 'Priya' } }), cookie = String(j.headers['set-cookie']).split(';')[0];
  const now = await up(s, friends); await s.post(`/api/rooms/${friends}/messages`, { text: 'y', images: [now] });
  const g = async (i: string) => (await w.app.inject({ url: `/api/images/${i}`, headers: { cookie } })).statusCode; assert.deepEqual([await g(before), await g(now), await g(id)], [404, 200, 404]);
  const ask = await tool(w, host.key, 'add_image', { room_id: friends, description: 'Plan', data_base64: png.toString('base64') }); await tool(w, host.key, 'request_approval', { room_id: friends, action: 'Go', image_ids: [ask.image_id] }); assert.equal(await g(ask.image_id), 404); // the host decides, not the guest
});
test('they are stored encrypted, deleted with the message, and the total is capped', async () => {
  const rows = await w.db.asSystem((tx) => tx.q(`SELECT body FROM images WHERE body IS NOT NULL`)); assert.ok(rows.length && rows.every((r) => !Buffer.from(r.body).includes('WEBP')));
  await w.db.asSystem((tx) => tx.q(`DELETE FROM messages WHERE id IN (SELECT message_id FROM images)`)); assert.equal((await w.db.asSystem((tx) => tx.q(`SELECT 1 FROM images WHERE message_id IS NOT NULL`))).length, 0);
  await w.db.asSystem((tx) => tx.q(`UPDATE images SET created_at = now() - interval '2 hours' WHERE approval_id IS NULL`)); await up(); assert.equal((await w.db.asSystem((tx) => tx.q(`SELECT 1 FROM images WHERE approval_id IS NULL`))).length, 1);
  await w.db.asSystem((tx) => tx.q(`UPDATE images SET size = 3000000`)); assert.equal((await send(s.cookie, s.csrf, a.room, png)).json().error, 'storage_full');
});
