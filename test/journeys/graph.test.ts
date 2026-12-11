// Journey: one graph over everything. Every table has a declared role; a new way of organizing is a
// node type defined in chat, and its nodes compound like people and topics; an imported system's links
// land on today's people; a correction is folded into the owner's profile and leaves the loose list.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { CATALOG } from '../../src/graph/catalog.ts';
import { refreshMentions } from '../../src/graph/graph.ts';
import { onSessionStart } from '../../src/hooks/handlers.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { evidence } from '../../src/memory/evidence.ts';
import { listSubjects } from '../../src/memory/facets.ts';
import type { MemoryInput, MemoryModel } from '../../src/memory/model.ts';
import { recordEvents } from '../../src/topics/events.ts';
import { makeHome } from '../fixtures.ts';

const quiet = () => {};
const AT = '2026-03-01T10:00:00Z';
const model = (seen: MemoryInput[]): MemoryModel => ({
  async write(i) {
    seen.push(i);
    return {
      memory: i.facet.ask.startsWith('the rules')
        ? 'Answer first. Act on reversible work without asking [1].'
        : `${i.name} [1].`,
      model: 'claude-haiku-5-5',
      usage: { input: 900, output: 60 },
    };
  },
});

async function setup() {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  await recordEvents(h.archive, [
    { type: 'memory.write', subject: 'style:profile', text: 'Answer first.', at: '2026-01-01T00:00:00Z', sources: [] },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  writeFileSync(
    join(h.home, 'budgets.json'),
    JSON.stringify({ dream: { max_usd: 5, approved_at: '2026-11-14', period: 'month' } }),
  );
  return { h, sql, c: { sql, archive: h.archive, home: h.home } };
}

test('every table has a declared role, and every node, edge and statement table feeds its view', async () => {
  const { sql } = await setup();
  const tables = (
    await sql.query<{ t: string }>("select tablename t from pg_tables where schemaname = 'public'")
  ).rows.map((r) => r.t);
  assert.deepEqual(
    tables.filter((t) => !CATALOG[t]),
    [],
    'declare the role of every new table in src/graph/catalog.ts',
  );
  const views = (
    await sql.query<{ d: string }>(
      "select string_agg(definition, ' ') d from pg_views where viewname in ('nodes', 'edges', 'statements', 'legacy_map')",
    )
  ).rows[0].d;
  const feeds = Object.entries(CATALOG).filter(
    ([t, r]) => ['nodes', 'edges', 'statements'].includes(r) && t !== 'node_types',
  ); // types are read by facets.ts
  assert.deepEqual(
    feeds.filter(([t]) => !new RegExp(`\\b${t}\\b`).test(views)).map(([t]) => t),
    [],
    'a graph table no view reads is an island',
  );
  for (const s of (await listSubjects(sql)).slice(0, 40)) await evidence(sql, s); // every facet's evidence query runs
  await sql.close();
});

test('a type the owner defines in chat gets nodes, links, mentions and a memory like any built-in', async () => {
  const { sql, c } = await setup();
  await sql.query(
    `insert into sessions (id, provider, started_at, last_at) values ('kiln-s', 'claude-code', now(), now())`,
  );
  await sql.query(
    `insert into turns (id, session_id, provider, role, at, text, text_hash) values ('kiln-t', 'kiln-s', 'claude-code', 'user', now(), 'Acme keeps asking for Kiln Watch alerts.', 'rh')`,
  );
  await sql.query(`insert into companies values ('acme', 'Acme', 'acme.example', 2, 1, now())`);
  await recordEvents(c.archive, [
    { type: 'type.define', name: 'client_idea', ask: 'what the idea is and who wants it', words: 150, at: AT },
    {
      type: 'node.define',
      id: 'client_idea:kiln-watch',
      nodeType: 'client_idea',
      name: 'Kiln Watch',
      note: 'Alerts when a kiln firing ends.',
      at: AT,
    },
    {
      type: 'edge.add',
      src: 'client_idea:kiln-watch',
      rel: 'requested_by',
      dst: 'company:acme',
      note: 'May call',
      by: 'owner',
      at: AT,
    },
  ]);
  await deriveInto(sql, c.archive, false, quiet);
  assert.equal((await refreshMentions(sql)) >= 1, true);
  const s = (await listSubjects(sql)).find((x) => x.key === 'client_idea:kiln-watch')!;
  assert.equal(s.facet, 'about');
  assert.deepEqual(
    (await evidence(sql, s)).map((i) => i.session),
    ['kiln-s'],
  );
  const seen: MemoryInput[] = [];
  const { refreshMemories, getMemory } = await import('../../src/memory/engine.ts');
  await refreshMemories({ sql, archive: c.archive, home: c.home }, model(seen), { log: quiet });
  const i = seen.find((x) => x.name === 'Kiln Watch')!;
  assert.match(i.extra ?? '', /Alerts when a kiln firing ends[\s\S]*requested_by Acme — May call/);
  assert.ok((await getMemory(sql, 'client_idea:kiln-watch'))?.text);
  const back = (await sql.query("select src from edges where dst = 'company:acme' and rel = 'requested_by'")).rows;
  assert.deepEqual(back, [{ src: 'client_idea:kiln-watch' }], 'links are visible from both ends');
  await sql.close();
});

test('the voice is learned from what the owner sends: mail they sent and their side of texts', async () => {
  const { sql } = await setup();
  await sql.exec("delete from people where me; insert into people (id, name, me) values ('own', 'Rowan Vale', true)");
  await sql.query("insert into person_ids values ('own', 'email', 'rowan@vale.example')");
  await sql.query(`insert into sessions (id, provider, last_at) values ('sent', 'email', now()), ('got', 'email', now()),
    ('txt', 'imessage', now()), ('heard', 'imessage', now())`);
  await sql.query(`insert into session_ids values ('sent', 'email', 'rowan@vale.example', 'sender', null),
    ('got', 'email', 'rowan@vale.example', 'to', null)`);
  await sql.query(`insert into turns (id, session_id, provider, role, at, text, text_hash) values
    ('t1', 'txt', 'imessage', 'doc', now(), 'Me: running late, see you at six', 'a'), ('t2', 'heard', 'imessage', 'doc', now(), 'Them: hi', 'b')`);
  const wrote = (
    await sql.query<{ dst: string }>("select dst from edges where src = 'me' and rel = 'wrote' order by 1")
  ).rows;
  assert.deepEqual(
    wrote.map((r) => r.dst).filter((d) => ['sent', 'got', 'txt', 'heard'].includes(d)),
    ['sent', 'txt'],
  );
  await sql.close();
});

test("an imported system's relations land on today's people through a shared email", async () => {
  const { sql, c } = await setup();
  await sql.query(`insert into people (id, name) values ('p1', 'Juniper Vale'), ('p2', 'Rowan Vale')`);
  await sql.query(
    `insert into person_ids values ('p1', 'email', 'juniper@example.com'), ('p2', 'phone', '+12015550142')`,
  );
  await recordEvents(c.archive, [
    { type: 'legacy.id', old: 'old-person:a', kind: 'email', value: 'juniper@example.com' },
    { type: 'legacy.id', old: 'old-person:b', kind: 'phone', value: '+12015550142' },
    {
      type: 'edge.add',
      src: 'old-person:a',
      rel: 'sibling',
      dst: 'old-person:b',
      note: 'kinship',
      by: 'owner',
      at: AT,
    },
    {
      type: 'edge.add',
      src: 'old-person:b',
      rel: 'Mentor',
      dst: 'old-person:a',
      note: null,
      by: 'owner',
      at: AT,
      origin: 'session-9',
      until: '2024-05-01',
    },
  ]);
  await deriveInto(sql, c.archive, false, quiet);
  assert.deepEqual((await sql.query("select src, rel, dst from edges where rel = 'sibling'")).rows, [
    { src: 'person:p1', rel: 'sibling', dst: 'person:p2' },
  ]);
  assert.match(
    (await sql.query<{ text: string }>("select text from statements where node = 'person:p1'")).rows[0].text,
    /sibling Rowan Vale/,
  );
  const off = (
    await sql.query<{ rel: string; text: string }>(
      "select f.rel, s.text from edge_facts f, statements s where f.rel = 'related_to' and s.node = 'person:p2'",
    )
  ).rows[0];
  assert.equal(off.rel, 'related_to', 'a word outside the vocabulary is kept as related_to');
  assert.match(
    off.text,
    /related_to Juniper Vale until 2024-05 — \(Mentor\)/,
    'with its original word, tense and source kept',
  );
  const { graphHealth } = await import('../../src/graph/health.ts');
  assert.equal((await graphHealth(sql)).unresolved.n, 0, 'every old id here matched someone');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { registerGraphTools } = await import('../../src/mcp/graph-tools.ts');
  const s = new McpServer({ name: 't', version: '0' }),
    [ta, tb] = InMemoryTransport.createLinkedPair(),
    cl = new Client({ name: 'c', version: '0' });
  registerGraphTools(s, sql, c.archive);
  await s.connect(ta);
  await cl.connect(tb);
  const r = (await cl.callTool({
    name: 'link',
    arguments: { from: 'person:p2', relation: 'sibling', to: 'person:p1', remove: true },
  })) as { content: { text: string }[] };
  assert.match(
    r.content[0].text,
    /Removed 1 stored/,
    "the owner removes, in today's names, a link an imported system wrote under its own ids",
  );
  assert.equal((await sql.query("select 1 from edges where rel = 'sibling'")).rows.length, 0);
  await sql.query(`insert into sessions (id, provider, title) values ('granola:n1', 'granola', 'Call with Ada')`);
  const tool = async (name: string, args: Record<string, unknown>) =>
    ((await cl.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text;
  assert.equal(await tool('add_node', { type: 'person', name: 'Renée Lark' }), 'Added person:renee-lark.');
  for (let i = 0; i < 2; i++)
    assert.equal(
      await tool('link', { from: 'granola:n1', relation: 'mentions', to: 'person:renee-lark' }),
      'Linked: meeting:granola:n1 mentions person:renee-lark.',
      'a call becomes a node the first time something links to it, and keeps it after',
    );
  await recordEvents(c.archive, [
    { type: 'edge.add', src: 'old-person:gone', rel: 'friend', dst: 'old-person:a', note: null, by: 'owner', at: AT },
    { type: 'node.define', id: 'note:lonely', nodeType: 'note', name: 'Lonely idea', note: null, at: AT },
  ]);
  await deriveInto(sql, c.archive, false, quiet);
  const h = await graphHealth(sql);
  assert.deepEqual(
    [h.unresolved.sample, h.orphans.sample],
    [['old-person:gone'], ['note:lonely']],
    'health names what needs a look; it deletes nothing',
  );
  await sql.close();
});

test('a correction is folded into the profile, then leaves the loose list; a new one makes it stale again', async () => {
  const { refreshMemories } = await import('../../src/memory/engine.ts');
  const { sql, c } = await setup();
  await recordEvents(c.archive, [{ type: 'pref.add', id: 'p1', text: 'Never call a mug a cup.', at: AT }]);
  await deriveInto(sql, c.archive, false, quiet);
  assert.match(
    await onSessionStart(c, { session_id: 'before' }),
    /Answer first[\s\S]*New corrections[\s\S]*call a mug a cup/,
  );
  const seen: MemoryInput[] = [];
  await refreshMemories({ sql, archive: c.archive, home: c.home }, model(seen), { log: quiet });
  assert.match(
    seen.find((i) => i.facet.seed === 'style:profile')!.extra ?? '',
    /baseline:\nAnswer first[\s\S]*call a mug a cup/,
  );
  const start = await onSessionStart(c, { session_id: 'after' });
  assert.match(start, /Act on reversible work without asking\.\n/, 'the compiled profile, without citations');
  assert.doesNotMatch(start, /New corrections/, 'absorbed corrections are not re-sent');
  seen.length = 0;
  await refreshMemories({ sql, archive: c.archive, home: c.home }, model(seen), { log: quiet });
  assert.ok(!seen.some((i) => i.facet.seed === 'style:profile'), 'nothing new: no paid rewrite');
  await recordEvents(c.archive, [
    { type: 'pref.add', id: 'p2', text: 'Quote firing times in hours.', at: new Date().toISOString() },
  ]);
  await deriveInto(sql, c.archive, false, quiet);
  await refreshMemories({ sql, archive: c.archive, home: c.home }, model(seen), { log: quiet });
  assert.ok(
    seen.some((i) => i.facet.seed === 'style:profile'),
    'a new correction makes the profile stale',
  );
  await sql.close();
});

test('replay order never changes the outcome: removals, re-definitions and late adds', async () => {
  const { sql, c } = await setup();
  const ev = (o: object) => o as never;
  // A removal that arrives before its add, and an older re-applied add after a removal, both stay removed.
  await recordEvents(c.archive, [
    ev({ type: 'edge.remove', src: 'me', rel: 'friend', dst: 'person:x', at: '2026-03-02T00:00:00Z' }),
    ev({
      type: 'edge.add',
      src: 'me',
      rel: 'friend',
      dst: 'person:x',
      note: null,
      by: 'owner',
      at: '2026-03-01T00:00:00Z',
    }),
    ev({
      type: 'edge.add',
      src: 'me',
      rel: 'knows',
      dst: 'person:y',
      note: null,
      by: 'owner',
      at: '2026-03-01T00:00:00Z',
    }),
    ev({ type: 'edge.remove', src: 'me', rel: 'knows', dst: 'person:y', at: '2026-03-02T00:00:00Z' }),
    ev({
      type: 'edge.add',
      src: 'me',
      rel: 'knows',
      dst: 'person:y',
      note: null,
      by: 'old-system',
      at: '2026-03-01T00:00:00Z',
    }),
    ev({
      type: 'edge.add',
      src: 'me',
      rel: 'advises',
      dst: 'person:z',
      note: null,
      by: 'owner',
      at: '2026-03-03T00:00:00Z',
    }),
    ev({ type: 'edge.remove', src: 'me', rel: 'advises', dst: 'person:z', at: '2026-03-02T00:00:00Z' }),
    ev({ type: 'pref.remove', id: 'px', at: '2026-03-02T00:00:00Z' }),
    ev({ type: 'pref.add', id: 'px', text: 'Use tabs.', at: '2026-03-01T00:00:00Z' }),
    ev({ type: 'topic.define', slug: 'garden', name: 'Garden A', at: '2026-03-01T00:00:00Z' }),
    ev({ type: 'topic.define', slug: 'garden', name: 'Garden B', at: '2026-03-02T00:00:00Z' }),
    ev({ type: 'topic.define', slug: 'garden', name: 'Garden A', at: '2026-03-03T00:00:00Z' }),
  ]);
  await deriveInto(sql, c.archive, false, quiet);
  const live = (
    await sql.query<{ rel: string }>("select rel from edges where src = 'me' and dst like 'person:%' order by rel")
  ).rows.map((r) => r.rel);
  assert.deepEqual(live, ['advises'], 'only the add newer than its removal stands');
  assert.equal((await sql.query("select 1 from prefs where id = 'px' and removed_at is null")).rows.length, 0);
  assert.equal(
    (await sql.query<{ name: string }>("select name from topics where slug = 'garden'")).rows[0].name,
    'Garden A',
    'redefining back to an earlier version takes effect',
  );
  await sql.close();
});

test('a note binds any node and facet, and an old review event in the archive is ignored', async () => {
  const { sql, c } = await setup();
  const { standing } = await import('../../src/memory/engine.ts');
  await recordEvents(c.archive, [
    {
      type: 'statement.add',
      id: 's1',
      node: 'me',
      facet: 'voice',
      text: 'Never sign off with "Glazed regards,".',
      by: 'owner',
      at: AT,
    },
    {
      type: 'review.add',
      id: 'r1',
      topic: 'me#profile',
      text: 'Quote firing times in hours.',
      why: 'was: human estimates',
      at: AT,
    },
  ]);
  await deriveInto(sql, c.archive, false, quiet);
  const voice = { id: 'me#voice', kind: 'owner', key: 'me', name: 'Me', facet: 'voice' };
  assert.match((await standing(sql, voice)) ?? '', /Never sign off with "Glazed regards,"/);
  const profile = { id: 'me#profile', kind: 'owner', key: 'me', name: 'Me', facet: 'profile' };
  assert.doesNotMatch(
    (await standing(sql, profile)) ?? '',
    /Quote firing times in hours/,
    'an old review event adds nothing',
  );
  await recordEvents(c.archive, [
    { type: 'review.resolve', id: 'r1', accepted: true, at: AT },
    {
      type: 'statement.add',
      id: 's2',
      node: 'me',
      facet: 'profile',
      text: 'Quote firing times in hours.',
      by: 'owner',
      at: AT,
    },
  ]);
  await deriveInto(sql, c.archive, false, quiet);
  assert.match((await standing(sql, profile)) ?? '', /Quote firing times in hours/);
  await sql.close();
});
