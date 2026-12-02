// Journey: a memory save (a card, a preference, a topic) never waits on a long archive job. It is on disk at
// once, current in the index at once, and in the archive as soon as the job lets go.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { drainSpool } from '../../src/archive/spool.ts';
import { withArchive } from '../../src/archive/serial.ts';
import { openSql } from '../../src/index/db.ts';
import { commit } from '../../src/topics/apply.ts';
import { makeHome } from '../fixtures.ts';

test('a save during a long archive job returns, is current at once, and lands when the job ends', async () => {
  const h = makeHome();
  const sql = await openSql(h.pg);
  let release!: () => void;
  const job = withArchive(
    h.archive,
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  ); // e.g. a prune holding the lock
  const t = Date.now();
  await commit(sql, h.archive, { type: 'topic.define', slug: 'garden', name: 'Garden', at: '2026-11-19T00:00:00Z' });
  assert.ok(Date.now() - t < 5000, 'returned while the lock was held');
  assert.equal(
    (await sql.query("select count(*)::int n from topics where slug = 'garden'")).rows[0].n,
    1,
    'current in the index at once',
  );
  const archived = async () => withArchive(h.archive, async (a) => a.hasKey('dojo', 'topic.define:garden'));
  release();
  await job;
  await drainSpool(dirname(h.archive), h.archive);
  assert.ok(await archived(), 'in the archive once the job let go');
  await sql.close();
});

test('the drain takes over spools a crashed process left, and never empties a file another live process writes', async () => {
  const h = makeHome();
  const home = dirname(h.archive);
  const rec = (k: string) => JSON.stringify({ source: 'dojo', kind: 'event', key: k, at: null, body: '{}' }) + '\n';
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'spool.999999999.jsonl'), rec('crashed')); // its writer is gone
  writeFileSync(join(home, 'spool.jsonl'), rec('legacy'));
  writeFileSync(join(home, `spool.${process.ppid}.jsonl`), rec('live')); // a live process is still writing this one
  await drainSpool(home, h.archive);
  const has = (k: string) => withArchive(h.archive, async (a) => a.hasKey('dojo', k));
  assert.ok((await has('crashed')) && (await has('legacy')));
  assert.ok(
    !(await has('live')) && existsSync(join(home, `spool.${process.ppid}.jsonl`)),
    'left for its own process to drain',
  );
});
