// Journey: a hosted customer's offsite copy is ciphertext to whoever runs the bucket, and opens with their share alone.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { backupConfig, restoreConfig } from '../../src/archive/configs.ts';
import { sealedOffsite, sealKey } from '../../src/archive/seal.ts';
import { memoryOffsite } from '../fixtures.ts';

test('sealed: the bucket holds only ciphertext under the customer prefix; their share opens it on a fresh machine', async () => {
  const { o, objects } = memoryOffsite();
  const share = randomBytes(32).toString('hex');
  const mine = sealedOffsite(o, sealKey(share), 'customers/c-test/');
  const body = Buffer.from('{"turn":"a private sentence"}');
  const sha = createHash('sha256').update(body).digest('base64');
  assert.equal(await mine.put('segments/s1.jsonl.gz', body, sha), 'created');
  assert.equal(await mine.put('segments/s1.jsonl.gz', body, sha), 'exists', 'same content, same sealed object');
  assert.equal(await mine.checksum('segments/s1.jsonl.gz'), sha, 'callers compare plain checksums');
  assert.deepEqual([...objects.keys()], ['customers/c-test/segments/s1.jsonl.gz']);
  const home = mkdtempSync(join(tmpdir(), 'dojo-sealed-'));
  writeFileSync(join(home, 'budgets.json'), '{"topics":{"max_usd":3}}');
  await backupConfig(mine, home);
  const fresh = mkdtempSync(join(tmpdir(), 'dojo-sealed-new-'));
  assert.deepEqual(await restoreConfig(mine, fresh), ['budgets.json']);
  assert.equal(readFileSync(join(fresh, 'budgets.json'), 'utf8'), '{"topics":{"max_usd":3}}');
  const other = sealedOffsite(o, sealKey(randomBytes(32).toString('hex')), 'customers/c-test/');
  await assert.rejects(other.download('segments/s1.jsonl.gz', join(fresh, 'x')), 'another key opens nothing');
  assert.deepEqual(await mine.list('segments/'), ['segments/s1.jsonl.gz']);
});
