// Journey: a hosted customer's Mac pins the TLS key their attested server reports, and watches Certificate
// Transparency for a certificate on their name with any other key: then it stops unlocking and makes a new dojo key.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptPin, readPins, watchCerts } from '../../src/hosted/pin.ts';
import { memoryOffsite } from '../fixtures.ts';

const home = mkdtempSync(join(tmpdir(), 'dojo-pin-'));
Object.assign(process.env, { DOJO_HOME: home, DOJO_URL: 'https://ada.dojo.example.com' });
const boot = generateKeyPairSync('rsa', { modulusLength: 2048 });
const bootKey = boot.publicKey.export({ format: 'der', type: 'spki' });
const report = (message: string, key = boot.privateKey) => ({
  message,
  sig: sign('sha256', Buffer.from(message), key).toString('base64'),
});
const A = 'a'.repeat(64),
  B = 'b'.repeat(64);

test("the pins are the keys the attested boot signed, for this customer's own name", () => {
  acceptPin(home, 'boot-2', report(`ada.dojo.example.com ${A} 2026-12-02T00:00:00Z`), bootKey);
  acceptPin(home, 'boot-1', report(`ada.dojo.example.com ${B} 2026-12-01T00:00:00Z`), bootKey);
  assert.deepEqual(readPins(home).known.sort(), [A, B]);
  assert.deepEqual(readPins(home).seen, ['boot-2', 'boot-1']);
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const C = 'c'.repeat(64);
  assert.throws(() => acceptPin(home, 'boot-3', report(`ada.dojo.example.com ${C} t`, other), bootKey));
  assert.throws(() => acceptPin(home, 'boot-4', report(`eve.dojo.example.com ${C} t`), bootKey));
  assert.deepEqual(readPins(home).known.sort(), [A, B]);
});

test('a certificate with a key the server never reported, still unknown an hour on, stops unlocking and rotates the key', async () => {
  const issued = [{ id: '1', pubkey_sha256: 'c'.repeat(64) }]; // from before the watch began: trusted on first look
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(issued))) as typeof fetch;
  const { o } = memoryOffsite();
  try {
    assert.match(await watchCerts(home, o), /1 known/);
    issued.push({ id: '2', pubkey_sha256: A }, { id: '3', pubkey_sha256: 'e'.repeat(64) });
    assert.match(await watchCerts(home, o), /2 known, 1 waiting/, 'its own key is known; another waits for a report');
    const p = readPins(home);
    writeFileSync(join(home, 'pins.json'), JSON.stringify({ ...p, strange: { '3': '2026-01-01T00:00:00Z' } }));
    writeFileSync(join(home, 'token'), 'old');
    writeFileSync(join(home, 'secrets.json'), '{"DOJO_SHARE_B":"s"}');
    assert.match(await watchCerts(home, o), /certificate alert/);
    assert.deepEqual(readPins(home).alert, ['3']);
    assert.notEqual(readFileSync(join(home, 'token'), 'utf8'), 'old', 'a new dojo key');
    assert.equal((await o.list('keys/')).length, 1, 'sealed for the server');
    assert.doesNotMatch(await watchCerts(home, o), /alert/, 'told once');
    // The customer checked it (their own certificate) and trusts it, as their agent is told how (hooks/dojo-hook.mjs).
    const { alert, ...rest } = readPins(home);
    writeFileSync(
      join(home, 'pins.json'),
      JSON.stringify({ ...rest, certs: [...rest.certs!, ...alert!], strange: {} }),
    );
    assert.match(await watchCerts(home, o), /3 known/);
  } finally {
    globalThis.fetch = real;
  }
});

test('random bytes are not a report', () => {
  assert.throws(() =>
    acceptPin(
      home,
      'boot-x',
      { message: `ada.dojo.example.com ${B} z`, sig: randomBytes(256).toString('base64') },
      bootKey,
    ),
  );
});
