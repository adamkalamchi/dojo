// Journey: every owner message arrives with cited evidence from everything captured, and the current
// topic's memory, without repeating what this conversation was already shown.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql, type Sql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { applyEvents } from '../../src/topics/apply.ts';
import { recordEvents } from '../../src/topics/events.ts';
import { CLAUDE_SESSION, makeHome } from '../fixtures.ts';

const quiet = () => {};
/** Anthropic's batch service, answering each prompt at once; `asked` keeps the prompts in order. */
function fakeBatches(reply: (prompt: string) => unknown) {
  const asked: string[] = [];
  let sent: { custom_id: string; params: { model: string; messages: { content: string }[] } }[] = [];
  const b = {
    create: async (x: { requests: typeof sent }) => {
      sent = x.requests;
      asked.push(...sent.map((q) => `${q.params.model}\n${q.params.messages[0].content}`));
      return { id: 'b' };
    },
    retrieve: async () => ({ processing_status: 'ended' }),
    results: async () =>
      (async function* () {
        for (const q of sent)
          yield {
            custom_id: q.custom_id,
            result: {
              type: 'succeeded',
              message: {
                usage: { input_tokens: 10, output_tokens: 5 },
                content: [{ type: 'text', text: JSON.stringify(reply(q.params.messages[0].content)) }],
              },
            },
          };
      })(),
  };
  return { b: b as never, asked };
}

test('a message brings related evidence and the topic memory once per conversation', async () => {
  const { enrich: start, words } = await import('../../src/hooks/enrich.ts');
  const enrich = (sql: Sql, session: string, prompt: string, topic: string | null, goal: string | null) =>
    start(sql, session, prompt, Promise.resolve(goal))(topic);
  assert.deepEqual(
    words('What did we decide about the falcon launch, and who was there?'),
    ['decide', 'falcon', 'launch'],
    'its content words',
  );
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'falcon', name: 'Falcon' },
    {
      type: 'memory.write',
      subject: 'topic:falcon',
      text: 'Falcon ships in spring [1].',
      at: '2026-01-05T00:00:00Z',
      sources: [],
    },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  const first = await enrich(
    sql,
    'new-chat',
    'Remind me what the falcon launch code was, I need it today.',
    'falcon',
    null,
  );
  assert.match(first, /Topic memory, Falcon[\s\S]*ships in spring/);
  assert.match(first, new RegExp(`amber-seven[^\\n]*\\(id=${CLAUDE_SESSION}\\)`), 'evidence is cited by session id');
  const again = await enrich(
    sql,
    'new-chat',
    'Remind me what the falcon launch code was, I need it today.',
    'falcon',
    null,
  );
  assert.equal(again, '', 'nothing already shown in this conversation is repeated');
  assert.equal(
    await enrich(sql, 'new-chat', 'And the falcon code, remind me?', 'falcon', null),
    '',
    'a follow-up naming nothing new searches nothing',
  );
  assert.deepEqual(words("Okay yeah, keep going, tell me more, that's great"), [], 'spoken filler names nothing');
  assert.doesNotMatch(
    await enrich(sql, CLAUDE_SESSION, 'what is the falcon launch code again please', null, null),
    /id=11111111/,
    'never the conversation itself',
  );
  assert.equal(await enrich(sql, 'x', 'ok', null, null), '', 'short replies get nothing');
  await sql.close();
});

test('words found almost everywhere are dropped from the search, so enrichment stays fast', async () => {
  const { enrich: start } = await import('../../src/hooks/enrich.ts');
  const enrich = (sql: Sql, session: string, prompt: string, topic: string | null, goal: string | null) =>
    start(sql, session, prompt, Promise.resolve(goal))(topic);
  const { refreshLexicon, distinctive } = await import('../../src/index/lexicon.ts');
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  assert.deepEqual(
    await distinctive(sql, ['summaries', 'falcon']),
    ['summaries', 'falcon'],
    'before the first count, every word is kept',
  );
  await sql.query(`insert into sessions (id, provider) values ('bulk', 'claude-code')`);
  await sql.query(
    `insert into turns (id, session_id, provider, role, text, text_hash) select 'b' || g, 'bulk', 'claude-code', 'user', 'summaries of things ' || g, 'b' || g from generate_series(1, 1500) g`,
  );
  assert.ok((await refreshLexicon(sql)) > 0);
  assert.deepEqual(
    await distinctive(sql, ['summaries', 'falcon', 'launch']),
    ['falcon', 'launch'],
    'the common word goes; rarest first',
  );
  assert.deepEqual(await distinctive(sql, ['summaries']), [], 'nothing distinctive: no keyword query');
  await sql.query(
    `insert into turns (id, session_id, provider, role, text, text_hash) select 'n' || g, 'bulk', 'claude-code', 'user', 'non things ' || g, 'n' || g from generate_series(1, 1500) g`,
  );
  await refreshLexicon(sql);
  assert.deepEqual(
    await distinctive(sql, ['non-compete', 'summaries']),
    ['non-compete'],
    'a hyphenated word counts by its specific part',
  );
  assert.match(
    await enrich(sql, 'chat-2', 'summaries of the falcon launch code please', null, null),
    /amber-seven/,
    'still finds the record',
  );
  assert.equal(
    await enrich(sql, 'chat-3', 'summaries summaries summaries', null, null),
    '',
    'only common words: nothing, and no error',
  );
  await refreshLexicon(sql);
  assert.ok(
    (await sql.query<{ n: number }>('select count(*)::int n from lexicon')).rows[0].n > 0,
    'a second refresh replaces, not appends',
  );
  const { warmSinceRestart } = await import('../../src/index/warm.ts');
  assert.match(await warmSinceRestart(sql), /not installed|pages/, 'warming never fails where pg_prewarm is absent');
  assert.equal(await warmSinceRestart(sql), 'already in memory', 'a restart of dojo alone reloads nothing');
  await sql.close();
});

test('every meeting gets a card written with what the memory knows; messages and summaries read the card, never the whole transcript', async () => {
  const { enrich: start } = await import('../../src/hooks/enrich.ts');
  const enrich = (sql: Sql, session: string, prompt: string, topic: string | null, goal: string | null) =>
    start(sql, session, prompt, Promise.resolve(goal))(topic);
  const { batchCards, needCards } = await import('../../src/memory/records.ts');
  const { material } = await import('../../src/memory/evidence.ts');
  const h = makeHome();
  const at = '2026-01-05T00:00:00Z';
  await recordEvents(h.archive, [
    { type: 'node.define', id: 'person:rowan', nodeType: 'person', name: 'Rowan Vale', note: null, at },
    { type: 'edge.add', src: 'person:rowan', rel: 'in', dst: 'plaud:kiln', note: null, by: 'owner', at },
    {
      type: 'memory.write',
      subject: 'person:rowan',
      text: 'Rowan runs the kiln vendor and quotes high.',
      at,
      sources: [],
    },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  writeFileSync(join(h.home, 'budgets.json'), JSON.stringify({ dream: { max_usd: 1, approved_at: 'x' } }));
  await sql.query(`insert into sessions (id, provider, title, last_at) values ('plaud:kiln', 'plaud', 'Kiln vendor call', now() - interval '2 hours'),
    ('short', 'notes', 'Hallway note', now() - interval '2 hours'), ('event:kiln', 'calendar', 'Kiln vendor call', now() - interval '150 minutes'), ('chat', 'claude-code', 'Long chat', now() - interval '2 hours')`);
  await sql.query(`insert into turns (id, session_id, provider, role, at, text, text_hash) select 'k' || g, 'plaud:kiln', 'plaud', 'user', now() - (200 - g) * interval '1 minute',
    case g when 1 then 'Speaker 1: the heron kiln quote is twelve thousand' when 190 then 'Speaker 2: we can ship the heron kiln in March' else 'Speaker 1: filler talk about nothing much at all ' || g || repeat(' and so on', 10) end, 'k' || g from generate_series(1, 190) g`);
  await sql.query(
    `insert into turns (id, session_id, provider, role, text, text_hash) values ('s1', 'short', 'notes', 'doc', 'quick hello', 's1')`,
  );
  await sql.query(`insert into companies values ('co:heronkiln.test', 'Heron Kiln Co', 'heronkiln.test', 2, 2, now())`); // a name dojo knows from the owner's email
  await sql.query(
    `insert into turns (id, session_id, provider, role, text, text_hash) select 'c' || g, 'chat', 'claude-code', 'user', repeat('chat words ', 200), 'c' || g from generate_series(1, 10) g`,
  );
  assert.deepEqual(
    (await needCards(sql, 10)).map((r) => r.id),
    ['plaud:kiln'],
    'the meeting: a short note and chats need no card',
  );
  const scope = (topics: string[], since = '2999-01-01') => needCards(sql, 10, { providers: ['plaud'], topics, since });
  assert.deepEqual(await scope([]), [], 'a scope leaves out an old meeting under none of its topics');
  assert.deepEqual((await scope(['plaud:kiln'])).length, 1, 'one the scope names by its id is in');
  await sql.query(`insert into filing (session_id, topic, how) values ('plaud:kiln', 'alpha', 'import')`);
  assert.deepEqual((await scope(['alpha'])).length, 1, 'one filed under a topic in the scope is in');
  await sql.query(`delete from filing where session_id = 'plaud:kiln'`);
  assert.deepEqual((await scope([], '2000-01-01')).length, 1, 'and so is every meeting from its day on');
  const { b, asked } = fakeBatches((p) =>
    p.startsWith('Clean one record')
      ? {
          speakers: [
            { label: 'Speaker 1', name: 'Rowan Vale' },
            { label: 'Speaker 9', name: 'Nobody' },
          ],
          corrections: [
            { heard: 'heron kiln', name: 'Heron Kiln Co' },
            { heard: 'blue kiln', name: 'Blue' },
            { heard: 'filler', name: 'Fuller Labs' },
          ],
          facts: [
            {
              who: 'Rowan Vale',
              kind: 'number',
              fact: 'Rowan Vale quoted twelve thousand for the kiln.',
              quote: 'the heron kiln quote is twelve thousand',
            },
            {
              who: 'Rowan Vale',
              kind: 'commitment',
              fact: 'Rowan Vale will ship it in January.',
              quote: 'we can ship the heron kiln in January',
            },
          ],
        }
      : { card: 'Rowan Vale quoted twelve thousand for the heron kiln; it ships in March.' },
  );
  const step = async () => batchCards({ sql, archive: h.archive, home: h.home }, b, await needCards(sql, 10));
  assert.match(await step(), /1 sent \(1 cleanings\)/, 'cleaned first, through the batch service');
  assert.match(await step(), /clean plaud:kiln: 1 facts, 1 speakers/);
  assert.match(await step(), /1 sent \(0 cleanings\)/, 'then the card, from the filed cleaning');
  assert.match(await step(), /card plaud:kiln: written/);
  const [clean, card] = asked;
  assert.match(clean, /^claude-sonnet-5-5\n/, 'a meeting is cleaned and carded by Sonnet');
  assert.match(clean, /^\* Rowan Vale \(person/m, 'cleaned against the graph: who is in the record is starred');
  assert.match(
    clean,
    /made this recording\. It is of the calendar event "Kiln vendor call"/,
    "speakers are worked out from the meeting's calendar event",
  );
  assert.match(
    clean,
    /twelve thousand[\s\S]*filler talk about nothing much at all 95[\s\S]*ship the heron kiln in March/,
    'from the whole record',
  );
  assert.match(card, /Rowan Vale quoted twelve thousand/, 'the card is written from the facts');
  assert.doesNotMatch(
    card,
    /January|runs the kiln vendor/,
    'never a fact whose words are not in the record, nor other memories',
  );
  assert.match(
    card,
    /Rowan Vale: the Heron Kiln Co quote/,
    'the card reads the record with its speakers named and names corrected',
  );
  const kept = JSON.parse(
    (await sql.query<{ text: string }>("select text from memories where subject = 'clean:plaud:kiln'")).rows[0].text,
  );
  assert.deepEqual(
    [kept.speakers.length, kept.corrections.length, kept.facts.length],
    [1, 1, 1],
    'a label, a heard name or a quote the record does not hold is dropped, and so is a name dojo does not know',
  );
  assert.deepEqual(await needCards(sql, 10), [], 'a current card is not written again');
  await sql.query(
    `update memories set text = jsonb_set(text::jsonb, '{v}', '1')::text where subject = 'clean:plaud:kiln'`,
  );
  assert.deepEqual(await needCards(sql, 10), [], 'new cleaning rules alone never clean or card a past meeting again');
  await sql.query(`update memories set text = $1, at = at + interval '1 day' where subject = 'clean:plaud:kiln'`, [
    JSON.stringify(kept),
  ]);
  assert.deepEqual(
    (await needCards(sql, 10)).map((r) => r.id),
    ['plaud:kiln'],
    'nor one older than its cleaning',
  );
  await sql.query(`update memories set at = at - interval '1 day' where subject = 'clean:plaud:kiln'`);
  assert.equal(await step(), '', 'and nothing more is sent');
  const got = await enrich(sql, 'chat-k', 'what did the vendor say about the heron kiln quote', null, null);
  assert.match(got, /Rowan Vale quoted twelve thousand[^\n]*\(id=plaud:kiln\)/, 'the message carries the card');
  assert.doesNotMatch(got, /filler talk/, 'never the transcript');
  const m = await material(
    sql,
    { id: 'person:rowan', kind: 'person', key: 'person:rowan', name: 'Rowan Vale', facet: 'about' },
    null,
  );
  assert.match(
    m[0].text,
    /^Record card: Rowan Vale quoted/,
    'a summary reads the card, not the ends of the transcript',
  );
  await sql.query(
    `insert into sessions (id, provider, title, last_at) values ('granola:hi', 'granola', 'Quick hello', now() - interval '1 hour')`,
  );
  await sql.query(
    `insert into turns (id, session_id, provider, role, text, text_hash) values ('h1', 'granola:hi', 'granola', 'doc', 'Me: hi', 'h1')`,
  );
  assert.deepEqual(
    (await needCards(sql, 10)).map((r) => r.id),
    ['granola:hi'],
    'a meeting of any length gets a card',
  );
  await sql.close();
});

// Ada Quill and Bo Fenn, Aida Quil and Bo Fen as a transcript mishears them, and Quill Group are invented: test/world.ts declares them.
test('names no lookup settles are listed for the owner, whose answers, given together, all correct the cleaning and have the card written again', async (t) => {
  const { batchCards, needCards } = await import('../../src/memory/records.ts');
  const { applyAnswers, askNames, unsettled } = await import('../../src/memory/unsettled.ts');
  const { settled } = await import('../../src/memory/who.ts');
  process.env.BRAVE_API_KEY = 'x';
  t.mock.method(globalThis, 'fetch', async () => Response.json({})); // the web knows none of them
  const h = makeHome(),
    sql = await openSql(h.pg),
    c = { sql, archive: h.archive, home: h.home };
  await deriveInto(sql, h.archive, false, quiet);
  writeFileSync(join(h.home, 'budgets.json'), JSON.stringify({ dream: { max_usd: 1, approved_at: 'x' } }));
  await sql.query(`insert into sessions (id, provider, title, last_at) values
    ('granola:quill', 'granola', 'Kiln call', now() - interval '2 hours'), ('granola:empty', 'granola', 'Nothing said', now() - interval '3 hours')`);
  await sql.query(`insert into turns (id, session_id, provider, role, text, text_hash) values
    ('q1', 'granola:quill', 'granola', 'doc', 'Them: Aida Quil and Bo Fen of Quill Group will send the kiln quote', 'q1'), ('e1', 'granola:empty', 'granola', 'doc', 'Me: hm', 'e1')`);
  const { b, asked } = fakeBatches((p) =>
    !p.startsWith('Clean one record')
      ? { card: 'A card.' }
      : {
          speakers: [],
          corrections: [],
          unsure: ['Aida Quil', 'Bo Fen', 'Quill Group'].map((heard) => ({ heard, about: 'kiln vendor' })),
          facts: p.includes('Aida Quil')
            ? ['Aida Quil', 'Bo Fen'].map((who) => ({
                who,
                kind: 'commitment',
                fact: `${who} will send it.`,
                quote: 'will send the kiln quote',
              }))
            : [],
        },
  );
  const step = async () => batchCards(c, b, await needCards(sql, 10));
  assert.match(await step(), /2 sent \(2 cleanings\)/);
  await step();
  assert.deepEqual(
    (await needCards(sql, 10)).map((r) => r.id),
    ['granola:quill'],
    'a record with nothing in it is not cleaned again',
  );
  await step();
  await step();
  assert.deepEqual(
    (await unsettled(sql)).map((l) => l.replace(/\d{4}-\d\d-\d\d/, 'day')),
    [
      '1. "Aida Quil" (kiln vendor), Kiln call, day',
      '2. "Bo Fen" (kiln vendor), Kiln call, day',
      '3. "Quill Group" (kiln vendor), Kiln call, day',
    ],
  );
  const sent: string[] = [];
  await askNames(sql, 'granola:quill', async (_kind, text) => !!sent.push(text));
  assert.match(sent[0], /meeting just summarized\?\n1\. "Aida Quil" \(kiln vendor\), Kiln call/, 'asked right after');
  const at = new Date().toISOString(),
    said = { type: 'statement.add', facet: 'about', by: 'owner', at } as const;
  await applyEvents(sql, [
    { type: 'node.define', id: 'person:ada', nodeType: 'person', name: 'Ada Quill', note: null, at },
    { type: 'node.define', id: 'person:bo', nodeType: 'person', name: 'Bo Fenn', note: null, at },
    { ...said, id: 'a1', node: 'person:ada', text: 'heard as "Aida Quil"' },
    { ...said, id: 'a2', node: 'person:bo', text: 'heard as "Bo Fen"' },
    { ...said, id: 'a3', node: 'skip', text: 'heard as "Quill Group"' },
  ]);
  assert.deepEqual(await unsettled(sql), [], 'answered or skipped, a name is never asked again');
  await applyAnswers(c);
  assert.match(await step(), /1 sent \(0 cleanings\)/, 'only the card is written again');
  assert.match(asked.at(-1)!, /Ada Quill: Ada Quill will send it/, 'from facts with the name put right');
  assert.match(asked.at(-1)!, /Bo Fenn: Bo Fenn will send it/, 'and the name answered with it');
  await step();
  await applyAnswers(c);
  assert.deepEqual(await needCards(sql, 10), [], 'once');
  const cleaned = async () =>
    (await sql.query("select max(at)::text t from memories where subject like 'clean:%'")).rows[0].t;
  const last = await cleaned();
  await applyAnswers(c);
  assert.equal(await cleaned(), last, 'no new answer or cleaning: the pass rewrites nothing');
  const fen = `(select text::jsonb -> 'corrections' from memories where subject = 'clean:granola:quill') @> '[{"heard": "Bo Fen", "name": "Bo Fenn"}]' ok`;
  await sql.query(
    `update memories set text = replace(text, '"name":"Bo Fenn"', '"name":"Fix names"'), at = now() where subject = 'clean:granola:quill'`, // cleaned again, wrongly
  );
  assert.equal((await sql.query<{ ok: boolean }>(`select ${fen}`)).rows[0].ok, false);
  await applyAnswers(c);
  assert.equal(
    (await sql.query<{ ok: boolean }>(`select ${fen}`)).rows[0].ok,
    true,
    'a cleaning that gave the name wrongly is redone',
  );
  const later = new Date(Date.now() + 1000).toISOString();
  await applyEvents(sql, [
    { ...said, id: 'a4', node: 'skip', text: 'heard as "Aida Quil"', at: later },
    { type: 'node.define', id: 'card:fix', nodeType: 'card', name: 'Fix names', note: null, at: later },
    { ...said, id: 'a5', node: 'card:fix', text: 'the owner says Bo Fenn was heard as "Bo Fen"', at: later },
  ]);
  assert.deepEqual(
    (await settled(sql)).map((x) => x.name),
    ['Bo Fenn'],
    'a later skip withdraws an answer; a build card telling of an answer is none',
  );
  await sql.close();
});

test('who a recording is of comes from lookups: the calendar event near its start that fits it, the same call\'s other copy, "Them" from the title', async () => {
  const { whoIs, knownSpeakers } = await import('../../src/memory/who.ts');
  const h = makeHome(),
    sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  const t = (m: number) => new Date(Date.parse('2026-01-05T15:00:00Z') + m * 60e3).toISOString();
  await sql.query(
    `insert into sessions (id, provider, title, started_at, last_at) values
    ('cal:standup', 'calendar', 'Open: Standup', $1, $1), ('cal:wren', 'calendar', 'Wren / Owner', $2, $2),
    ('granola:max', 'granola', 'Max Fennel', $1, $1), ('granola:wren', 'granola', 'Wren Ito', $2, $2), ('meet:wren', 'google-meet', 'abc-def', $3, $3)`,
    [t(0), t(30), t(32)],
  );
  await sql.query(
    `insert into turns (id, session_id, provider, role, text, text_hash) values ('w1', 'meet:wren', 'google-meet', 'doc', 'Action Items: none\nWren Ito: hello\nOwner Person: hi\nWren Ito: so\nOwner Person: ok', 'w1')`,
  );
  await sql.query(
    `insert into people (id, name) values ('wren', 'Wren Ito'), ('max', 'Max Fennel'), ('kit', 'Kit Lane')`,
  );
  await sql.query(
    `insert into person_ids (person_id, kind, value) values ('wren', 'email', 'wren@x.test'), ('kit', 'email', 'kit@x.test')`,
  );
  await sql.query(
    `insert into session_ids (session_id, kind, value, role) values ('cal:wren', 'email', 'wren@x.test', 'attendee'), ('cal:standup', 'email', 'kit@x.test', 'attendee')`,
  );
  const text = 'Me: so Kit said hello\nThem: yes';
  const w = await whoIs(sql, { id: 'granola:wren', title: 'Wren Ito', at: t(30), start: t(30) }, text);
  assert.equal(
    w.event?.title,
    'Wren / Owner',
    'the event whose invitee the note is titled after, not the standup a neighbouring call is nearer to',
  );
  assert.deepEqual(w.heard, ['Wren Ito', 'Owner Person'], 'the Meet copy of the same call names its speakers');
  assert.deepEqual(knownSpeakers(text, 'Owner Person', 'Wren Ito', w), [
    { label: 'Me', name: 'Owner Person' },
    { label: 'Them', name: 'Wren Ito' },
  ]);
  await sql.query(
    `insert into companies values ('co:quillgroup.test', 'Quillgroup', 'quillgroup.test', 4, 9, $1), ('co:fullerlabs.test', 'Fuller Labs', 'fullerlabs.test', 2, 2, $1),
    ('co:kolldata.test', 'Kolldata', 'kolldata.test', 9, 90, '2020-01-01'), ('co:kwillgroup.test', 'Kwillgroup', 'kwillgroup.test', 5, 5, '2019-01-01')`,
    [t(0)],
  );
  const s = await whoIs(
    sql,
    { id: 'granola:wren', title: 'Wren Ito', at: t(30), start: t(30) },
    'Me: we met Kwil on Tuesday and Fuller Labs too',
  );
  assert.deepEqual(
    s.sounds,
    [{ heard: 'Kwil', name: 'Kwill Group or KOLL Data' }],
    "a misheard word sounds like companies in the owner's email, named by their domains: the nearest spelling first, then the one the owner dealt with nearest the date; a rarely seen one is no hint",
  );
  assert.equal(s.titled, 'Wren Ito', 'the note is titled after a person dojo knows');
  const call =
    "Speaker 1: Hi Rowan, how are you?\nSpeaker 2: Good, thanks.\nSpeaker 1: I'm Kit, by the way.\nSpeaker 2: Great to meet you, Kit.\nSpeaker 1: Rowan, what is the plan?\nSpeaker 2: We ship in March.";
  assert.deepEqual(
    knownSpeakers(call, 'Rowan Vale', null, {
      ...w,
      event: { title: 'x', at: t(0), invitees: ['Kit Lane'], domains: [] },
      heard: [],
    }),
    [
      { label: 'Speaker 1', name: 'Kit Lane' },
      { label: 'Speaker 2', name: 'Rowan Vale' },
    ],
    'an introduction names the speaker; a name said to someone names whoever answers, never the one saying it',
  );
  const m = await whoIs(sql, { id: 'granola:max', title: 'Max Fennel', at: t(0), start: t(0) }, 'Me: hi Kit');
  assert.equal(
    m.event?.title,
    'Open: Standup',
    'a neighbouring call does not take an event this one started nearer to',
  );
  await sql.close();
});

test('what a hook adds stays under the size Claude Code shows whole, cutting the least important part first', async () => {
  const { fit, HOOK_MAX } = await import('../../src/hooks/handlers.ts');
  const evidence = Array.from({ length: 400 }, (_, i) => `[${i}] a record line`).join('\n');
  const out = fit(['persona', 'goal', evidence, 'style check'], [2], '\n');
  assert.ok(out.length <= HOOK_MAX);
  assert.match(
    out,
    /^persona\ngoal\n\[0\][\s\S]*a record line\nstyle check$/,
    'the rest stays whole; the cut part ends at a line',
  );
  assert.equal(fit(['a', 'b'], [0], '\n'), 'a\nb', 'nothing cut when it fits');
});
