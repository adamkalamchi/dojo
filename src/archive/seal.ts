import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Offsite } from './offsite.ts';

/**
 * A hosted customer's offsite copy (archive segments and configuration) is sealed before it leaves the machine, under
 * a key derived from the customer's own share, so whoever runs the bucket sees only ciphertext and the customer's Mac
 * alone can open it anywhere. The nonce comes from the content, so the same segment always seals the same way and a
 * retried upload still finds its earlier copy.
 */
export const sealKey = (share: string) =>
  Buffer.from(hkdfSync('sha256', Buffer.from(share, 'hex'), Buffer.alloc(0), 'dojo offsite', 32));

function seal(key: Buffer, plain: Buffer): Buffer {
  const nonce = createHmac('sha256', key).update(plain).digest().subarray(0, 12);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([nonce, c.getAuthTag(), body]);
}

function open(key: Buffer, sealed: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('base64');

/** The customer's place in the shared bucket, sealed: callers keep using plain keys and plain checksums. */
export function sealedOffsite(o: Offsite, key: Buffer, prefix: string): Offsite {
  // A download that opened is authentic (the seal's tag), so its checksum is known without fetching it again.
  const opened = new Map<string, string>();
  const read = async (k: string) => {
    const tmp = join(tmpdir(), `dojo-sealed-${process.pid}-${Date.now()}`);
    await o.download(prefix + k, tmp);
    const plain = open(key, readFileSync(tmp));
    unlinkSync(tmp);
    opened.set(k, sha(plain));
    return plain;
  };
  return {
    put(k, body) {
      const c = seal(key, body);
      return o.put(prefix + k, c, sha(c));
    },
    async checksum(k) {
      return opened.get(k) ?? ((await o.checksum(prefix + k)) && sha(await read(k))); // else rare: an upload that found its copy there
    },
    list: async (p) => (await o.list(prefix + p)).map((k) => k.slice(prefix.length)),
    download: async (k, dest) => writeFileSync(dest, await read(k)),
  };
}
