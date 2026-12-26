// Journeys: resume any topic cold; a decision made today (filing, a fact) survives a full rebuild.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { onPrompt } from '../../src/hooks/handlers.ts';
import { newFact, recordEvents } from '../../src/topics/events.ts';
import { resumeTopic, sessionTopic } from '../../src/topics/query.ts';
import { route, topicIndex } from '../../src/topics/route.ts';
import { CLAUDE_SESSION, CODEX_SESSION, makeHome } from '../fixtures.ts';

const quiet = () => {};

async function setup() {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  await recordEvents(h.archive, [
    {
      type: 'topic.define',
      slug: 'falcon',
      name: 'Falcon',
      parent: 'work',
      aliases: ['falcon launch'],
      paths: ['/work/demo%'],
    },
    { type: 'topic.define', slug: 'garden', name: 'Garden', parent: 'personal' },
    { type: 'topic.define', slug: 'work', name: 'Work' },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  return { h, sql, c: { sql, archive: h.archive, home: h.home } };
}

test('routing only fires on an exact topic name at the start', async () => {
  const { sql } = await setup();
  const idx = await topicIndex(sql);
  assert.equal(route('garden: when do tomatoes go in?', idx).kind, 'topic');
  assert.equal(route('#falcon status', idx).kind, 'topic');
  assert.equal(route('Falcon launch: next steps', idx).kind, 'topic');
  assert.equal(route('move to garden', idx).kind, 'move');
  assert.equal(
    (route('topic: garden. Fold in the old threads', idx) as { topic: { slug: string } }).topic.slug,
    'garden',
    'the way the owner says it',
  );
  assert.equal(route('topic: nothing we know', idx).kind, 'none');
  assert.equal(
    (route('Topic garden. When do tomatoes go in?', idx) as { topic: { slug: string } }).topic.slug,
    'garden',
    'spoken',
  );
  assert.equal(route('topics we know', idx).kind, 'none');
  assert.equal(route('Um, okay, topic garden. Test', idx).kind, 'topic', 'spoken with filler');
  assert.equal(route('Okay so the topic is garden, and', idx).kind, 'topic', '"topic" in the first words');
  assert.equal(route('I want to plan the garden beds', idx).kind, 'none', 'a mention never reroutes a filed chat');
  assert.equal(route('I want to plan the garden beds', idx, true).kind, 'topic', 'but files a new one');
  assert.equal(route('Note: the garden needs water', idx).kind, 'none');
  assert.equal(route('what about the garden?', idx).kind, 'none');
  await sql.close();
});

test('path rules file sessions for free; a prompt can move them; resume shows state', async () => {
  const { sql, c } = await setup();
  assert.equal(await sessionTopic(sql, CLAUDE_SESSION), 'falcon'); // cwd /work/demo
  const ctx = await onPrompt(c, { session_id: CODEX_SESSION, prompt: 'garden: plan the beds' });
  assert.match(ctx, /Switched to garden/);
  assert.equal(await sessionTopic(sql, CODEX_SESSION), 'garden');
  await recordEvents(c.archive, [newFact('garden', 'Tomatoes go in after May 10.', CODEX_SESSION)]);
  await deriveInto(sql, c.archive, false, quiet);
  const r = await resumeTopic(sql, 'garden');
  assert.equal(r.facts[0].text, 'Tomatoes go in after May 10.');
  assert.equal(r.sessions[0].id, CODEX_SESSION);
  assert.match(r.sessions[0].last_prompt ?? '', /heron budget/);
  await sql.close();
});

test('a full rebuild from the archive keeps every decision', async () => {
  const { sql, c } = await setup();
  await onPrompt(c, { session_id: CLAUDE_SESSION, prompt: 'move to garden' });
  await recordEvents(c.archive, [newFact('falcon', 'Launch slips one week.', CLAUDE_SESSION)]);
  await deriveInto(sql, c.archive, true, quiet);
  assert.equal(await sessionTopic(sql, CLAUDE_SESSION), 'garden'); // explicit beats the path rule
  assert.equal((await resumeTopic(sql, 'falcon')).facts[0].text, 'Launch slips one week.');
  const fresh = await onPrompt(c, { session_id: 'new-session', prompt: 'hello' });
  assert.match(fresh, /Topic: none yet/, 'never a default');
  assert.doesNotMatch(fresh, /topic: <name>/, 'and never asked: it is filed after the turn');
  await sql.close();
});

test('a correction made today changes tomorrow’s behavior, and survives a rebuild', async () => {
  const { sql, c } = await setup();
  const { onSessionStart } = await import('../../src/hooks/handlers.ts');
  await recordEvents(c.archive, [
    { type: 'pref.add', id: 'p1', text: 'Never use bullet lists for short answers.', at: '2026-02-01T00:00:00Z' },
  ]);
  await deriveInto(sql, c.archive, true, quiet);
  assert.match(
    await onSessionStart(c, { session_id: 'tomorrow' }),
    /rules for every reply[\s\S]*Never use bullet lists/,
  );
  await recordEvents(c.archive, [{ type: 'pref.remove', id: 'p1', at: '2026-02-02T00:00:00Z' }]);
  await deriveInto(sql, c.archive, false, quiet);
  assert.doesNotMatch(await onSessionStart(c, { session_id: 'later' }), /bullet lists/);
  await sql.close();
});

test('a session whose first message names a topic is filed for free', async () => {
  const { sql, c } = await setup();
  const { appendRecords } = await import('../../src/archive/serial.ts');
  await appendRecords(c.archive, [
    {
      source: 'chat-export',
      kind: 'line',
      key: 'x9:1',
      body: JSON.stringify({ chat: 'x9', role: 'user', text: 'garden: when do I prune?' }),
      at: '2026-01-05T10:00:00Z',
    },
  ]);
  await deriveInto(sql, c.archive, false, quiet);
  assert.equal(await sessionTopic(sql, 'chat-export:x9'), 'garden');
  await sql.close();
});

test('a new thread that names no topic is filed by what it says, only when the model is sure; never by default', async () => {
  const { sql, c } = await setup();
  const { fileNew } = await import('../../src/topics/infer.ts');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  await assert.rejects(fileNew(c, 's-new', 'when do tomatoes go in?'), /no approved budget/, 'no budget: no guess');
  writeFileSync(
    join(c.home, 'budgets.json'),
    JSON.stringify({ topics: { max_usd: 30, approved_at: '2026-11-16', period: 'month' } }),
  );
  const sure = { pick: async () => ({ topic: 'garden', confident: true, usage: { input: 10, output: 2 } }) };
  const unsure = { pick: async () => ({ topic: 'garden', confident: false, usage: { input: 10, output: 2 } }) };
  assert.deepEqual(
    { ...(await fileNew(c, 's-sure', 'when do tomatoes go in?', sure)), at: '' },
    { type: 'topic.infer', session: 's-sure', model: 'claude-haiku-5-5', topic: 'garden', confident: true, at: '' },
  );
  assert.equal(
    ((await fileNew(c, 's-unsure', 'hi there', unsure)) as { confident: boolean }).confident,
    false,
    'unsure: left unfiled',
  );
  await sql.close();
});

test('a decision saved with remember is found by search, beside the conversations', async () => {
  const { sql, c } = await setup();
  const { hybridSearch } = await import('../../src/index/hybrid.ts');
  await recordEvents(c.archive, [newFact('falcon', 'Falcon pricing is undecided: cost plus $100 or $200 flat.')]);
  await deriveInto(sql, c.archive, false, quiet);
  const hits = await hybridSearch(sql, { query: 'falcon pricing undecided' });
  assert.ok(
    hits.some((h) => h.session_id.startsWith('decision:') && /undecided/.test(h.snippet)),
    'the saved decision is a search hit',
  );
  await sql.close();
});

test('a topic change never sends threads back to the model', async () => {
  const { sql, c } = await setup();
  const { applyEvents } = await import('../../src/topics/apply.ts');
  const at = '2026-11-01T00:00:00Z';
  await applyEvents(sql, [
    { type: 'topic.infer', session: 'm1', model: 'claude-haiku-5-5', topic: 'garden', confident: true, at },
    { type: 'topic.infer', session: 'm2', model: 'claude-haiku-5-5', topic: null, confident: false, at },
    { type: 'session.file', session: 'o1', topic: 'garden', how: 'explicit', at },
    { type: 'topic.infer', session: 'o1', model: 'claude-haiku-5-5', topic: 'garden', confident: true, at },
  ]);
  const judged = async () =>
    (await sql.query<{ session_id: string }>('select session_id from inferred order by 1')).rows.map(
      (r) => r.session_id,
    );
  assert.deepEqual(await judged(), ['m1', 'm2', 'o1']);
  await applyEvents(sql, [
    { type: 'topic.define', slug: 'kiln', name: 'Kiln', description: 'pottery and glazes', at: '2026-11-20T00:00:00Z' },
  ]);
  assert.deepEqual(await judged(), ['m1', 'm2', 'o1'], 'a new topic: nothing is judged again');
  await applyEvents(sql, [
    {
      type: 'topic.define',
      slug: 'garden',
      name: 'Garden',
      description: 'vegetables only',
      at: '2026-11-21T00:00:00Z',
    },
  ]);
  assert.deepEqual(await judged(), ['m1', 'm2', 'o1'], 'a changed meaning: nothing is judged again either');
  await sql.close();
});

test("filing accuracy is measured against the owner's own filings, without the words that named the topic", async () => {
  const { sql, c } = await setup();
  const { filingAccuracy } = await import('../../src/topics/infer.ts');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  writeFileSync(
    join(c.home, 'budgets.json'),
    JSON.stringify({ topics: { max_usd: 30, approved_at: '2026-11-16', period: 'month' } }),
  );
  await onPrompt(c, { session_id: CLAUDE_SESSION, prompt: 'move to garden' });
  const seen: string[] = [];
  const cls = {
    pick: async (_l: string, text: string) => {
      seen.push(text);
      return { topic: 'garden', confident: true, usage: { input: 10, output: 2 } };
    },
  };
  const r = await filingAccuracy(sql, c.home, 10, cls);
  assert.equal(r.judged, 1);
  assert.deepEqual([r.sure, r.right, r.wrongSure], [1, 1, 0]);
  await sql.close();
});
