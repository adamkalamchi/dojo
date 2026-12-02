// Journey: the owner chats casually; the thread's goal names what kind of work it is, and from then on every
// turn carries that work's tools. The rules a tool can check, it checks itself and says why it refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { onPrompt } from '../../src/hooks/handlers.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { buildServer } from '../../src/mcp/server.ts';
import { ownNames } from '../../src/graph/names.ts';
import { commit } from '../../src/topics/apply.ts';
import { USE_CASES } from '../../src/threads/usecases.ts';
import { CLAUDE_SESSION, makeHome } from '../fixtures.ts';

async function connect() {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), () => {});
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  const server = buildServer(sql, { home: h.home, archive: h.archive, segments: '', index: '', pg: h.pg });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'journey', version: '0' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text;
  return { h, sql, client, call, ctx: { sql, archive: h.archive, home: h.home } };
}

test('every tool a use case names exists on the server', async () => {
  const { sql, client } = await connect();
  const have = new Set((await client.listTools()).tools.map((t) => t.name));
  for (const [name, u] of Object.entries(USE_CASES)) for (const t of u.tools) assert.ok(have.has(t), `${name}: ${t}`);
  await sql.close();
});

test("once the goal names its use case, each turn carries that use case's tools", async () => {
  const { sql, call, ctx } = await connect();
  const first = await onPrompt(ctx, {
    session_id: CLAUDE_SESSION,
    prompt: 'can you write up my call with Lena from this morning',
  });
  assert.match(first, /Use cases: build/, 'before it is named, the choices');
  assert.match(
    await call('set_goal', {
      session_id: CLAUDE_SESSION,
      goal: 'Write up the call with Lena and set her next steps',
      change: 'refine',
      use_case: 'followup',
    }),
    /followup/,
  );
  const next = await onPrompt(ctx, { session_id: CLAUDE_SESSION, prompt: 'add that she wants terms by Friday' });
  assert.match(next, /Use case: followup .*Tools: followup_context, draft_email/);
  await onPrompt(ctx, {
    session_id: CLAUDE_SESSION,
    prompt: 'goal: write up the Lena call and send her the terms by Friday',
  });
  assert.match(
    await onPrompt(ctx, { session_id: CLAUDE_SESSION, prompt: 'thanks, anything else?' }),
    /Use case: followup/,
    'the owner sharpening the goal keeps its use case',
  );
  await sql.close();
});

test('the build board: a card per piece of work, moved as it goes, the same from any machine and after a rebuild', async () => {
  const { h, sql, call } = await connect();
  await call('add_node', { type: 'topic', name: 'Garden app' });
  assert.match(await call('card', { title: 'Watering reminders', topic: 'nowhere' }), /existing topic/);
  const id = /card:[0-9a-f]{8}/.exec(
    await call('card', { title: 'Watering reminders', topic: 'garden-app', note: 'remind at dusk' }),
  )![0];
  assert.match(
    await call('board', { topic: 'garden-app' }),
    /## backlog\n- Watering reminders \(card:[0-9a-f]{8}\): remind at dusk/,
  );
  await call('card', { id, lane: 'doing', note: 'started on the schedule' });
  assert.match(
    await call('board'),
    /## doing\n- Watering reminders \(card:\w+, topic:garden-app\): started on the schedule/,
  );
  await call('card', { id, lane: 'done' });
  assert.equal(await call('board'), 'The board is empty.', 'done leaves the open board');
  assert.match(await call('card', { id: 'card:nope', lane: 'doing' }), /No card/);
  assert.match(await call('card', { id }), /a lane .* or a note/, 'nothing to change is said, not silently "noted"');
  assert.match(await call('board', { topic: 'nowhere' }), /No topic "nowhere"/);
  await deriveInto(sql, h.archive, true, () => {}); // a rebuild replays the archive's events
  assert.match(await call('board', { closed: true }), /## done\n- Watering reminders/);
  // a card linked to a second topic is listed once, under the newer; a merged topic's cards follow it
  await call('add_node', { type: 'topic', name: 'Yard' });
  await call('add_node', { type: 'topic', name: 'Home' });
  await call('card', { id, lane: 'next' });
  await call('link', { from: id, relation: 'part_of', to: 'yard' });
  assert.equal((await call('board')).match(/Watering reminders/g)?.length, 1);
  await commit(sql, h.archive, { type: 'topic.retire', slug: 'yard', into: 'home', at: new Date().toISOString() });
  assert.match(await call('board', { topic: 'home' }), /## next\n- Watering reminders/);
  await sql.close();
});

test("people's names are the owner's: a rename keeps the id and outlives a people rebuild", async () => {
  const { h, sql, call } = await connect();
  await sql.exec(`insert into people (id, name, aka) values ('p_rowan', 'mum', '{}')`); // a contact card's name
  await call('add_node', { type: 'person', name: 'Ollie Example' });
  assert.match(
    await call('add_node', { type: 'person', name: 'Rowan Vale', id: 'person:p_rowan', aka: ['Mum'] }),
    /Renamed person:p_rowan to Rowan Vale \(also Mum\)/,
  );
  await deriveInto(sql, h.archive, true, () => {}); // a rebuild replays the owner's names from the archive
  await sql.exec(`delete from people; insert into people (id, name, aka) values ('p_rowan', 'mum', '{}')`); // a people rebuild
  await ownNames(sql);
  assert.equal(
    (await sql.query('select name from people where id = $1', ['p_rowan'])).rows[0].name,
    'Rowan Vale',
    "the owner's name outlives the rebuild",
  );
  assert.match(await call('add_node', { type: 'person', name: 'X Y', id: 'person:nobody' }), /No node/);
  await sql.close();
});
