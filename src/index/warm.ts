// Search must answer within the enrichment's few seconds. Its index and vectors (gigabytes on a large archive)
// get pushed out of memory by restarts and heavy nightly scans, and a cold meaning
// search then takes 2-4 s of disk reads instead of ~0.1 s. Load them back: the hot parts into
// Postgres's own cache, the stored vectors into the OS cache. No-op where pg_prewarm is not installed.
import { kv, setKv, type Sql } from './db.ts';

const TABLES = ['embeddings_vb', 'embeddings', 'embeddings_pkey', 'turns_hash'];
const HOT = `select coalesce(sum(pg_prewarm(r::regclass, 'buffer')), 0) pages
  from unnest($1::text[]) r where to_regclass(r) is not null`;
// The stored vectors, by oid: looking the toast table up by name needs rights on its schema.
const VECTORS =
  "select pg_prewarm(reltoastrelid, 'prefetch') n from pg_class where relname = 'embeddings' and reltoastrelid <> 0";
const WARMED = 'search_warmed_for'; // the Postgres start time search was last loaded under

/** At startup: a deploy restarts dojo but not Postgres, whose memory still holds search, and a reload
 * then only stalls search for minutes. Load only when Postgres itself started since the last load. */
export async function warmSinceRestart(sql: Sql): Promise<string> {
  const { t } = (await sql.query<{ t: string }>('select pg_postmaster_start_time()::text t')).rows[0];
  if ((await kv(sql, WARMED)) === t) return 'already in memory';
  return warmSearch(sql).then(async (warmed) => (await setKv(sql, WARMED, t), warmed));
}

export async function warmSearch(sql: Sql): Promise<string> {
  if (!(await sql.query("select 1 from pg_extension where extname = 'pg_prewarm'")).rows.length)
    return 'pg_prewarm not installed';
  const { pages } = (await sql.query<{ pages: string }>(HOT, [TABLES])).rows[0];
  const toast = await sql.query<{ n: string }>(VECTORS).then(
    (r) => `, vectors ${r.rows[0]?.n ?? 0} pages`,
    (e) => `, vectors not loaded (${(e as Error).message})`,
  );
  return `${pages} pages${toast}`;
}
