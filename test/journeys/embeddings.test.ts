// Journey: a rebuild from the archive costs near-zero embedding spend. Vectors live in the
// archive keyed by model + text hash, so a full rebuild restores them without a single call.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { embedRows, missing, type Embedder } from '../../src/index/embeddings.ts';
import { chunks, embedPaid } from '../../src/index/embed-job.ts';
import { spendLog } from '../../src/llm/budget.ts';
import { makeHome } from '../fixtures.ts';

test('embeddings are paid for once and survive a full rebuild', async () => {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), () => {});
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  let calls = 0;
  const fake: Embedder = {
    model: 'test-embed-1',
    embed: async (texts) => {
      calls += texts.length;
      return texts.map((t) => [t.length, 0.5, -1]);
    },
  };
  const embedMissing = async () => embedRows(sql, h.archive, fake, (await missing(sql, fake.model, 1000)).rows);
  const first = await embedMissing();
  assert.ok(first >= 7);
  assert.equal(calls, first);
  assert.equal(await embedMissing(), 0);
  await deriveInto(sql, h.archive, true, () => {}); // wipe and rebuild the derived layer
  assert.equal(await embedMissing(), 0, 'rebuild restored every vector');
  assert.equal(calls, first, 'no second payment');
  const v = (await sql.query<{ vec: number[] }>('select vec from embeddings limit 1')).rows[0].vec;
  assert.equal(v.length, 3);
  await sql.close();
});

test('a text the embedder refuses is set aside and the pass goes on; the embedder down stops it, never for good', async () => {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), () => {});
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  const rows = (await missing(sql, 'test-embed-1', 1000)).rows;
  const bad = rows[1].text,
    up = { now: true };
  let paid = 0;
  const fake = {
    model: 'test-embed-1',
    usdPerM: 1,
    lastTokens: 0,
    batch: 4,
    embed: async (texts: string[]) => {
      if (!up.now || texts.includes(bad)) throw new Error('embedder refused');
      paid++;
      fake.lastTokens = 10;
      return texts.map((t) => [t.length, 0.5, -1]);
    },
  };
  writeFileSync(
    join(h.home, 'budgets.json'),
    JSON.stringify({ embeddings: { max_usd: 1, approved_at: '2026-01-01' } }),
  );
  const p = { archive: h.archive, home: h.home };
  const letters = join(h.home, 'dead-letters', 'embed.json'),
    keys = () => Object.keys(JSON.parse(readFileSync(letters, 'utf8')));
  let asked = 0;
  const busy = { ...fake, embed: async () => (asked++, Promise.reject(new Error('embeddings: HTTP 503 busy'))) };
  await assert.rejects(embedPaid(sql, p, busy, rows), /503/, 'a server error the embedder already retried: it is down');
  assert.equal(asked, 1, 'one request, never halved down to every text');
  assert.deepEqual(keys(), [], 'and nothing set aside');
  up.now = false;
  await assert.rejects(embedPaid(sql, p, fake, rows), /refused/, 'down: the pass stops after two in a row');
  assert.deepEqual(keys(), [rows[0].text_hash, rows[1].text_hash], 'those two set aside');
  up.now = true;
  assert.equal(await embedPaid(sql, p, fake, rows), rows.length - 2, 'the next pass gets past them');
  const left = (await missing(sql, fake.model, 1000)).rows;
  assert.equal(await embedPaid(sql, p, fake, left), 0, 'held for a day, not tried again at once');
  const aged = JSON.parse(readFileSync(letters, 'utf8'));
  for (const l of Object.values<{ last: string }>(aged)) l.last = new Date(Date.now() - 864e5).toISOString();
  writeFileSync(letters, JSON.stringify(aged));
  assert.equal(await embedPaid(sql, p, fake, left), 1, 'a day later: one goes through, the refused one alone stays');
  assert.deepEqual(keys(), [rows[1].text_hash]);
  assert.equal(spendLog(h.home).length, paid, 'every request answered is recorded as spent, text by text too');
  writeFileSync(
    join(h.home, 'budgets.json'),
    JSON.stringify({ embeddings: { max_usd: 0, approved_at: '2026-01-01' } }),
  );
  await embedPaid(sql, p, fake, rows).then(
    () => assert.fail('a budget refused stops the pass'),
    (e: Error) => assert.match(e.message, /exceed/),
  );
  assert.deepEqual(keys(), [rows[1].text_hash], 'and sets nothing aside');
  await sql.close();
});

test("no embedding request carries more inputs than its embedder's batch, or more text than the API accepts", () => {
  const short = Array.from({ length: 5000 }, (_, i) => ({ text: `t${i}` }));
  const reqs = chunks(short, 32);
  assert.ok(reqs.every((r) => r.length <= 32));
  assert.equal(
    reqs.reduce((n, r) => n + r.length, 0),
    5000,
  );
  const big = chunks([{ text: 'x'.repeat(400_000) }, { text: 'y'.repeat(400_000) }], 2048);
  assert.equal(big.length, 2);
});

test('bulk mail is never embedded; real mail is', async () => {
  const h = makeHome();
  const sql = await openSql(h.pg);
  for (const [id, provider] of [
    ['n1', 'newsletter'],
    ['e1', 'email'],
  ]) {
    await sql.query('insert into sessions (id, provider) values ($1, $2)', [id, provider]);
    await sql.query(
      `insert into turns (id, session_id, provider, role, text, text_hash) values ($1, $1, $2, 'doc', 'text of ' || $1, 'h-' || $1)`,
      [id, provider],
    );
  }
  const seen: string[] = [];
  const fake: Embedder = {
    model: 'test-embed-1',
    embed: async (texts) => {
      seen.push(...texts);
      return texts.map(() => [1, 0, 0]);
    },
  };
  await embedRows(sql, h.archive, fake, (await missing(sql, fake.model, 1000)).rows);
  assert.deepEqual(seen, ['text of e1']);
  await sql.close();
});

test('with no OpenAI key, the open model on the server finds by meaning, free', async () => {
  const { embedder } = await import('../../src/llm/embed.ts');
  const key = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = '';
  const e = embedder();
  process.env.OPENAI_API_KEY = key;
  assert.equal(e.usdPerM, 0);
  const [q] = await e.embed(['when did the glaze crack?'], true);
  const [hit, miss] = await e.embed(['Lee Park: the glaze cracked at cone 6.', 'Lunch: two sandwiches and soup.']);
  const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
  assert.equal(q.length, 512);
  assert.ok(cos(q, hit) > cos(q, miss) + 0.2, 'the relevant text ranks well above the unrelated one');
  // A long text is cut to the model's length; a cut through an emoji left half of it, which ended the model and with it
  // every night's pass at the same text.
  const cut = await e.embed(['The kiln log. '.padEnd(1999, '.') + '\u{1F525} fired', 'Lunch.']);
  assert.equal(cut.length, 2);
  assert.equal((await e.embed(['the glaze \uD83D cracked'], true)).length, 1, 'a query with half an emoji too');
});
