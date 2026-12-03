// Journey: a kept file the owner takes back leaves the archive for good with its reading, its turns and its
// app rows; every other record stays byte for byte, and no machine pulls the old segment back from S3.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pullSegments, type Offsite } from '../../src/archive/offsite.ts';
import { byKeys, pruneSegment } from '../../src/archive/prune.ts';
import { appendRecords, withArchive } from '../../src/archive/serial.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { forgetPruned } from '../../src/index/forget.ts';
import { makeHome } from '../fixtures.ts';
import { apps } from '../../src/apps.ts';
import { parse } from '../../src/index/types.ts';

// An app that keeps one row per reading of a kept file, as a kiln log app would.
apps.push({
  name: 'kilnlog',
  reads: { files: 0 },
  read: (r, d) => {
    const x = r.kind === 'read' ? (parse(r.body) as { file: string }) : null;
    if (!x) return d;
    const row = { type: 'app.data' as const, app: 'kilnlog', dataset: 'firings', key: x.file, data: { file: x.file } };
    return { ...d, events: [{ ...row, cites: [`files:${r.hash}`], reason: 'read', at: r.captured_at }] };
  },
});

const kept = (id: string) => ({
  source: 'files',
  kind: 'file',
  key: `drive:${id}`,
  at: '2026-10-01',
  body: JSON.stringify({ name: `${id}.txt`, mime: 'text/plain', topic: 'studio', bytes: 'aGk=' }),
});
const reading = (id: string) => ({
  source: 'files',
  kind: 'read',
  key: `read:${id}`,
  at: '2026-10-01',
  body: JSON.stringify({
    file: `drive:${id}`,
    name: `${id}.txt`,
    topic: 'studio',
    model: 'm',
    pages: [{ page: 1, text: 'Cone 6 peak 1222 C' }],
    values: [{ name: 'Peak', value: '1222 C', page: 1 }],
  }),
});

test('pruning a kept file takes out it, its reading and what the index made of them, and nothing else', async () => {
  const h = makeHome();
  await appendRecords(h.archive, [kept('letter'), reading('letter'), kept('firing'), reading('firing')]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  const count = async (q: string) => (await sql.query(q)).rows.length;
  assert.equal(await count("select 1 from app_data where data->>'file' = 'drive:letter'"), 1);
  const [seg] = await withArchive(h.archive, async (a) => a.segments());

  const p = await withArchive(h.archive, (a) => pruneSegment(a, seg, byKeys('files', new Set(['drive:letter']))));
  assert.deepEqual([p?.dropped, p?.kept], [2, 2], 'the file and its reading go; the other file and reading stay');
  assert.deepEqual(await forgetPruned(sql, 'files', ['drive:letter']), { turns: 2, appRows: 1 });
  assert.equal(await count("select 1 from turns where id like '%letter%' or session_id like '%letter%'"), 0);
  assert.ok((await count("select 1 from turns where id like '%firing%'")) > 0, 'the other file is untouched');
  await sql.query(`insert into sessions (id, provider) values ('granola:n1', 'granola')`);
  await sql.query(
    `insert into turns (id, session_id, provider, role, text, text_hash) values ('g1', 'granola:n1', 'granola', 'doc', 'hi', 'g1')`,
  );
  await forgetPruned(sql, 'granola', ['n1']);
  assert.equal(
    await count("select 1 from sessions where id = 'granola:n1'"),
    0,
    "a pruned meeting's own session goes too",
  );
  const keys = await withArchive(h.archive, async (a) =>
    (a.db.prepare('select key from records').all() as { key: string }[]).map((r) => r.key),
  );
  assert.deepEqual(keys.sort(), ['drive:firing', 'read:firing']);

  assert.equal(
    await withArchive(h.archive, (a) => pruneSegment(a, p!.to!, byKeys('files', new Set(['drive:letter'])))),
    null,
    'a rerun does nothing',
  );
  const offsite = {
    list: async () => [`segments/${seg}`],
    download: async () => assert.fail('pulled a pruned segment'),
  } as unknown as Offsite;
  assert.equal(await withArchive(h.archive, (a) => pullSegments(a, offsite, () => {})), 0, 'never pulled back');
  await sql.close();
});
