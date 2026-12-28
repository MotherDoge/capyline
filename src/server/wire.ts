// What travels between two Capyline servers, and nothing about where it is stored. docs/PROTOCOL.md describes it.
// Standard parts only: Ed25519 signatures in the form of RFC 9421, RFC 9530 digests, X25519 with HKDF-SHA256, AES-256-GCM.
import { createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign as edSign, timingSafeEqual, verify as edVerify, type KeyObject } from 'node:crypto';
import { open, seal } from './crypto.ts';

export const PROTOCOL = 'capyline-link/1', MEDIA = 'application/capyline-link+json', TAG = 'capyline-link', CLOCK_SKEW = 300;
export const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
export const unb64 = (s: string, bytes?: number) => {
  const b = Buffer.from(s, 'base64url');
  if (b.toString('base64url') !== s || (bytes && b.length !== bytes)) throw new WireError('bad_encoding');
  return b;
};
export class WireError extends Error { code: string; constructor(code: string) { super(code); this.code = code; } }

// ---------- keys ----------
export type Identity = { thumb: string; signPublic: Buffer; signPrivate: KeyObject; boxPublic: Buffer; boxPrivate: KeyObject };
const raw = (k: KeyObject) => Buffer.from((k.export({ format: 'jwk' }) as any).x, 'base64url');
const publicKey = (crv: 'Ed25519' | 'X25519', x: Uint8Array) => createPublicKey({ key: { kty: 'OKP', crv, x: b64(x) } as any, format: 'jwk' });
/** The name of a company on the wire: a digest of its signing key. */
export const thumbOf = (signPublic: Uint8Array) => b64(createHash('sha256').update(signPublic).digest());
export function newIdentity() {
  const s = generateKeyPairSync('ed25519'), x = generateKeyPairSync('x25519'), signPublic = raw(s.publicKey);
  return { thumb: thumbOf(signPublic), signPublic, boxPublic: raw(x.publicKey), signPrivateDer: s.privateKey.export({ type: 'pkcs8', format: 'der' }), boxPrivateDer: x.privateKey.export({ type: 'pkcs8', format: 'der' }) };
}
export const loadPrivate = (der: Buffer) => createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });

// ---------- signatures (RFC 9421) ----------
/** The exact text that is signed: one line per covered part, then the parameters. */
export const signatureBase = (parts: [string, string][], params: string) => [...parts.map(([k, v]) => `"${k}": ${v}`), `"@signature-params": ${params}`].join('\n');
const digest = (body: string) => `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
type Head = Record<string, string | string[] | undefined>;
type What = { method: string; url: string } | { status: number };
const partsOf = (w: What, dig: string): [string, string][] => ('url' in w ? [['@method', w.method], ['@target-uri', w.url], ['content-digest', dig]] : [['@status', String(w.status)], ['content-digest', dig]]);
const listOf = (parts: [string, string][]) => `(${parts.map(([k]) => `"${k}"`).join(' ')})`;

/** Signs a request, or the answer to one. An answer repeats the request's nonce, so it cannot be used for another. */
export function signHttp(me: Pick<Identity, 'thumb' | 'signPrivate'>, what: What, body: string, nonce = b64(randomBytes(16)), now = Math.floor(Date.now() / 1000)) {
  const dig = digest(body), parts = partsOf(what, dig), params = `${listOf(parts)};created=${now};nonce="${nonce}";keyid="${me.thumb}";alg="ed25519";tag="${TAG}"`;
  return { nonce, headers: { 'content-type': MEDIA, 'content-digest': dig, 'signature-input': `sig1=${params}`, signature: `sig1=:${edSign(null, Buffer.from(signatureBase(parts, params)), me.signPrivate).toString('base64')}:` } };
}
const one = (h: Head, k: string) => { const v = h[k]; if (typeof v !== 'string') throw new WireError('unsigned'); return v; };
/** Who a message says it is from and its nonce, before anything has been checked. */
export function claimed(h: Head) {
  const m = /^sig1=\(("[a-z@-]+"(?: "[a-z@-]+")*)\);created=(\d{10});nonce="([\w-]{22})";keyid="([\w-]{43})";alg="ed25519";tag="capyline-link"$/.exec(one(h, 'signature-input'));
  if (!m) throw new WireError('unsigned');
  return { list: `(${m[1]})`, created: Number(m[2]), nonce: m[3], keyid: m[4], params: one(h, 'signature-input').slice(5) };
}
export function verifyHttp(signPublic: Uint8Array, what: What, body: string, h: Head, nonce?: string, now = Math.floor(Date.now() / 1000)) {
  const c = claimed(h), dig = digest(body), parts = partsOf(what, dig), s = /^sig1=:([A-Za-z0-9+/]{86}==):$/.exec(one(h, 'signature'));
  if (!s || one(h, 'content-digest') !== dig || c.list !== listOf(parts) || c.keyid !== thumbOf(signPublic)) throw new WireError('bad_signature');
  if (Math.abs(now - c.created) > CLOCK_SKEW) throw new WireError('clock');
  if (nonce !== undefined && c.nonce !== nonce) throw new WireError('bad_signature');
  if (!edVerify(null, Buffer.from(signatureBase(parts, c.params)), publicKey('Ed25519', signPublic), Buffer.from(s[1], 'base64'))) throw new WireError('bad_signature');
  return c;
}

// ---------- contents ----------
/** Encrypts for one company, with a new key each time. Whoever carries it (a proxy, a log) sees only that something was sent. */
export function box(to: Uint8Array, value: unknown, context: string) {
  const e = generateKeyPairSync('x25519'), epk = raw(e.publicKey), z = diffieHellman({ privateKey: e.privateKey, publicKey: publicKey('X25519', to) });
  return { epk: b64(epk), box: b64(seal(derive(z, epk, to), JSON.stringify(value), context)) };
}
export function unbox(me: Pick<Identity, 'boxPrivate' | 'boxPublic'>, m: { epk: string; box: string }, context: string): any {
  try {
    const epk = unb64(m.epk, 32), z = diffieHellman({ privateKey: me.boxPrivate, publicKey: publicKey('X25519', epk) });
    return JSON.parse(open(derive(z, epk, me.boxPublic), unb64(m.box), context).toString());
  } catch { throw new WireError('unreadable'); }
}
const derive = (z: Buffer, epk: Uint8Array, to: Uint8Array) => Buffer.from(hkdfSync('sha256', z, Buffer.concat([epk, to]), PROTOCOL, 32));

// ---------- the code one person gives another ----------
export type Invite = { url: string; wire: string; secret: Buffer; signPublic: Buffer; boxPublic: Buffer };
const uuidHex = (u: string) => Buffer.from(u.replace(/-/g, ''), 'hex');
export const PREFIX = 'capyline-1.';
export const writeInvite = (i: Invite) => PREFIX + b64(Buffer.concat([uuidHex(i.wire), i.secret, i.signPublic, i.boxPublic, Buffer.from(i.url)]));
export function readInvite(code: string): Invite {
  const c = code.replace(/\s+/g, '');
  if (!c.startsWith(PREFIX) || c.length > 700) throw new WireError('bad_code');
  let b: Buffer; try { b = unb64(c.slice(PREFIX.length)); } catch { throw new WireError('bad_code'); }
  if (b.length < 122) throw new WireError('bad_code');
  const h = b.subarray(0, 16).toString('hex');
  return { wire: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`, secret: b.subarray(16, 48), signPublic: b.subarray(48, 80), boxPublic: b.subarray(80, 112), url: b.subarray(112).toString() };
}
/** Shows that the joiner holds the code, and ties it to the joiner's own keys and address. The secret itself is never sent. */
export const proof = (secret: Uint8Array, p: { wire: string; host: string; sign: string; box: string; url: string }) => b64(createHmac('sha256', secret).update([PROTOCOL, 'accept', p.wire, p.host, p.sign, p.box, p.url].join('\n')).digest());
export const sameProof = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
/** Thirty digits that are the same on both sides only if nobody sits in between. People compare them by voice. */
export function safetyNumber(wire: string, a: string, b: string) {
  const h = createHash('sha512').update([PROTOCOL, 'safety', wire, ...[a, b].sort()].join('\n')).digest();
  return Array.from({ length: 6 }, (_, i) => String(h.readUIntBE(i * 6, 6) % 100000).padStart(5, '0')).join(' ');
}
