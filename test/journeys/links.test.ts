// Journey: a company someone sends as a link becomes a node. Every link is a candidate; a checked company's sites,
// redirects and X or LinkedIn handles fold into one company (the one the owner's email already knows, if any), and the threads
// that link to it or name it land on it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rebuildEntities } from '../../src/graph/entities.ts';
import { refreshMentions } from '../../src/graph/graph.ts';
import { checkLinks, linkKey, linksIn } from '../../src/graph/links.ts';
import { openSql } from '../../src/index/db.ts';
import { applyEvents } from '../../src/topics/apply.ts';
import { makeHome } from '../fixtures.ts';

test('a link is a candidate: its site, or a company handle; posts and personal profiles are not', () => {
  assert.equal(linkKey('app.fernlight.co.uk', '/login'), 'fernlight.co.uk');
  assert.equal(linkKey('x.com', '/fernhq'), 'x.com/fernhq');
  assert.equal(linkKey('twitter.com', '/FernHQ?s=11'), 'x.com/fernhq');
  assert.equal(linkKey('x.com', '/fernhq/status/123'), null);
  assert.equal(linkKey('www.linkedin.com', '/company/fern-light/'), 'linkedin.com/fern-light');
  assert.equal(linkKey('linkedin.com', '/in/rowan-vale'), null);
  assert.deepEqual(linksIn('s', 'imessage', 'doc', 'Them: https://x.com/fernhq?s=11 and https://x.com/fernhq'), [
    { session: 's', kind: 'link', value: 'x.com/fernhq', role: 'text' },
  ]);
  assert.equal(linksIn('s', 'claude-code', 'assistant', 'per https://fernlight.example/pricing')[0].role, 'owner');
  assert.equal(linksIn('s', 'gmail', 'doc', 'see https://fernlight.example')[0].role, 'seen');
  assert.deepEqual(
    linksIn('s', 'newsletter', 'doc', 'sponsored by https://fernlight.example'),
    [],
    'bulk mail names no companies',
  );
});

test("a checked company's handle and sites fold into one company, and threads that link to it or name it land on it", async () => {
  const sql = await openSql(makeHome().pg);
  await sql.query(`insert into people (id, name) values ('a', 'Ada'), ('b', 'Bo')`);
  await sql.query(
    `insert into person_ids values ('a', 'email', 'ada@fern.example'), ('b', 'email', 'bo@fern.example')`,
  );
  await sql.query(
    `insert into sessions (id, provider, last_at) values ('t1', 'imessage', now()), ('c1', 'claude-code', now()), ('c2', 'claude-code', now())`,
  );
  await sql.query(
    `insert into turns (id, session_id, provider, role, at, text, text_hash) values ('c2-1', 'c2', 'claude-code', 'user', now(), 'How does Fernlight price its glaze kits?', 'h')`,
  );
  await sql.query(`insert into turns (id, session_id, provider, role, at, text, text_hash) values ('t1-1', 't1', 'imessage', 'doc', now(), 'Them: https://x.com/fernhq', 'a'),
    ('t1-2', 't1', 'imessage', 'doc', now(), 'Me: https://x.com/fernhq again', 'b'), ('c1-1', 'c1', 'claude-code', 'user', now(), 'read https://fernlight.example/pricing', 'c')`);
  await checkLinks(sql, '', '', 0); // indexes links already in the record (the same one twice in a thread is one), checks none
  const check = (key: string, domain: string | null, company: boolean, name: string | null) => ({
    type: 'link.check' as const,
    key,
    domain,
    company,
    name,
    about: null,
    distinct: company,
    model: 'claude-haiku-5-5',
    at: '2026-11-24T00:00:00Z',
  });
  await applyEvents(sql, [
    check('x.com/fernhq', 'fern.example', true, 'Fernlight Technologies, Inc.'),
    check('fernlight.example', 'fernlight.example', true, 'Fernlight Technologies, Inc.'),
    check('bigsearch.example', 'bigsearch.example', false, 'Big Search'),
  ]);
  await rebuildEntities(sql);
  assert.deepEqual(
    (await sql.query('select id, people, sessions from companies')).rows,
    [{ id: 'co:fern.example', people: 2, sessions: 2 }],
    "one company, the one the owner's email knows; a site that is no company makes none",
  );
  assert.deepEqual(
    (
      await sql.query("select domain from company_domains where company_id = 'co:fern.example' order by domain")
    ).rows.map((r) => r.domain),
    ['fern.example', 'fernlight.example', 'x.com/fernhq'],
  );
  await refreshMentions(sql);
  const threads = (
    await sql.query(
      "select dst, rel from edges where src = 'company:co:fern.example' and dst in ('t1', 'c1', 'c2') order by dst",
    )
  ).rows;
  assert.deepEqual(threads, [
    { dst: 'c1', rel: 'in' },
    { dst: 'c2', rel: 'mentions' },
    { dst: 't1', rel: 'in' },
  ]);
  await sql.close();
});

test("a mail provider's address names no employer, and neither a card that also holds a school's address nor one card or a product's site alone names a company", async () => {
  const sql = await openSql(makeHome().pg);
  await sql.query(
    `insert into people (id, name) values ('a', 'Ada'), ('b', 'Bo'), ('c', 'Cy'), ('d', 'Di'), ('k', 'Kit')`,
  );
  await sql.query(`insert into person_ids values ('a', 'email', 'ada@gmail.example'), ('b', 'email', 'bo@gmail.example'),
    ('c', 'email', 'cy@globex.example'), ('d', 'email', 'di@globex.example'), ('k', 'email', 'kit@globex.example')`);
  await sql.query(`insert into contact_cards (key, name, emails, phones, org) values
    ('c1', 'Cy Marsh', '{cy@globex.example,cy@northwind.example}', '{}', 'Northwind Group'),
    ('c2', 'Kit Lane', '{kit@globex.example,kit@northwind.example,kit@gmail.example}', '{}', 'Northwind Group'),
    ('c3', 'Di Holt', '{di@globex.example,di@gmail.example}', '{}', 'Heron Kiln')`);
  await sql.query(`insert into sessions (id, provider, last_at) values ('t1', 'gmail', now())`);
  await sql.query(
    `insert into session_ids (session_id, kind, value, role) values ('t1', 'link', 'gmail.example', 'seen'), ('t1', 'link', 'heronlabs.example', 'seen')`,
  );
  await applyEvents(sql, [
    {
      type: 'link.check' as const,
      key: 'gmail.example', // the provider's site redirects to its parent company's
      domain: 'globex.example',
      company: true,
      name: 'Globex',
      about: null,
      distinct: false,
      model: 'claude-haiku-5-5',
      at: '2026-11-24T00:00:00Z',
    },
    {
      type: 'link.check' as const,
      key: 'heronlabs.example', // a product's site that redirects to its company's
      domain: 'globex.example',
      company: true,
      name: 'Heron Labs',
      about: null,
      distinct: true,
      model: 'claude-haiku-5-5',
      at: '2026-11-24T00:00:00Z',
    },
  ]);
  await rebuildEntities(sql);
  assert.deepEqual(
    (await sql.query("select name from companies where id = 'co:globex.example'")).rows,
    [{ name: 'Globex' }],
    'named by its domain: two cards that also hold a school address name nothing, nor does one card alone or a product site',
  );
  assert.deepEqual(
    (
      await sql.query("select src from edges where rel = 'works_at' and dst = 'company:co:globex.example' order by src")
    ).rows.map((r) => r.src),
    ['person:c', 'person:d', 'person:k'],
    'a Gmail address is no job at the company behind Gmail',
  );
  await sql.close();
});
