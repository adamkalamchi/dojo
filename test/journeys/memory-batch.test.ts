// Journey: nightly summaries go out as one batch at half price and are filed when it ends, exactly like a direct
// write: cited, recorded as spend, nothing re-sent while a batch is out, and a summary written by day meanwhile stands.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import type { Batches } from '../../src/memory/batch.ts';
import { newFact, recordEvents } from '../../src/topics/events.ts';
import { makeHome } from '../fixtures.ts';

const quiet = () => {};

test('nightly summaries: one batch out, filed when it ends, a newer daytime summary stands', async () => {
  const { submitBatch, collectBatch } = await import('../../src/memory/batch.ts');
  const { getMemory } = await import('../../src/memory/engine.ts');
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'falcon', name: 'Falcon', paths: ['/work/demo%'] },
    newFact('falcon', 'Launch code is amber-seven.'),
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  writeFileSync(join(h.home, 'budgets.json'), JSON.stringify({ dream: { max_usd: 1, approved_at: '2026-11-21' } }));
  let sent: { custom_id: string; params: { messages: { content: string }[] } }[] = [],
    status = 'in_progress';
  const b = {
    create: async (x: { requests: typeof sent }) => {
      sent = x.requests;
      return { id: 'batch_1' };
    },
    retrieve: async () => ({ processing_status: status }),
    results: async () =>
      (async function* () {
        for (const r of sent) {
          const label = /\n\[([0-9a-f]{6})\] /.exec(r.params.messages[0].content)?.[1] ?? 'none'; // a source line, not the instructions' example
          yield {
            custom_id: r.custom_id,
            result: {
              type: 'succeeded',
              message: {
                usage: { input_tokens: 1000, output_tokens: 50 },
                content: [{ type: 'text', text: JSON.stringify({ memory: `Batched summary [${label}].` }) }],
              },
            },
          };
        }
      })(),
  } as unknown as Batches;
  const n = await submitBatch({ sql, archive: h.archive, home: h.home }, b);
  assert.ok(n >= 2, 'the topic and the owner, in one batch');
  assert.ok(
    sent.every((r) => /^[a-zA-Z0-9_-]{1,64}$/.test(r.custom_id)),
    'custom ids the API accepts',
  );
  assert.equal(
    await submitBatch({ sql, archive: h.archive, home: h.home }, b),
    0,
    'nothing re-sent while a batch is out',
  );
  assert.equal(await collectBatch({ sql, archive: h.archive, home: h.home }, b), 0, 'still running: nothing filed');
  await sql.query(`insert into memories (subject, text, at, sources) values ('me', 'Written by day.', now() + interval '1 minute', '{}')
    on conflict (subject) do update set text = excluded.text, at = excluded.at`);
  status = 'ended';
  assert.equal(
    await collectBatch({ sql, archive: h.archive, home: h.home }, b),
    n - 1,
    'every summary filed but the one written by day',
  );
  assert.match((await getMemory(sql, 'topic:falcon'))!.text, /^Batched summary \[[0-9a-f]{6}\]\.$/);
  assert.ok(
    (await getMemory(sql, 'topic:falcon'))!.sources.some((s) => !/^(base|standing):/.test(s)),
    'its citation resolves to a session',
  );
  assert.equal((await getMemory(sql, 'me'))!.text, 'Written by day.', 'the newer daytime summary stands');
  assert.match(
    readFileSync(join(h.home, 'spend.jsonl'), 'utf8'),
    /"kind":"batch"/,
    'spend recorded at the batch price',
  );
  assert.equal(await collectBatch({ sql, archive: h.archive, home: h.home }, b), 0, 'a batch is filed once');
  await sql.close();
});

test('value-based writers: the closest people get Opus, the next Sonnet, everyone else Haiku', async () => {
  const { facetOf } = await import('../../src/memory/facets.ts');
  const sql = null as never; // built-in kinds need no lookup
  const base = { id: 'person:x:about', kind: 'person', key: 'person:x', name: 'Rowan Ashby', facet: 'about' };
  assert.deepEqual(
    [await facetOf(sql, { ...base, tier: 0 }), await facetOf(sql, { ...base, tier: 1 }), await facetOf(sql, base)].map(
      (f) => `${f.model} ${f.effort}`,
    ),
    ['claude-opus-5-5 medium', 'claude-sonnet-5-5 medium', 'claude-haiku-5-5 high'],
  );
  assert.equal((await facetOf(sql, { ...base, tier: 0 })).words, 200, 'only the writer changes, not what is asked');
});

test('Haiku decides how much new material changes a summary; budgets can be paced per day', async () => {
  const { triage } = await import('../../src/memory/model.ts');
  const { requireBudget, room, recordSpend } = await import('../../src/llm/budget.ts');
  const h = makeHome();
  writeFileSync(
    join(h.home, 'budgets.json'),
    JSON.stringify({ dream: { max_usd: 100, approved_at: 'x', period: 'month', per_day: 3 } }),
  );
  const facet: import('../../src/memory/facets.ts').Facet = {
    words: 200,
    model: 'claude-opus-5-5',
    effort: 'medium',
    ask: 'x',
    rels: ['in'],
    limit: 1,
  };
  const input = {
    kind: 'person',
    facet,
    name: 'Rowan Ashby',
    evidence: 'A repeat invite.',
    previous: 'Rowan runs the kiln co-op.',
    asOf: null,
  };
  const done = { prev: ['standing:t'], base: '', tag: 'standing:t', items: [] };
  const says = (change: 'none' | 'material') =>
    (async () => ({ object: { change }, model: 'claude-haiku-5-5', usage: { input: 900, output: 5 } })) as never;
  assert.equal(await triage(h.home, input, done, says('none')), 'none');
  assert.equal(await triage(h.home, input, done, says('material')), 'material');
  assert.equal(await triage(h.home, input, done, (async () => null) as never), null, 'a failed check pays for nothing');
  assert.equal(
    await triage(h.home, { ...input, previous: null }, done, says('none')),
    'material',
    'a first summary is always written',
  );
  assert.equal(
    await triage(h.home, { ...input, facet: { ...facet, model: 'claude-haiku-5-5' } }, done, says('none')),
    'none',
    'Haiku tier: checked too, so new material that changes nothing rewrites nothing',
  );
  assert.equal(
    await triage(h.home, input, { ...done, tag: 'standing:new' }, says('none')),
    'material',
    'a new correction always rewrites',
  );
  assert.ok(
    room(h.home, 'dream') > 2.99 && room(h.home, 'dream') < 3,
    "today's room is the daily pace minus what the checks spent",
  );
  recordSpend(h.home, 'dream', 2.99);
  assert.throws(() => requireBudget(h.home, 'dream', 0.05), /today's \$3/, 'the rest waits for tomorrow');
});

test('rewrite cadence: topics and the owner nightly, valued people weekly, the rest monthly', async () => {
  const { cadenceDays } = await import('../../src/memory/batch.ts');
  const s = (kind: string, tier?: 0 | 1) => ({
    id: 'x',
    kind,
    key: 'x',
    name: 'x',
    facet: 'about',
    ...(tier === undefined ? {} : { tier }),
  });
  assert.deepEqual(
    [s('owner'), s('topic'), s('person', 0), s('company', 1), s('person'), s('place'), s('idea')].map(cadenceDays),
    [0, 0, 7, 7, 30, 30, 30],
  );
});
