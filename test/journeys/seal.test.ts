// Journey: a hosted customer's offsite copy is ciphertext to whoever runs the bucket, and opens with their share alone.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { backupConfig, restoreConfig } from '../../src/archive/configs.ts';
import { pushSegments } from '../../src/archive/offsite.ts';
import { sealedOffsite, sealKey } from '../../src/archive/seal.ts';
import { openArchive } from '../../src/archive/store.ts';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { exportHome } from '../../src/commands/archive.ts';
import { makeHome, memoryOffsite } from '../fixtures.ts';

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

test('export: a customer takes everything in their sealed copy as a readable dojo home, and a rerun adds only what is new', async () => {
  const { o } = memoryOffsite();
  const mine = sealedOffsite(o, sealKey(randomBytes(32).toString('hex')), 'customers/c-test/');
  const mac = makeHome();
  await collect(mac.archive, liveSteps(mac.roots), () => {});
  const a = openArchive(mac.archive);
  await pushSegments(a, mine, () => {});
  const held = a.count();
  a.close();
  writeFileSync(join(mac.home, 'budgets.json'), '{"topics":{"max_usd":4}}'); // not the first test's: a saved version is not saved again
  await backupConfig(mine, mac.home);
  const dir = mkdtempSync(join(tmpdir(), 'dojo-export-'));
  let fetched = 0;
  const fetch = o.download;
  o.download = (k, d) => (fetched++, fetch(k, d));
  const got = await exportHome(mine, dir);
  assert.equal(fetched, got.segments + got.configs, 'each object fetched once: an opened seal needs no second look');
  assert.ok(held > 0 && got.segments > 0);
  assert.deepEqual({ records: got.records, configs: got.configs }, { records: held, configs: 1 });
  const out = openArchive(join(dir, 'archive'));
  let read = 0;
  for await (const _ of out.read()) read++;
  out.close();
  assert.equal(read, held, 'every record reads back in plain form');
  assert.deepEqual(await exportHome(mine, dir), { segments: 0, records: held, configs: 0 });
});
