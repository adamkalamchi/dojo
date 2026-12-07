// Journey: a source dojo has never seen is captured raw; until it can be read, the morning digest says so. One
// call teaches dojo where its words, speaker, time and thread sit, and every record becomes searchable at once.
// A description that cannot read its own sample is never kept.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendRecords } from '../../src/archive/serial.ts';
import { openArchive } from '../../src/archive/store.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { learnSources } from '../../src/index/learn.ts';
import { whatNeedsYou } from '../../src/notify/digest.ts';
import { makeHome } from '../fixtures.ts';

const quiet = () => {};
const line = (i: number) => ({
  source: 'acme-chat',
  kind: 'line',
  key: `exports/c1.jsonl:${i}`,
  at: null,
  body: JSON.stringify({
    kind: i % 3 ? 'msg' : 'tool',
    who: i % 2 ? 'me' : 'bot',
    words: `kiln note ${i}`,
    ts: `2026-11-1${i % 9}T10:00:00Z`,
    conv: 'c1',
  }),
});

test('a new source: unreadable and flagged, then learned in one call and searchable', async () => {
  const h = makeHome();
  await appendRecords(
    h.archive,
    Array.from({ length: 9 }, (_, i) => line(i + 1)),
  );
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  const turns = async () =>
    (
      await sql.query<{ role: string; text: string; session_id: string }>(
        "select role, text, session_id from turns where provider = 'acme-chat' order by id",
      )
    ).rows;
  assert.deepEqual(await turns(), [], 'its words sit under a key no generic reader knows');
  const a = openArchive(h.archive);
  assert.deepEqual((await whatNeedsYou(sql, a)).unread, [{ source: 'acme-chat', records: 9 }]);
  writeFileSync(join(h.home, 'budgets.json'), JSON.stringify({ topics: { max_usd: 1, approved_at: '2026-11-13' } }));
  const asked: string[] = [];
  const says = (spec: object) =>
    (async (_t: string, _s: unknown, o: { prompt: string }) => {
      asked.push(o.prompt);
      return { object: spec, model: 'claude-haiku-5-5', usage: { input: 900, output: 60 } };
    }) as never;
  assert.deepEqual(
    await learnSources(sql, h.archive, h.home, { log: quiet, ask: says({ text: ['nothing.here'] }) }),
    [],
    'a description that reads nothing is not kept',
  );
  assert.match(asked[0], /acme-chat[\s\S]*kiln note 1/, 'the model saw a sample');
  const good = { text: ['words'], role: 'who', at: 'ts', session: 'conv', skip: { path: 'kind', equals: ['tool'] } };
  assert.deepEqual(
    await learnSources(sql, h.archive, h.home, { log: quiet, ask: says(good) }),
    [],
    'a source that would not learn is not asked again for the same records',
  );
  await sql.query('update derive_state set v = \'{"acme-chat":{"n":4}}\' where k = \'learn_tries\''); // as if it had since doubled from 4 to 9
  assert.deepEqual(await learnSources(sql, h.archive, h.home, { log: quiet, ask: says(good) }), ['acme-chat']);
  assert.deepEqual(await learnSources(sql, h.archive, h.home, { log: quiet, ask: says(good) }), [], 'learned once');
  await deriveInto(sql, h.archive, false, quiet);
  const t = await turns();
  assert.equal(t.length, 6, 'tool lines skipped');
  assert.deepEqual(t[0], { role: 'user', text: 'kiln note 1', session_id: 'acme-chat:c1' });
  assert.deepEqual((await whatNeedsYou(sql, a)).unread, []);
  await deriveInto(sql, h.archive, true, quiet);
  assert.equal((await turns()).length, 6, 'the description survives a rebuild');
  // A source the generic reader already indexed: its description replaces that reading, skipped lines and all.
  const beta = (i: number) => ({
    ...line(i),
    source: 'beta-log',
    body: JSON.stringify({ ...JSON.parse(line(i).body), text: `generic ${i}` }),
  });
  await appendRecords(
    h.archive,
    Array.from({ length: 9 }, (_, i) => beta(i + 1)),
  );
  await deriveInto(sql, h.archive, false, quiet);
  const betaTurns = async () =>
    (
      await sql.query<{ role: string; text: string; session_id: string }>(
        "select role, text, session_id from turns where provider = 'beta-log' order by id",
      )
    ).rows;
  assert.equal((await betaTurns()).length, 9, 'read the generic way the day it arrives');
  assert.deepEqual(await learnSources(sql, h.archive, h.home, { log: quiet, ask: says(good) }), ['beta-log']);
  await deriveInto(sql, h.archive, false, quiet);
  const b = await betaTurns();
  assert.deepEqual(
    [b.length, b[0], (await sql.query("select count(*)::int n from sessions where provider = 'beta-log'")).rows[0].n],
    [6, { role: 'user', text: 'kiln note 1', session_id: 'beta-log:c1' }, 1],
  );
  a.close();
  await sql.close();
});
