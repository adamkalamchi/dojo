// Journey: configuration lives apart from data and comes back on a fresh machine.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { backupConfig, restoreConfig } from '../../src/archive/configs.ts';
import { memoryOffsite } from '../fixtures.ts';

test('configuration is saved once per change and restored to a fresh machine, never replacing what it has', async () => {
  const { o, objects } = memoryOffsite();
  const old = mkdtempSync(join(tmpdir(), 'dojo-old-'));
  writeFileSync(join(old, 'budgets.json'), '{"topics":{"max_usd":1}}');
  writeFileSync(join(old, 'spend.jsonl'), '{}\n'); // data, not configuration
  assert.equal(await backupConfig(o, old), 1);
  assert.equal(await backupConfig(o, old), 0, 'unchanged: nothing saved again');
  writeFileSync(join(old, 'budgets.json'), '{"topics":{"max_usd":2}}');
  assert.equal(await backupConfig(o, old), 1);
  assert.equal(objects.size, 2, 'every version kept');
  const fresh = mkdtempSync(join(tmpdir(), 'dojo-new-'));
  writeFileSync(join(fresh, 'config.json'), '{"url":"mine"}');
  assert.deepEqual(await restoreConfig(o, fresh), ['budgets.json']);
  assert.equal(readFileSync(join(fresh, 'budgets.json'), 'utf8'), '{"topics":{"max_usd":2}}', 'the newest version');
  assert.equal(readFileSync(join(fresh, 'config.json'), 'utf8'), '{"url":"mine"}');
  assert.ok(!existsSync(join(fresh, 'spend.jsonl')));
});

test("a hosted customer's sealed copy keeps their secrets too, so a rebuilt server needs no reconnecting", async () => {
  const { o } = memoryOffsite();
  const old = mkdtempSync(join(tmpdir(), 'dojo-old-'));
  writeFileSync(join(old, 'secrets.json'), '{"Google OAuth refresh token (ann@example.com)":"r"}');
  process.env.DOJO_S3_PREFIX = 'customers/c-test/';
  try {
    assert.equal(await backupConfig(o, old), 1);
    const fresh = mkdtempSync(join(tmpdir(), 'dojo-new-'));
    assert.deepEqual(await restoreConfig(o, fresh), ['secrets.json']);
  } finally {
    delete process.env.DOJO_S3_PREFIX;
  }
});
