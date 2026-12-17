// Journey: find a person and see the relevant history. Splink scores, code clusters, the owner's
// labels are final. Cases: a shared company line that would weld colleagues together, two people on one landline,
// a card that holds the owner's address under someone else's name, newsletters that look like people.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendRecords } from '../../src/archive/serial.ts';
import type { Rec } from '../../src/archive/types.ts';
import { rebuildPeople } from '../../src/graph/people.ts';
import { findPeople, personHistory } from '../../src/graph/query.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { contactCard, contactFillers, makeHome } from '../fixtures.ts';

const j = JSON.stringify;
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const card = (name: string, emails: string[], phones: string[] = []): Rec => contactCard(name, emails, phones);
const gmail = (id: string, from: string, to: string, subject: string): Rec => ({
  source: 'gmail',
  kind: 'message',
  key: `me@example.com:${id}`,
  at: '2026-03-01T10:00:00Z',
  body: j({
    threadId: `t-${id}`,
    payload: {
      headers: [
        { name: 'From', value: from },
        { name: 'To', value: to },
        { name: 'Subject', value: subject },
      ],
      mimeType: 'text/plain',
      body: { data: b64(subject) },
    },
  }),
});

async function world() {
  const h = makeHome();
  await appendRecords(h.archive, [
    ...contactFillers(),
    card('Rowan Vale', ['rowan@example.com'], ['(201) 555-0142']),
    card('R. Vale (work)', ['ROWAN@example.com', 'rv@corp.example.org']),
    card('Rowan Vale \\', ['rowan@example.com']),
    ...['Ada Quill', 'Bo Fenn', 'Cy Marsh', 'Di Holt'].map((nm, i) =>
      card(nm, [`${nm.split(' ')[0].toLowerCase()}@acme.example.com`], ['(201) 555-0100']),
    ),
    card('Sam Okoro', ['sam.okoro@gmail.example.com'], ['(201) 555-0177']),
    card('Tess Okoro', ['tess.okoro@gmail.example.com'], ['(201) 555-0177']),
    card('Friend Person', ['friend@example.org', 'me@example.com']),
    gmail('m1', 'Me <me@example.com>', 'Rowan Vale <rowan@example.com>', 'Orchard deed'),
    gmail('m2', 'Digest <news@digest.example.com>', 'me@example.com', 'This week'),
    gmail('m3', 'Digest <news@digest.example.com>', 'me@example.com', 'Next week'),
    {
      source: 'gcal',
      kind: 'event',
      key: 'me@example.com:primary:e1',
      at: '2026-03-02T00:00:00Z',
      body: j({
        id: 'e1',
        summary: 'Orchard walk',
        location: 'Orchard Hall, Springfield',
        start: { dateTime: '2026-03-05T15:00:00Z' },
        attendees: [{ email: 'rv@corp.example.org' }, { email: 'me@example.com' }, { email: 'ada@acme.example.com' }],
      }),
    },
    {
      source: 'gcal',
      kind: 'event',
      key: 'me@example.com:primary:e2',
      at: '2026-03-06T00:00:00Z',
      body: j({
        id: 'e2',
        summary: 'Standup',
        location: 'https://meet.google.com/abc',
        start: { dateTime: '2026-03-06T15:00:00Z' },
        attendees: [{ email: 'ada@acme.example.com' }, { email: 'bo@acme.example.com' }],
      }),
    },
    // Row ids differ on each Mac: rows carry their chat identifier, sender and members by handle
    {
      source: 'imessage',
      kind: 'row',
      key: 'chat:3',
      body: j({ chat_identifier: '+12015550142', display_name: '', members: j(['+12015550142']) }),
    },
    {
      source: 'imessage',
      kind: 'row',
      key: 'chat:4',
      body: j({ chat_identifier: 'chat77', display_name: '', members: j(['+12015550142', 'friend@example.org']) }),
    },
    {
      source: 'imessage',
      kind: 'row',
      key: 'message:1',
      body: j({
        guid: 'g1',
        text: 'See you at the orchard',
        is_from_me: 1,
        handle_id: 9,
        chat_key: '+12015550142',
        sender: '+12015550142',
        date: 7.6e17,
      }),
    },
    {
      source: 'imessage',
      kind: 'row',
      key: 'message:2',
      body: j({
        guid: 'g2',
        text: 'I will bring the teacher gift card',
        is_from_me: 0,
        handle_id: 9,
        chat_key: 'chat77',
        sender: '+12015550142',
        date: 7.61e17,
      }),
    },
    {
      source: 'imessage',
      kind: 'row',
      key: 'message:3',
      body: j({ guid: 'g3', text: 'Thanks both', is_from_me: 1, handle_id: 0, chat_key: 'chat77', date: 7.62e17 }),
    },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  await rebuildPeople(sql, new Set(['me@example.com']));
  return { h, sql };
}

test('people: one Rowan across cards and sources; company lines, spouses and the owner stay apart', async () => {
  const { sql } = await world();
  const rowan = await findPeople(sql, 'rowan');
  assert.equal(rowan.length, 1, 'two cards sharing an email are one person');
  assert.equal(rowan[0].name, 'rowan vale', 'a stray backslash in a saved name is not part of it');
  assert.deepEqual(
    (await findPeople(sql, '201-555-0142')).map((p) => p.id),
    [rowan[0].id],
  );
  assert.deepEqual(
    (await findPeople(sql, 'R. Vale')).map((p) => p.id),
    [rowan[0].id],
    'a merged person is still found by the other name a card used',
  );
  assert.deepEqual(
    (await findPeople(sql, 'rv@corp.example.org')).map((p) => p.id),
    [rowan[0].id],
  );
  assert.deepEqual(
    (await findPeople(sql, rowan[0].id)).map((p) => p.id),
    [rowan[0].id],
    'an id an answer showed opens that person',
  );
  assert.deepEqual((await personHistory(sql, rowan[0].id)).counts.map((c) => c.provider).sort(), [
    'calendar',
    'email',
    'imessage',
  ]);
  for (const nm of ['ada quill', 'bo fenn', 'cy marsh', 'di holt'])
    assert.equal((await findPeople(sql, nm)).length, 1, `${nm} kept apart`);
  assert.equal((await findPeople(sql, '201-555-0100')).length, 0, 'a company line belongs to no one');
  assert.notEqual(
    (await findPeople(sql, 'sam okoro'))[0].id,
    (await findPeople(sql, 'tess okoro'))[0].id,
    'spouses on one phone stay two people',
  );
  const me = (await sql.query<{ name: string }>('select name from people where me')).rows;
  assert.deepEqual(
    me.map((r) => r.name),
    ['Me'],
  );
  assert.equal(
    (await findPeople(sql, 'friend person')).length,
    1,
    'a friend holding the owner address is not the owner',
  );
  assert.equal((await findPeople(sql, 'news@digest.example.com')).length, 0, 'a newsletter is not a person');
  const co = (
    await sql.query<{ domain: string; people: number }>(
      "select domain, people from companies where domain = 'acme.example.com'",
    )
  ).rows;
  assert.equal(co[0]?.people, 4, 'colleagues on one work domain make a company');
  const pl = (await sql.query<{ name: string }>('select name from places')).rows.map((r) => r.name);
  assert.deepEqual(pl, ['Orchard Hall, Springfield'], 'a video link is not a place');
  const e = (
    await sql.query<{ n: number }>(
      "select count(*)::int n from co_edges e join people a on a.id = e.a join people b on b.id = e.b where lower(a.name || b.name) like '%ada%' and lower(a.name || b.name) like '%bo %'",
    )
  ).rows[0].n;
  assert.equal(e, 1, 'people in the same meeting are connected');
  await sql.close();
});

test('texts: one thread per conversation, senders and members by name, searched and followed up by person', async () => {
  const { sql } = await world();
  const { scopeOf } = await import('../../src/graph/query.ts');
  const { search } = await import('../../src/index/query.ts');
  const { followupPack } = await import('../../src/act/followup.ts');
  const group = (
    await sql.query<{ title: string; text: string }>(
      "select s.title, t.text from turns t join sessions s on s.id = t.session_id where s.id = 'imessage:chat77' order by t.at",
    )
  ).rows;
  assert.deepEqual(group, [
    { title: 'rowan vale, friend person', text: 'rowan vale: I will bring the teacher gift card' },
    { title: 'rowan vale, friend person', text: 'Me: Thanks both' },
  ]);
  const { sessionTurns } = await import('../../src/index/query.ts');
  assert.deepEqual(
    (await sessionTurns(sql, 'imessage:chat77')).members,
    ['friend person', 'rowan vale'],
    'who is on a thread, by name',
  );
  const rowan = await scopeOf(sql, 'rowan');
  assert.deepEqual(
    rowan!.sessions.filter((x) => x.startsWith('imessage:')).sort(),
    ['imessage:+12015550142', 'imessage:chat77'],
    'a group thread attaches to each member',
  );
  assert.equal(
    (await search(sql, { query: 'teacher gift', sessions: rowan!.sessions }))[0]?.session_id,
    'imessage:chat77',
  );
  assert.equal(
    (await search(sql, { query: 'teacher gift', sessions: (await scopeOf(sql, 'ada quill'))?.sessions ?? [] })).length,
    0,
    'scoped to someone else, it is not found',
  );
  assert.deepEqual((await scopeOf(sql, 'friend person'))?.sessions.includes('imessage:chat77'), true);
  const [p] = await findPeople(sql, 'rowan');
  const pack = await followupPack(sql, { kind: 'person', key: `person:${p.id}`, name: 'Rowan Vale' } as never);
  assert.match(
    pack,
    /See you at the orchard[\s\S]*\[rowan vale, friend person\] rowan vale: I will bring the teacher gift card[\s\S]*Me: Thanks both/,
  );
  await sql.close();
});

test("the owner's label overrides any score and survives a rebuild", async () => {
  const { h, sql } = await world();
  const { recordEvents } = await import('../../src/topics/events.ts');
  // Rowan's phone card and the work card are different people (identifiers unique to each card).
  await recordEvents(h.archive, [
    { type: 'person.different', a: '+12015550142', b: 'rv@corp.example.org', at: '2026-03-03T00:00:00Z' },
  ]);
  await deriveInto(sql, h.archive, true, () => {});
  await rebuildPeople(sql, new Set(['me@example.com']));
  const a = await findPeople(sql, '201-555-0142');
  const b = await findPeople(sql, 'rv@corp.example.org');
  assert.ok(a[0] && b[0]);
  assert.notEqual(a[0].id, b[0].id);
  await sql.close();
});

test("a person's id survives new evidence, links follow a merge, and the owner's newest same/different wins", async () => {
  const { h, sql } = await world();
  const { recordEvents } = await import('../../src/topics/events.ts');
  const sam = (await findPeople(sql, 'sam okoro'))[0].id;
  await recordEvents(h.archive, [
    {
      type: 'edge.add',
      src: `person:${sam}`,
      rel: 'friend',
      dst: 'me',
      note: null,
      by: 'owner',
      at: '2026-03-01T00:00:00Z',
    },
  ]);
  await deriveInto(sql, h.archive, false, () => {});
  // A new card joins Sam's cluster; its key sorts first, which used to change his id.
  await appendRecords(h.archive, [
    { ...card('Sam Okoro', ['sam.okoro@gmail.example.com', 'sam@aa.example.com']), key: 'cards.jsonl:0' },
  ]);
  await deriveInto(sql, h.archive, false, () => {});
  await rebuildPeople(sql, new Set(['me@example.com']));
  assert.equal((await findPeople(sql, 'sam okoro'))[0].id, sam, 'the id is kept');
  // The owner says the two Okoros are the same person, then changes their mind: the newest decision wins.
  const tess = (await findPeople(sql, 'tess okoro'))[0].id;
  await recordEvents(h.archive, [
    {
      type: 'edge.add',
      src: `person:${sam}`,
      rel: 'same_as',
      dst: `person:${tess}`,
      note: null,
      by: 'owner',
      at: '2026-03-02T00:00:00Z',
    },
  ]);
  await deriveInto(sql, h.archive, false, () => {});
  await rebuildPeople(sql, new Set(['me@example.com']));
  const both = await findPeople(sql, 'okoro');
  assert.equal(both.length, 1, 'same_as from a link merges them');
  const merged = both[0].id;
  const friends = (
    await sql.query<{ src: string }>("select src from edges where rel = 'friend' and dst = 'me'")
  ).rows.map((r) => r.src);
  assert.deepEqual(friends, [`person:${merged}`], 'a link made before the merge follows the merged person');
  await rebuildPeople(sql, new Set(['me@example.com']));
  assert.equal(
    (await findPeople(sql, 'okoro')).length,
    1,
    'the merge holds on the next rebuild, though one of its ids was merged away',
  );
  await assert.rejects(
    rebuildPeople(sql, new Set()),
    /refusing/,
    'a rebuild that cannot see the owner stops instead of dropping the owner',
  );
  await recordEvents(h.archive, [
    {
      type: 'person.different',
      a: 'sam.okoro@gmail.example.com',
      b: 'tess.okoro@gmail.example.com',
      at: '2026-03-04T00:00:00Z',
    },
  ]);
  await deriveInto(sql, h.archive, false, () => {});
  await rebuildPeople(sql, new Set(['me@example.com']));
  assert.equal((await findPeople(sql, 'okoro')).length, 2, 'the newer "different" wins over the earlier "same"');
  await sql.close();
});

test('shared calendars, rooms and robot senders are never people', async () => {
  const { isRoleEmail } = await import('../../src/graph/records.ts');
  const cal = 'calendar.google.com'; // Google's system domain for shared calendars and rooms (not anyone's address)
  for (const e of [
    `c_abc123@group.${cal}`,
    `board-room-4@resource.${cal}`,
    'noreply@x.example',
    'calendar-notification@x.example',
    'ny.alumni@x.example',
    'oaevents@x.example',
  ])
    assert.ok(isRoleEmail(e), e);
  for (const e of ['rowan@example.com', 'jane.news@x.example']) assert.ok(!isRoleEmail(e), e);
});

test("a contact card named only by its company is the company's card, not a person", async () => {
  const { exportRecords } = await import('../../src/graph/records.ts');
  const h = makeHome();
  const sql = await openSql(h.pg);
  await sql.query(`insert into contact_cards (key, name, emails, phones, org) values
    ('ac:1', 'Lantern House', '{}', '{+15550100001}', 'Lantern House'), ('ac:2', 'Rowan Vale', '{rowan@example.com}', '{}', 'Lantern House')`);
  assert.deepEqual(
    (await exportRecords(sql, new Set())).map((r) => r.full_name),
    ['rowan vale'],
  );
  await sql.close();
});

test('an address seen only on calendar invites (a booked room, a shared calendar) is not a person; one also met elsewhere is', async () => {
  const { exportRecords } = await import('../../src/graph/records.ts');
  const h = makeHome();
  const sql = await openSql(h.pg);
  await sql.query(
    `insert into sessions (id, provider, last_at) values ('e1', 'calendar', now()), ('e2', 'calendar', now()), ('m1', 'gmail', now())`,
  );
  await sql.query(`insert into session_ids (session_id, kind, value, role, name) values
    ('e1', 'email', 'quarry@x.example', 'attendee', 'Quarry'), ('e2', 'email', 'quarry@x.example', 'attendee', 'Quarry'),
    ('e1', 'email', 'rowan@x.example', 'attendee', 'Rowan Vale'), ('m1', 'email', 'rowan@x.example', 'to', 'Rowan Vale')`);
  assert.deepEqual(
    (await exportRecords(sql, new Set())).map((r) => r.full_name),
    ['rowan vale'],
  );
  await sql.close();
});

test("the owner's same_as link folds one company's domain into another: one company, both domains' people and threads", async () => {
  const { rebuildEntities } = await import('../../src/graph/entities.ts');
  const h = makeHome();
  const sql = await openSql(h.pg);
  await sql.query(`insert into people (id, name) values ('a', 'Ada'), ('b', 'Bo'), ('c', 'Cy'), ('d', 'Di')`);
  await sql.query(`insert into person_ids values ('a', 'email', 'ada@new.example'), ('b', 'email', 'bo@new.example'),
    ('c', 'email', 'cy@old.example'), ('d', 'email', 'di@old.example')`);
  await sql.query(`insert into sessions (id, provider, last_at) values ('m1', 'gmail', now())`);
  await sql.query(
    `insert into session_ids (session_id, kind, value, role) values ('m1', 'email', 'cy@old.example', 'from')`,
  );
  await rebuildEntities(sql);
  assert.deepEqual(
    (await sql.query('select id from companies order by id')).rows.map((r) => r.id),
    ['co:new.example', 'co:old.example'],
  );
  await sql.query(
    `insert into edge_facts (src, rel, dst, by, at) values ('company:co:old.example', 'same_as', 'company:co:new.example', 'owner', now())`,
  );
  await rebuildEntities(sql);
  assert.deepEqual((await sql.query('select id, people, sessions from companies')).rows, [
    { id: 'co:new.example', people: 4, sessions: 1 },
  ]);
  const at = (
    await sql.query("select src from edges where rel = 'works_at' and dst = 'company:co:new.example' order by src")
  ).rows.map((r) => r.src);
  assert.deepEqual(at, ['person:a', 'person:b', 'person:c', 'person:d']);
  assert.deepEqual(
    (await sql.query("select dst from edges where src = 'company:co:new.example' and rel = 'in'")).rows,
    [{ dst: 'm1' }],
  );
  await sql.close();
});

test('a "Last, First" sender is First Last; a credential after the comma is dropped', async () => {
  const { unComma } = await import('../../src/graph/records.ts');
  assert.deepEqual(
    ['Quinn, Avery', 'Blake, Morgan A.', 'Ann Lee, MD', 'Smith, Jr.', 'Lee, PhD, MBA', 'Rowan Vale'].map(unComma),
    ['Avery Quinn', 'Morgan A. Blake', 'Ann Lee', 'Smith', 'Lee', 'Rowan Vale'],
  );
});

test('people: a nickname finds the full name and the full name finds the nickname', async () => {
  const sql = await openSql(makeHome().pg);
  await rebuildPeople(sql, new Set());
  await sql.exec(`insert into people (id, name) values ('oliver', 'Oliver Example'), ('ollie', 'Ollie Example')`);
  const ids = async (q: string) => (await findPeople(sql, q)).map((p) => p.id).sort();
  assert.deepEqual(await ids('ollie example'), ['oliver', 'ollie'], 'Ollie is a nickname of Oliver');
  assert.deepEqual(await ids('Oliver Example'), ['oliver', 'ollie']);
  assert.deepEqual(await ids('rowan example'), [], 'a name with no nickname matches only itself');
  await sql.close();
});
