// The customer's Mac holds the second share of their hosted server's disk key. A server asks for it by leaving its
// NitroTPM attestation document in the bucket; the Mac answers only a document AWS signed for an image whose
// fingerprint is a published release, and seals the share to the key inside that document, so only that running
// image can read it. Whoever runs the account sees the request and an answer only that server can open.
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { decode, encode } from 'cbor-x';
import { X509Certificate, constants, createPublicKey, publicEncrypt, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getBytes, listKeys, s3Client } from '../archive/s3.ts';
import { dojoHome, userConfig } from '../config.ts';
import { secret } from '../secrets.ts';
import { acceptPin, readPins } from './pin.ts';
import { tell } from './telemetry.ts';

/** AWS's Nitro attestation root (SHA-256 fingerprint, published by AWS). */
const NITRO_ROOT = '64:1A:03:21:A3:E2:44:EF:E4:56:46:31:95:D6:06:31:7E:D7:CD:CC:3C:17:56:E0:98:93:F3:C6:8F:79:BB:5B';

/** Image fingerprints the owner published; the Mac follows main, so a release is approved by being in the repo. Only
 * the newest and the one before it (while servers move onto the newest) are approved, as in the KMS key's policy
 * (infra/hosted/main.tf); older lines stay as the record of what ran. */
export type Release = { version: string; pcr4: string; pcr12: string };
const RELEASES = fileURLToPath(new URL('../../infra/hosted/releases.json', import.meta.url));
export const releases = (): Release[] => (JSON.parse(readFileSync(RELEASES, 'utf8')) as Release[]).slice(-2);

type Doc = { pcrs: Record<string, Buffer>; publicKey: Buffer; certificate: Buffer; cabundle: Buffer[] };

/** The signed contents of an attestation document, or an error saying why it is not one AWS signed. */
export function readAttestation(raw: Buffer): Doc {
  const cose = decode(raw) as unknown;
  const [prot, , payload, sig] = (Array.isArray(cose) ? cose : (cose as { value: unknown[] }).value) as Buffer[];
  const d = decode(payload) as Record<string, unknown>;
  const doc: Doc = {
    pcrs: (d.nitrotpm_pcrs ?? d.pcrs) as Record<string, Buffer>,
    publicKey: d.public_key as Buffer,
    certificate: d.certificate as Buffer,
    cabundle: d.cabundle as Buffer[],
  };
  const chain = [...doc.cabundle, doc.certificate].map((c) => new X509Certificate(c));
  if (chain[0].fingerprint256 !== NITRO_ROOT) throw new Error('attestation: not rooted in AWS Nitro');
  for (let i = 1; i < chain.length; i++)
    if (!chain[i].verify(chain[i - 1].publicKey)) throw new Error('attestation: broken certificate chain');
  const signed = encode(['Signature1', prot, Buffer.alloc(0), payload]);
  const leaf = chain.at(-1)!.publicKey;
  if (!verify('sha384', signed, { key: leaf, dsaEncoding: 'ieee-p1363' }, sig))
    throw new Error('attestation: bad signature');
  return doc;
}

const hex = (b?: Buffer) => b?.toString('hex') ?? '';

/** The release this document's image is, or null when its fingerprint was never published. */
export const releaseOf = (doc: Doc, known = releases()) =>
  known.find((r) => r.pcr4 === hex(doc.pcrs['4']) && r.pcr12 === hex(doc.pcrs['12'])) ?? null;

/** The share sealed to the key inside the document (RSA-OAEP, SHA-256): only that running image can open it. */
export function answer(doc: Doc, share: string): Buffer {
  const key = createPublicKey({ key: doc.publicKey, format: 'der', type: 'spki' });
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(share));
}

/** On a hosted customer's Mac, each minute: answer every server asking from a published image, and take the TLS key it
 * reports (pin.ts); report the rest. Each minute (`beat`) also says this Mac is answering: a planned restart (a resize)
 * waits for a fresh one, so the server never sits locked. After a certificate alert it answers nothing. */
export async function answerUnlocks(log: (m: string) => void, beat = false): Promise<void> {
  const cfg = userConfig().s3;
  const share = cfg?.prefix ? secret('DOJO_SHARE_B', 'Dojo share B') : undefined;
  if (!cfg?.prefix || !share) return;
  const { alert, seen } = readPins(dojoHome());
  if (alert) return log('unlock refused: a certificate alert is open (pin.ts)');
  const s3 = s3Client(cfg.region);
  const keys = await listKeys(s3, cfg.bucket, `${cfg.prefix}unlock/`);
  // A heartbeat that could not be told must not stop the answers to a server waiting locked.
  if (beat) await tell('mac', { step: 'mac', status: 'answering' }, 'mac-answering').catch((e) => log(String(e)));
  const get = (Key: string) => getBytes(s3, cfg.bucket, Key);
  for (const ask of keys.filter((k) => k.endsWith('.cbor'))) {
    const [answered, pin] = ['answer', 'pin'].map((x) => ask.replace(/cbor$/, x));
    if (keys.includes(answered) && (!keys.includes(pin) || seen.includes(ask))) continue;
    try {
      const doc = readAttestation(await get(ask));
      const release = releaseOf(doc);
      if (!release) throw new Error('it runs an image that was never published');
      if (keys.includes(pin)) acceptPin(dojoHome(), ask, JSON.parse((await get(pin)).toString()), doc.publicKey);
      if (keys.includes(answered)) continue;
      await s3.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: answered, Body: answer(doc, share) }));
      log(`unlocked your server (release ${release.version})`);
    } catch (e) {
      log(`unlock refused: ${ask}: ${(e as Error).message}`);
    }
  }
}
