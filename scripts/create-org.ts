// First company on a new server:  node scripts/create-org.ts "Acme" acme.com ana@acme.com "Ana Diaz"
import { loadConfig } from '../src/server/config.ts';
import { openDb } from '../src/server/db.ts';
import { LocalKeys } from '../src/server/crypto.ts';
import { Service } from '../src/server/service.ts';
const [name, domain, email, person] = process.argv.slice(2);
if (!person) { console.error('Usage: node scripts/create-org.ts "<company>" <domain> <owner email> "<owner name>"'); process.exit(1); }
const cfg = loadConfig(), db = await openDb(cfg);
const { orgId } = await new Service(db, new LocalKeys(cfg.masterKeys, cfg.activeKey), cfg).createOrg(name, domain.toLowerCase(), { email, name: person });
console.log(`Created ${name} (${orgId}). ${email} can now sign in as its owner.`);
await db.close();
