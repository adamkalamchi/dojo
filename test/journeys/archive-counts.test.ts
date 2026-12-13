// Journey: an archive's per-source counts are kept as records come and go, so a status answer reads them without a scan.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendRecords } from '../../src/archive/serial.ts';
import { openArchive, rebuildIndex, type Archive } from '../../src/archive/store.ts';
import { tempDir } from '../fixtures.ts';

const stats = (a: Archive) => a.stats().map(({ source, n, last_at }) => ({ source, n, last_at }));
const rec = (source: string, key: string, at: string) => ({ source, kind: 'note', key, at, body: { key } });

test('counts start from what an older archive holds, follow writes and deletes, and survive a rebuild', async () => {
  const root = tempDir();
  await appendRecords(root, [
    rec('notes', 'a', '2026-01-01'),
    rec('notes', 'b', '2026-01-03'),
    rec('mail', 'm', '2026-01-02'),
  ]);
  const old = openArchive(root);
  old.db.exec('drop trigger sources_add; drop trigger sources_drop; drop table sources'); // as stored before counts were kept
  old.close();
  const a = openArchive(root);
  assert.deepEqual(stats(a), [
    { source: 'notes', n: 2, last_at: '2026-01-03' },
    { source: 'mail', n: 1, last_at: '2026-01-02' },
  ]);
  a.close();
  await appendRecords(root, [rec('mail', 'n', '2026-01-05'), rec('mail', 'n', '2026-01-05')]);
  const b = openArchive(root);
  assert.deepEqual(stats(b)[0], { source: 'mail', n: 2, last_at: '2026-01-05' }, 'a duplicate is not counted');
  b.db.exec("delete from records where source = 'notes' and key = 'b'");
  assert.deepEqual(
    stats(b)[1],
    { source: 'notes', n: 1, last_at: '2026-01-01' },
    'a deleted latest record moves latest back',
  );
  assert.equal(await rebuildIndex(b), 4);
  assert.deepEqual(stats(b), [
    { source: 'mail', n: 2, last_at: '2026-01-05' },
    { source: 'notes', n: 2, last_at: '2026-01-03' },
  ]);
  assert.equal(b.count(), 4);
  b.close();
});
