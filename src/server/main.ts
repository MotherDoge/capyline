import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { LocalKeys } from './crypto.ts';
import { Service } from './service.ts';
import { Waker } from './wake.ts';
import { buildServer } from './http.ts';
import { seedDev, seedStaging } from './seed.ts';

const cfg = loadConfig();
const db = await openDb(cfg);
const svc = new Service(db, new LocalKeys(cfg.masterKeys, cfg.activeKey), cfg);
if (cfg.devLogin) await seedDev(svc);
if (cfg.accessCode) await seedStaging(svc);
const app = await buildServer(svc);
svc.links.start((m) => app.log.error({ err: { message: m } }, 'link round failed'));
const purge = setInterval(() => svc.purge().catch((e) => app.log.error({ err: { message: e.message } }, 'retention failed')), 3600_000);
const waker = new Waker(svc);
waker.start((m) => app.log.error({ err: { message: m } }, 'wake-up round failed'));
await app.listen({ port: cfg.port, host: cfg.host });
console.log(`Capyline is running at ${cfg.baseUrl}`);
let stopping = false;
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, async () => {
  if (stopping) return;
  stopping = true; clearInterval(purge); waker.stop(); svc.links.stop();
  setTimeout(() => process.exit(1), 10_000).unref();
  await app.close(); await db.close(); process.exit(0);
});
