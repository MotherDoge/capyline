import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { loadConfig } from '../src/server/config.ts';
import { openDb } from '../src/server/db.ts';
import { LocalKeys } from '../src/server/crypto.ts';
import { Service } from '../src/server/service.ts';
import { buildServer } from '../src/server/http.ts';
import type { UserActor } from '../src/server/types.ts';

process.env.NODE_ENV = 'test';
/** Uses in-process Postgres, or a fresh database on a real server when TEST_DATABASE_URL is set. */
export async function boot(extra: Record<string, string> = {}) {
  let url: string | undefined, appUrl: string | undefined, admin: pg.Client | undefined;
  if (process.env.TEST_DATABASE_URL) {
    // The database owner is not a superuser, as on managed hosts.
    const name = `t_${randomBytes(6).toString('hex')}`;
    admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='trunkline_owner') THEN CREATE ROLE trunkline_owner LOGIN PASSWORD 'test' CREATEROLE NOSUPERUSER NOBYPASSRLS; END IF; END $$`);
    await admin.query(`CREATE DATABASE ${name} OWNER trunkline_owner`);
    const u = new URL(process.env.TEST_DATABASE_URL); u.pathname = `/${name}`; u.username = 'trunkline_owner'; u.password = 'test'; url = u.href;
    u.username = 'trunkline_web'; appUrl = u.href;
  }
  const cfg = loadConfig({ NODE_ENV: 'test', DEV_LOGIN: '1', PORT: '0', BASE_URL: 'http://localhost:9999', ...(url ? { DATABASE_URL: url, APP_DATABASE_URL: appUrl! } : {}), ...extra } as any);
  const db = await openDb(cfg);
  if (admin) { // request handling gets its own login, which can only act as trunkline_app
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='trunkline_web') THEN CREATE ROLE trunkline_web LOGIN PASSWORD 'test' NOINHERIT NOBYPASSRLS IN ROLE trunkline_app; END IF; END $$`);
    await admin.end();
  }
  const svc = new Service(db, new LocalKeys(cfg.masterKeys, cfg.activeKey), cfg), app = await buildServer(svc);
  const stop = async () => { await app.close(); await db.close(); };
  return { cfg, db, svc, app, stop };
}
export type World = Awaited<ReturnType<typeof boot>>;

/** A company with an owner, a router, two members and one group. */
export async function company(w: World, name: string, domain: string) {
  const { orgId, userId } = await w.svc.createOrg(name, domain, { email: `owner@${domain}`, name: `${name} owner` });
  const owner: UserActor = { type: 'user', orgId, id: userId, name: `${name} owner`, role: 'owner' };
  const [router, ann, bob] = [await w.svc.createAgent(owner, { name: 'Router', handle: 'router', platform: 'custom', kind: 'router' }), await w.svc.createAgent(owner, { name: 'Ann', handle: 'ann', platform: 'custom', kind: 'member' }), await w.svc.createAgent(owner, { name: 'Bob', handle: 'bob', platform: 'custom', kind: 'member' })];
  const room = (await w.svc.createRoom(owner, { name: `${name} room`, routerId: router.id, memberIds: [ann.id, bob.id], classification: 'internal' })).id;
  return { orgId, owner, router, ann, bob, room, domain };
}
export type Co = Awaited<ReturnType<typeof company>>;
export async function connect(w: World, a: Co, b: Co) {
  const t = await w.svc.openTrunk(a.owner, { roomId: a.room, name: 'Line', label: 'A side' });
  const j = await w.svc.redeemInvite(b.owner, { code: t.code, roomId: b.room, label: 'B side' });
  await w.svc.decideParticipant(a.owner, t.trunkId, j.participantId, true);
  return t.trunkId;
}
export async function login(w: World, email: string) {
  const r = await w.app.inject({ method: 'POST', url: '/auth/dev', payload: { email } });
  const cookie = String(r.headers['set-cookie']).split(';')[0];
  const { csrf } = (await w.app.inject({ url: '/api/me', headers: { cookie } })).json();
  return { cookie, csrf, get: (url: string) => w.app.inject({ url, headers: { cookie } }), post: (url: string, payload: object = {}) => w.app.inject({ method: 'POST', url, headers: { cookie, 'x-csrf': csrf }, payload }) };
}
export async function tool(w: World, key: string, name: string, args: object = {}) {
  const r = await w.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${key}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } } });
  const b = r.json();
  return { status: r.statusCode, isError: b.result?.isError, ...(b.result?.structuredContent ?? b) } as any;
}
