import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';

export const sha256 = (s: string) => createHash('sha256').update(s).digest();
export const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`;

// Sealed value: 12-byte nonce, 16-byte tag, ciphertext. The context string is
// authenticated, so a row's ciphertext cannot be moved to another row or tenant.
export function seal(key: Buffer, plain: Buffer | string, context: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(context));
  const body = Buffer.concat([c.update(typeof plain === 'string' ? Buffer.from(plain) : plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
export function open(key: Buffer, sealed: Uint8Array, context: string): Buffer {
  const b = Buffer.from(sealed);
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(context)).setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}

/** Wraps data keys. Swap this for AWS KMS, GCP KMS or Vault; nothing else touches master keys. */
export interface KeyProvider {
  wrap(dek: Buffer, context: string): Promise<Buffer>;
  unwrap(wrapped: Uint8Array, context: string): Promise<Buffer>;
  auditKey(): Promise<Buffer>;
}

export class LocalKeys implements KeyProvider {
  #keys: Record<string, Buffer>; #active: string; #auditId: string;
  constructor(keys: Record<string, Buffer>, active: string) {
    this.#keys = keys; this.#active = active;
    this.#auditId = Object.keys(keys).at(-1)!; // the oldest key, so rotation does not break the chain
  }
  async wrap(dek: Buffer, context: string) {
    const id = Buffer.from(this.#active);
    return Buffer.concat([Buffer.from([id.length]), id, seal(this.#keys[this.#active], dek, `dek:${context}`)]);
  }
  async unwrap(wrapped: Uint8Array, context: string) {
    const b = Buffer.from(wrapped), n = b[0], id = b.subarray(1, 1 + n).toString();
    if (!this.#keys[id]) throw new Error(`master key "${id}" is not loaded`);
    return open(this.#keys[id], b.subarray(1 + n), `dek:${context}`);
  }
  async auditKey() { return Buffer.from(hkdfSync('sha256', this.#keys[this.#auditId], 'trunkline', 'audit-chain', 32)); }
}

/** Same object, same bytes, whatever order the keys arrived in. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => (v as any)[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical((v as any)[k])).join(',')}}`;
  return JSON.stringify(v ?? null);
}
export const mac = (key: Buffer, prev: Uint8Array, data: unknown) => createHmac('sha256', key).update(prev).update(canonical(data)).digest();
