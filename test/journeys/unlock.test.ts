// Journey: the customer's Mac gives its share only to a published image, sealed so only that server can read it.
import assert from 'node:assert/strict';
import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { test } from 'node:test';
import { encode } from 'cbor-x';
import { answer, readAttestation, releaseOf } from '../../src/hosted/unlock.ts';

test('a published fingerprint gets the share, sealed to the server key; anything else gets nothing', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pcr = (b: number) => Buffer.alloc(48, b);
  const doc = {
    pcrs: { '4': pcr(4), '12': pcr(12) },
    publicKey: publicKey.export({ format: 'der', type: 'spki' }),
    certificate: Buffer.alloc(0),
    cabundle: [],
  };
  const published = [{ version: 'v1', pcr4: pcr(4).toString('hex'), pcr12: pcr(12).toString('hex') }];
  assert.equal(releaseOf(doc, published)?.version, 'v1');
  assert.equal(releaseOf({ ...doc, pcrs: { '4': pcr(5), '12': pcr(12) } }, published), null, 'changed code');
  const sealed = answer(doc, 'ab'.repeat(32));
  const opened = privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    sealed,
  );
  assert.equal(opened.toString(), 'ab'.repeat(32));
  const forged = encode([
    Buffer.alloc(0),
    {},
    encode({ certificate: Buffer.alloc(0), cabundle: [] }),
    Buffer.alloc(96),
  ]);
  assert.throws(() => readAttestation(forged), 'a document AWS did not sign is refused');
});
