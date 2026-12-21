// Journey: "what do I owe?" is answered from what dojo already knows. A call's commitments and an email or text left
// on an open question become loops; later contact the right way round marks one answered; the owner closes the rest.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeLoop, loopsText, openLoops } from '../../src/act/loops.ts';
import { openSql, type Sql } from '../../src/index/db.ts';
import { makeHome } from '../fixtures.ts';

const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();

async function record(sql: Sql, id: string, provider: string, at: string, people: [string, string][]) {
  await sql.query('insert into sessions (id, provider, started_at, last_at) values ($1, $2, $3, $3)', [
    id,
    provider,
    at,
  ]);
  for (const [kind, value] of people)
    await sql.query("insert into session_ids (session_id, kind, value, role) values ($1, $2, $3, 'to')", [
      id,
      kind,
      value,
    ]);
}
const say = (sql: Sql, session: string, id: string, at: string, text: string) =>
  sql.query(
    "insert into turns (id, session_id, provider, role, at, text, text_hash) values ($1, $2, 'x', 'doc', $3, $4, md5($4))",
    [id, session, at, text],
  );

async function world(sql: Sql) {
  await sql.query(
    "insert into people (id, name, me) values ('p0', 'Rowan Vale', true), ('p1', 'Kit Lane', false), ('p2', 'Lena Park', false)",
  );
  await sql.query(`insert into person_ids values ('p0', 'email', 'rowan@x.example'), ('p1', 'email', 'kit@x.example'),
    ('p1', 'phone', '+15550100'), ('p2', 'email', 'lena@x.example')`);
  // A call with Kit: Rowan will send the kiln quote, Kit will book the firing slot.
  await record(sql, 'granola:kiln', 'granola', ago(5), [
    ['email', 'kit@x.example'],
    ['email', 'rowan@x.example'],
  ]);
  const facts = [
    { who: 'Rowan Vale', kind: 'commitment', fact: 'Rowan will send Kit the kiln quote.', quote: 'I will send it' },
    { who: 'Kit Lane', kind: 'commitment', fact: 'Kit will book the firing slot.', quote: 'I will book it' },
    { who: 'Kit Lane', kind: 'position', fact: 'Kit prefers mornings.', quote: 'mornings' },
  ];
  await sql.query("insert into memories (subject, text, at) values ('clean:granola:kiln', $1, now())", [
    JSON.stringify({ v: 9, speakers: [], corrections: [], facts }),
  ]);
  // Rowan asked Lena a question by email four days ago; no answer since.
  await record(sql, 'email:q1', 'email', ago(4), [
    ['email', 'lena@x.example'],
    ['email', 'rowan@x.example'],
  ]);
  await say(
    sql,
    'email:q1',
    'email:q1',
    ago(4),
    'From: Rowan Vale <rowan@x.example>\nTo: lena@x.example\nSubject: Glaze\n\nCan you confirm the glaze order by Friday?',
  );
}

test('a call and an unanswered question become loops; later contact answers them; the owner closes the rest', async () => {
  const h = makeHome();
  const sql = await openSql(h.pg);
  await world(sql);
  let loops = await openLoops(sql);
  const what = (yours: boolean) => loops.filter((l) => l.yours === yours && !l.done).map((l) => l.what);
  assert.deepEqual(what(true), ['Rowan will send Kit the kiln quote.'], 'only commitments, not positions');
  assert.deepEqual(what(false), ['Can you confirm the glaze order by Friday?', 'Kit will book the firing slot.']);
  // Rowan texts Kit the next day: Rowan's commitment reads as answered, Kit's stays waited on.
  await record(sql, 'imessage:kit', 'imessage', ago(3), [['phone', '+15550100']]);
  await say(sql, 'imessage:kit', 'imessage:1', ago(3), 'Me: here is the quote');
  loops = await openLoops(sql);
  assert.match(loops.find((l) => l.yours)?.done ?? '', /^imessage:kit/);
  assert.deepEqual(what(false), ['Can you confirm the glaze order by Friday?', 'Kit will book the firing slot.']);
  // The owner says the glaze is settled: it goes, kept as their statement on Lena.
  const glaze = loops.find((l) => l.what.startsWith('Can you'))!;
  await closeLoop(sql, h.archive, glaze.id, 'settled by phone');
  loops = await openLoops(sql);
  assert.ok(!loops.some((l) => l.id === glaze.id));
  const said = await sql.query<{ node: string; text: string }>(
    "select node, text from statement_facts where id like 'loop:%'",
  );
  assert.equal(said.rows[0].node, 'person:p2');
  assert.match(loopsText(loops), /## Waiting on them\n- Kit Lane · Kit will book the firing slot\./);
  await sql.close();
});
