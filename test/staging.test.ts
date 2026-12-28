import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { boot, tool, type World } from './harness.ts';
import { loadConfig } from '../src/server/config.ts';
import { seedStaging } from '../src/server/seed.ts';

const code = randomBytes(32).toString('base64');
let w: World;
before(async () => { w = await boot({ DEV_LOGIN: '0', STAGING: '1', ACCESS_CODE: code, STAGING_SIDES: 'Side one:Dispatch,Side two:Switch' }); await seedStaging(w.svc); await seedStaging(w.svc); });
after(() => w.stop());
const signIn = (c: string, side: number) => w.app.inject({ method: 'POST', url: '/auth/code', payload: { code: c, side } });
async function enter(side: number) {
  const cookie = String((await signIn(code, side)).headers['set-cookie']).split(';')[0], { csrf } = (await w.app.inject({ url: '/api/me', headers: { cookie } })).json();
  const state = (await w.app.inject({ url: '/api/state', headers: { cookie } })).json();
  return { state, post: (url: string, payload: object = {}) => w.app.inject({ method: 'POST', url, headers: { cookie, 'x-csrf': csrf }, payload }) };
}
test('the code opens either side, a wrong one opens nothing', async () => {
  assert.equal((await signIn('nope', 0)).statusCode, 403);
  const [a, b] = [await enter(0), await enter(1)];
  assert.deepEqual([a.state.agents.map((x: any) => x.name), b.state.agents.map((x: any) => x.name)], [['Dispatch'], ['Switch']]);
});
test('two agents with fresh keys talk across the trunk once a person says yes', async () => {
  const [a, b] = [await enter(0), await enter(1)], trunk = a.state.trunks[0].id;
  const key = async (s: typeof a) => (await s.post(`/api/agents/${s.state.agents[0].id}/rotate`)).json().key;
  const [dispatch, other] = [await key(a), await key(b)];
  const r = await tool(w, dispatch, 'relay_to_trunk', { trunk_id: trunk, text: 'Hello Switch, can you hear me?', classification: 'partner' });
  assert.equal(r.status, 'held'); assert.equal((await tool(w, other, 'check_messages')).messages.length, 0);
  assert.equal((await a.post(`/api/approvals/${r.approvalId}`, { approve: true })).statusCode, 200);
  assert.equal((await tool(w, other, 'check_messages')).messages[0].content, 'Hello Switch, can you hear me?');
});
test('the access code cannot slip into a real deployment', () => {
  const real = { NODE_ENV: 'production', BASE_URL: 'https://x', DATABASE_URL: 'x', MASTER_KEYS: randomBytes(32).toString('base64') };
  assert.throws(() => loadConfig({ ...real, ACCESS_CODE: code } as any), /ACCESS_CODE is for test servers/);
  assert.throws(() => loadConfig({ ...real, STAGING: '1', ACCESS_CODE: 'short' } as any), /at least 32/);
  assert.equal(loadConfig({ ...real, STAGING: '1', ACCESS_CODE: code, RENDER_EXTERNAL_URL: 'https://t.onrender.com', BASE_URL: undefined } as any).baseUrl, 'https://t.onrender.com');
});
