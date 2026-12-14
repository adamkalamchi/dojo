// What pruned records put in the index, taken out when they leave the archive for good (`dojo prune`): a record's own
// session (a meeting), a kept file's turns in the topic's files session (keep.ts), its reading's session, and its app rows.
import type { Sql } from './db.ts';
import { countTurns } from './query.ts';

export async function forgetPruned(sql: Sql, source: string, keys: string[]) {
  const reads = keys.flatMap((k) => [`files:read:${k}`, `${source}:${k}`]);
  const turns = await sql.query(
    `delete from turns where session_id = any($1)
      or exists (select 1 from unnest($2::text[]) p where starts_with(id, p)) returning 1`,
    [reads, keys.map((k) => `files:${k}:`)],
  );
  await sql.query('delete from sessions where id = any($1)', [reads]);
  for (const t of ['filing', 'inferred', 'session_tags', 'memory_covered', 'mentions'])
    await sql.query(`delete from ${t} where session_id = any($1)`, [reads]);
  const rows = await sql.query(`delete from app_data where data->>'file' = any($1) returning 1`, [keys]);
  await countTurns(sql);
  return { turns: turns.rows.length, appRows: rows.rows.length };
}
