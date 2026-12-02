// The memory eval scores rebuilt-as-of memories against known truths, without real model calls.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { runEval } from '../../src/eval/memory-eval.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { recordEvents } from '../../src/topics/events.ts';
import { makeHome } from '../fixtures.ts';

test('eval: as-of memories are judged against known truths; no evidence is reported, not scored', async () => {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), () => {});
  await recordEvents(h.archive, [{ type: 'topic.define', slug: 'falcon', name: 'Falcon', paths: ['/work/demo%'] }]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  writeFileSync(join(h.home, 'budgets.json'), JSON.stringify({ eval: { max_usd: 1, approved_at: 'x' } }));
  const model = {
    async write(i: { evidence: string }) {
      return { memory: i.evidence, model: 'claude-haiku-5-5', usage: { input: 1, output: 1 } };
    },
  };
  const judge = async (expect: string, memory: string) => ({
    reflected: memory.toLowerCase().includes(expect.toLowerCase()),
    why: 'substring',
    usage: 1,
  });
  const r = await runEval(
    sql,
    h.home,
    [
      { subject: 'falcon', date: '2026-01-05', expect: 'amber-seven' },
      { subject: 'falcon', date: '2026-01-05', expect: 'cobalt-nine' },
      { subject: 'falcon', date: '2025-01-01', expect: 'amber-seven' },
    ],
    { memory: model as never, judge },
  );
  assert.deepEqual([r.cases, r.withEvidence, r.reflected], [3, 2, 1]);
  assert.equal(r.results[2].why, 'no evidence before date');
  await sql.close();
});
