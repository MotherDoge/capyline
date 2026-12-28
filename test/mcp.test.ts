import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { boot, company, connect, type Co, type World } from './harness.ts';
import { step, CapylineClient } from '../src/agent/runner.ts';

let w: World, a: Co, b: Co, trunk: string, url: string;
before(async () => { w = await boot(); a = await company(w, 'Alpha', 'alpha.test'); b = await company(w, 'Beta', 'beta.test'); trunk = await connect(w, a, b); await w.app.listen({ port: 0, host: '127.0.0.1' }); url = `http://127.0.0.1:${(w.app.server.address() as any).port}/mcp`; });
after(() => w.stop());
const raw = (h: Record<string, string>, body: object) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${a.router.key}`, 'content-type': 'application/json', ...h }, body: JSON.stringify(body) });

test('the official MCP client can connect, list tools and post', async () => {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${a.router.key}` } } }));
  const names = (await c.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('relay_to_trunk'));
  const r: any = await c.callTool({ name: 'post_message', arguments: { room_id: a.room, text: 'hello from MCP' } });
  assert.ok(!r.isError); assert.equal((await w.svc.messages(a.owner, a.room)).at(-1)!.text, 'hello from MCP');
  await c.close();
});
test('2026-07-28: discovery, header checks, version errors', async () => {
  const V = '2026-07-28', meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': V } }, hd = { 'mcp-protocol-version': V };
  const d = await (await raw({ ...hd, 'mcp-method': 'server/discover' }, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: meta })).json() as any;
  assert.deepEqual(d.result.supportedVersions, [V]); assert.equal(d.result.resultType, 'complete');
  const bad = await raw({ ...hd, 'mcp-method': 'tools/call', 'mcp-name': 'get_briefing' }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'relay_to_trunk', ...meta } });
  assert.equal(bad.status, 400); assert.equal(((await bad.json()) as any).error.code, -32020);
  const ver = await raw({ 'mcp-protocol-version': '2030-01-01', 'mcp-method': 'tools/list' }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } } });
  assert.equal(ver.status, 400); assert.equal(((await ver.json()) as any).error.code, -32022);
  assert.equal((await raw({ ...hd, 'mcp-method': 'nope' }, { jsonrpc: '2.0', id: 1, method: 'nope', params: meta })).status, 404);
});
test('no credentials gives a challenge that leads to sign-in; foreign origins are refused', async () => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401); assert.match(r.headers.get('www-authenticate')!, /resource_metadata=".*oauth-protected-resource\/mcp"/);
  assert.equal((await raw({ origin: 'https://evil.example' }, {})).status, 403);
  assert.equal((await fetch(url)).status, 405);
});
test('two companies of agents hold a whole conversation through their routers', async () => {
  await w.svc.setTrunkPolicy(a.owner, trunk, { roomId: a.room, mode: 'auto', maxClass: 'partner', redactPii: true });
  await w.svc.setTrunkPolicy(b.owner, trunk, { roomId: b.room, mode: 'auto', maxClass: 'partner', redactPii: true });
  for (const c of [a, b]) await w.svc.setRoomClass(c.owner, c.room, 'partner'); // groups set up for talking freely
  await w.db.asSystem((tx) => tx.q(`UPDATE messages SET classification = 'partner'`));
  const ca = new CapylineClient(url, a.router.key), cb = new CapylineClient(url, b.router.key), cAnn = new CapylineClient(url, b.ann.key);
  for (const c of [ca, cb, cAnn]) await c.call('check_messages'); // start level
  await w.svc.post(a.owner, a.room, { text: 'Can Beta deliver by March?' });
  // Fixed decisions stand in for a model, so this checks turn-taking and delivery rather than wording.
  assert.equal(await step(cAnn, async () => ({ post: { room_id: b.room, text: 'should not speak' } })), false);
  await step(ca, async () => ({ relay: { trunk_id: trunk, text: 'Can you deliver by March?', classification: 'partner' } }));
  await step(cb, async (_s, i) => { assert.match(i, /"side":"external"/); return { post: { room_id: b.room, text: '@ann can we do March?' } }; });
  await step(cAnn, async () => ({ post: { room_id: b.room, text: 'Yes, 2 March works.' } }));
  await step(cb, async () => ({ relay: { trunk_id: trunk, text: 'Yes, 2 March works.', classification: 'partner' } }));
  await step(ca, async () => ({ post: { room_id: a.room, text: 'Beta confirms 2 March.' }, brief: { room_id: a.room, text: 'Delivery agreed for 2 March.' } }));
  assert.equal((await w.svc.messages(a.owner, a.room)).at(-1)!.text, 'Beta confirms 2 March.');
  assert.equal((await w.svc.state(a.owner)).rooms[0].brief, 'Delivery agreed for 2 March.');
});
