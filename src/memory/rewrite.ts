import type { Sql } from '../index/db.ts';
import type { DojoEvent } from '../index/types.ts';
import { commit, type Ctx } from '../topics/apply.ts';
import { overBudget, writeMemory } from './engine.ts';
import { listSubjects, type Subject } from './facets.ts';
import type { MemoryModel } from './model.ts';

type Run = { queue: Subject[]; total: number; written: number; failed: number; skipped: number; stop: boolean };

/**
 * Every summary written again from scratch from its threads (not from snippets, as an earlier pipeline wrote
 * them). `concurrency` at a time, archived and indexed in batches, so a few thousand writes
 * add a few dozen segments, not thousands. Stops cleanly at the budget (each worker checks before its call,
 * so a run can pass its cap by at most `concurrency - 1` calls).
 */
export async function rewriteAll(
  c: Ctx,
  m: MemoryModel,
  {
    log = console.log,
    concurrency = 8,
    after,
  }: { log?: (s: string) => void; concurrency?: number; after?: string } = {},
) {
  const done = await writtenSince(c.sql, after);
  const queue = (await listSubjects(c.sql)).filter((s) => !done.has(s.id));
  const run: Run = { queue, total: queue.length, written: 0, failed: 0, skipped: 0, stop: false };
  const batch = batcher(c);
  const write = (s: Subject) => writeMemory(c, m, s, { fresh: true, record: batch.record });
  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker(run, write, log)));
  } finally {
    await batch.flush();
  }
  const { written, failed, skipped, total } = run;
  return { written, failed, skipped, left: queue.length, total }; // skipped: nothing to summarize, nothing spent
}

/** `after`: resume a run that stopped (at its budget), skipping summaries already written since then. */
async function writtenSince(sql: Sql, after?: string) {
  return new Set(
    after
      ? (await sql.query<{ subject: string }>('select subject from memories where at >= $1', [after])).rows.map(
          (r) => r.subject,
        )
      : [],
  );
}

/**
 * Archive first, then the index, a batch at a time: a crash loses at most an unarchived batch, which a
 * resume (--after) writes again; the index never holds a summary the archive lacks.
 */
function batcher({ sql, archive }: Ctx) {
  let pending: DojoEvent[] = [];
  const flush = async () => {
    const b = pending;
    pending = [];
    if (b.length) await commit(sql, archive, ...b);
  };
  const record = async (e: DojoEvent[]) => {
    pending.push(...e);
    if (pending.length >= 25) await flush();
  };
  return { flush, record };
}

/** Take subjects off the shared queue until it is empty or the budget stops the run. */
async function worker(run: Run, write: (s: Subject) => Promise<boolean>, log: (s: string) => void) {
  for (let s = run.queue.shift(); s && !run.stop; s = run.queue.shift()) {
    const was = run.written + run.failed;
    try {
      if (await write(s)) run.written++;
      else run.skipped++;
    } catch (e) {
      if (overBudget(e)) {
        run.stop = true;
        log(`rewrite: budget reached after ${run.written}`);
      } else {
        run.failed++;
        log(`rewrite: ${s.id} failed: ${(e as Error).message}`);
      }
    }
    const n = run.written + run.failed;
    if (n > was && n % 100 === 0)
      log(`rewrite: ${run.written} written, ${run.failed} failed, ${run.queue.length} of ${run.total} left`);
  }
}
