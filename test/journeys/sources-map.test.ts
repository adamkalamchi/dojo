// Journey: the index is built from primary data only, each real thing once (docs/sources.md): copies of one email,
// event or meeting fold into one record, chats that are not the owner's go, and capture keeps whole records.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendRecords, withArchive } from '../../src/archive/serial.ts';
import { captureGranola } from '../../src/collector/api.ts';
import { captureGrokCli } from '../../src/sources/chat-stores.ts';
import { openSql, save, state, type Sql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { normalize } from '../../src/index/normalize/index.ts';
import { makeHome } from '../fixtures.ts';

const j = JSON.stringify;
const quiet = () => {};
test('an event at midnight is read as a date, so an unflagged all-day copy still merges; other times do not', async () => {
  process.env.DOJO_OWNER = JSON.stringify({ timezone: 'Pacific/Auckland' }); // the owner's calendar zone, a setting
  const { eventKey } = await import('../../src/index/normalize/calendar.ts');
  const day = eventKey('Kiln Day', null, '2031-03-11');
  assert.equal(eventKey('kiln day', '2031-03-11T00:00:00Z'), day, 'UTC midnight, not flagged all-day');
  assert.equal(eventKey('Kiln Day', '2031-03-10T11:00:00Z'), day, "midnight in the owner's zone (NZDT)");
  assert.notEqual(
    eventKey('Clay Run', '2031-03-11T09:15:00Z'),
    eventKey('Clay Run', '2031-03-11T14:40:00Z'),
    'two trips the same day stay two',
  );
  assert.notEqual(eventKey('Kiln Day', null, '2031-03-12'), day, 'another day is another event');
  delete process.env.DOJO_OWNER;
});

test('when a later copy becomes the email, an id cited before still opens it and what a summary read stays read', async () => {
  const { sessionTurns } = await import('../../src/index/query.ts');
  const h = makeHome();
  const mail = (acct: string, id: string) => ({
    source: 'gmail',
    kind: 'json',
    key: `${acct}:${id}`,
    at: '2026-05-28T17:34:22Z',
    body: j({
      payload: {
        mimeType: 'text/plain',
        body: { data: Buffer.from('Numbers.').toString('base64url') },
        headers: [
          { name: 'From', value: 'lena@x.example' },
          { name: 'Subject', value: 'Q3' },
          { name: 'Message-ID', value: '<m-9@x.example>' },
        ],
      },
    }),
  });
  await appendRecords(h.archive, [mail('b@x.example', 'bbb2')]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  await sql.query("insert into memory_covered values ('person:p1', 'email:bbb2', now())");
  await appendRecords(h.archive, [mail('a@x.example', 'aaa1'), mail('c@x.example', 'ccc3')]);
  await deriveInto(sql, h.archive, false, quiet);
  assert.deepEqual(
    (await sql.query<{ id: string }>("select id from sessions where provider = 'email'")).rows.map((r) => r.id),
    ['email:aaa1'],
  );
  assert.equal(
    (await sessionTurns(sql, 'email:bbb2')).session?.id,
    'email:aaa1',
    'a cited copy opens the email it folded into',
  );
  assert.equal((await sql.query("select 1 from memory_covered where session_id = 'email:aaa1'")).rows.length, 1);
  await sql.close();
});

test('a Gmail thread is one record: every reply in order, a draft gone once sent, any message id opens it', async () => {
  const { sessionTurns } = await import('../../src/index/query.ts');
  const h = makeHome();
  const mail = (id: string, at: string, from: string, body: string, labelIds = ['INBOX']) => ({
    source: 'gmail',
    kind: 'json',
    key: `me@x.example:${id}`,
    at,
    body: j({
      threadId: 't1',
      labelIds,
      payload: {
        mimeType: 'text/plain',
        body: { data: Buffer.from(body).toString('base64url') },
        headers: [
          { name: 'From', value: from },
          { name: 'Subject', value: 'Kiln intro' },
        ],
      },
    }),
  });
  await appendRecords(h.archive, [
    mail('m1', '2026-05-01T10:00:00Z', 'kit@x.example', 'Connecting you two.'),
    mail('m2', '2026-05-01T11:00:00Z', 'me@x.example', 'thanks, movi', ['DRAFT']),
  ]);
  const sql = await openSql(h.pg);
  await sql.query("insert into people (id, name, me) values ('p0', 'Rowan Vale', true)");
  await sql.query("insert into person_ids values ('p0', 'email', 'me@x.example')");
  await deriveInto(sql, h.archive, false, quiet);
  const texts = async (id: string) => (await sessionTurns(sql, id)).turns.map((t) => t.text.split('\n').pop());
  assert.deepEqual(await texts('email:m2'), ['Connecting you two.', 'thanks, movi'], 'an unsent draft shows');
  await appendRecords(h.archive, [mail('m9', '2026-05-01T11:02:00Z', 'kit@x.example', 'Also, one more thing.')]);
  await deriveInto(sql, h.archive, false, quiet);
  assert.equal((await texts('email:m1')).length, 3, "the other side's reply leaves a draft the owner may still write");
  await appendRecords(h.archive, [
    mail('m3', '2026-05-01T11:05:00Z', 'me@x.example', 'thanks, to bcc. when works?', ['SENT']),
    mail('m4', '2026-05-02T09:00:00Z', 'lena@x.example', 'Tuesday works.'),
  ]);
  await deriveInto(sql, h.archive, false, quiet);
  assert.deepEqual(
    (await sql.query<{ id: string }>("select id from sessions where provider = 'email'")).rows.map((r) => r.id),
    ['email:m1'],
  );
  assert.deepEqual(await texts('email:m4'), [
    'Connecting you two.',
    'Also, one more thing.',
    'thanks, to bcc. when works?',
    'Tuesday works.',
  ]);
  await sql.close();
});

test('mail that arrives while a new reader re-reads every segment is indexed first, not after the backlog', async () => {
  const h = makeHome();
  const mail = (id: string, subject: string) => ({
    source: 'gmail',
    kind: 'message',
    key: `a@x.example:${id}`,
    at: '2031-03-10T12:00:00Z',
    body: j({ threadId: id, payload: { headers: [{ name: 'Subject', value: subject }], mimeType: 'text/plain' } }),
  });
  for (const id of ['old1', 'old2', 'old3']) await appendRecords(h.archive, [mail(id, `Kiln ${id}`)]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  // The stored state a reader's version bump leaves: every mail segment to read again, the backlog not yet begun.
  await save(sql, 'versions', { ...(await state<object>(sql, 'versions', {})), gmail: 0 });
  await deriveInto(sql, h.archive, false, quiet, -1);
  await appendRecords(h.archive, [mail('new1', 'Glaze order')]);
  const order: string[] = [];
  await deriveInto(sql, h.archive, false, (l: string) => order.push(l.split(' ')[1]));
  const newest = await withArchive(h.archive, async (a) => a.segments().at(-1));
  assert.equal(order.length, 4, 'the backlog is still read again');
  assert.equal(order[0], newest, 'the new mail goes first');
  await sql.close();
});

test("chats that are not the owner's (a harness's test runs, agent-to-agent briefs, by the owner's patterns) go; theirs stay", async () => {
  const { foldCopies } = await import('../../src/index/copies.ts');
  // The owner's settings name what is not theirs (owner().drop_chats): an invented harness and agent here.
  process.env.DOJO_OWNER = JSON.stringify({
    drop_chats: [
      '^\\s*harness fact: .*proof \\d{9,}.*$',
      '^\\s*reply ok( turn \\d+)?\\s*$',
      '^\\s*You are Kiln Watch\\M',
    ],
  });
  const h = makeHome();
  const sql = await openSql(h.pg);
  const chats: [string, string][] = [
    ['t1', 'harness fact: route fast path proof 1785076847248 cobalt mango'],
    ['t2', 'reply ok turn 3'],
    ['a1', 'You are Kiln Watch, a test agent. Read your brief.'],
    ['o1', 'Please remember to book the dentist'],
    ['o2', 'You are right, reply ok when done'],
    ['o3', 'please remember the exact time of my train to the coast on Friday'],
    ['o4', 'reply ok to Kit and say Tuesday works'],
    ['o5', 'Reply with only the key numbers from the Q3 board deck'],
    ['o6', 'Floor test results came back for the studio, what next?'],
    ['o7', 'Relay status: can you check whether the kiln camera relay is up'],
    ['o8', 'Remember the exact wording Kit used about the glaze quote'],
  ];
  for (const [id, text] of chats) {
    await sql.query("insert into sessions (id, provider) values ($1, 'claude')", [id]);
    await sql.query(
      "insert into turns (id, session_id, provider, role, at, text, text_hash) values ($1, $1, 'claude', 'user', now(), $2, md5($2))",
      [id, text],
    );
  }
  await foldCopies(sql);
  assert.deepEqual(
    (await sql.query<{ id: string }>('select id from sessions order by id')).rows.map((r) => r.id),
    ['o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7', 'o8'],
  );
  // The first message is the first said: line 9 comes before line 10 even when both carry the same time.
  await sql.query("insert into sessions (id, provider) values ('cc', 'claude-code')");
  await sql.query(`insert into turns (id, session_id, provider, role, at, text, text_hash) values
    ('cc:f:9', 'cc', 'claude-code', 'user', '2026-01-01', 'Help me plan the garden for spring', 'h9'), ('cc:f:10', 'cc', 'claude-code', 'user', '2026-01-01', 'reply ok', 'h10')`);
  const left = (await sql.query<{ id: string }>("select id from sessions where id in ('cc')")).rows.map((r) => r.id);
  assert.deepEqual(left, ['cc']);
  delete process.env.DOJO_OWNER;
  await sql.close();
});

test('two copies that a summary both read fold into one without a clash', async () => {
  const { foldCopies } = await import('../../src/index/copies.ts');
  const h = makeHome();
  const sql = await openSql(h.pg);
  await sql.query(
    "insert into sessions (id, provider) values ('email:a', 'email'), ('email:b', 'email'), ('email:k', 'email')",
  );
  await sql.query("insert into session_alias values ('email:a', 'email:k'), ('email:b', 'email:k')");
  await sql.query(
    "insert into memory_covered values ('person:p1', 'email:a', '2026-01-01'), ('person:p1', 'email:b', '2026-02-01')",
  );
  await foldCopies(sql);
  assert.deepEqual(
    (await sql.query<{ session_id: string; upto: Date }>('select session_id, upto from memory_covered')).rows.map(
      (r) => [r.session_id, r.upto.toISOString().slice(0, 7)],
    ),
    [['email:k', '2026-02']],
  );
  await sql.close();
});

test("the same birthday on two accounts' calendars is one event; two events on one shared calendar stay two", async () => {
  const h = makeHome();
  const g = (acct: string, cal: string, id: string, uid: string, summary: string) => ({
    source: 'gcal',
    kind: 'json',
    key: `${acct}:${cal}:${id}`,
    body: j({ id, iCalUID: uid, summary, start: { date: '2026-06-02' } }),
  });
  await appendRecords(h.archive, [
    g('a@x.example', 'birthdays', 'b1', 'bday-a', "Rowan Vale's birthday"),
    g('b@x.example', 'birthdays', 'b2', 'bday-b', "Rowan Vale's birthday"),
    g('a@x.example', 'team', 'o1', 'ooo-1', 'Out of office'),
    g('a@x.example', 'team', 'o2', 'ooo-2', 'Out of office'),
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  const n = async (t: string) => (await sql.query('select 1 from sessions where title = $1', [t])).rows.length;
  assert.equal(await n("Rowan Vale's birthday"), 1);
  assert.equal(await n('Out of office'), 2);
  await sql.close();
});

test('Granola capture keeps a whole transcript across pages, and captures every note once more after the version-1 capture', async () => {
  const h = makeHome();
  const real = globalThis.fetch;
  const calls: string[] = [];
  process.env.GRANOLA_API_KEY = 'test-key';
  globalThis.fetch = (async (url: string) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    const body =
      u.pathname === '/v1/notes'
        ? { notes: [{ id: 'not_bbbbbbbbbbbbbb', created_at: '2026-05-01T10:00:00Z' }], hasMore: false }
        : u.pathname.endsWith('/transcript')
          ? u.searchParams.get('cursor')
            ? { transcript: [{ speaker: { source: 'microphone' }, text: 'second' }], hasMore: false, cursor: null }
            : { transcript: [{ speaker: { source: 'speaker' }, text: 'first' }], hasMore: true, cursor: 'c2' }
          : { id: 'not_bbbbbbbbbbbbbb', title: 'Kiln', created_at: '2026-05-01T10:00:00Z', summary_markdown: 'Fired.' };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  try {
    await appendRecords(h.archive, [
      { source: 'granola', kind: 'note', key: 'not_bbbbbbbbbbbbbb', body: j({ title: 'Kiln', transcript: [] }) },
    ]); // a version-1 capture
    assert.equal(await withArchive(h.archive, captureGranola), 1, 'captured again');
    assert.equal(await withArchive(h.archive, captureGranola), 0, 'once');
    const lists = calls.filter((c) => c.startsWith('/v1/notes?'));
    assert.ok(
      lists.every((c) => c.includes('page_size=30')),
      'the largest pages',
    );
    assert.match(lists.at(-1)!, /created_after=/, 'later passes list only recent notes');
    const sql = await openSql(h.pg);
    await deriveInto(sql, h.archive, false, quiet);
    assert.deepEqual(
      (
        await sql.query<{ text: string }>("select text from turns where session_id = 'granola:not_bbbbbbbbbbbbbb'")
      ).rows.map((r) => r.text),
      ['Fired.\n\nThem: first\nMe: second'],
    );
    await sql.close();
  } finally {
    globalThis.fetch = real;
    delete process.env.GRANOLA_API_KEY;
  }
});

test("Grok's command-line chats: the owner's question and Grok's reply, in order; its preamble, reasoning and tools are not", () => {
  const key = (n: number) => `%2FUsers%2Fme/01a0487b-7785/chat_history.jsonl:${n}`;
  const line = (n: number, body: object) =>
    normalize({ source: 'grok-cli', kind: 'line', key: key(n), body: JSON.stringify(body), at: null } as never);
  const q = line(2, {
    type: 'user',
    content: [{ type: 'text', text: '<user_info>OS</user_info>\n<user_query>\nwhat is the kiln temp?\n</user_query>' }],
  });
  assert.deepEqual(
    q.turns.map((t) => [t.id, t.role, t.text, t.session]),
    [['grok-cli:01a0487b-7785:000002', 'user', 'what is the kiln temp?', 'grok-cli:01a0487b-7785']],
  );
  assert.equal(
    line(1, { type: 'user', content: [{ type: 'text', text: '<user_info>OS</user_info>' }] }).turns.length,
    0,
    'a preamble-only line',
  );
  assert.equal(line(3, { type: 'reasoning', content: 'thinking' }).turns.length, 0);
  assert.deepEqual(
    line(9, { type: 'assistant', content: 'Cone 6.', model_id: 'grok-4.6' }).turns.map((t) => [
      t.role,
      t.text,
      t.model,
    ]),
    [['assistant', 'Cone 6.', 'grok-4.6']],
  );
  assert.equal(
    normalize({
      source: 'grok-cli',
      kind: 'line',
      key: '%2FUsers%2Fme/prompt_history.jsonl:1',
      body: '{"prompt":"x"}',
      at: null,
    } as never).turns.length,
    0,
    'the prompt log repeats the chat',
  );
});

test("Grok's command-line agent is captured live once installed, and nothing is asked of a Mac without it", async () => {
  const h = makeHome();
  assert.equal(await withArchive(h.archive, (a, w) => captureGrokCli(a, w, h.roots.grok)), 0, 'not installed');
  const dir = join(h.roots.grok, 'sessions', '%2FUsers%2Fme', '01a0487b-7785');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'chat_history.jsonl'), JSON.stringify({ type: 'assistant', content: 'Cone 6.' }) + '\n');
  writeFileSync(join(dir, 'notes.txt'), 'not a chat');
  assert.equal(
    await withArchive(h.archive, (a, w) => captureGrokCli(a, w, h.roots.grok)),
    1,
    'its chat, not other files',
  );
});
