import fs from 'node:fs';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import type { Config } from './config.ts';

export interface Tx { q<T = any>(sql: string, params?: unknown[]): Promise<T[]> }

export interface Db {
  /** One transaction, locked to one tenant by row-level security. Use this by default. */
  asOrg<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Crosses tenants: sign-in lookups, trunk handshakes, retention. Keep these few and narrow. */
  asSystem<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  notify(payload: object): Promise<void>;
  onNotify(fn: (payload: any) => void): void;
  close(): Promise<void>;
}

const setOrg = (tx: Tx, orgId: string) => tx.q(`SELECT set_config('app.org_id', $1, true)`, [orgId]);

async function migrate(run: (sql: string) => Promise<any>, q: (sql: string, p?: any[]) => Promise<any[]>) {
  await run(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const dir = new URL('../../db/', import.meta.url);
  const done = new Set((await q('SELECT name FROM schema_migrations')).map((r) => r.name));
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    await run(`BEGIN;\n${fs.readFileSync(new URL(f, dir), 'utf8')}\nINSERT INTO schema_migrations (name) VALUES ('${f}');\nCOMMIT;`);
  }
}

export async function openDb(cfg: Config): Promise<Db> {
  const listeners: ((p: any) => void)[] = [];
  const emit = (raw: string) => { const p = JSON.parse(raw); for (const l of listeners) l(p); };

  if (!cfg.databaseUrl) { // local development and tests: Postgres compiled to WebAssembly, in process
    const lite = await PGlite.create(cfg.dataDir);
    await migrate((s) => lite.exec(s), async (s, p) => (await lite.query<any>(s, p)).rows);
    await lite.listen('trunkline', emit);
    const run = <T>(fn: (tx: Tx) => Promise<T>) =>
      lite.transaction((t) => fn({ q: async (s, p) => (await t.query<any>(s, p as any[])).rows })) as Promise<T>;
    return {
      asOrg: (org, fn) => run(async (tx) => { await tx.q('SET LOCAL ROLE trunkline_app'); await setOrg(tx, org); return fn(tx); }),
      asSystem: run,
      notify: async (p) => { await lite.query(`SELECT pg_notify('trunkline', $1)`, [JSON.stringify(p)]); },
      onNotify: (fn) => void listeners.push(fn), close: () => lite.close(),
    };
  }

  const system = new pg.Pool({ connectionString: cfg.databaseUrl, max: 5 });
  // Give APP_DATABASE_URL its own login (a member of trunkline_app only) so that
  // request handling never holds a connection able to bypass tenant isolation.
  const app = cfg.appDatabaseUrl ? new pg.Pool({ connectionString: cfg.appDatabaseUrl, max: 20 }) : system;
  const boot = await system.connect();
  try {
    await boot.query('SELECT pg_advisory_lock(727001)');
    await migrate((s) => boot.query(s), async (s, p) => (await boot.query(s, p)).rows);
  } finally { await boot.query('SELECT pg_advisory_unlock(727001)').catch(() => {}); boot.release(); }

  const tx = async <T>(pool: pg.Pool, before: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      if (before) await c.query(before);
      const out = await fn({ q: async (s, p) => (await c.query(s, p as any[])).rows });
      await c.query('COMMIT');
      return out;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  };
  let ear: pg.Client | undefined, closing = false;
  const listen = async () => {
    ear = new pg.Client({ connectionString: cfg.databaseUrl });
    ear.on('notification', (m) => emit(m.payload!));
    ear.on('error', () => { if (!closing) setTimeout(() => listen().catch(() => {}), 1000); });
    await ear.connect(); await ear.query('LISTEN trunkline');
  };
  await listen();
  return {
    asOrg: (org, fn) => tx(app, 'SET LOCAL ROLE trunkline_app', async (t) => { await setOrg(t, org); return fn(t); }),
    asSystem: (fn) => tx(system, null, fn),
    notify: async (p) => { await system.query(`SELECT pg_notify('trunkline', $1)`, [JSON.stringify(p)]); },
    onNotify: (fn) => void listeners.push(fn),
    close: async () => { closing = true; await ear?.end(); await system.end(); if (app !== system) await app.end(); },
  };
}
