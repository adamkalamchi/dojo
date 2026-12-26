// Journey: a topic's summary is brought up to date when material arrives (a thread gone quiet), from
// the previous summary plus only what is new, each thread with its goal. Citations are stable labels
// that survive rewrites. Clear changes apply; conflicts wait for the owner; nothing runs without a budget.
import assert from 'node:assert/strict';
import { z } from 'zod';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import type { MemoryInput, MemoryModel } from '../../src/memory/model.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { BudgetError } from '../../src/llm/budget.ts';
import { applyEvents } from '../../src/topics/apply.ts';
import { newFact, recordEvents } from '../../src/topics/events.ts';
import { makeHome } from '../fixtures.ts';

const quiet = () => {};

test('memories: written from evidence with citations, the newest wins with no review, a budget required', async () => {
  const { refreshMemories, getMemory } = await import('../../src/memory/engine.ts');
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'falcon', name: 'Falcon', paths: ['/work/demo%'] },
    newFact('falcon', 'Launch code is amber-seven.'),
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  const seen: MemoryInput[] = [];
  const label = (i: MemoryInput) => /\[([0-9a-f]{6})\]/.exec(i.evidence)?.[1] ?? 'none';
  const model: MemoryModel = {
    async write(i) {
      seen.push(i);
      return {
        memory: `${i.name}: current state [${label(i)}].`,
        model: 'claude-haiku-5-5',
        usage: { input: 900, output: 60 },
      };
    },
  };
  assert.equal(
    await refreshMemories({ sql, archive: h.archive, home: h.home }, model, { log: quiet }),
    0,
    'no budget, no call',
  );
  assert.equal(seen.length, 0);
  writeFileSync(
    join(h.home, 'budgets.json'),
    JSON.stringify({ dream: { max_usd: 1, approved_at: '2026-11-13', period: 'month' } }),
  );
  assert.ok(
    (await refreshMemories({ sql, archive: h.archive, home: h.home }, model, { log: quiet })) >= 2,
    'the topic and the owner',
  );
  const topic = seen.find((i) => i.kind === 'topic')!;
  assert.match(
    topic.evidence,
    /\[[0-9a-f]{6}\] [^\n]*Falcon launch planning[\s\S]*Owner: [^\n]*launch code/i,
    'whole threads, not snippets',
  );
  assert.match(topic.extra ?? '', /amber-seven/, 'saved facts reach the topic memory');
  const m = await getMemory(sql, 'topic:falcon');
  const first = m!.text;
  assert.match(first, /^Falcon: current state \[[0-9a-f]{6}\]\.$/);
  assert.equal(m?.sources.filter((x) => !/^(standing|upto|base):/.test(x)).length, 1, 'cited sessions are kept');
  assert.equal(
    await refreshMemories({ sql, archive: h.archive, home: h.home }, model, { log: quiet }),
    0,
    'nothing new, nothing rewritten',
  );
  await deriveInto(sql, h.archive, true, quiet);
  assert.equal((await getMemory(sql, 'topic:falcon'))?.text, first, 'memories survive a rebuild');
  const { writeMemory } = await import('../../src/memory/engine.ts');
  let carried = '';
  const rewrite: MemoryModel = {
    async write(i) {
      carried = i.previous ?? '';
      return { memory: 'Falcon: next state [1].', model: 'claude-haiku-5-5', usage: { input: 900, output: 60 } };
    },
  };
  await sql.query(
    `insert into sessions (id, provider, started_at, last_at) values ('ship-s', 'claude-code', now() - interval '2 hours', now() - interval '2 hours')`,
  );
  await sql.query(
    `insert into turns (id, session_id, provider, role, at, text, text_hash) values ('ship-t', 'ship-s', 'claude-code', 'user', now() - interval '2 hours', 'Falcon will never ship.', 'sh')`,
  );
  await sql.query(`insert into filing (session_id, topic, how, at) values ('ship-s', 'falcon', 'explicit', now())`);
  await writeMemory({ sql, archive: h.archive, home: h.home }, rewrite, {
    id: 'topic:falcon',
    kind: 'topic',
    key: 'topic:falcon',
    name: 'Falcon',
    facet: 'about',
  });
  assert.match(
    carried,
    /current state \[[0-9a-f]{6}\]/,
    'the previous summary is handed over with its citation labels',
  );
  assert.equal(
    (await getMemory(sql, 'topic:falcon'))?.text,
    'Falcon: next state [1].',
    'the newer summary stands, with no review',
  );
  await sql.close();
});

test('a new thread updates the summary from the previous one plus only that thread, with its goal', async () => {
  const { refreshMemories, getMemory } = await import('../../src/memory/engine.ts');
  const { cite } = await import('../../src/memory/cite.ts');
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  await recordEvents(h.archive, [{ type: 'topic.define', slug: 'falcon', name: 'Falcon', paths: ['/work/demo%'] }]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  writeFileSync(join(h.home, 'budgets.json'), JSON.stringify({ dream: { max_usd: 1, approved_at: 'x' } }));
  const seen: MemoryInput[] = [];
  const model: MemoryModel = {
    async write(i) {
      seen.push(i);
      const labels = [...i.evidence.matchAll(/^\[([0-9a-f]{6})\]/gm)].map((x) => x[1]);
      return {
        memory: [i.previous, `Now: ${labels.length} new [${labels.at(-1)}].`].filter(Boolean).join(' '),
        model: 'claude-haiku-5-5',
        usage: { input: 1, output: 1 },
      };
    },
  };
  await refreshMemories({ sql, archive: h.archive, home: h.home }, model, { log: quiet });
  const before = (await getMemory(sql, 'topic:falcon'))!;
  const thread = async (id: string, minutesAgo: number, text: string) => {
    await sql.query(
      `insert into sessions (id, provider, title, started_at, last_at) values ($1, 'claude-code', 'Falcon pricing', now() - make_interval(mins => $2), now() - make_interval(mins => $2))`,
      [id, minutesAgo],
    );
    await sql.query(
      `insert into turns (id, session_id, provider, role, at, text, text_hash) values ($1 || '-t', $1, 'claude-code', 'user', now() - make_interval(mins => $2), $3, $1)`,
      [id, minutesAgo, text],
    );
    await sql.query(`insert into filing (session_id, topic, how, at) values ($1, 'falcon', 'explicit', now())`, [id]);
  };
  await thread('live-1', 5, 'Still talking about price tiers.');
  await recordEvents(h.archive, [
    {
      type: 'thread.goal',
      session: 'quiet-1',
      goal: 'Settle Falcon pricing',
      by: 'owner',
      refines: false,
      at: new Date(Date.now() - 3_600_000).toISOString(),
    },
  ]);
  await deriveInto(sql, h.archive, false, quiet);
  await thread('quiet-1', 45, 'Decided: Falcon costs $40 a seat.');
  seen.length = 0;
  assert.ok((await refreshMemories({ sql, archive: h.archive, home: h.home }, model, { log: quiet })) >= 1);
  const i = seen.find((x) => x.kind === 'topic')!;
  assert.equal(i.previous, before.text, 'the previous summary is the base');
  assert.match(
    i.evidence,
    /Thread goal: Settle Falcon pricing\nOwner: Decided: Falcon costs \$40 a seat\./,
    'the new thread in full, with its goal',
  );
  assert.doesNotMatch(
    i.evidence,
    /Falcon launch planning|price tiers/,
    'nothing already summarized, and no thread still in progress',
  );
  const after = (await getMemory(sql, 'topic:falcon'))!;
  const cited = (m: { sources: string[] }) => m.sources.filter((x) => !/^(standing|upto|base):/.test(x));
  assert.deepEqual(
    cited(after).sort(),
    [...cited(before), 'quiet-1'].sort(),
    'old and new citations both resolve to their threads',
  );
  assert.match(after.text, new RegExp(`\\[${cite('quiet-1')}\\]`));
  seen.length = 0;
  await sql.query("update sessions set last_at = now() - interval '31 minutes' where id = 'live-1'");
  await refreshMemories({ sql, archive: h.archive, home: h.home }, model, { log: quiet });
  assert.match(seen[0]?.evidence ?? '', /price tiers/, 'once it goes quiet, it is material');
  // By day anything finished updates a summary within minutes: an email too, not only a chat.
  await sql.query(
    `insert into sessions (id, provider, title, started_at, last_at) values ('mail-1', 'gmail', 'Falcon invoice', now() - interval '2 hours', now() - interval '2 hours')`,
  );
  await sql.query(
    `insert into turns (id, session_id, provider, role, at, text, text_hash) values ('mail-1-t', 'mail-1', 'gmail', 'doc', now() - interval '2 hours', 'Invoice for Falcon seats.', 'mail-1')`,
  );
  await sql.query(`insert into filing (session_id, topic, how, at) values ('mail-1', 'falcon', 'explicit', now())`);
  seen.length = 0;
  await refreshMemories({ sql, archive: h.archive, home: h.home }, model, { log: quiet, chats: true });
  assert.match(
    seen.find((x) => x.kind === 'topic')?.evidence ?? '',
    /Invoice for Falcon seats/,
    'the daytime pass takes an email in',
  );
  await sql.close();
});

test('about answers from memory and timeline; recall_as_of sees only what existed then', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { registerMemoryTools } = await import('../../src/mcp/memory-tools.ts');
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  await recordEvents(h.archive, [{ type: 'topic.define', slug: 'falcon', name: 'Falcon', paths: ['/work/demo%'] }]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  writeFileSync(
    join(h.home, 'budgets.json'),
    JSON.stringify({ dream: { max_usd: 1, approved_at: 'x' }, recall: { max_usd: 1, approved_at: 'x' } }),
  );
  const seen: MemoryInput[] = [];
  let hold = false;
  const model = () => ({
    async write(i: MemoryInput) {
      seen.push(i);
      if (hold) await new Promise(() => {});
      return { memory: `as of ${i.asOf ?? 'now'} [1]`, model: 'claude-haiku-5-5', usage: { input: 1, output: 1 } };
    },
  });
  const s = new McpServer({ name: 't', version: '0' });
  registerMemoryTools(s, { sql, archive: h.archive, home: h.home }, model);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await s.connect(a);
  const c = new Client({ name: 'c', version: '0' });
  await c.connect(b);
  const call = async (name: string, args: object) =>
    ((await c.callTool({ name, arguments: args as Record<string, unknown> })) as { content: { text: string }[] })
      .content[0].text;
  assert.match(
    await call('about', { subject: 'falcon' }),
    /# Falcon \(topic\)[\s\S]*as of now \[1\][\s\S]*Latest timeline[^\n]*\n\[[0-9a-f]{6}\] /,
  );
  hold = true; // the next rewrite never ends; the look-up must not wait for it
  const at = new Date().toISOString();
  await applyEvents(sql, [
    { type: 'statement.add', facet: 'about', by: 'owner', at, id: 's1', node: 'topic:falcon', text: 'on hold' },
  ]);
  assert.match(await call('about', { subject: 'falcon' }), /as of now \[1\]/, 'a written memory answers at once');
  for (let i = 0; seen.length < 2 && i < 100; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.length, 2, 'and its rewrite started behind the answer');
  hold = false;
  assert.match(await call('recall_as_of', { subject: 'falcon', date: '2026-01-02' }), /as of 2026-01-02/);
  assert.match(
    await call('recall_as_of', { subject: 'falcon', date: '2025-06-01' }),
    /No evidence/,
    'nothing existed then',
  );
  await sql.close();
});

test('topic inference files only confident picks and never pays for a session twice', async () => {
  const { inferTopics } = await import('../../src/topics/infer.ts');
  const { sessionTopic } = await import('../../src/topics/query.ts');
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'heron', name: 'Heron project' },
    { type: 'topic.define', slug: 'osprey', name: 'Osprey' },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  let calls = 0;
  const fake = {
    async pick(_t: string, s: string) {
      calls++;
      return s.includes('heron')
        ? { topic: 'heron', confident: true, usage: { input: 500, output: 10 } }
        : { topic: 'osprey', confident: false, usage: { input: 500, output: 10 } };
    },
  };
  await assert.rejects(inferTopics({ sql, archive: h.archive, home: h.home }, fake, 100, quiet), BudgetError);
  writeFileSync(join(h.home, 'budgets.json'), JSON.stringify({ topics: { max_usd: 1, approved_at: '2026-11-13' } }));
  assert.equal(await inferTopics({ sql, archive: h.archive, home: h.home }, fake, 100, quiet), 1);
  const first = calls;
  assert.ok(first >= 2);
  const { CODEX_SESSION, CURSOR_COMPOSER } = await import('../fixtures.ts');
  assert.equal(await sessionTopic(sql, CODEX_SESSION), 'heron');
  assert.equal(await sessionTopic(sql, CURSOR_COMPOSER), null, 'a low-confidence pick stays unfiled');
  await deriveInto(sql, h.archive, true, quiet);
  assert.equal(await inferTopics({ sql, archive: h.archive, home: h.home }, fake, 100, quiet), 0);
  assert.equal(calls, first, 'decisions survive a rebuild: nothing is paid for twice');
  assert.equal(await sessionTopic(sql, CODEX_SESSION), 'heron');
  await sql.query(
    `insert into sessions (id, provider, started_at, last_at) values ('bad-reply', 'claude-code', now() - interval '1 hour', now() - interval '1 hour')`,
  );
  await sql.query(
    `insert into turns (id, session_id, provider, role, at, text, text_hash) values ('bad-t', 'bad-reply', 'claude-code', 'user', now(), 'garbled', 'gh')`,
  );
  const broken = {
    async pick(): Promise<never> {
      throw new Error('Failed to parse structured output');
    },
  };
  const refused = {
    async pick(): Promise<never> {
      throw Object.assign(new Error('You have reached your specified API usage limits'), { status: 400 });
    },
  };
  await assert.rejects(
    inferTopics({ sql, archive: h.archive, home: h.home }, refused, 100, quiet),
    /usage limits/,
    'the API refusing stops the run',
  );
  const { ask } = await import('../../src/llm/models.ts');
  const noKeys = {
    async pick(): Promise<never> {
      await ask('small', z.object({}), { job: 'topics', prompt: 'x', maxTokens: 5 }, () => null);
      throw new Error('unreachable');
    },
  };
  await assert.rejects(
    inferTopics({ sql, archive: h.archive, home: h.home }, noKeys, 100, quiet),
    /no provider/,
    'no key on this machine stops the run too',
  );
  assert.equal(
    (await sql.query("select 1 from inferred where session_id = 'bad-reply'")).rows.length,
    0,
    'and is not recorded: asked again next time',
  );
  assert.equal(
    await inferTopics({ sql, archive: h.archive, home: h.home }, broken, 100, quiet),
    0,
    'a malformed reply is skipped, not fatal',
  );
  assert.equal(
    await inferTopics({ sql, archive: h.archive, home: h.home }, fake, 100, quiet),
    0,
    'and recorded, so it is not retried forever',
  );
  for (const [id, provider] of [
    ['em', 'email'],
    ['kl', 'kilnlog'],
    ['ca', 'calendar'],
  ]) {
    await sql.query(
      `insert into sessions (id, provider, started_at, last_at) values ($1, $2, now() - interval '1 hour', now() - interval '1 hour')`,
      [id, provider],
    );
    await sql.query(
      `insert into turns (id, session_id, provider, role, at, text, text_hash) values ($1, $1, $2, 'doc', now(), 'heron visit', $1)`,
      [id, provider],
    );
  }
  const before = calls;
  await inferTopics({ sql, archive: h.archive, home: h.home }, fake, 100, quiet);
  assert.equal(calls, before, 'records (email, a kiln log, calendar) never cost a model call');
  await sql.close();
});

test('overnight filing corrects a thread only its folder filed, and never one whose topic the owner named', async () => {
  const { inferTopics } = await import('../../src/topics/infer.ts');
  const { sessionTopic } = await import('../../src/topics/query.ts');
  const { CLAUDE_SESSION, CODEX_SESSION } = await import('../fixtures.ts');
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'falcon', name: 'Falcon', paths: ['/work/demo%'] },
    { type: 'topic.define', slug: 'heron', name: 'Heron' },
    { type: 'session.file', session: CODEX_SESSION, topic: 'falcon', how: 'explicit', at: '2026-01-04T00:00:00Z' },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  assert.equal(await sessionTopic(sql, CLAUDE_SESSION), 'falcon', 'the folder files it first');
  writeFileSync(join(h.home, 'budgets.json'), JSON.stringify({ topics: { max_usd: 1, approved_at: '2026-11-13' } }));
  const asked: string[] = [];
  const heron = {
    async pick(_t: string, s: string) {
      asked.push(s);
      return { topic: 'heron', confident: true, usage: { input: 500, output: 10 } };
    },
  };
  await inferTopics({ sql, archive: h.archive, home: h.home }, heron, 100, quiet);
  assert.equal(await sessionTopic(sql, CLAUDE_SESSION), 'heron', 'what it says wins over where it was opened');
  assert.equal(await sessionTopic(sql, CODEX_SESSION), 'falcon', 'a topic the owner named stands');
  await sql.query(
    `insert into sessions (id, provider, cwd, started_at, last_at) values ('typed', 'claude-code', '/work/demo', now() - interval '1 hour', now() - interval '1 hour'), ('default', 'claude-code', '/elsewhere', now() - interval '1 hour', now() - interval '1 hour')`,
  );
  await sql.query(
    `insert into turns (id, session_id, provider, role, at, text, text_hash) values ('t1', 'typed', 'claude-code', 'user', now(), 'falcon: the launch', 'h1'), ('t2', 'default', 'claude-code', 'user', now(), 'a question about birds', 'h2')`,
  );
  await sql.query(`insert into filing values ('typed', 'falcon', 'rule', null), ('default', 'falcon', 'rule', now())`); // a folder guess; the hook's default topic
  await inferTopics({ sql, archive: h.archive, home: h.home }, heron, 100, quiet);
  assert.equal(await sessionTopic(sql, 'typed'), 'falcon', "the owner's first words named it: never re-asked");
  assert.equal(await sessionTopic(sql, 'default'), 'heron', "the hook's default topic is a guess too");
  const n = asked.length;
  await deriveInto(sql, h.archive, true, quiet);
  await inferTopics({ sql, archive: h.archive, home: h.home }, heron, 100, quiet);
  assert.equal(asked.length, n, 'decided once, through a rebuild');
  assert.equal(await sessionTopic(sql, CLAUDE_SESSION), 'heron');
  await sql.close();
});

test('a summary written before two people were merged follows them through a rebuild', async () => {
  const { getMemory } = await import('../../src/memory/engine.ts');
  const h = makeHome();
  const sql = await openSql(h.pg);
  await sql.query("insert into person_redirects values ('p-old', 'p-new')");
  await recordEvents(h.archive, [
    {
      type: 'memory.write',
      subject: 'person:p-old',
      text: 'Rowan runs Heron.',
      at: '2026-01-01T00:00:00Z',
      sources: [],
      covered: [{ session: 's1', at: '2026-01-01T00:00:00Z' }],
    },
  ]);
  await deriveInto(sql, h.archive, true, quiet);
  assert.equal((await getMemory(sql, 'person:p-new'))?.text, 'Rowan runs Heron.', 'lands on the person they became');
  assert.equal(await getMemory(sql, 'person:p-old'), null);
  assert.equal(
    (await sql.query('select subject from memory_covered')).rows[0]?.subject,
    'person:p-new',
    'with what it has read',
  );
  await sql.close();
});

test('summaries of people that no longer exist leave the index; others stay', async () => {
  const { dropOrphanSummaries } = await import('../../src/graph/people.ts');
  const h = makeHome();
  const sql = await openSql(h.pg);
  await sql.query("insert into people (id, name) values ('p-live', 'Rowan')");
  for (const s of ['person:p-live', 'person:p-gone', 'profile', 'me#profile', 'me#voice'])
    await sql.query("insert into memories values ($1, 'x', now(), '{}')", [s]);
  assert.equal(await dropOrphanSummaries(sql), 3);
  assert.deepEqual(
    (await sql.query<{ subject: string }>('select subject from memories order by 1')).rows.map((r) => r.subject),
    ['me#voice', 'person:p-live'],
  );
  await sql.close();
});
