// Journey: a rebuild from the archive costs near-zero embedding spend. Vectors live in the
// archive keyed by model + text hash, so a full rebuild restores them without a single call.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { embedRows, missing, type Embedder } from '../../src/index/embeddings.ts';
import { chunks } from '../../src/index/embed-job.ts';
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
