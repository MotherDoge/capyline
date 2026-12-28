import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { boot, company, type World } from './harness.ts';

// A stand-in identity provider, so the whole sign-in runs for real.
let w: World, idp: http.Server, issuer: string, claims: any = {}, seen: URLSearchParams;
before(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256'), jwk = { ...(await exportJWK(publicKey)), kid: 'a', alg: 'RS256' };
  idp = http.createServer(async (q, r) => {
    r.setHeader('content-type', 'application/json');
    if (q.url!.endsWith('openid-configuration')) return r.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` }));
    if (q.url === '/jwks') return r.end(JSON.stringify({ keys: [jwk] }));
    let b = ''; for await (const c of q) b += c;
    seen = new URLSearchParams(b);
    r.end(JSON.stringify({ id_token: await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'a' }).setIssuer(issuer).setAudience(claims.aud ?? 'cid').setIssuedAt().setExpirationTime('5m').sign(privateKey) }));
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => idp.once('listening', ok));
  issuer = `http://127.0.0.1:${(idp.address() as any).port}`;
  w = await boot({ OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'cid', OIDC_CLIENT_SECRET: 'sec', DEV_LOGIN: '0' });
  await company(w, 'Alpha', 'alpha.test');
});
after(async () => { await w.stop(); idp.close(); });

async function signIn(over: object = {}, tweak: { state?: string; nonce?: string; next?: string } = {}) {
  const r = await w.app.inject({ url: `/auth/login?next=${encodeURIComponent(tweak.next ?? '/')}` }), u = new URL(String(r.headers.location));
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  claims = { sub: 's1', email: 'new@alpha.test', email_verified: true, name: 'New Person', amr: ['pwd', 'mfa'], nonce: tweak.nonce ?? u.searchParams.get('nonce'), ...over };
  return w.app.inject({ url: `/auth/callback?code=c&state=${tweak.state ?? u.searchParams.get('state')}`, headers: { cookie: String(r.headers['set-cookie']).split(';')[0] } });
}
test('a colleague signs in, joins the company on their email domain as a member, and lands where they were going', async () => {
  const r = await signIn({}, { next: '/?x=1' });
  assert.equal(r.statusCode, 302); assert.equal(r.headers.location, '/?x=1'); assert.ok(seen.get('code_verifier'));
  const cookie = [r.headers['set-cookie']].flat().find((c) => String(c).startsWith('tl='))!.split(';')[0];
  const me = (await w.app.inject({ url: '/api/me', headers: { cookie } })).json();
  assert.equal(me.user.name, 'New Person'); assert.equal(me.user.role, 'member');
});
test('sign-in is refused without two-step, a verified email, a known company, or a matching request', async () => {
  assert.equal((await signIn({ amr: ['pwd'] })).json().error, 'mfa_required');
  assert.equal((await signIn({ sub: 's2', email_verified: false })).json().error, 'email_unverified');
  assert.equal((await signIn({ sub: 's3', email: 'x@nowhere.test' })).json().error, 'no_org');
  assert.equal((await signIn({}, { state: 'forged' })).statusCode, 400); assert.equal((await signIn({}, { nonce: 'replayed' })).statusCode, 400);
  assert.notEqual((await signIn({ aud: 'someone-else' })).statusCode, 302);
});
test('it never sends people to another site, and development sign-in is off', async () => {
  for (const next of ['https://evil.example', '//evil.example', '/\\evil.example']) assert.equal((await signIn({}, { next })).headers.location, '/');
  assert.equal((await w.app.inject({ method: 'POST', url: '/auth/dev', payload: { email: 'new@alpha.test' } })).statusCode, 404);
});
