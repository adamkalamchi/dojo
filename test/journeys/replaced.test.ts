// Journey: the newest decision on a subject is current. A decision that says it replaces an older one marks that one
// replaced in the topic's facts and its summary input, and search answers with the newest one; unrelated decisions stay,
// including one a correction shares only the topic's common words with.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { hybridSearch } from '../../src/index/hybrid.ts';
import { newFact, recordEvents } from '../../src/topics/events.ts';
import { resumeTopic } from '../../src/topics/query.ts';
import { makeHome } from '../fixtures.ts';

// Words most of the topic's decisions use, as studio, kiln and clay are in a pottery topic.
const COMMON = ['every', 'week', 'studio', 'class', 'runs', 'kiln', 'budget', 'covers', 'clay', 'month'];
const at = (d: string, text: string) => ({ ...newFact('falcon', text), at: `2030-03-${d}T15:00:00Z` });

test('an outdated decision shows as replaced and search gives the newest', async () => {
  const h = makeHome();
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'falcon', name: 'Falcon' },
    at(
      '09',
      'Owner 2030-03-09: kiln refiring should be rare; a new glaze re-fires no pots, and a changed glaze re-fires only the pots a model glazed.',
    ),
    at('09', 'Kiln budgets: glazing $30 a month and testing $20 a month.'),
    at('09', 'The studio opens at nine on weekdays.'),
    at(
      '09',
      'Studio lessons: every week the kiln class runs, the studio budget covers clay each month, students sign up ahead, teachers rotate, beginners throw mugs, advanced potters carve vases, and finished work dries on cedar racks.',
    ),
    ...COMMON.flatMap((_, i) =>
      [0, 2, 5].map((k) => at('08', `Note ${i}-${k}: ${[...COMMON, ...COMMON].slice(i + k, i + k + 5).join(' ')}.`)),
    ),
    at(
      '10',
      'Owner 2030-03-10, supersedes the 03-09 refiring rule: a glaze change never sends any pot back to the kiln model; the owner moves a pot by hand.',
    ),
    at(
      '11',
      'Kiln budgets as of 2030-03-11 (supersede the 03-09 figures of $30 glazing and $20 testing): glazing $10 a month, testing $10 a month.',
    ),
    at(
      '12',
      'Corrected 2030-03-12: the clay delivery came last month, not this week; every studio class still runs the kiln, and the budget covers it. This replaces the delivery row.',
    ),
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  const facts = (await resumeTopic(sql, 'falcon')).facts.map((f) => f.text);
  assert.ok(
    facts.some((t) => /refiring should be rare.*\[replaced 2030-03-10\]/.test(t)),
    'the old refiring rule shows as replaced',
  );
  assert.ok(
    facts.some((t) => /glazing \$30 a month.*\[replaced 2030-03-11\]/.test(t)),
    'the old budgets show as replaced',
  );
  assert.ok(
    facts.some((t) => /opens at nine on weekdays\.$/.test(t)),
    'an unrelated decision is untouched',
  );
  assert.ok(
    facts.some((t) => /^Studio lessons: .*cedar racks\.$/.test(t)),
    "a correction sharing only the topic's common words replaces nothing",
  );
  assert.ok(facts.filter((t) => /\[replaced/.test(t)).length === 2, 'the new decisions themselves are current');
  const standing = (
    await sql.query<{ text: string }>("select text from statements where node = 'topic:falcon'")
  ).rows.map((r) => r.text);

  assert.ok(
    standing.some((t) => /refiring should be rare.*\[replaced/.test(t)),
    'the summary writer sees it as replaced',
  );
  const plain = async (query: string) =>
    (await hybridSearch(sql, { query, provider: 'decision' })).map((x) => x.snippet.replace(/<\/?b>/g, ''));
  const hits = await plain('kiln budgets glazing');
  assert.match(hits[0], /glazing \$10 a month/, 'search answers with the newest decision');
  assert.ok(!hits.some((x) => /^Kiln budgets: glazing \$30/.test(x)), 'and the replaced one is gone');
  const old = await plain('refiring rare');
  assert.match(
    old[0],
    /never sends any pot back.*replaces the 2030-03-09 decision/,
    'an old-only match brings the newest, saying what it replaced',
  );
  await sql.close();
});
