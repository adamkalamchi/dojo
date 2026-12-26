// Journey: every conversation keeps a stable anchor. The first real message seeds the goal, the owner's
// "goal: …" replaces it, a pivot is restated by the agent, and the goal rides every turn, survives
// compaction, and reaches subagents, with the topic's summary. Memory cards appear once, for what a message names.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { onPrompt, onSessionStart, onSubagentStart } from '../../src/hooks/handlers.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { setGoal } from '../../src/threads/hooks.ts';
import { recordEvents } from '../../src/topics/events.ts';
import { applyEvents } from '../../src/topics/apply.ts';
import { makeHome } from '../fixtures.ts';

const quiet = () => {};
const S = 'thread-session-1';

async function setup() {
  const h = makeHome();
  const sql = await openSql(h.pg);
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'work', name: 'Work' },
    { type: 'memory.write', subject: 'style:profile', text: 'Answer first.', at: '2026-01-01T00:00:00Z', sources: [] },
  ]);
  await deriveInto(sql, h.archive, false, quiet);
  await sql.query(`insert into people (id, name) values ('p1', 'Rowan Vale')`);
  await sql.query(`insert into memories values ('person:p1', 'Rowan runs product at Heron [1].', now(), '{}')`);
  await sql.query(
    `insert into memories values ('topic:work', 'Work: the kiln firing lands Monday [a1b2c3].', now(), '{}')`,
  );
  return { sql, c: { sql, archive: h.archive, home: h.home } };
}

test('the goal is seeded, replaced by the owner, restated on a pivot, and rides every turn', async () => {
  const { sql, c } = await setup();
  const first = await onPrompt(c, { session_id: S, prompt: 'Help me plan the falcon kiln firing for spring' });
  assert.match(
    first,
    /Provisional thread goal \(the user's first message, not yet confirmed\): Help me plan the falcon kiln firing/,
  );
  assert.match(first, /Once the goal is clear \(usually after a turn or two\)[\s\S]*set_goal with change "refine"/);
  assert.match(
    await onPrompt(c, { session_id: S, prompt: 'ok next step?' }),
    /Help me plan the falcon kiln firing/,
    'a short follow-up keeps the goal',
  );
  await setGoal(c, S, { goal: 'Plan the falcon kiln firing, step by step', by: 'agent', change: 'refine' });
  assert.match(
    await onPrompt(c, { session_id: S, prompt: 'go on' }),
    /Thread goal \(stated by the agent\): Plan the falcon kiln firing[\s\S]*"Goal refined: …"[\s\S]*"New goal: …"/,
  );
  assert.match(
    await onPrompt(c, { session_id: S, prompt: 'goal: glaze the spring mugs' }),
    /Thread goal \(set by the user\): glaze the spring mugs/,
  );
  await setGoal(c, S, { goal: 'Price the falcon class for summer', by: 'agent', change: 'new' });
  assert.match(await onPrompt(c, { session_id: S, prompt: 'go on' }), /stated by the agent\): Price the falcon class/);
  assert.doesNotMatch(
    await onPrompt(c, { session_id: S, prompt: '<task-notification>done</task-notification>' }),
    /Thread goal/,
    'harness messages are not the owner',
  );
  const chapters = (
    await sql.query<{ text: string }>("select text from statements where node = $1 and facet = 'goal' order by at", [
      `thread:${S}`,
    ])
  ).rows.map((r) => r.text.split(':')[0]);
  assert.deepEqual(
    chapters,
    ['goal', 'refined', 'goal', 'goal'],
    'a refinement sharpens the chapter; a new goal opens the next',
  );
  await sql.close();
});

test('a card appears once, for a node the message names', async () => {
  const { sql, c } = await setup();
  const a = await onPrompt(c, { session_id: S, prompt: 'What did Rowan Vale say about pricing?' });
  assert.match(a, /Memory cards[\s\S]*Rowan Vale: Rowan runs product at Heron\./);
  assert.doesNotMatch(a, /\[1\]/);
  assert.doesNotMatch(
    await onPrompt(c, { session_id: S, prompt: 'And Rowan Vale on hiring?' }),
    /Memory cards/,
    'already shown in this thread',
  );
  assert.doesNotMatch(
    await onPrompt(c, { session_id: 'other', prompt: 'rowanvale' }),
    /Memory cards/,
    'whole words only',
  );
  await sql.close();
});

test('the goal and the topic summary survive compaction and reach subagents; no model call', async () => {
  const { sql, c } = await setup();
  const start = await onSessionStart(c, { session_id: S });
  assert.doesNotMatch(start, /Topic memory/, 'a new thread has no topic until its first message');
  await applyEvents(sql, [{ type: 'session.file', session: S, topic: 'work', how: 'explicit' }]); // filed deliberately
  const first = await onPrompt(c, { session_id: S, prompt: 'goal: glaze the spring mugs' });
  assert.match(
    first,
    /Topic memory, Work[^\n]*\nWork: the kiln firing lands Monday\./,
    'the summary arrives with the first message, without citation labels',
  );
  assert.doesNotMatch(
    await onPrompt(c, { session_id: S, prompt: 'and the next step for the glaze?' }),
    /Topic memory/,
    'once per thread',
  );
  const after = await onSessionStart(c, { session_id: S, source: 'compact' });
  assert.match(
    after,
    /just compacted\. Trust the goal below[\s\S]*glaze the spring mugs[\s\S]*Topic memory, Work/,
    'after compaction: the goal and the summary again',
  );
  assert.doesNotMatch(after, /Where this thread stands/);
  assert.match(
    await onSubagentStart(c, { session_id: S }),
    /Answer first\.[\s\S]*Thread goal \(set by the user\): glaze the spring mugs[\s\S]*Topic memory, Work/,
  );
  await sql.query("delete from thread_seen where session_id = $1 and node like 'topic:%'", [S]);
  await onSubagentStart(c, { session_id: S });
  const next = await onPrompt(c, { session_id: S, prompt: 'and the rims of the mugs?' });
  assert.match(next, /Topic memory, Work/, "a subagent's reading is not the thread's");
  await sql.close();
});

test("the owner's turn never waits on the archive lock, and its writes still reach the archive", async () => {
  const { sql, c } = await setup();
  const { withArchive } = await import('../../src/archive/serial.ts');
  const { drainSpool } = await import('../../src/archive/spool.ts');
  const { openArchive } = await import('../../src/archive/store.ts');
  let release!: () => void;
  const held = withArchive(
    c.archive,
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  ); // a long background write
  const t = Date.now();
  const ctx = await onPrompt(c, { session_id: 'busy-session', prompt: 'work: Plan the glaze steps for the kiln' });
  assert.ok(Date.now() - t < 2000, 'the turn returned while the lock was held');
  assert.match(ctx, /Provisional thread goal/);
  release();
  await held;
  await drainSpool(c.home, c.archive);
  const a = openArchive(c.archive);
  const keys = (a.db.prepare("select key from records where source = 'dojo'").all() as { key: string }[]).map(
    (r) => r.key,
  );
  a.close();
  assert.ok(
    keys.some((k) => k.startsWith('thread.goal:busy-session')) &&
      keys.some((k) => k.startsWith('session.file:busy-session')),
    'nothing lost',
  );
  await sql.close();
});

test('a torn spool line is kept raw in the archive and never blocks the rest', async () => {
  const { sql, c } = await setup();
  const { appendFileSync } = await import('node:fs');
  const { spool, drainSpool } = await import('../../src/archive/spool.ts');
  const { openArchive } = await import('../../src/archive/store.ts');
  appendFileSync(join(c.home, 'spool.jsonl'), '{"source":"dojo","kind":"event","key":"torn:1","bo'); // a crash mid-write
  appendFileSync(join(c.home, 'spool.jsonl'), '\n');
  spool(c.home, [{ source: 'dojo', kind: 'event', key: 'after:1', at: null, body: '{}' }]);
  await drainSpool(c.home, c.archive);
  const a = openArchive(c.archive);
  const got = (
    a.db.prepare("select source, key from records where key like 'after:%' or source = 'spool-torn'").all() as {
      source: string;
    }[]
  )
    .map((r) => r.source)
    .sort();
  a.close();
  assert.deepEqual(got, ['dojo', 'spool-torn']);
  await sql.close();
});
