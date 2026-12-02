// Search must answer within the enrichment's few seconds. Its index and vectors (gigabytes on a large archive)
// get pushed out of memory by restarts and heavy nightly scans, and a cold meaning
// search then takes 2-4 s of disk reads instead of ~0.1 s. Load them back: the hot parts into
// Postgres's own cache, the stored vectors into the OS cache. No-op where pg_prewarm is not installed.
import type { Sql } from './db.ts';

const HOT = ['embeddings_vb', 'embeddings', 'embeddings_pkey', 'turns_hash'];

export async function warmSearch(sql: Sql): Promise<string> {
  if (!(await sql.query("select 1 from pg_extension where extname = 'pg_prewarm'")).rows.length)
    return 'pg_prewarm not installed';
  let pages = 0;
  for (const rel of HOT) {
    if (!(await sql.query('select to_regclass($1) r', [rel])).rows[0]?.r) continue;
    pages += Number((await sql.query<{ n: string }>("select pg_prewarm($1::regclass, 'buffer') n", [rel])).rows[0].n);
  }
  // The stored vectors, by oid: looking the toast table up by name needs rights on its schema.
  const toast = await sql
    .query<{
      n: string;
    }>(
      "select pg_prewarm(reltoastrelid, 'prefetch') n from pg_class where relname = 'embeddings' and reltoastrelid <> 0",
    )
    .then(
      (r) => `, vectors ${r.rows[0]?.n ?? 0} pages`,
      (e) => `, vectors not loaded (${(e as Error).message})`,
    );
  return `${pages} pages${toast}`;
}
