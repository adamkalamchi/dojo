// Journey: paid model calls fail closed without an approved budget, and stop at the cap.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from '../fixtures.ts';
import { BudgetError, looping, recordSpend, requireBudget } from '../../src/llm/budget.ts';

test('no budget, no call; spend counts against the cap', () => {
  const home = tempDir('dojo-budget-');
  assert.throws(() => requireBudget(home, 'topics', 0.01), BudgetError);
  writeFileSync(join(home, 'budgets.json'), JSON.stringify({ topics: { max_usd: 1, approved_at: '2026-11-13' } }));
  requireBudget(home, 'topics', 0.5);
  recordSpend(home, 'topics', 0.9);
  assert.throws(() => requireBudget(home, 'topics', 0.2), /exceed/);
  assert.throws(() => requireBudget(home, 'dream', 0.01), /no approved budget/);
});

test('a job whose paid replies keep failing stops until the failures are a day old', () => {
  const home = tempDir('dojo-budget-');
  writeFileSync(join(home, 'budgets.json'), JSON.stringify({ topics: { max_usd: 1, approved_at: '2026-11-13' } }));
  for (const kind of ['cut off', 'timeout']) recordSpend(home, 'topics', 0.01, { kind });
  requireBudget(home, 'topics', 0.01);
  recordSpend(home, 'topics', 0.01, { kind: 'unfit' });
  assert.throws(() => requireBudget(home, 'topics', 0.01), /stopped/);
});

test('paid work on one item past its second time in a week is a loop', () => {
  const home = tempDir('dojo-budget-');
  recordSpend(home, 'dream', 0.01, { subject: 'person:rowan', at: '2020-01-01T00:00:00Z' }); // older than a week
  recordSpend(home, 'dream', 0.01, { subject: 'person:rowan' });
  assert.equal(looping(home, 'dream', 'person:rowan'), false, 'a second time is fine');
  recordSpend(home, 'dream', 0.01, { subject: 'person:rowan' });
  assert.equal(looping(home, 'dream', 'person:rowan'), true, 'a third needs a material change');
  assert.equal(looping(home, 'dream', 'company:kiln'), false, 'per item');
});

test('a monthly budget resets each month', () => {
  const home = tempDir('dojo-budget-');
  writeFileSync(
    join(home, 'budgets.json'),
    JSON.stringify({ dream: { max_usd: 1, approved_at: '2026-11-13', period: 'month' } }),
  );
  writeFileSync(join(home, 'spend.jsonl'), JSON.stringify({ at: '2020-01-31T00:00:00Z', job: 'dream', usd: 5 }) + '\n');
  requireBudget(home, 'dream', 0.5); // last month's spend does not count
  recordSpend(home, 'dream', 0.9);
  assert.throws(() => requireBudget(home, 'dream', 0.2), /exceed/);
});

test('the digest names only what needs the owner, and silent sources first', async () => {
  const { digestText } = await import('../../src/notify/digest.ts');
  assert.equal(digestText({ people: 0, silent: [] }), null, 'no message on a quiet day');
  const t = digestText({ people: 5, silent: [{ source: 'cursor', days: 4 }] })!;
  assert.match(t, /^Dojo needs you:\nReconnect cursor: nothing captured for 4 days\.\nSettle 5 possible duplicate/);
});

test("the owner's total cap stops every job together", () => {
  const home = tempDir('dojo-budget-');
  writeFileSync(
    join(home, 'budgets.json'),
    JSON.stringify({
      _total: { max_usd: 1, approved_at: '2026-11-14' },
      embeddings: { max_usd: 10, approved_at: '2026-11-14' },
      dream: { max_usd: 10, approved_at: '2026-11-14' },
    }),
  );
  recordSpend(home, 'embeddings', 0.6);
  requireBudget(home, 'dream', 0.3);
  recordSpend(home, 'dream', 0.3);
  assert.throws(() => requireBudget(home, 'dream', 0.2), /one-time .* \$1 cap/); // each job is under its own cap
});

test('one-time cleanup and monthly upkeep have separate owner caps', () => {
  const home = tempDir('dojo-budget-');
  writeFileSync(
    join(home, 'budgets.json'),
    JSON.stringify({
      _total: { max_usd: 1, approved_at: '2026-11-14' },
      _monthly: { max_usd: 2, approved_at: '2026-11-14' },
      embeddings: { max_usd: 10, approved_at: '2026-11-14' },
      compile: { max_usd: 10, approved_at: '2026-11-14', period: 'month' },
    }),
  );
  recordSpend(home, 'embeddings', 0.95); // the cleanup cap is nearly used up
  requireBudget(home, 'compile', 1.5); // recurring work is not blocked by it
  recordSpend(home, 'compile', 1.5);
  assert.throws(() => requireBudget(home, 'compile', 0.6), /recurring .* \$2 cap/);
  assert.throws(() => requireBudget(home, 'embeddings', 0.1), /one-time/);
});

test('the watchdog alerts once after 30 minutes down, and says nothing when the server heals', async () => {
  const { watchServer } = await import('../../src/notify/digest.ts'); // fresh in this file's own process
  process.env.DOJO_URL ??= 'https://dojo.example.com';
  const sent: string[] = [];
  const send = async (kind: string, t: string) => {
    sent.push(`${kind}: ${t}`);
    return true;
  };
  const down = async () => false;
  const up = async () => true;
  // A hosted customer's Mac (its config names its place in the bucket) watches only its own server.
  const home = tempDir();
  writeFileSync(join(home, 'config.json'), JSON.stringify({ s3: { bucket: 'b', prefix: 'customers/c-test/' } }));
  for (let i = 0; i < 5; i++) await watchServer(home, send, down);
  assert.equal(sent.length, 0, 'a short outage heals on its own');
  for (let i = 0; i < 5; i++) await watchServer(home, send, down);
  assert.equal(sent.length, 1, 'one alert, not one per tick');
  assert.match(sent[0], /^server-down: Restart the dojo server: unreachable for about 30 minutes/);
  assert.equal(await watchServer(home, send, up), 'server back');
  assert.equal(await watchServer(home, send, up), 'server ok');
  assert.equal(sent.length, 1, 'nothing when it is back');
});

test('an ongoing cap with a start counts only spend from then on', () => {
  const home = tempDir();
  recordSpend(home, 'dream', 8); // tonight's one-time rewrite, earlier this month
  writeFileSync(
    join(home, 'budgets.json'),
    JSON.stringify({
      dream: { max_usd: 10, approved_at: '2026-11-16', period: 'month', since: '2000-01-01T00:00:00Z' },
    }),
  );
  assert.throws(() => requireBudget(home, 'dream', 2.5), /\$10 budget/, 'a start before the month: the month counts');
  writeFileSync(
    join(home, 'budgets.json'),
    JSON.stringify({
      dream: { max_usd: 10, approved_at: '2026-11-16', period: 'month', since: '2099-01-01T00:00:00Z' },
    }),
  );
  requireBudget(home, 'dream', 9.5); // nothing spent since the start
});
