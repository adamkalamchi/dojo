// CLI commands that run against the derived index: rebuilding it, people, search checks, and the paid model
// passes (embedding, filing, summaries, evals), each behind its approved budget.
import { readFileSync, writeFileSync } from 'node:fs';
import { paths } from '../config.ts';
import { rebuildPeople } from '../graph/people.ts';
import { openSql, type Sql } from '../index/db.ts';
import { embedAll } from '../index/embed-job.ts';
import { fmtQuote, quote } from '../llm/quote.ts';
import { deployBucket, publishHashes } from '../privacy.ts';

type V = { cases?: string; subject?: string; after?: string; full?: boolean; step?: string };

const memoryModel = async () => (await import('../memory/model.ts')).anthropicMemoryModel(); // lazy: model SDK
const infer = () => import('../topics/infer.ts'); // lazy: model SDK

/** Run with the index open: DATABASE_URL when set, else this machine's embedded one. */
export async function withSql<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = await openSql(paths().pg);
  try {
    return await fn(sql);
  } finally {
    await sql.close();
  }
}

export const derivedCommands: Record<string, (v: V) => Promise<void>> = {
  async quote() {
    console.log(fmtQuote(await withSql(quote)));
  },
  async memories(v) {
    const { refreshMemories } = await import('../memory/engine.ts'); // lazy: model SDK
    const model = await memoryModel();
    console.log(
      `${await withSql((sql) => refreshMemories({ sql, ...paths() }, model, { only: v.subject }))} memories rewritten`,
    );
  },
  async rewrite(v) {
    const { rewriteAll } = await import('../memory/rewrite.ts'); // lazy: model SDK
    const model = await memoryModel();
    console.log(JSON.stringify(await withSql((sql) => rewriteAll({ sql, ...paths() }, model, { after: v.after }))));
  },
  async 'infer-topics'() {
    const { inferTopics, haikuClassifier } = await infer();
    await withSql((sql) => inferTopics({ sql, ...paths() }, haikuClassifier()));
  },
  async 'filing-eval'() {
    const { filingAccuracy } = await infer();
    const r = await withSql((sql) => filingAccuracy(sql, paths().home));
    console.log(
      `filing: ${r.judged} threads the owner filed; the model was sure on ${r.sure}, right on ${r.right}, wrong on ${r.wrongSure} (when unsure it asks)`,
    );
  },
  async embed() {
    await withSql((sql) => embedAll(sql, paths().archive, paths().home));
  },
  async eval(v) {
    if (!v.cases) throw new Error('usage: dojo eval --cases <cases.json>  (writes eval-result.json next to it)');
    const { runEval } = await import('../eval/memory-eval.ts'); // lazy: model SDK
    const r = await withSql((sql) => runEval(sql, paths().home, JSON.parse(readFileSync(v.cases!, 'utf8'))));
    writeFileSync(v.cases.replace(/\.json$/, '') + '-result.json', JSON.stringify(r, null, 2));
    console.log(`reflected ${r.reflected} of ${r.withEvidence} cases with evidence (${r.cases} total)`);
  },
  async dream(v) {
    const { nightly } = await import('../nightly.ts'); // lazy: every model pass and its SDK
    const r = await withSql((sql) => nightly(sql, paths(), v.step));
    console.log(r || `no step ${v.step}`);
    if (!r || r.includes(' skipped (')) process.exitCode = 1; // a deploy's rerun of a fixed step fails loudly
  },
  async 'private-names'() {
    console.log(`published ${await withSql((sql) => publishHashes(sql, deployBucket()))} hashed names`);
  },
  async people() {
    console.log(`${await withSql((sql) => rebuildPeople(sql))} people`);
  },
  async 'search-check'(v) {
    const { searchCheck } = await import('../index/search-check.ts'); // lazy: model SDK
    const r = await withSql((sql) => searchCheck(sql, JSON.parse(readFileSync(v.cases ?? '', 'utf8'))));
    for (const x of r.results)
      console.log(
        `${x.rank === null ? 'MISS' : `#${x.rank}  `} ${String(x.ms).padStart(5)}ms  ${x.q.slice(0, 60)}  | ${x.top}`,
      );
    console.log(`found ${r.found}/${r.results.length}, median ${r.medianMs}ms, max ${r.maxMs}ms`);
  },
  async derive(v) {
    const { deriveAll } = await import('../index/derive.ts'); // lazy: model SDK, every normalizer
    await deriveAll(paths(), v.full);
  },
};
