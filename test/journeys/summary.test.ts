// Journey: a topic summary stays stable and loses nothing. By day only a finished conversation updates
// it; by day any finished material (email and records too) moves a summary within minutes; corrections wait for the night. Each update reads exactly what the summary has
// not read: never the same thread twice, never a thread still in progress, never skipping one that
// arrived late, was resumed, overflowed a run, or hit a failure. Synthetic data; scripted model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cite } from '../../src/memory/cite.ts';
import { newFact } from '../../src/topics/events.ts';
import { labels, summaryWorld } from '../summary-world.ts';

const said = (text: string) => [{ text }, { role: 'assistant' as const, text: `Noted: ${text}` }];

test('nothing new means no model call, by day or by night', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 60, said('Falcon ships in March.'));
  assert.ok((await w.night()).topic('falcon'), 'the first summary is written');
  assert.equal((await w.night()).calls.length, 0, 'second night: nothing to read');
  assert.equal((await w.day()).calls.length, 0, 'day: nothing to read');
  await w.close();
});

test('a conversation still in progress waits until it has been quiet 30 minutes', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 60, said('Falcon ships in March.'));
  await w.night();
  await w.thread('live', 'falcon', 29, said('Still debating price.'));
  assert.equal((await w.day()).topic('falcon'), null, '29 minutes quiet: not yet');
  await w.sql.query("update sessions set last_at = now() - interval '31 minutes' where id = 'live'");
  assert.match((await w.day()).topic('falcon')?.evidence ?? '', /Still debating price/, '31 minutes quiet: read');
  await w.close();
});

test('by day an email moves the summary within minutes, and is read once', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  await w.night();
  await w.record('mail', 'falcon', 45, 'Invoice: 40 Falcon seats.');
  assert.match(
    (await w.day()).topic('falcon')?.evidence ?? '',
    /Invoice: 40 Falcon seats/,
    'new data, new intelligence',
  );
  assert.equal((await w.night()).topic('falcon'), null, 'read once');
  await w.close();
});

test('a finished conversation by day carries the email that arrived with it', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  await w.night();
  await w.record('mail', 'falcon', 50, 'Invoice: 40 Falcon seats.');
  await w.thread('t2', 'falcon', 40, said('Decided: price is $40 a seat.'));
  const e = (await w.day()).topic('falcon')?.evidence ?? '';
  assert.match(e, /\$40 a seat/);
  assert.match(e, /Invoice/, 'the update reads everything new, not only the trigger');
  assert.equal((await w.night()).topic('falcon'), null, 'nothing left for the night');
  await w.close();
});

test('material that arrives late with an older date is still read', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 300, said('Falcon ships in March.'));
  await w.night();
  await w.thread('t2', 'falcon', 60, said('Hired a designer.'));
  await w.day();
  // Synced now, but dated before t2 was read: a date watermark would skip it.
  await w.record('late', 'falcon', 200, 'Contract signed with the designer.');
  assert.match((await w.night()).topic('falcon')?.evidence ?? '', /Contract signed/);
  await w.close();
});

test('history from before the first summary stays in search and is not re-read', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 60, said('Falcon ships in March.'));
  await w.night();
  await w.record('ancient', 'falcon', 60 * 24 * 400, 'An old note about Falcon.');
  assert.equal((await w.night()).topic('falcon'), null);
  await w.close();
});

test('a resumed conversation is read again, including what was added', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  await w.night();
  await w.thread('t1', 'falcon', 40, said('Change of plan: Falcon ships in May.'));
  const e = (await w.day()).topic('falcon')?.evidence ?? '';
  assert.match(e, /ships in May/);
  assert.equal(labels((await w.calls.findLast((c) => c.kind === 'topic'))!).length, 1, 'one thread, shown once');
  await w.close();
});

test('a conversation with no readable text never blocks the queue', async () => {
  const w = await summaryWorld(['falcon', 'heron']);
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  await w.thread('h1', 'heron', 120, said('Heron is paused.'));
  await w.night();
  await w.thread('tools', 'falcon', 40, [{ role: 'tool', text: 'ls -la' }]);
  await w.thread('h2', 'heron', 40, said('Heron restarts in June.'));
  for (let i = 0; i < 10; i++) if (!(await w.day(1)).calls.length) break;
  assert.ok(
    w.calls.some((c) => c.name === 'Heron' && /restarts in June/.test(c.evidence)),
    'the other topic is reached',
  );
  assert.equal((await w.day()).calls.length, 0, 'the empty one is not stale');
  await w.close();
});

test('more material than one rewrite holds is read over several, none lost or repeated', async () => {
  const w = await summaryWorld();
  await w.thread('t0', 'falcon', 600, said('Falcon begins.'));
  await w.night();
  const ids = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
  for (const [k, id] of ids.entries()) await w.thread(id, 'falcon', 300 - k * 10, said(`${id} ${'x'.repeat(11_000)}`));
  const read: string[] = [];
  for (let i = 0; i < 6; i++) {
    const c = (await w.night()).topic('falcon');
    if (!c) break;
    read.push(...labels(c));
  }
  assert.deepEqual(read.sort(), ids.map(cite).sort(), 'every thread exactly once');
  await w.close();
});

test('a failed or empty model reply records nothing, so the same material is retried', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  await w.night();
  await w.thread('t2', 'falcon', 40, said('Decided: price is $40.'));
  const before = await w.memory('falcon');
  w.script(async () => {
    throw new Error('model down');
  });
  await w.day();
  w.script(async () => null);
  await w.day();
  assert.equal((await w.memory('falcon'))?.text, before?.text, 'unchanged after failures');
  w.script(async (i) => ({
    memory: `ok [${labels(i)[0]}]`,
    model: 'claude-haiku-5-5',
    usage: { input: 1, output: 1 },
  }));
  assert.match((await w.day()).topic('falcon')?.evidence ?? '', /price is \$40/, 'retried');
  await w.close();
});

test('with no budget nothing runs, and nothing is marked read', async () => {
  const w = await summaryWorld(['falcon'], 0);
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  assert.equal((await w.night()).calls.length, 0);
  assert.equal((await w.day()).calls.length, 0);
  w.setBudget(5);
  assert.match((await w.night()).topic('falcon')?.evidence ?? '', /ships in March/, 'read once the budget allows');
  await w.close();
});

test('a correction waits for the night', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  await w.night();
  await w.events([newFact('falcon', 'Falcon is a B2B product.')]);
  assert.equal((await w.day()).topic('falcon'), null);
  assert.match((await w.night()).topic('falcon')?.extra ?? '', /B2B product/);
  await w.close();
});

test('the daytime cap spreads work across ticks without dropping any', async () => {
  const w = await summaryWorld(['falcon', 'heron', 'osprey']);
  for (const t of ['falcon', 'heron', 'osprey']) await w.thread(`${t}-0`, t, 120, said(`${t} begins.`));
  await w.night();
  for (const t of ['falcon', 'heron', 'osprey']) await w.thread(`${t}-1`, t, 40, said(`${t} decided.`));
  const done = new Set<string>();
  for (let i = 0; i < 10; i++) {
    const tick = await w.day(1);
    assert.ok(tick.calls.length <= 1, 'at most the cap per tick');
    if (!tick.calls.length) break;
    for (const c of tick.calls) if (c.kind === 'topic') done.add(c.name);
  }
  assert.deepEqual([...done].sort(), ['Falcon', 'Heron', 'Osprey']);
  await w.close();
});

test('citations: invented labels are dropped, carried-forward ones still resolve', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  await w.night();
  await w.thread('t2', 'falcon', 40, said('Price is $40.'));
  w.script(async (i) => ({
    memory: `Ships in March [${cite('t1')}]. Price $40 [${labels(i)[0]}]. Rumor [abcdef].`,
    model: 'claude-haiku-5-5',
    usage: { input: 1, output: 1 },
  }));
  await w.day();
  const src = (await w.memory('falcon'))!.sources.filter((s) => !/^(standing|base|upto):/.test(s));
  assert.deepEqual(src.sort(), ['t1', 't2']);
  await w.close();
});

test('a merged topic brings its conversations into the summary it joined', async () => {
  const w = await summaryWorld(['falcon', 'ledger']);
  await w.thread('f1', 'falcon', 300, said('Falcon begins.'));
  await w.thread('l1', 'ledger', 300, said('Ledger begins.'));
  await w.night();
  await w.thread('l2', 'ledger', 200, said('Ledger pricing settled.'));
  await w.events([{ type: 'topic.retire', slug: 'ledger', into: 'falcon', at: new Date().toISOString() }]);
  assert.match((await w.night()).topic('falcon')?.evidence ?? '', /Ledger pricing settled/);
  await w.close();
});

test('a rebuild restores what each summary has read: no repeat spend', async () => {
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  await w.night();
  const read = async () =>
    (await w.sql.query('select subject, session_id, upto from memory_covered order by 1, 2')).rows;
  const before = await read();
  assert.ok(before.some((r) => r.subject === 'topic:falcon' && r.session_id === 't1'));
  await w.rebuild();
  assert.deepEqual(await read(), before);
  await w.close();
});

test('the quote lists exactly what the next update would write, sized by its input, with no model call', async () => {
  const { pendingWrites } = await import('../../src/memory/engine.ts');
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  const before = w.calls.length;
  const p = await pendingWrites(w.sql);
  const falcon = p.find((x) => x.id === 'topic:falcon');
  assert.ok(falcon && falcon.chars > 2_000 && falcon.model, 'the topic, with its model and input size');
  assert.equal(w.calls.length, before, 'no model call');
  await w.night();
  assert.equal(
    (await pendingWrites(w.sql)).find((x) => x.id === 'topic:falcon'),
    undefined,
    'nothing new after the update',
  );
  assert.ok(
    (await pendingWrites(w.sql, true)).some((x) => x.id === 'topic:falcon'),
    'a from-scratch rewrite prices it anyway',
  );
  await w.close();
});

test('a from-scratch rewrite ignores the old text, reads the threads, and archives in batches', async () => {
  const { rewriteAll } = await import('../../src/memory/rewrite.ts');
  const w = await summaryWorld();
  await w.thread('t1', 'falcon', 120, said('Falcon ships in March.'));
  await w.night();
  await w.sql.query("update memories set text = 'Old snippet summary.' where subject = 'topic:falcon'");
  const { readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const segs = () => readdirSync(join(w.h.archive, 'segments'), { recursive: true }).length;
  const before = segs();
  const model = {
    write: async (i: import('../../src/memory/model.ts').MemoryInput) => {
      w.calls.push(i);
      return { memory: `fresh [${labels(i)[0]}]`, model: 'claude-haiku-5-5', usage: { input: 1, output: 1 } };
    },
  };
  const from = w.calls.length;
  const r = await rewriteAll({ sql: w.sql, archive: w.h.archive, home: w.h.home }, model, {
    log: () => {},
    concurrency: 4,
  });
  const falcon = w.calls.slice(from).find((c) => c.kind === 'topic');
  assert.equal(falcon?.previous, null, 'no old text carried in');
  assert.match(falcon?.evidence ?? '', /ships in March/, 'built from the threads');
  assert.match((await w.memory('falcon'))!.text, /^fresh/);
  assert.ok(r.written >= 2 && r.failed === 0);
  assert.ok(segs() - before <= 2, 'one archive batch, not a segment per summary');
  await w.close();
});
