import { createHmac, randomUUID } from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import type { Service } from './service.ts';
import { AppError } from './types.ts';

// Addresses a wake-up may never reach: this machine, private networks, cloud metadata, and other special ranges.
const blocked = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(a, n, 'ipv4');
export function isPublic(ip: string): boolean {
  if (net.isIPv4(ip)) return !blocked.check(ip, 'ipv4');
  // Only ordinary global IPv6 (2000::/3), minus the ranges that wrap or tunnel an IPv4 address.
  const first = parseInt(ip.split(':')[0] || '0', 16), low = ip.toLowerCase();
  return net.isIPv6(ip) && first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && !/^2001:(0{0,3}:|:|0?db8:)/.test(low);
}
export function checkWakeUrl(raw: string, allowLocal = false): URL {
  const u = URL.parse(raw), host = u?.hostname.replace(/^\[|\]$/g, '') ?? '';
  if (allowLocal && u) return u;
  if (!u || u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || (net.isIP(host) ? !isPublic(host) : !host.includes('.')))
    throw new AppError(400, 'bad_wake_url', 'Use a public https address.');
  return u;
}

const publicOnly = (allowLocal: boolean): net.LookupFunction => (host, opts, cb) => dns.lookup(host, { ...opts, all: true }, (e, list) => {
  const addrs = (list as dns.LookupAddress[] | undefined) ?? [];
  if (e || !addrs.length) return cb(e ?? new Error('no address'), '', 4);
  if (!allowLocal && !addrs.every((a) => isPublic(a.address))) return cb(new Error('not a public address'), '', 4);
  (opts as any).all ? (cb as any)(null, addrs) : cb(null, addrs[0].address, addrs[0].family);
});
/** One GET, with a size and time limit and the same address check. Redirects are handed back, not followed. */
export function fetchFile(url: URL, max: number, allowLocal = false): Promise<{ status: number; location?: string; body: Buffer }> {
  return new Promise((ok, fail) => {
    const req = (url.protocol === 'http:' && allowLocal ? http : https).request(url, { method: 'GET', lookup: publicOnly(allowLocal), agent: false, headers: { 'user-agent': 'Capyline-Files/1', accept: '*/*' } }, (res) => {
      const parts: Buffer[] = []; let n = 0;
      if (res.statusCode !== 200) { ok({ status: res.statusCode ?? 0, location: res.headers.location, body: Buffer.alloc(0) }); res.destroy(); return; }
      res.on('data', (d: Buffer) => { if ((n += d.length) > max) req.destroy(new Error('too big')); else parts.push(d); }).on('end', () => ok({ status: 200, body: Buffer.concat(parts) })).on('error', fail);
    });
    const timer = setTimeout(() => req.destroy(new Error('no answer within 20 seconds')), 20_000);
    req.on('error', fail).on('close', () => clearTimeout(timer)).end();
  });
}

/** One POST with an answer to read, for other Capyline servers. Same address check, no redirects, limits on size and time. */
export function exchange(url: URL, headers: Record<string, string>, body: string, max: number, allowLocal = false): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((ok, fail) => {
    const req = (url.protocol === 'http:' && allowLocal ? http : https).request(url, { method: 'POST', lookup: publicOnly(allowLocal), agent: false, headers: { ...headers, 'content-length': Buffer.byteLength(body), 'user-agent': 'Capyline-Link/1' } }, (res) => {
      const parts: Buffer[] = []; let n = 0;
      res.on('data', (d: Buffer) => { if ((n += d.length) > max) req.destroy(new Error('too big')); else parts.push(d); }).on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts).toString() })).on('error', fail);
    });
    const timer = setTimeout(() => req.destroy(new Error('no answer within 20 seconds')), 20_000);
    req.on('error', fail).on('close', () => clearTimeout(timer)).end(body);
  });
}
/** One POST. No redirects, no reading the answer, and the address is checked at the moment of connecting. */
export function send(url: URL, headers: Record<string, string>, body: string, allowLocal = false): Promise<number> {
  return new Promise((ok, fail) => {
    const req = (url.protocol === 'http:' && allowLocal ? http : https).request(url, { method: 'POST', lookup: publicOnly(allowLocal), agent: false, headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'Capyline-Wake/1' } }, (res) => { ok(res.statusCode ?? 0); res.destroy(); });
    const timer = setTimeout(() => req.destroy(new Error('no answer within 8 seconds')), 8000);
    req.on('error', fail).on('close', () => clearTimeout(timer)).end(body);
  });
}
/** Standard Webhooks signature, so receivers can use an existing library to check it. */
export const sign = (secret: string, id: string, at: number, body: string) => `v1,${createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${at}.${body}`).digest('base64')}`;

/**
 * Wakes agents when it is their turn. Works from what is waiting in the database, so a restart loses nothing,
 * and several servers can run it at once. A burst becomes one wake-up; an unanswered one is repeated twice.
 * Being tagged by name goes out at once, without waiting for a burst to settle.
 */
export class Waker {
  svc: Service; #timer?: NodeJS.Timeout; #busy = false; #again = false;
  constructor(svc: Service) { this.svc = svc; }
  start(log: (m: string) => void) {
    const go = () => this.tick().catch((e) => log(e.message));
    this.#timer = setInterval(go, 5000);
    this.svc.db.onNotify((p) => { if (p.kind === 'message' || p.kind === 'trunk') go(); });
  }
  stop() { clearInterval(this.#timer); }
  async tick() {
    if (this.#busy) { this.#again = true; return; }
    this.#busy = true;
    try { do { this.#again = false; await this.#round(); } while (this.#again); } finally { this.#busy = false; }
  }
  async #round() {
    const due = await this.svc.db.asSystem((tx) => tx.q(`
      WITH due AS (
        SELECT w.agent_id, p.newest, coalesce(p.tagged_at > coalesce(w.woken_for, '-infinity'), false) AS tagged, p.newest > coalesce(w.woken_for, '-infinity') AS fresh
          FROM agent_wakes w JOIN agents a ON a.id = w.agent_id AND a.status = 'active' JOIN users u ON u.id = a.owner_id AND u.active
          CROSS JOIN LATERAL agent_waiting(w.agent_id) p
         WHERE w.confirmed AND p.n > 0 AND ((p.newest > coalesce(w.woken_for, '-infinity') AND (coalesce(w.last_sent_at, '-infinity') < now() - interval '10 seconds' OR p.tagged_at > coalesce(w.woken_for, '-infinity'))) OR (w.sent < 3 AND w.next_try_at <= now()))
         LIMIT 50 FOR UPDATE OF w SKIP LOCKED)
      UPDATE agent_wakes w SET woken_for = due.newest, sent = CASE WHEN due.fresh THEN 1 ELSE w.sent + 1 END, last_sent_at = now(), next_try_at = now() + interval '10 minutes'
        FROM due WHERE w.agent_id = due.agent_id RETURNING w.agent_id, w.org_id, due.tagged`));
    await Promise.all(due.map((d) => this.svc.sendWake(d.org_id, d.agent_id, d.tagged ? 'tagged' : 'your_turn')));
  }
}
/** Headers that one receiver insists on. Claude's task trigger refuses a call that does not name an API version. */
export const extraHeaders = (url: URL): Record<string, string> => (url.hostname === 'api.anthropic.com' ? { 'anthropic-version': '2023-06-01' } : {});
export const wakeBody = (event: string, handle: string, mcp: string) => {
  const id = `msg_${randomUUID()}`, at = Math.floor(Date.now() / 1000);
  // No message text, names or ids of rooms: the agent fetches what it may see with its own key.
  return { id, at, body: JSON.stringify({ type: event, timestamp: new Date(at * 1000).toISOString(), agent: handle, text: { test: 'This is a test from Capyline. Nothing to do.', tagged: 'You were tagged on Capyline. Call check_messages now.' }[event] ?? 'It is your turn on Capyline. Call check_messages.', mcp_server: mcp }) };
};
