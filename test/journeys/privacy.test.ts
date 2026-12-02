// Journey: a private name typed into the repo by accident is caught by its keyed hash, in any case or spacing, while
// the list itself reveals nothing and other words pass.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashesOf, privateRuns } from '../../src/privacy.ts';

test('a private name is caught by its keyed hash; the list reveals no names; other words pass', () => {
  const key = 'test-key',
    list = new Set(hashesOf(key, ['Avery Quinn', 'Hollowbrook', 'Al']));
  assert.ok(![...list].some((h) => /avery|quinn|hollow/i.test(h)), 'hashes only');
  assert.equal(list.size, 2, 'names under four letters are not listed: too many false matches');
  assert.equal(privateRuns(key, list, "  // Called AVERY   quinn's office").length, 1, 'any case or spacing');
  assert.equal(privateRuns(key, list, "shelves: ['Hollowbrook']").length, 1);
  assert.equal(privateRuns(key, list, 'const avery = quinnFactor;').length, 0, 'not the same words');
  assert.equal(privateRuns('other-key', list, 'Avery Quinn').length, 0, 'a different key matches nothing');
});

test('the server finds a private name already in the code it runs, by file and line, never node_modules', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { scanTree } = await import('../../src/privacy.ts');
  const { tempDir } = await import('../fixtures.ts');
  const root = tempDir('dojo-shipped-'),
    key = 'test-key',
    list = new Set(hashesOf(key, ['Avery Quinn']));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'node_modules'));
  writeFileSync(join(root, 'src', 'a.ts'), 'ok\n// ask Avery Quinn\n');
  writeFileSync(join(root, 'node_modules', 'b.js'), 'Avery Quinn');
  assert.deepEqual(scanTree(key, list, root), ['src/a.ts:2']);
});
