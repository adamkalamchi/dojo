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

const HANDOFF =
  'Great to meet you! I am traveling at the moment but introducing you to a colleague who would be happy to connect.';

async function world(sql: Sql) {
  await sql.query(
    "insert into people (id, name, me) values ('p0', 'Rowan Vale', true), ('p1', 'Kit Lane', false), ('p2', 'Lena Park', false), ('p3', 'Avery Quinn', false)",
  );
  await sql.query(`insert into person_ids values ('p0', 'email', 'rowan@x.example'), ('p1', 'email', 'kit@x.example'),
    ('p1', 'phone', '+15550100'), ('p2', 'email', 'lena@x.example'), ('p3', 'email', 'avery@x.example')`);
  // A call with Kit: Rowan will send the kiln quote, Kit will book the firing slot.
  await record(sql, 'granola:kiln', 'granola', ago(5), [
    ['email', 'kit@x.example'],
    ['email', 'rowan@x.example'],
  ]);
  const facts = [
    { who: 'Rowan Vale', kind: 'commitment', fact: 'Rowan will send Kit the kiln quote.', quote: 'I will send it' },
    { who: 'Kit Lane', kind: 'commitment', fact: 'Kit will book the firing slot.', quote: 'I will book it' },
    { who: 'Kit Lane', kind: 'position', fact: 'Kit prefers mornings.', quote: 'mornings' },
    // Noise a cleaning can call a commitment: a promise to refrain, a stance with nothing to deliver.
    { who: 'Kit Lane', kind: 'commitment', fact: 'Kit asked Rowan not to mention him.', quote: 'leave me out' },
    { who: 'Rowan Vale', kind: 'commitment', fact: 'Rowan is free all of January.', quote: 'free all month' },
    { who: 'Kit Lane', kind: 'commitment', fact: 'Kit promised to send the glaze list.', quote: 'I promise' },
    { who: 'Them', kind: 'commitment', fact: 'The other speaker will share the price list.', quote: 'I will share it' },
  ];
  await sql.query("insert into memories (subject, text, at) values ('clean:granola:kiln', $1, now())", [
    JSON.stringify({ v: 9, speakers: [], corrections: [], facts }),
  ]);
  // Avery handed Rowan on to a colleague after Rowan wrote: no question mark, still Rowan's move.
  await record(sql, 'email:h1', 'email', ago(1), [
    ['email', 'avery@x.example'],
    ['email', 'rowan@x.example'],
  ]);
  await say(
    sql,
    'email:h1',
    'email:h1a',
    ago(2),
    'From: Rowan Vale <rowan@x.example>\nSubject: Hi\n\nWould love to connect.',
  );
  await say(sql, 'email:h1', 'email:h1b', ago(1), `From: Avery Quinn <avery@x.example>\nSubject: Re: Hi\n\n${HANDOFF}`);
  // A long thank-you from Avery in another thread asks nothing of Rowan.
  await record(sql, 'email:h2', 'email', ago(1), [['email', 'avery@x.example']]);
  await say(
    sql,
    'email:h2',
    'email:h2a',
    ago(2),
    'From: Rowan Vale <rowan@x.example>\nSubject: Notes\n\nHere are my notes.',
  );
  const thanks = 'Thanks so much, I really appreciated your help with everything this week and the notes too.';
  await say(
    sql,
    'email:h2',
    'email:h2b',
    ago(1),
    `From: Avery Quinn <avery@x.example>\nSubject: Re: Notes\n\n${thanks}`,
  );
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
  assert.deepEqual(what(true), [HANDOFF, 'Rowan will send Kit the kiln quote.'], 'promises to deliver, not stances');
  assert.deepEqual(what(false), [
    'Can you confirm the glaze order by Friday?',
    'Kit will book the firing slot.',
    'Kit promised to send the glaze list.',
    'The other speaker will share the price list.',
  ]);
  assert.equal(
    loops.find((l) => l.what.startsWith('The other'))?.who,
    'Kit Lane',
    'an unnamed speaker is the person on the call',
  );
  assert.deepEqual(
    loops.filter((l) => l.record === 'email:h1').map((l) => [l.yours, l.what]),
    [[true, HANDOFF]],
    "an introduction with no question is still the owner's move",
  );
  // Rowan texts Kit the next day: Rowan's commitment reads as answered, Kit's stays waited on.
  await record(sql, 'imessage:kit', 'imessage', ago(3), [['phone', '+15550100']]);
  await say(sql, 'imessage:kit', 'imessage:1', ago(3), 'Me: here is the quote');
  loops = await openLoops(sql);
  assert.match(loops.find((l) => l.what.startsWith('Rowan will'))?.done ?? '', /^imessage:kit/);
  assert.deepEqual(what(false), [
    'Can you confirm the glaze order by Friday?',
    'Kit will book the firing slot.',
    'Kit promised to send the glaze list.',
    'The other speaker will share the price list.',
  ]);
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
