// Journey: the daily cost report sorts dojo's own spend into the owner's layers; what it cannot read it says so.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeHome } from '../fixtures.ts';

test('costs: intelligence and one-off tests by day; AWS and the Anthropic bill named as unknown without access', async () => {
  delete process.env.OP_SERVICE_ACCOUNT_TOKEN; // no vault: a Mac whose vault holds the cost key must still test "without access"
  process.env.HOME = makeHome().home;
  const { costReport, layerOf } = await import('../../src/llm/costs.ts');
  assert.deepEqual(
    [
      'dream',
      'dream:batch',
      'topics:goal-drift',
      'embeddings',
      'eval',
      'eval:summary-compare',
      'routing',
      'scrape',
    ].map(layerOf),
    ['intelligence', 'intelligence', 'intelligence', 'intelligence', 'variable', 'variable', 'variable', 'variable'],
  );
  const h = makeHome(),
    now = new Date().toISOString();
  writeFileSync(
    join(h.home, 'spend.jsonl'),
    [
      { at: now, job: 'dream', usd: 1.5 },
      { at: now, job: 'topics', usd: 0.25 },
      { at: now, job: 'eval', usd: 2 },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n',
  );
  process.env.AWS_REGION = 'us-east-1';
  process.env.AWS_ACCESS_KEY_ID = 'x';
  process.env.AWS_SECRET_ACCESS_KEY = 'x';
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  const r = await costReport(h.home, 1);
  assert.match(r, /intelligence \$1\.75 \(summaries \$1\.50, filing \$0\.25\)/);
  assert.match(r, /variable: dojo tests \$2\.00; outside dojo unknown: see each provider's usage page/);
  assert.match(r, /fixed (unknown: AWS cost access missing|not reported yet)/);
});
