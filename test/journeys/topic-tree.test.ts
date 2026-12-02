// Journey: the owner reshapes the topic tree. A merged topic's conversations move to the one it joined;
// a dissolved topic's conversations are filed again against the new tree; chats sent back to be re-filed
// are decided again; and a full rebuild lands every conversation in the same place.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { recordEvents } from '../../src/topics/events.ts';
import { makeHome } from '../fixtures.ts';

const quiet = () => {};

test('retire merges or dissolves a topic, refile sends chats back, and a rebuild agrees', async () => {
  const { listTopics, resumeTopic } = await import('../../src/topics/query.ts');
  const h = makeHome();
  const t0 = '2026-01-01T00:00:00Z';
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'work', name: 'Work', at: t0 },
    {
      type: 'topic.define',
      slug: 'falcon',
      name: 'Falcon',
      parent: 'work',
      description: 'the current venture',
      at: t0,
    },
    { type: 'topic.define', slug: 'ledger', name: 'Ledger', parent: 'work', at: t0 },
    { type: 'topic.define', slug: 'knowledge', name: 'Knowledge', at: t0 },
    { type: 'session.file', session: 'a', topic: 'ledger', how: 'import', at: t0 },
    { type: 'session.file', session: 'b', topic: 'knowledge', how: 'import', at: t0 },
    { type: 'session.file', session: 'c', topic: 'falcon', how: 'import', at: t0 },
    { type: 'topic.infer', session: 'b', model: 'm', topic: 'knowledge', confident: true, at: t0 },
  ]);
  const t1 = '2026-02-01T00:00:00Z';
  await recordEvents(h.archive, [
    { type: 'topic.retire', slug: 'ledger', into: 'falcon', at: t1 },
    { type: 'topic.retire', slug: 'knowledge', into: null, at: t1 },
    { type: 'topic.refile', sessions: ['c'], at: t1 },
  ]);
  const sql = await openSql(h.pg);
  const check = async (when: string) => {
    const f = Object.fromEntries(
      (await sql.query<{ session_id: string; topic: string }>('select session_id, topic from filing')).rows.map((r) => [
        r.session_id,
        r.topic,
      ]),
    );
    assert.deepEqual(f, { a: 'falcon' }, `${when}: merged moves, dissolved and refiled are unfiled`);
    const decided = (await sql.query<{ session_id: string }>('select session_id from inferred')).rows;
    assert.deepEqual(decided, [], `${when}: their old decisions are cleared so the model decides again`);
    assert.deepEqual(
      (await listTopics(sql)).map((t) => t.slug).sort(),
      ['falcon', 'work'],
      `${when}: retired topics are gone from the list`,
    );
    assert.equal(
      (await resumeTopic(sql, 'ledger')).topic?.slug,
      'falcon',
      `${when}: a merged topic resumes as the one it joined`,
    );
  };
  await deriveInto(sql, h.archive, false, quiet);
  await check('live');
  await deriveInto(sql, h.archive, true, quiet);
  await check('rebuild');
  // A later decision for a refiled chat counts; a define after a retire brings the topic back.
  await recordEvents(h.archive, [
    { type: 'topic.infer', session: 'c', model: 'm', topic: 'falcon', confident: true, at: '2026-03-01T00:00:00Z' },
    { type: 'topic.define', slug: 'knowledge', name: 'Knowledge', at: '2026-03-01T00:00:00Z' },
  ]);
  await deriveInto(sql, h.archive, false, quiet);
  assert.equal(
    (await sql.query<{ topic: string }>("select topic from filing where session_id = 'c'")).rows[0]?.topic,
    'falcon',
  );
  assert.ok((await listTopics(sql)).some((t) => t.slug === 'knowledge'));
  await sql.close();
});
