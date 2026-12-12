// Journey: a record reaches the people and companies it names, not only those it was addressed to. A meeting with a
// recruiter that discusses a company no one from it attended lands on that company; a decision saved in a chat lands on
// the person it names, by a short first name too; a company's name links only as written (the word, lowercase, does not);
// one-word person names never link; a misheard name links as its cleaning corrected it; and a decision a newer one replaced says so in the summary input.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nightly } from '../../src/nightly.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { material } from '../../src/memory/evidence.ts';
import type { Subject } from '../../src/memory/facets.ts';
import { newFact, recordEvents } from '../../src/topics/events.ts';
import { makeHome } from '../fixtures.ts';

const sqlMentioned = async (sql: Awaited<ReturnType<typeof openSql>>, node: string) =>
  (await sql.query<{ d: string }>('select session_id d from mentions where node = $1 order by 1', [node])).rows.map(
    (r) => r.d,
  );

const HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString();
const decision = (text: string, at: string) => ({ ...newFact('career', text), at });
const subject = (key: string, kind: string, name: string): Subject => ({ id: key, kind, key, name, facet: 'about' });

test('records link to the people and companies they name; a replaced decision says so', async () => {
  const h = makeHome();
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'career', name: 'Career' },
    ...['The studio opens at nine.', 'Kiln budget is $20 a month.', 'Lunch is at noon on Fridays.'].map((t) =>
      decision(t, HOUR_AGO),
    ),
    decision(
      'Guess before the call: the Contoso role Oli Example is recruiting for is the posted strategist lead role with a lower salary band.',
      new Date(Date.now() - 7_200_000).toISOString(),
    ),
    decision(
      'Correction: supersedes the guess before the call that the Contoso role Oli Example is recruiting for is the posted strategist lead role with a lower salary band; the call placed Rowan at the most senior level, and Oli will also ping Globex.',
      HOUR_AGO,
    ),
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  await sql.query(`insert into people (id, name, sessions, me) values ('me', 'Rowan Vale', 9, true),
    ('oli', 'Oliver Example', 3, false), ('one', 'contoso', 2, false)`);
  await sql.query(`insert into person_ids values ('me', 'email', 'rowan@vale.example'), ('oli', 'email', 'oli@kwill.example'),
    ('one', 'email', 'one@mail.example')`);
  await sql.query(`insert into companies values ('co:contoso.example', 'Contoso', 'contoso.example', 2, 1, now()),
    ('co:globex.example', 'Globex', 'globex.example', 2, 1, now()), ('co:kwill.example', 'Kwill Group', 'kwill.example', 2, 1, now())`);
  await sql.query(
    "insert into company_domains values ('contoso.example', 'co:contoso.example'), ('globex.example', 'co:globex.example')",
  );
  await sql.query(
    `insert into sessions (id, provider, title, last_at) values ('mail', 'gmail', 'Contoso role', $1),
    ('call', 'granola', 'Oliver Example', $1), ('old', 'imessage', 'rug', $1), ('zoom', 'granola', 'catch-up', $1)`,
    [HOUR_AGO],
  );
  await sql.query(`insert into session_ids values ('mail', 'email', 'oli@kwill.example', 'from', null),
    ('mail', 'link', 'contoso.example', 'seen', null), ('call', 'email', 'oli@kwill.example', 'to', null),
    ('call', 'email', 'rowan@vale.example', 'to', null), ('mail', 'email', 'rowan@vale.example', 'to', null),
    ('old', 'email', 'one@mail.example', 'from', null)`);
  await sql.query(
    `insert into turns (id, session_id, provider, role, at, text, text_hash) values
    ('call-1', 'call', 'granola', 'doc', $1, 'Contoso: most senior level, hybrid three days a week, cash about $400K plus equity. Globex came up.', 'a'),
    ('old-1', 'old', 'imessage', 'doc', $1, 'the contoso pattern rug is sold', 'b'),
    ('zoom-1', 'zoom', 'granola', 'doc', $1, 'Them: maybe I should just go work at Kwil.', 'c')`,
    [HOUR_AGO],
  );
  const misheard = { corrections: [{ heard: 'Kwil', name: 'Kwill Group' }], facts: [] }; // as the cleaning wrote it
  await sql.query("insert into memories values ('clean:zoom', $1, now())", [JSON.stringify(misheard)]);
  assert.match(
    await nightly(sql, { ...h, segments: '', index: '' }, 'linked'),
    /^linked \d+$/,
    'a fix reruns its one step, nothing else',
  );
  assert.deepEqual(await sqlMentioned(sql, 'company:co:kwill.example'), ['zoom'], 'a misheard name links as corrected');
  const mentioned = (node: string) => sqlMentioned(sql, node);
  const decisions = (
    await sql.query<{ id: string }>(
      "select session_id id from turns where provider = 'decision' and text like '%Oli Example%' order by 1",
    )
  ).rows;
  assert.equal(decisions.length, 2);
  assert.deepEqual(
    await mentioned('person:oli'),
    decisions.map((d) => d.id).sort(),
    'a short first name still names him',
  );
  assert.deepEqual(
    await mentioned('company:co:contoso.example'),
    ['call', ...decisions.map((d) => d.id)].sort(),
    'the meeting and the decisions that name it, not the rug text that uses the word',
  );
  const ping = (await sql.query<{ id: string }>("select session_id id from turns where text like '%ping Globex%'"))
    .rows[0].id;
  assert.deepEqual(
    await mentioned('company:co:globex.example'),
    ['call', ping].sort(),
    'only named in passing, still linked',
  );
  assert.deepEqual(await mentioned('person:one'), [], 'a one-word name links nothing');

  const company = await material(sql, subject('company:co:contoso.example', 'company', 'Contoso'), null);
  assert.ok(
    company.some((m) => m.session === 'call' && /\$400K/.test(m.text)),
    'the meeting reaches the company',
  );
  const person = await material(sql, subject('person:oli', 'person', 'Oliver Example'), null);
  assert.match(person.map((m) => m.text).join('\n'), /ping Globex/, 'the decision reaches the person it names');
  const guess = person.find((m) => m.text.includes('Guess before the call'))!;
  assert.match(
    guess.title ?? '',
    /replaced on \d{4}-\d{2}-\d{2}: Correction/,
    'the outdated guess says what replaced it',
  );
  await sql.close();
});
