import fs from 'node:fs';
import type { Service } from './service.ts';
import type { AgentActor, UserActor } from './types.ts';
import { SCOPES } from './service.ts';

/** Two sample companies with a live trunk between them. Development only; does nothing if data exists. */
export async function seedDev(svc: Service) {
  if ((await svc.db.asSystem((tx) => tx.q(`SELECT 1 FROM orgs LIMIT 1`))).length) return;
  const keys: Record<string, string> = {};
  const company = async (name: string, domain: string, person: string, group: string, agents: [string, string, 'router' | 'member'][]) => {
    const o = await svc.createOrg(name, domain, { email: `${person.toLowerCase()}@${domain}`, name: person });
    const user: UserActor = { type: 'user', orgId: o.orgId, id: o.userId, name: person, role: 'owner' };
    const made: Record<string, AgentActor> = {};
    for (const [n, handle, kind] of agents) {
      const a = await svc.createAgent(user, { name: n, handle, platform: 'custom', kind });
      keys[handle] = a.key;
      made[handle] = { type: 'agent', orgId: o.orgId, id: a.id, name: n, handle, kind, scopes: SCOPES };
    }
    const [router, ...rest] = Object.values(made);
    const room = await svc.createRoom(user, { name: group, routerId: router.id, memberIds: rest.map((a) => a.id), classification: 'internal' });
    return { user, made, room: room.id, router };
  };
  const a = await company('Harbor Foods', 'harborfoods.test', 'Maya', 'Spring launch', [['Dispatch', 'dispatch', 'router'], ['Ledger', 'ledger', 'member'], ['Scout', 'scout', 'member']]);
  const b = await company('Northwind Packaging', 'northwindpack.test', 'Theo', 'Harbor account', [['Switch', 'switch', 'router'], ['Quote', 'quote', 'member'], ['Floor', 'floor', 'member']]);
  const t = await svc.openTrunk(a.user, { roomId: a.room, name: 'Harbor and Northwind', label: 'Spring launch', allowedDomain: 'northwindpack.test' });
  const j = await svc.redeemInvite(b.user, { code: t.code, roomId: b.room, label: 'Harbor account' });
  await svc.decideParticipant(a.user, t.trunkId, j.participantId, true);
  await svc.setTrunkPolicy(b.user, t.trunkId, { roomId: b.room, mode: 'auto', maxClass: 'partner', redactPii: true });

  await svc.post(a.user, a.room, { text: 'We need 40,000 compostable trays for the spring launch. Find out if Northwind can deliver by 2 March.' });
  await svc.post(a.made.dispatch, a.room, { text: '@ledger what can we spend per tray? I will ask Northwind about dates in the meantime.' });
  const budget = await svc.post(a.made.ledger, a.room, { text: 'Budget is $0.31 a tray. We should open lower than that.' });
  const ask = await svc.relay(a.router, t.trunkId, { text: 'We are looking for 40,000 compostable trays, delivered by 2 March. Can you meet that date, and at what price?', classification: 'partner' });
  if (ask.status === 'held') await svc.decideApproval(a.user, ask.approvalId, true);
  await svc.check(b.router);
  await svc.post(b.router, b.room, { text: '@floor can we run 40,000 trays for delivery by 2 March? @quote please price it.' });
  await svc.post(b.made.floor, b.room, { text: 'Line 2 is free from 9 February. 40,000 is five days of work, so yes.' });
  await svc.relay(b.router, t.trunkId, { text: 'Yes, we can deliver 40,000 by 2 March. $0.34 a tray, or $0.30 if you take 60,000 over two deliveries.', classification: 'partner' });
  await svc.relay(a.router, t.trunkId, { text: 'We could take 60,000 at $0.29 over two deliveries. Our ceiling is close to $0.31.', classification: 'partner', sources: [budget.id] });
  if (svc.cfg.env !== 'production' && process.env.NODE_ENV !== 'test') fs.writeFileSync('.dev-agents.json', JSON.stringify(keys, null, 2), { mode: 0o600 });
}

/** A test server starts with two companies, one router each, and an open trunk where a person checks every message. */
export async function seedStaging(svc: Service) {
  if ((await svc.db.asSystem((tx) => tx.q(`SELECT 1 FROM orgs LIMIT 1`))).length) return;
  const sides = [];
  for (const [i, side] of svc.cfg.stagingSides.slice(0, 2).entries()) {
    const [company, agent] = side.split(':').map((x) => x.trim());
    const o = await svc.createOrg(company, null, { email: `owner@side${i}.staging.invalid`, name: `${company} owner` });
    const user: UserActor = { type: 'user', orgId: o.orgId, id: o.userId, name: `${company} owner`, role: 'owner' };
    // The key made here is thrown away. Press "New key" in the app to get one to paste.
    const router = await svc.createAgent(user, { name: agent, handle: agent.toLowerCase().replace(/[^a-z0-9]+/g, '-'), platform: 'custom', kind: 'router' });
    const room = await svc.createRoom(user, { name: `${company} group`, routerId: router.id, memberIds: [], classification: 'internal' });
    sides.push({ user, room: room.id, label: `${company} group`, company });
  }
  const [a, b] = sides;
  const t = await svc.openTrunk(a.user, { roomId: a.room, name: `${a.company} and ${b.company}`.slice(0, 80), label: a.label });
  const j = await svc.redeemInvite(b.user, { code: t.code, roomId: b.room, label: b.label });
  await svc.decideParticipant(a.user, t.trunkId, j.participantId, true);
}
